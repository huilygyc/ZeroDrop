import imageCompression from 'browser-image-compression';
import { encodeUpngCore } from './compute.worker';
import { toOwnedArrayBuffer, upngEncodeAsync, WORKER_UNAVAILABLE_ERR } from './computeWorkerClient';
import { isCompletePng } from './pngIntegrity';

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
  const lower = file.name.toLowerCase();
  if (file.type === 'image/png' || lower.endsWith('.png') || file.type === 'image/bmp' || lower.endsWith('.bmp')) {
    return 'image/png';
  }
  if (file.type === 'image/webp' || lower.endsWith('.webp') || file.type === 'image/avif' || lower.endsWith('.avif')) {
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

async function decodeImage(
  file: Blob
): Promise<{ source: CanvasImageSource; width: number; height: number; close: () => void }> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        close: () => bitmap.close(),
      };
    } catch {
      // Fall back to HTMLImageElement on older Android 7-9 WebViews or uncommon formats
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to decode image'));
      el.src = url;
    });
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      close: () => {},
    };
  } finally {
    URL.revokeObjectURL(url);
  }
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
  source: CanvasImageSource,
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
  ctx.drawImage(source, 0, 0, targetW, targetH);
  return canvas;
}

function canvasToBlob(canvas: HTMLCanvasElement, mime: string, quality01?: number): Promise<Blob> {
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
  const { source, width: origW, height: origH, close } = await decodeImage(file);

  const { width: targetW, height: targetH, resized } = computeScaledSize(
    origW,
    origH,
    options.maxDimension
  );

  let producedBlob: Blob;

  try {
    if (targetMime === 'image/png') {
      // Real PNG compression via UPNG-js color quantization
      const canvas = drawToCanvas(source, targetW, targetH, false);
      try {
        const ctx = canvas.getContext('2d', { willReadFrequently: true })!;
        const imgData = ctx.getImageData(0, 0, targetW, targetH);

        // Map quality 10..99 to quantized palette size 16..256; quality 100 = lossless re-encode (cnum = 0)
        const cnum =
          quality >= 100
            ? 0
            : Math.max(16, Math.min(256, Math.round(16 + ((quality - 10) / 89) * 240)));

        let encoded: ArrayBuffer;
        try {
          encoded = await upngEncodeAsync(imgData.data, targetW, targetH, cnum);
        } catch (err) {
          if (err instanceof Error && err.message === WORKER_UNAVAILABLE_ERR) {
            await new Promise((r) => setTimeout(r, 0));
            const retryData = ctx.getImageData(0, 0, targetW, targetH).data;
            encoded = encodeUpngCore(toOwnedArrayBuffer(retryData), targetW, targetH, cnum);
          } else {
            throw err;
          }
        }
        if (isCompletePng(encoded, targetW, targetH)) {
          const quantBlob = new Blob([encoded], { type: 'image/png' });
          // Skip redundant canvas.toBlob('image/png') when quantized PNG already achieves substantial savings
          if (cnum > 0 && quantBlob.size < file.size * 0.72) {
            producedBlob = quantBlob;
          } else {
            const rawBlob = await canvasToBlob(canvas, 'image/png');
            producedBlob = quantBlob.size < rawBlob.size ? quantBlob : rawBlob;
          }
        } else {
          producedBlob = await canvasToBlob(canvas, 'image/png');
        }
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }
    } else if (targetMime === 'image/jpeg') {
      // Fill white background so transparent PNGs don't turn black in JPEG
      const canvas = drawToCanvas(source, targetW, targetH, true);
      let canvasBlob: Blob;
      try {
        canvasBlob = await canvasToBlob(canvas, 'image/jpeg', quality / 100);
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }

      // Also compare with browser-image-compression for high-efficiency JPEG output on large photos
      if (file.size > 150 * 1024 && file.type === 'image/jpeg' && !resized) {
        try {
          const libCompressed = await imageCompression(file, {
            initialQuality: quality / 100,
            maxWidthOrHeight: options.maxDimension || Math.max(origW, origH),
            // Strictly keep offline: useWebWorker: true triggers external cdn.jsdelivr.net importScripts
            useWebWorker: false,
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
      const canvas = drawToCanvas(source, targetW, targetH, false);
      try {
        producedBlob = await canvasToBlob(canvas, targetMime, quality / 100);
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }
    }
  } finally {
    close();
  }

  // Detect silent browser fallback (e.g. WebP request silently returning image/png on legacy WebViews)
  const effectiveMime =
    producedBlob.type && producedBlob.type.startsWith('image/')
      ? producedBlob.type
      : targetMime;

  const origExtMatch = file.name.match(/\.([a-z0-9]{2,5})$/i);
  const origExt = origExtMatch ? origExtMatch[1].toLowerCase() : '';
  const sameFormat =
    file.type === effectiveMime ||
    (file.type === 'image/jpg' && effectiveMime === 'image/jpeg') ||
    (options.format === 'keep' && (!file.type || file.type === effectiveMime));

  // If output is unexpectedly larger than original and user didn't request format conversion or downscaling,
  // retain the smaller original file while preserving its true extension (never mislabel BMP/AVIF as .jpg!).
  if (sameFormat && !resized && producedBlob.size >= file.size) {
    return {
      blob: file,
      mimeType: file.type || effectiveMime,
      extension: origExt || mimeToExtension(file.type || effectiveMime),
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
    mimeType: effectiveMime,
    extension: mimeToExtension(effectiveMime),
    width: targetW,
    height: targetH,
    originalWidth: origW,
    originalHeight: origH,
    originalSize: file.size,
    compressedSize: producedBlob.size,
    keptOriginal: false,
  };
}
