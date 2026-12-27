/**
 * 100% Local, Zero-Upload Multi-Format Image Converter Engine.
 * Supports reading: PNG, JPG/JPEG, WebP, BMP, GIF, AVIF, SVG, ICO.
 * Supports exporting:
 *  - JPG  (image/jpeg, custom quality & transparency matte color)
 *  - PNG  (image/png, lossless 32-bit RGBA)
 *  - WebP (image/webp, custom quality with alpha preserved)
 *  - BMP  (image/bmp, pure-TS 24-bit RGB binary BITMAPINFOHEADER encoder — works in every browser!)
 *  - ICO  (image/x-icon, multi-resolution Windows icon via icoEncoder)
 *  - GIF  (image/gif, pure-TS GIF89a 256-color quantized + LZW binary encoder with alpha transparency!)
 *  - AVIF (image/avif, runtime-detected native browser encoder)
 */

import { buildMultiSizeIcoBlob } from './icoEncoder';
import { readBlobBytes } from './metadataScrubber';
import { encodeGif89aCore } from './compute.worker';
import { encodeGif89aAsync, WORKER_UNAVAILABLE_ERR } from './computeWorkerClient';

export type ImageOutputFormat = 'jpg' | 'png' | 'webp' | 'bmp' | 'ico' | 'gif' | 'avif';
export type ImageResizeMode = 'keep' | 'maxSide' | 'percent';

export interface ImageFormatMeta {
  id: ImageOutputFormat;
  label: string;
  ext: string;
  mime: string;
  supportsQuality: boolean;
  supportsAlpha: boolean;
  badgeZh: string;
  badgeEn: string;
}

export const IMAGE_FORMAT_META: Record<ImageOutputFormat, ImageFormatMeta> = {
  jpg: {
    id: 'jpg',
    label: 'JPG',
    ext: 'jpg',
    mime: 'image/jpeg',
    supportsQuality: true,
    supportsAlpha: false,
    badgeZh: '通用照片',
    badgeEn: 'Universal Photo',
  },
  png: {
    id: 'png',
    label: 'PNG',
    ext: 'png',
    mime: 'image/png',
    supportsQuality: false,
    supportsAlpha: true,
    badgeZh: '无损透明',
    badgeEn: 'Lossless Alpha',
  },
  webp: {
    id: 'webp',
    label: 'WebP',
    ext: 'webp',
    mime: 'image/webp',
    supportsQuality: true,
    supportsAlpha: true,
    badgeZh: '轻量高画质',
    badgeEn: 'Compact Web',
  },
  bmp: {
    id: 'bmp',
    label: 'BMP',
    ext: 'bmp',
    mime: 'image/bmp',
    supportsQuality: false,
    supportsAlpha: false,
    badgeZh: '无压缩位图',
    badgeEn: 'Uncompressed',
  },
  ico: {
    id: 'ico',
    label: 'ICO',
    ext: 'ico',
    mime: 'image/x-icon',
    supportsQuality: false,
    supportsAlpha: true,
    badgeZh: '桌面/网页图标',
    badgeEn: 'Multi-Size Icon',
  },
  gif: {
    id: 'gif',
    label: 'GIF',
    ext: 'gif',
    mime: 'image/gif',
    supportsQuality: false,
    supportsAlpha: true,
    badgeZh: '256色动静图',
    badgeEn: '256-Color GIF',
  },
  avif: {
    id: 'avif',
    label: 'AVIF',
    ext: 'avif',
    mime: 'image/avif',
    supportsQuality: true,
    supportsAlpha: true,
    badgeZh: '新一代高压缩',
    badgeEn: 'Next-Gen Small',
  },
};

export interface ImageConvertOptions {
  format: ImageOutputFormat;
  /** 0.5 .. 1.0 (used by JPG / WebP / AVIF) */
  quality: number;
  /** Background matte color used when stripping transparency (JPG / BMP) */
  matteColor: string;
  resizeMode: ImageResizeMode;
  maxSide: number;
  scalePercent: number;
  /** Raster scale for vector SVG inputs (1, 2, 3) */
  svgScale: number;
  /** Icon size preset for ICO output ('multi' = 16/32/48/64/128/256, or single size) */
  icoSize: 'multi' | 256 | 128 | 64 | 32;
}

export interface ImageConvertResult {
  blob: Blob;
  width: number;
  height: number;
  mime: string;
  ext: string;
}

let cachedAvifSupport: boolean | null = null;

