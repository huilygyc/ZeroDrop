import UPNG from 'upng-js';
// @ts-expect-error pako is a direct runtime dependency of upng-js without bundled .d.ts
import pako from 'pako';
import { isCompletePng } from './pngIntegrity';

export interface PixelReport {
  signatures: string[];
  transparent: boolean;
}

export interface PixelJob {
  mode: 'inspect' | 'auto' | 'deep' | 'strong';
  flatten: boolean;
  png: boolean;
  buffer: ArrayBuffer;
  width: number;
  height: number;
  orientation: number;
}

export interface PixelCoreResult {
  report: PixelReport;
  pngBuffer?: ArrayBuffer;
}

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];

const CRC_TABLE = (() => {
  const table = new Uint32Array(256);
  for (let n = 0; n < 256; n++) {
    let c = n;
    for (let k = 0; k < 8; k++) {
      c = (c & 1) !== 0 ? 0xedb88320 ^ (c >>> 1) : c >>> 1;
    }
    table[n] = c >>> 0;
  }
  return table;
})();

function crc32(bytes: Uint8Array, start: number, length: number): number {
  let c = 0xffffffff;
  const end = start + length;
  for (let i = start; i < end; i++) {
    c = CRC_TABLE[(c ^ bytes[i]) & 0xff] ^ (c >>> 8);
  }
  return (c ^ 0xffffffff) >>> 0;
}

function writeChunk(
  out: Uint8Array,
  view: DataView,
  offset: number,
  type: string,
  payload: Uint8Array | null
): number {
  const len = payload ? payload.byteLength : 0;
  view.setUint32(offset, len, false);
  out[offset + 4] = type.charCodeAt(0);
  out[offset + 5] = type.charCodeAt(1);
  out[offset + 6] = type.charCodeAt(2);
  out[offset + 7] = type.charCodeAt(3);
  if (payload && len > 0) {
    out.set(payload, offset + 8);
  }
  const crc = crc32(out, offset + 4, 4 + len);
  view.setUint32(offset + 8 + len, crc, false);
  return offset + 12 + len;
}

/**
 * Dynamic, overflow-proof 8-bit PNG encoder (RGB or RGBA) using PNG Sub filter + pako.deflate.
 * Unlike UPNG.encode's fixed `w*h*4 + 100` buffer, output allocation is sized dynamically from
 * the actual compressed IDAT payload, preventing truncation on high-entropy RGBA images and
 * cutting peak worker memory roughly in half on large images.
 */
export function encodePngRgba(rgba: Uint8Array, width: number, height: number): ArrayBuffer {
  let hasAlpha = false;
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] !== 255) {
      hasAlpha = true;
      break;
    }
  }

  const bpp = hasAlpha ? 4 : 3;
  const stride = width * bpp + 1;
  const filtered = new Uint8Array(height * stride);

  // Single-pass PNG Sub filter (filter type = 1) directly from RGBA into RGB or RGBA scanlines
  let dst = 0;
  for (let y = 0; y < height; y++) {
    filtered[dst++] = 1;
    const rowBase = y * width * 4;
    if (width > 0) {
      filtered[dst++] = rgba[rowBase];
      filtered[dst++] = rgba[rowBase + 1];
      filtered[dst++] = rgba[rowBase + 2];
      if (hasAlpha) filtered[dst++] = rgba[rowBase + 3];
    }
    for (let x = 1; x < width; x++) {
      const src = rowBase + x * 4;
      const prev = src - 4;
      filtered[dst++] = (rgba[src] - rgba[prev]) & 0xff;
      filtered[dst++] = (rgba[src + 1] - rgba[prev + 1]) & 0xff;
      filtered[dst++] = (rgba[src + 2] - rgba[prev + 2]) & 0xff;
      if (hasAlpha) {
        filtered[dst++] = (rgba[src + 3] - rgba[prev + 3]) & 0xff;
      }
    }
  }

  const deflate = (pako as { deflate: (data: Uint8Array, opts?: { level?: number }) => Uint8Array })
    .deflate;
  const compressed = deflate(filtered, { level: 6 });

  const ihdr = new Uint8Array(13);
  const ihdrView = new DataView(ihdr.buffer);
  ihdrView.setUint32(0, width, false);
  ihdrView.setUint32(4, height, false);
  ihdr[8] = 8; // bit depth
  ihdr[9] = hasAlpha ? 6 : 2; // RGBA or RGB
  ihdr[10] = 0; // deflate compression
  ihdr[11] = 0; // standard filter method
  ihdr[12] = 0; // non-interlaced

  const srgb = new Uint8Array([1]); // Relative colorimetric

  // Signature (8) + IHDR (25) + sRGB (13) + IDAT (12 + compressed) + IEND (12)
  const totalBytes = 8 + 25 + 13 + 12 + compressed.byteLength + 12;
  const out = new Uint8Array(totalBytes);
  const outView = new DataView(out.buffer);
  out.set(PNG_SIG, 0);

  let pos = 8;
  pos = writeChunk(out, outView, pos, 'IHDR', ihdr);
  pos = writeChunk(out, outView, pos, 'sRGB', srgb);
  pos = writeChunk(out, outView, pos, 'IDAT', compressed);
  writeChunk(out, outView, pos, 'IEND', null);

  return out.buffer;
}

/**
 * Core pixel privacy scanner, stego cleaner, orientation baker, and dynamic PNG encoder.
 * Shared identically between the classic Web Worker and the main-thread fallback.
 */
