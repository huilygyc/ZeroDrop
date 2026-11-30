import imageCompression from 'browser-image-compression';
import UPNG from 'upng-js';

export type OutputImageFormat = 'keep' | 'image/webp' | 'image/jpeg' | 'image/png';

export interface CompressImageOptions {
  /** 10 to 100 */
  quality: number;
  /** Target output MIME or 'keep' to preserve input format */
  format: OutputImageFormat;
  /** Optional maximum width/height bounding box (0 or undefined = no resize) */
  maxDimension?: number;
}

export interface CompressedImageResult {
  blob: Blob;
  mimeType: string;
  extension: string;
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
  originalSize: number;
  compressedSize: number;
  /** True if compressed result exceeded original and original was automatically retained */
  keptOriginal: boolean;
}

function resolveTargetMime(file: File, format: OutputImageFormat): string {
  if (format !== 'keep') return format;
  if (file.type === 'image/png' || file.name.toLowerCase().endsWith('.png')) {
    return 'image/png';
  }
  if (file.type === 'image/webp' || file.name.toLowerCase().endsWith('.webp')) {
    return 'image/webp';
  }
  return 'image/jpeg';
}

export function mimeToExtension(mime: string): string {
  switch (mime) {
    case 'image/png':
      return 'png';
    case 'image/webp':
      return 'webp';
    case 'image/avif':
      return 'avif';
    default:
      return 'jpg';
  }
}

async function decodeImage(file: Blob): Promise<{ bitmap: ImageBitmap; width: number; height: number }> {
  const bitmap = await createImageBitmap(file);
  return { bitmap, width: bitmap.width, height: bitmap.height };
}

function computeScaledSize(
  width: number,
  height: number,
  maxDimension?: number
): { width: number; height: number; resized: boolean } {
  if (!maxDimension || maxDimension <= 0) {
    return { width, height, resized: false };
  }
  const largest = Math.max(width, height);
  if (largest <= maxDimension) {
    return { width, height, resized: false };
  }
  const ratio = maxDimension / largest;
  return {
    width: Math.max(1, Math.round(width * ratio)),
    height: Math.max(1, Math.round(height * ratio)),
    resized: true,
  };
}

function drawToCanvas(
  bitmap: ImageBitmap,
  targetW: number,
  targetH: number,
  fillWhite: boolean
): HTMLCanvasElement {
  const canvas = document.createElement('canvas');
  canvas.width = targetW;
  canvas.height = targetH;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas 2D context unavailable');
  if (fillWhite) {
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, targetW, targetH);
  }
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, targetW, targetH);
  return canvas;
}

function canvasToBlob(canvas: HTMLCanvasElement, mime: string, quality01: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error(`Failed to encode ${mime}`));
      },
      mime,
      quality01
    );
  });
}

/**
 * Genuine client-side image compression engine:
 * - PNG: Uses UPNG.js real palette quantization (16-256 colors) instead of fake Canvas PNG export.
 * - JPEG / WebP: Combines high-quality Canvas resampling & browser-image-compression, filling white matte for JPEG.
 * - Automatically detects if output exceeds original when format/size unchanged and preserves the smaller file.
 */
export async function compressImageFile(
  file: File,
  options: CompressImageOptions
): Promise<CompressedImageResult> {
  const quality = Math.max(10, Math.min(100, Math.round(options.quality)));
  const targetMime = resolveTargetMime(file, options.format);
  const { bitmap, width: origW, height: origH } = await decodeImage(file);

  const { width: targetW, height: targetH, resized } = computeScaledSize(
    origW,
    origH,
    options.maxDimension
  );

  let producedBlob: Blob;

  try {
    if (targetMime === 'image/png') {
      // Real PNG compression via UPNG-js color quantization
      const canvas = drawToCanvas(bitmap, targetW, targetH, false);
      const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
      const imgData = ctx.getImageData(0, 0, targetW, targetH);

      // Map quality 10..99 to quantized palette size 16..256; quality 100 = lossless re-encode (cnum = 0)
      const cnum =
        quality >= 100
          ? 0
          : Math.max(16, Math.min(256, Math.round(16 + ((quality - 10) / 89) * 240)));

      const encoded = UPNG.encode([imgData.data.buffer], targetW, targetH, cnum);
      producedBlob = new Blob([encoded], { type: 'image/png' });
    } else if (targetMime === 'image/jpeg') {
      // Fill white background so transparent PNGs don't turn black in JPEG
      const canvas = drawToCanvas(bitmap, targetW, targetH, true);
      const canvasBlob = await canvasToBlob(canvas, 'image/jpeg', quality / 100);

      // Also compare with browser-image-compression for high-efficiency JPEG output on large photos
      if (file.size > 150 * 1024 && file.type === 'image/jpeg' && !resized) {
        try {
          const libCompressed = await imageCompression(file, {
            initialQuality: quality / 100,
            maxWidthOrHeight: options.maxDimension || Math.max(origW, origH),
            useWebWorker: true,
            fileType: 'image/jpeg',
            alwaysKeepResolution: !resized,
          });
          producedBlob = libCompressed.size < canvasBlob.size ? libCompressed : canvasBlob;
        } catch {
          producedBlob = canvasBlob;
        }
      } else {
        producedBlob = canvasBlob;
      }
    } else {
      // WebP (or other browser-supported lossy format)
      const canvas = drawToCanvas(bitmap, targetW, targetH, false);
      producedBlob = await canvasToBlob(canvas, targetMime, quality / 100);
    }
  } finally {
    bitmap.close();
  }

  const sameFormat =
    options.format === 'keep' ||
    file.type === targetMime ||
    (file.type === 'image/jpg' && targetMime === 'image/jpeg');

  // If output is unexpectedly larger than original and user didn't request format conversion or downscaling,
  // retain the smaller original file and notify the user.
  if (sameFormat && !resized && producedBlob.size >= file.size) {
    return {
      blob: file,
      mimeType: file.type || targetMime,
      extension: mimeToExtension(file.type || targetMime),
      width: origW,
      height: origH,
      originalWidth: origW,
      originalHeight: origH,
      originalSize: file.size,
      compressedSize: file.size,
      keptOriginal: true,
    };
  }

  return {
    blob: producedBlob,
    mimeType: targetMime,
    extension: mimeToExtension(targetMime),
    width: targetW,
    height: targetH,
    originalWidth: origW,
    originalHeight: origH,
    originalSize: file.size,
    compressedSize: producedBlob.size,
    keptOriginal: false,
  };
}