/**
 * Probes whether the current browser / WebView genuinely encodes `image/avif`
 * (Chrome 113+ / Electron 45+ return true; older WebViews silently fall back to PNG).
 */
export async function detectAvifEncodeSupport(): Promise<boolean> {
  if (cachedAvifSupport !== null) return cachedAvifSupport;
  if (typeof document === 'undefined') {
    cachedAvifSupport = false;
    return false;
  }
  const c = document.createElement('canvas');
  try {
    c.width = 4;
    c.height = 4;
    const ctx = c.getContext('2d');
    if (!ctx) {
      cachedAvifSupport = false;
      return false;
    }
    ctx.fillStyle = '#3B82F6';
    ctx.fillRect(0, 0, 4, 4);
    const blob = await new Promise<Blob | null>((resolve) =>
      c.toBlob((b) => resolve(b), 'image/avif', 0.8)
    );
    cachedAvifSupport = Boolean(blob && blob.type === 'image/avif' && blob.size > 0);
  } catch {
    cachedAvifSupport = false;
  } finally {
    c.width = 0;
    c.height = 0;
  }
  return cachedAvifSupport;
}

const EXT_TO_IMAGE_MIME: Record<string, string> = {
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  webp: 'image/webp',
  avif: 'image/avif',
  bmp: 'image/bmp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
};

function ensureImageTypedBlob(file: File | Blob): { blob: Blob; isSvg: boolean } {
  const name = file instanceof File ? file.name.toLowerCase() : '';
  const dot = name.lastIndexOf('.');
  const ext = dot > 0 ? name.slice(dot + 1) : '';
  const isSvg = file.type === 'image/svg+xml' || ext === 'svg';

  const currentType = (file.type || '').toLowerCase();
  if (!currentType || currentType === 'application/octet-stream') {
    const inferred = EXT_TO_IMAGE_MIME[ext];
    if (inferred) {
      return { blob: new Blob([file], { type: inferred }), isSvg };
    }
  }
  return { blob: file, isSvg };
}