export function processPixelsCore(job: PixelJob): PixelCoreResult {
  let { width, height, buffer } = job;
  if (job.png) {
    const image = UPNG.decode(buffer);
    if (image.frames.length || image.width !== width || image.height !== height) {
      throw new Error('PIXEL_FAILED');
    }
    buffer = UPNG.toRGBA8(image)[0];
  }

  const rgba = new Uint8Array(buffer);
  const count = width * height;
  if (!width || !height || rgba.length !== count * 4) {
    throw new Error('PIXEL_FAILED');
  }

  const report: PixelReport = { signatures: [], transparent: false };
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] !== 255) {
      report.transparent = true;
      break;
    }
  }

  // Detect all Stealth PNGInfo signatures before mutating pixels so vertical/horizontal
  // hits cannot mask each other on the first pass.
  const hits: Array<{ channels: 1 | 3; vertical: boolean; end: number }> = [];
  for (const channels of [1, 3] as const) {
    for (const vertical of [true, false]) {
      const index = (bit: number) => {
        const n = Math.floor(bit / channels);
        const pixel = vertical ? (n % height) * width + Math.floor(n / height) : n;
        return pixel * 4 + (channels === 1 ? 3 : bit % 3);
      };
      const read = (offset: number, size: number) => {
        let n = 0;
        for (let i = 0; i < size; i++) n = n * 2 + (rgba[index(offset + i)] & 1);
        return n;
      };
      const capacity = count * channels;
      if (capacity < 120) continue;
      let tag = '';
      for (let i = 0; i < 120; i += 8) tag += String.fromCharCode(read(i, 8));
      if (!/^stealth_(png|rgb)(info|comp)$/.test(tag)) continue;

      const label = tag + (channels === 1 ? ' · Alpha' : ' · RGB');
      if (!report.signatures.includes(label)) {
        report.signatures.push(label);
      }

      if (job.mode === 'deep' || job.mode === 'auto') {
        const bits = capacity >= 152 ? read(120, 32) : 0;
        const end = bits > 0 && bits <= capacity - 152 ? 152 + bits : capacity;
        hits.push({ channels, vertical, end });
      }
    }
  }

  if (job.mode === 'inspect') return { report };

  // Preserve original lossless / format-preserving container unless pixels actually need rewriting
  // (stealth marker removed or strong mode requested). Rotated clean images return without
  // PNG re-encoding so pixelPrivacy.ts delegates to scrubImageMetadata() (format-preserving 0.95 JPEG/WebP).
  if ((job.mode === 'auto' || job.mode === 'deep') && !report.signatures.length) {
    return { report };
  }

  for (const hit of hits) {
    const { channels, vertical, end } = hit;
    for (let bit = 0; bit < end; bit++) {
      const n = Math.floor(bit / channels);
      const pixel = vertical ? (n % height) * width + Math.floor(n / height) : n;
      const i = pixel * 4 + (channels === 1 ? 3 : bit % 3);
      rgba[i] = channels === 1 && rgba[i] >= 254 ? 255 : rgba[i] & 254;
    }
  }

  if (job.mode === 'strong') {
    for (let i = 0; i < rgba.length; i += 4) {
      const alpha = rgba[i + 3];
      if (job.flatten) {
        if (alpha === 0) {
          // Fully transparent background contributes zero foreground -> true #FFFFFF
          rgba[i] = 255;
          rgba[i + 1] = 255;
          rgba[i + 2] = 255;
        } else {
          // Clear source RGB & alpha LSBs BEFORE compositing onto true #FFFFFF
          const a = alpha >= 254 ? 255 : alpha & 254;
          for (let k = i; k < i + 3; k++) {
            const fg = rgba[k] & 254;
            rgba[k] = a === 255 ? fg : Math.round(255 - ((255 - fg) * a) / 255);
          }
        }
        rgba[i + 3] = 255;
      } else if (alpha === 0) {
        // Zero hidden RGB payload inside invisible transparent pixels
        rgba[i] = 0;
        rgba[i + 1] = 0;
        rgba[i + 2] = 0;
        rgba[i + 3] = 0;
      } else {
        rgba[i] &= 254;
        rgba[i + 1] &= 254;
        rgba[i + 2] &= 254;
        rgba[i + 3] = alpha >= 254 ? 255 : alpha & 254;
      }
    }
  }

  // Apply EXIF orientation only after scanning & cleaning the original channel order.
  const o = job.orientation;
  let finalRgba = rgba;
  if (o > 1 && o <= 8) {
    const dest = new Uint32Array(count);
    const src = new Uint32Array(buffer);
    const flipX = o === 2 || o === 3 || o === 7 || o === 8;
    const flipY = o === 3 || o === 4 || o === 6 || o === 7;
    const swapAxes = o >= 5;
    for (let i = 0; i < count; i++) {
      const x = i % width;
      const y = Math.floor(i / width);
      const u = flipX ? width - 1 - x : x;
      const v = flipY ? height - 1 - y : y;
      dest[swapAxes ? u * height + v : v * width + u] = src[i];
    }
    finalRgba = new Uint8Array(dest.buffer);
    if (swapAxes) {
      [width, height] = [height, width];
    }
  }

  const encoded = encodePngRgba(finalRgba, width, height);
  if (!isCompletePng(encoded, width, height)) {
    throw new Error('PIXEL_FAILED');
  }
  return { report, pngBuffer: encoded };
}
