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
  const { width, height, data } = imageData;
  const pixelCount = width * height;

  // Build 256-color palette:
  //   0..215 : 6x6x6 web-safe RGB cube (step 51)
  // 216..254 : 39 smooth grayscale ramp entries (fills gray gradients cleanly!)
  //      255 : reserved transparent index
  const palette = new Uint8Array(256 * 3);
  let pIdx = 0;
  for (let r = 0; r < 6; r++) {
    for (let g = 0; g < 6; g++) {
      for (let b = 0; b < 6; b++) {
        palette[pIdx * 3] = r * 51;
        palette[pIdx * 3 + 1] = g * 51;
        palette[pIdx * 3 + 2] = b * 51;
        pIdx++;
      }
    }
  }
  for (let i = 0; i < 39; i++) {
    const v = Math.round(((i + 1) * 255) / 40);
    palette[(216 + i) * 3] = v;
    palette[(216 + i) * 3 + 1] = v;
    palette[(216 + i) * 3 + 2] = v;
  }
  const transparentIdx = 255;

  // Quantize with light Floyd-Steinberg error diffusion for smooth gradients
  const workR = new Float32Array(pixelCount);
  const workG = new Float32Array(pixelCount);
  const workB = new Float32Array(pixelCount);
  const alphaArr = new Uint8Array(pixelCount);
  let hasTransparency = false;

  for (let i = 0; i < pixelCount; i++) {
    const off = i * 4;
    const a = data[off + 3];
    alphaArr[i] = a;
    if (a < 128) hasTransparency = true;
    workR[i] = data[off];
    workG[i] = data[off + 1];
    workB[i] = data[off + 2];
  }

  const indices = new Uint8Array(pixelCount);

  for (let y = 0; y < height; y++) {
    const row = y * width;
    for (let x = 0; x < width; x++) {
      const i = row + x;
      if (alphaArr[i] < 128) {
        indices[i] = transparentIdx;
        continue;
      }
      const r = workR[i] < 0 ? 0 : workR[i] > 255 ? 255 : workR[i];
      const g = workG[i] < 0 ? 0 : workG[i] > 255 ? 255 : workG[i];
      const b = workB[i] < 0 ? 0 : workB[i] > 255 ? 255 : workB[i];

      // Candidate 1: nearest 6x6x6 color cube entry
      const ri = Math.round(r / 51);
      const gi = Math.round(g / 51);
      const bi = Math.round(b / 51);
      let bestIdx = ri * 36 + gi * 6 + bi;
      let pr = ri * 51;
      let pg = gi * 51;
      let pb = bi * 51;
      let bestDist = (r - pr) * (r - pr) + (g - pg) * (g - pg) + (b - pb) * (b - pb);

      // Candidate 2: nearest grayscale ramp entry (keeps neutral tones banding-free)
      const lum = r * 0.299 + g * 0.587 + b * 0.114;
      const grayStep = Math.max(0, Math.min(38, Math.round((lum * 40) / 255) - 1));
      const gv = palette[(216 + grayStep) * 3];
      const gDist = (r - gv) * (r - gv) + (g - gv) * (g - gv) + (b - gv) * (b - gv);
      if (gDist < bestDist) {
        bestIdx = 216 + grayStep;
        pr = gv;
        pg = gv;
        pb = gv;
      }

      indices[i] = bestIdx;

      // Mild error diffusion (0.75 strength prevents noisy grain on flat graphics)
      const er = (r - pr) * 0.75;
      const eg = (g - pg) * 0.75;
      const eb = (b - pb) * 0.75;
      if (x + 1 < width && alphaArr[i + 1] >= 128) {
        workR[i + 1] += er * (7 / 16);
        workG[i + 1] += eg * (7 / 16);
        workB[i + 1] += eb * (7 / 16);
      }
      if (y + 1 < height) {
        const nextRow = i + width;
        if (x > 0 && alphaArr[nextRow - 1] >= 128) {
          workR[nextRow - 1] += er * (3 / 16);
          workG[nextRow - 1] += eg * (3 / 16);
          workB[nextRow - 1] += eb * (3 / 16);
        }
        if (alphaArr[nextRow] >= 128) {
          workR[nextRow] += er * (5 / 16);
          workG[nextRow] += eg * (5 / 16);
          workB[nextRow] += eb * (5 / 16);
        }
        if (x + 1 < width && alphaArr[nextRow + 1] >= 128) {
          workR[nextRow + 1] += er * (1 / 16);
          workG[nextRow + 1] += eg * (1 / 16);
          workB[nextRow + 1] += eb * (1 / 16);
        }
      }
    }
  }

  // Variable-width LZW encoder (minCodeSize = 8, Clear = 256, EOI = 257, max = 4095)
  const outBytes: number[] = [];
  const pushU16 = (v: number) => {
    outBytes.push(v & 0xff, (v >> 8) & 0xff);
  };

  // Header: "GIF89a"
  outBytes.push(0x47, 0x49, 0x46, 0x38, 0x39, 0x61);
  // Logical Screen Descriptor
  pushU16(width);
  pushU16(height);
  outBytes.push(0xf7); // GCT flag=1, color res=7, sort=0, size=7 (256 colors)
  outBytes.push(0x00); // background color index
  outBytes.push(0x00); // pixel aspect ratio
  // Global Color Table (768 bytes)
  for (let i = 0; i < 768; i++) outBytes.push(palette[i]);

  // Graphic Control Extension (when transparent pixels exist)
  if (hasTransparency) {
    outBytes.push(0x21, 0xf9, 0x04, 0x01, 0x00, 0x00, transparentIdx, 0x00);
  }

  // Image Descriptor
  outBytes.push(0x2c);
  pushU16(0);
  pushU16(0);
  pushU16(width);
  pushU16(height);
  outBytes.push(0x00); // no local color table, non-interlaced

  // LZW Minimum Code Size = 8
  const minCodeSize = 8;
  const clearCode = 1 << minCodeSize; // 256
  const eoiCode = clearCode + 1; // 257
  outBytes.push(minCodeSize);

  const subBlock: number[] = [];
  let bitBuf = 0;
  let bitCount = 0;

  const flushSubBlock = () => {
    if (subBlock.length === 0) return;
    outBytes.push(subBlock.length);
    for (let i = 0; i < subBlock.length; i++) outBytes.push(subBlock[i]);
    subBlock.length = 0;
  };

  const emitCode = (code: number, size: number) => {
    bitBuf |= code << bitCount;
    bitCount += size;
    while (bitCount >= 8) {
      subBlock.push(bitBuf & 0xff);
      bitBuf >>= 8;
      bitCount -= 8;
      if (subBlock.length === 255) flushSubBlock();
    }
  };

  // Flat hash table for LZW dictionary (size 5003 prime — blazing fast, zero GC churn!)
  const HASH_SIZE = 5003;
  const hashKey = new Int32Array(HASH_SIZE);
  const hashVal = new Int16Array(HASH_SIZE);
  hashKey.fill(-1);

  let codeSize = minCodeSize + 1;
  let nextCode = eoiCode + 1;
  let maxCodeForSize = (1 << codeSize) - 1;

  const resetDict = () => {
    hashKey.fill(-1);
    codeSize = minCodeSize + 1;
    nextCode = eoiCode + 1;
    maxCodeForSize = (1 << codeSize) - 1;
  };

  emitCode(clearCode, codeSize);

  if (pixelCount > 0) {
    let prefix = indices[0];
    for (let i = 1; i < pixelCount; i++) {
      const k = indices[i];
      const key = (prefix << 8) | k;
      let slot = ((prefix << 4) ^ k) % HASH_SIZE;
      if (slot < 0) slot += HASH_SIZE;

      let found = -1;
      while (hashKey[slot] !== -1) {
        if (hashKey[slot] === key) {
          found = hashVal[slot];
          break;
        }
        slot = slot + 1 >= HASH_SIZE ? 0 : slot + 1;
      }

      if (found !== -1) {
        prefix = found;
      } else {
        emitCode(prefix, codeSize);
        if (nextCode < 4096) {
          hashKey[slot] = key;
          hashVal[slot] = nextCode++;
          if (nextCode - 1 > maxCodeForSize && codeSize < 12) {
            codeSize++;
            maxCodeForSize = (1 << codeSize) - 1;
          }
        } else {
          emitCode(clearCode, codeSize);
          resetDict();
        }
        prefix = k;
      }
    }
    emitCode(prefix, codeSize);
  }

  emitCode(eoiCode, codeSize);
  if (bitCount > 0) {
    subBlock.push(bitBuf & 0xff);
  }
  flushSubBlock();
  outBytes.push(0x00); // Block terminator
  outBytes.push(0x3b); // GIF trailer

  return new Blob([new Uint8Array(outBytes)], { type: 'image/gif' });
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
        await yieldFrame();
        return {
          blob: encodeGif89aBlob(imgData),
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