function yieldFrame(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export interface DecodedImageSource {
  source: CanvasImageSource;
  width: number;
  height: number;
  isSvg: boolean;
  cleanup: () => void;
}

/**
 * Decodes any browser-supported image file (including AVIF with empty/octet-stream MIME and
 * SVG without explicit width/height attributes), with timeout + ImageBitmap fallback so it never hangs.
 */
export async function decodeImageFile(
  file: File | Blob,
  svgScale = 2
): Promise<{
  image: CanvasImageSource;
  width: number;
  height: number;
  isSvg: boolean;
  cleanup: () => void;
}> {
  const { blob: typedBlob, isSvg } = ensureImageTypedBlob(file);

  let loadBlob: Blob = typedBlob;
  if (isSvg) {
    // Inspect ONLY the opening <svg ...> tag (never inner <rect width="...">!) and avoid duplicate attributes
    const rawBytes = await readBlobBytes(typedBlob);
    const raw = new TextDecoder('utf-8').decode(rawBytes);
    const patched = raw.replace(/<svg\b([^>]*)>/i, (fullMatch, attrs: string) => {
      const hasW = /\bwidth\s*=\s*["']\s*[\d.]+(?:px)?\s*["']/i.test(attrs);
      const hasH = /\bheight\s*=\s*["']\s*[\d.]+(?:px)?\s*["']/i.test(attrs);
      if (hasW && hasH) return fullMatch;
      const vb = attrs.match(/viewBox\s*=\s*["']\s*[\d.-]+[\s,]+[\d.-]+[\s,]+([\d.]+)[\s,]+([\d.]+)\s*["']/i);
      const vbW = vb ? Math.max(16, Math.round(Number(vb[1]) || 512)) : 512;
      const vbH = vb ? Math.max(16, Math.round(Number(vb[2]) || 512)) : 512;
      let cleanAttrs = attrs;
      if (!hasW) cleanAttrs = cleanAttrs.replace(/\s+\bwidth\s*=\s*["'][^"']*["']/gi, '');
      if (!hasH) cleanAttrs = cleanAttrs.replace(/\s+\bheight\s*=\s*["'][^"']*["']/gi, '');
      const addW = hasW ? '' : ` width="${vbW}"`;
      const addH = hasH ? '' : ` height="${vbH}"`;
      return `<svg${cleanAttrs}${addW}${addH}>`;
    });
    loadBlob = new Blob([patched], { type: 'image/svg+xml;charset=utf-8' });
  }

  // Uniformly scale down images >8192px while strictly preserving aspect ratio (never squash long screenshots!)
  const clampUniform8192 = (w: number, h: number): { width: number; height: number } => {
    const longest = Math.max(w, h);
    if (longest <= 8192) return { width: w, height: h };
    const ratio = 8192 / longest;
    return {
      width: Math.max(1, Math.round(w * ratio)),
      height: Math.max(1, Math.round(h * ratio)),
    };
  };

  // Fast & rock-solid createImageBitmap path for raster images (handles AVIF/WebP/PNG/JPG even when
  // OS reports application/octet-stream and never stalls on <img> event loops)
  if (!isSvg && typeof createImageBitmap === 'function') {
    let timedOut = false;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    try {
      const bitmapPromise = createImageBitmap(loadBlob).then((bmp) => {
        if (timedOut) {
          bmp.close();
          throw new Error('ImageBitmap decode timeout');
        }
        return bmp;
      });
      const bitmap = await Promise.race([
        bitmapPromise,
        new Promise<never>((_, reject) => {
          timeoutId = setTimeout(() => {
            timedOut = true;
            reject(new Error('ImageBitmap decode timeout'));
          }, 12000);
        }),
      ]);
      if (bitmap.width > 0 && bitmap.height > 0) {
        const clamped = clampUniform8192(bitmap.width, bitmap.height);
        return {
          image: bitmap,
          width: clamped.width,
          height: clamped.height,
          isSvg: false,
          cleanup: () => bitmap.close(),
        };
      }
      bitmap.close();
    } catch {
      // Fall through to HTMLImageElement decoder (supports ICO, animated GIF first frame, older browsers)
    } finally {
      if (timeoutId !== undefined) clearTimeout(timeoutId);
    }
  }

  const url = URL.createObjectURL(loadBlob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      const timer = setTimeout(() => {
        el.onload = null;
        el.onerror = null;
        reject(new Error('图片解码超时，文件可能已损坏或当前浏览器暂不支持该编码'));
      }, 12000);
      el.onload = () => {
        clearTimeout(timer);
        resolve(el);
      };
      el.onerror = () => {
        clearTimeout(timer);
        reject(new Error('图片解码失败，请确认文件未损坏'));
      };
      el.src = url;
    });
    const baseW = Math.max(1, img.naturalWidth || img.width || 512);
    const baseH = Math.max(1, img.naturalHeight || img.height || 512);
    const scale = isSvg ? Math.max(1, Math.min(4, svgScale)) : 1;
    const clamped = clampUniform8192(Math.round(baseW * scale), Math.round(baseH * scale));
    return {
      image: img,
      width: clamped.width,
      height: clamped.height,
      isSvg,
      cleanup: () => {},
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

/**
 * Pure-TypeScript 24-bit Uncompressed Windows BMP binary encoder (magic bytes "BM").
 * Canvas `toBlob('image/bmp')` silently falls back to PNG in Chromium/Firefox, so we write
 * exact BITMAPFILEHEADER (14 bytes) + BITMAPINFOHEADER (40 bytes) + bottom-up BGR rows.
 */
export function encodeBmpBlob(imageData: ImageData): Blob {
  const { width, height, data } = imageData;
  const rowBytes = width * 3;
  const rowPad = (4 - (rowBytes % 4)) % 4;
  const stride = rowBytes + rowPad;
  const pixelArraySize = stride * height;
  const fileSize = 54 + pixelArraySize;

  const buf = new ArrayBuffer(fileSize);
  const view = new DataView(buf);
  const out = new Uint8Array(buf);

  // BITMAPFILEHEADER (14 bytes)
  out[0] = 0x42; // 'B'
  out[1] = 0x4d; // 'M'
  view.setUint32(2, fileSize, true);
  view.setUint32(6, 0, true);
  view.setUint32(10, 54, true); // pixel data offset

  // BITMAPINFOHEADER (40 bytes)
  view.setUint32(14, 40, true); // header size
  view.setInt32(18, width, true);
  view.setInt32(22, height, true); // positive = bottom-up rows
  view.setUint16(26, 1, true); // planes
  view.setUint16(28, 24, true); // 24-bit BGR
  view.setUint32(30, 0, true); // BI_RGB uncompressed
  view.setUint32(34, pixelArraySize, true);
  view.setInt32(38, 2835, true); // 72 DPI horizontal
  view.setInt32(42, 2835, true); // 72 DPI vertical
  view.setUint32(46, 0, true);
  view.setUint32(50, 0, true);

  // Bottom-up BGR pixel array
  let dstRowOffset = 54;
  for (let y = height - 1; y >= 0; y--) {
    const srcRow = y * width * 4;
    let dst = dstRowOffset;
    for (let x = 0; x < width; x++) {
      const si = srcRow + x * 4;
      out[dst++] = data[si + 2]; // B
      out[dst++] = data[si + 1]; // G
      out[dst++] = data[si]; // R
    }
    dstRowOffset += stride;
  }

  return new Blob([out], { type: 'image/bmp' });
}

/**
 * Pure-TypeScript GIF89a binary encoder (256-color palette + transparency + Floyd-Steinberg
 * dithering + standard variable-width LZW compression). Zero external dependencies, works offline!
 */
export function encodeGif89aBlob(imageData: ImageData): Blob {
  const buf = encodeGif89aCore(imageData.data, imageData.width, imageData.height);
  return new Blob([buf], { type: 'image/gif' });
}

/**
 * Converts any supported input image File/Blob to the requested target format locally.
 */
export async function convertImageFile(
  file: File | Blob,
  options: ImageConvertOptions
): Promise<ImageConvertResult> {
  await yieldFrame();
  const { image, width: srcW, height: srcH, cleanup } = await decodeImageFile(file, options.svgScale);
  const meta = IMAGE_FORMAT_META[options.format];

  try {
    // Calculate target dimensions
    let outW = srcW;
    let outH = srcH;
    if (options.resizeMode === 'maxSide') {
      const cap = Math.max(16, Math.min(8192, Math.round(options.maxSide || 1920)));
      if (outW > cap || outH > cap) {
        const s = cap / Math.max(outW, outH);
        outW = Math.max(1, Math.round(outW * s));
        outH = Math.max(1, Math.round(outH * s));
      }
    } else if (options.resizeMode === 'percent') {
      const pct = Math.max(10, Math.min(200, options.scalePercent || 100)) / 100;
      outW = Math.max(1, Math.round(outW * pct));
      outH = Math.max(1, Math.round(outH * pct));
    }

    // ICO export path (multi-size or single square icon)
    if (options.format === 'ico') {
      const tmpCanvas = document.createElement('canvas');
      tmpCanvas.width = outW;
      tmpCanvas.height = outH;
      try {
        const tmpCtx = tmpCanvas.getContext('2d');
        if (!tmpCtx) throw new Error('Canvas 2D context unavailable');
        tmpCtx.imageSmoothingEnabled = true;
        tmpCtx.imageSmoothingQuality = 'high';
        tmpCtx.drawImage(image, 0, 0, outW, outH);

        const sizes = options.icoSize === 'multi' ? [16, 32, 48, 64, 128, 256] : [options.icoSize];
        const blob = await buildMultiSizeIcoBlob(
          tmpCanvas,
          {
            radiusPercent: 0,
            paddingPercent: 0,
            backgroundColor: null,
          },
          sizes
        );
        const maxIcon = sizes[sizes.length - 1];
        return { blob, width: maxIcon, height: maxIcon, mime: meta.mime, ext: meta.ext };
      } finally {
        tmpCanvas.width = 0;
        tmpCanvas.height = 0;
      }
    }

    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    try {
      const ctx = canvas.getContext('2d', {
        willReadFrequently: options.format === 'bmp' || options.format === 'gif',
      });
      if (!ctx) throw new Error('Canvas 2D context unavailable');

      // Fill matte background for non-alpha formats (JPG / BMP) so transparent PNG/SVG never turns black
      if (!meta.supportsAlpha) {
        ctx.fillStyle = options.matteColor || '#FFFFFF';
        ctx.fillRect(0, 0, outW, outH);
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(image, 0, 0, outW, outH);

      if (options.format === 'bmp') {
        const imgData = ctx.getImageData(0, 0, outW, outH);
        await yieldFrame();
        return {
          blob: encodeBmpBlob(imgData),
          width: outW,
          height: outH,
          mime: meta.mime,
          ext: meta.ext,
        };
      }

      if (options.format === 'gif') {
        const imgData = ctx.getImageData(0, 0, outW, outH);
        let gifBuf: ArrayBuffer;
        try {
          gifBuf = await encodeGif89aAsync(imgData.data, outW, outH);
        } catch (err) {
          if (err instanceof Error && err.message === WORKER_UNAVAILABLE_ERR) {
            await yieldFrame();
            const retryData = ctx.getImageData(0, 0, outW, outH);
            gifBuf = encodeGif89aCore(retryData.data, outW, outH);
          } else {
            throw err;
          }
        }
        return {
          blob: new Blob([gifBuf], { type: 'image/gif' }),
          width: outW,
          height: outH,
          mime: meta.mime,
          ext: meta.ext,
        };
      }

      const quality = Math.max(0.5, Math.min(1, options.quality));
      const blob = await new Promise<Blob>((resolve, reject) => {
        const timer = setTimeout(
          () => reject(new Error(`${meta.label} 编码超时，请尝试换用 JPG / PNG / WebP`)),
          20000
        );
        canvas.toBlob(
          (b) => {
            clearTimeout(timer);
            if (!b) {
              reject(new Error(`Failed to encode ${meta.label}`));
              return;
            }
            // Guard against silent browser fallback (e.g. AVIF / WebP unsupported -> browser emits PNG)
            if (options.format === 'avif' && b.type !== 'image/avif') {
              reject(new Error('AVIF encoding is not supported in this browser runtime'));
              return;
            }
            if (options.format === 'webp' && b.type && b.type !== 'image/webp') {
              reject(new Error('WebP encoding is not supported in this browser runtime'));
              return;
            }
            resolve(b);
          },
          meta.mime,
          meta.supportsQuality ? quality : undefined
        );
      });

      return {
        blob,
        width: outW,
        height: outH,
        mime: meta.mime,
        ext: meta.ext,
      };
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  } finally {
    cleanup();
  }
}

/**
 * Patches (or inserts) the JPEG APP0 JFIF density header to exact 300×300 DPI
 * (units = 1, Xdensity = 300, Ydensity = 300) without re-encoding pixels.
 * Preserves exact file size when APP0 JFIF is already present.
 */
export async function patchJpegDpi300(blob: Blob, dpi = 300): Promise<Blob> {
  const bytes = await readBlobBytes(blob);
  if (bytes.length < 4 || bytes[0] !== 0xff || bytes[1] !== 0xd8) {
    return blob;
  }

  const clampedDpi = Math.max(1, Math.min(65535, Math.round(dpi)));
  const dpiHi = (clampedDpi >> 8) & 0xff;
  const dpiLo = clampedDpi & 0xff;

  let offset = 2;
  while (offset + 4 <= bytes.length) {
    if (bytes[offset] !== 0xff) break;
    while (offset < bytes.length && bytes[offset] === 0xff) offset++;
    if (offset >= bytes.length) break;
    const marker = bytes[offset++];
    if (marker === 0xd9 || marker === 0xda) break; // EOI or SOS
    if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
    if (offset + 2 > bytes.length) break;
    const segLen = (bytes[offset] << 8) | bytes[offset + 1];
    if (segLen < 2 || offset + segLen > bytes.length) break;

    if (marker === 0xe0 && segLen >= 16) {
      const payload = offset + 2;
      if (
        bytes[payload] === 0x4a && // 'J'
        bytes[payload + 1] === 0x46 && // 'F'
        bytes[payload + 2] === 0x49 && // 'I'
        bytes[payload + 3] === 0x46 && // 'F'
        bytes[payload + 4] === 0x00
      ) {
        const out = new Uint8Array(bytes);
        out[payload + 7] = 0x01; // units: pixels per inch (DPI)
        out[payload + 8] = dpiHi;
        out[payload + 9] = dpiLo;
        out[payload + 10] = dpiHi;
        out[payload + 11] = dpiLo;
        return new Blob([out], { type: 'image/jpeg' });
      }
    }
    offset += segLen;
  }

  // No APP0 JFIF marker found: insert a canonical 18-byte JFIF APP0 immediately after SOI (FF D8)
  const jfifApp0 = new Uint8Array([
    0xff, 0xe0,
    0x00, 0x10, // segment length = 16
    0x4a, 0x46, 0x49, 0x46, 0x00, // "JFIF\0"
    0x01, 0x01, // version 1.01
    0x01, // units = DPI
    dpiHi, dpiLo, // Xdensity
    dpiHi, dpiLo, // Ydensity
    0x00, 0x00, // Xthumbnail, Ythumbnail
  ]);
  const merged = new Uint8Array(bytes.length + jfifApp0.length);
  merged[0] = 0xff;
  merged[1] = 0xd8;
  merged.set(jfifApp0, 2);
  merged.set(bytes.subarray(2), 2 + jfifApp0.length);
  return new Blob([merged], { type: 'image/jpeg' });
}
