/// <reference lib="webworker" />
/**
 * Unified Classic-IIFE Off-Thread Compute Worker & Pure-TS Pixel/Codec Core.
 *
 * Houses zero-DOM pixel and codec kernels shared between the off-thread Web Worker
 * and seamless main-thread fallback:
 *  - UPNG palette quantization (`encodeUpngCore`)
 *  - GIF89a 256-color Floyd-Steinberg + LZW encoder (`encodeGif89aCore`)
 *  - DocScanner perspective homography Catmull-Rom warp (`warpPerspectivePixelsCore`)
 *  - DocScanner 4-stage adaptive scan enhancement filters (`applyScanFilterPixelsCore`)
 */

import UPNG from 'upng-js';
import {
  detectJumpingWatermarkSegments,
  estimateVideoWatermarkMatte,
  trackDriftingWatermarkKeyframes,
  type AutoJumpSegment,
  type RoiPadding,
  type TrackedKeyframe,
  type VideoMatteEstimateOptions,
  type VideoWatermarkMatteResult,
} from './videoWatermarkCore';

export type ComputeScanFilterId = 'magic' | 'bw' | 'photocopy' | 'gray' | 'lighten' | 'original';

export interface FlatScanCache {
  w: number;
  h: number;
  rawData: Uint8ClampedArray;
  bgR: Float32Array;
  bgG: Float32Array;
  bgB: Float32Array;
  gw: number;
  gh: number;
  stage1Data?: Uint8ClampedArray;
  rawNormLum?: Uint8Array;
  blurOptic?: Float32Array;
  softness?: { values: Float32Array; cols: number; rows: number };
  smoothFine?: Float32Array;
  fw?: number;
  fh?: number;
}

export type ComputeWorkerRequest =
  | {
      id: number;
      type: 'upngEncode';
      rgbaBuffer: ArrayBuffer;
      width: number;
      height: number;
      cnum: number;
    }
  | {
      id: number;
      type: 'gifEncode';
      rgbaBuffer: ArrayBuffer;
      width: number;
      height: number;
    }
  | {
      id: number;
      type: 'warpPerspective';
      rgbaBuffer: ArrayBuffer;
      sw: number;
      sh: number;
      dstW: number;
      dstH: number;
      homography: number[];
    }
  | {
      id: number;
      type: 'scanFilter';
      rgbaBuffer: ArrayBuffer;
      width: number;
      height: number;
      filter: ComputeScanFilterId;
      strength: number;
      cacheKey?: number;
    }
  | {
      id: number;
      type: 'videoWmMatte';
      sampleBuffers: ArrayBuffer[];
      padding: RoiPadding;
      options: VideoMatteEstimateOptions;
    }
  | {
      id: number;
      type: 'videoWmAutoJump';
      frameTimes: number[];
      frameBuffers: ArrayBuffer[];
      thumbW: number;
      thumbH: number;
      videoW: number;
      videoH: number;
      anchorBox: { x: number; y: number; w: number; h: number; anchorTime: number };
      duration: number;
    }
  | {
      id: number;
      type: 'videoWmTrackDrift';
      frameTimes: number[];
      frameBuffers: ArrayBuffer[];
      thumbW: number;
      thumbH: number;
      videoW: number;
      videoH: number;
      anchorBox: { x: number; y: number; w: number; h: number; anchorTime: number };
    };

export interface ComputeWorkerResponse {
  id: number;
  ok: boolean;
  buffer?: ArrayBuffer;
  result?: VideoWatermarkMatteResult | AutoJumpSegment[] | TrackedKeyframe[];
  error?: string;
}

// ============================================================================
// 1. UPNG Quantization Core
// ============================================================================

export function encodeUpngCore(
  rgbaBuffer: ArrayBuffer,
  width: number,
  height: number,
  cnum: number
): ArrayBuffer {
  return UPNG.encode([rgbaBuffer], width, height, cnum);
}

// ============================================================================
// 2. GIF89a 256-Color Quantized + Floyd-Steinberg + LZW Binary Encoder Core
// ============================================================================

export function encodeGif89aCore(
  data: Uint8ClampedArray,
  width: number,
  height: number
): ArrayBuffer {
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

  return new Uint8Array(outBytes).buffer;
}

// ============================================================================
// 3. DocScanner Perspective Warp Pixel Core (Catmull-Rom Bicubic)
// ============================================================================

export function warpPerspectivePixelsCore(
  srcData: Uint8ClampedArray,
  sw: number,
  sh: number,
  dstW: number,
  dstH: number,
  H: readonly number[]
): Uint8ClampedArray {
  const dstData = new Uint8ClampedArray(dstW * dstH * 4);
  const h0 = H[0],
    h1 = H[1],
    h2 = H[2];
  const h3 = H[3],
    h4 = H[4],
    h5 = H[5];
  const h6 = H[6],
    h7 = H[7],
    h8 = H[8];

  const swMax = sw - 1;
  const shMax = sh - 1;
  const sw4 = sw * 4;

  for (let y = 0; y < dstH; y++) {
    const rowBase = y * dstW * 4;
    const uyBase = h1 * (y + 0.5) + h0 * 0.5 + h2;
    const vyBase = h4 * (y + 0.5) + h3 * 0.5 + h5;
    const wyBase = h7 * (y + 0.5) + h6 * 0.5 + h8;

    for (let x = 0; x < dstW; x++) {
      const invDenom = 1 / (h6 * x + wyBase);
      const sx = (h0 * x + uyBase) * invDenom - 0.5;
      const sy = (h3 * x + vyBase) * invDenom - 0.5;
      const idx = rowBase + x * 4;

      if (sx < 1 || sy < 1 || sx >= sw - 2 || sy >= sh - 2) {
        if (sx < 0 || sy < 0 || sx >= swMax || sy >= shMax) {
          const cx = sx < 0 ? 0 : sx > swMax ? swMax : (sx + 0.5) | 0;
          const cy = sy < 0 ? 0 : sy > shMax ? shMax : (sy + 0.5) | 0;
          const sIdx = cy * sw4 + cx * 4;
          dstData[idx] = srcData[sIdx];
          dstData[idx + 1] = srcData[sIdx + 1];
          dstData[idx + 2] = srcData[sIdx + 2];
          dstData[idx + 3] = 255;
        } else {
          const x0 = sx | 0;
          const y0 = sy | 0;
          const fx = sx - x0;
          const fy = sy - y0;
          const fx1 = 1 - fx;
          const fy1 = 1 - fy;
          const w00 = fx1 * fy1;
          const w10 = fx * fy1;
          const w01 = fx1 * fy;
          const w11 = fx * fy;
          const i00 = y0 * sw4 + x0 * 4;
          const i10 = i00 + 4;
          const i01 = i00 + sw4;
          const i11 = i01 + 4;
          dstData[idx] = srcData[i00] * w00 + srcData[i10] * w10 + srcData[i01] * w01 + srcData[i11] * w11;
          dstData[idx + 1] =
            srcData[i00 + 1] * w00 + srcData[i10 + 1] * w10 + srcData[i01 + 1] * w01 + srcData[i11 + 1] * w11;
          dstData[idx + 2] =
            srcData[i00 + 2] * w00 + srcData[i10 + 2] * w10 + srcData[i01 + 2] * w01 + srcData[i11 + 2] * w11;
          dstData[idx + 3] = 255;
        }
        continue;
      }

      // Zero-allocation 4x4 Catmull-Rom bicubic interpolation (a = -0.5)
      const x0 = sx | 0;
      const y0 = sy | 0;
      const tx = sx - x0;
      const tx2 = tx * tx;
      const tx3 = tx2 * tx;
      const wx0 = -0.5 * tx3 + tx2 - 0.5 * tx;
      const wx1 = 1.5 * tx3 - 2.5 * tx2 + 1.0;
      const wx2 = -1.5 * tx3 + 2.0 * tx2 + 0.5 * tx;
      const wx3 = 0.5 * tx3 - 0.5 * tx2;

      const ty = sy - y0;
      const ty2 = ty * ty;
      const ty3 = ty2 * ty;
      const wy0 = -0.5 * ty3 + ty2 - 0.5 * ty;
      const wy1 = 1.5 * ty3 - 2.5 * ty2 + 1.0;
      const wy2 = -1.5 * ty3 + 2.0 * ty2 + 0.5 * ty;
      const wy3 = 0.5 * ty3 - 0.5 * ty2;

      const r0 = (y0 - 1) * sw4 + (x0 - 1) * 4;
      const r1 = r0 + sw4;
      const r2 = r1 + sw4;
      const r3 = r2 + sw4;

      dstData[idx] =
        wy0 * (wx0 * srcData[r0] + wx1 * srcData[r0 + 4] + wx2 * srcData[r0 + 8] + wx3 * srcData[r0 + 12]) +
        wy1 * (wx0 * srcData[r1] + wx1 * srcData[r1 + 4] + wx2 * srcData[r1 + 8] + wx3 * srcData[r1 + 12]) +
        wy2 * (wx0 * srcData[r2] + wx1 * srcData[r2 + 4] + wx2 * srcData[r2 + 8] + wx3 * srcData[r2 + 12]) +
        wy3 * (wx0 * srcData[r3] + wx1 * srcData[r3 + 4] + wx2 * srcData[r3 + 8] + wx3 * srcData[r3 + 12]);
      dstData[idx + 1] =
        wy0 * (wx0 * srcData[r0 + 1] + wx1 * srcData[r0 + 5] + wx2 * srcData[r0 + 9] + wx3 * srcData[r0 + 13]) +
        wy1 * (wx0 * srcData[r1 + 1] + wx1 * srcData[r1 + 5] + wx2 * srcData[r1 + 9] + wx3 * srcData[r1 + 13]) +
        wy2 * (wx0 * srcData[r2 + 1] + wx1 * srcData[r2 + 5] + wx2 * srcData[r2 + 9] + wx3 * srcData[r2 + 13]) +
        wy3 * (wx0 * srcData[r3 + 1] + wx1 * srcData[r3 + 5] + wx2 * srcData[r3 + 9] + wx3 * srcData[r3 + 13]);
      dstData[idx + 2] =
        wy0 * (wx0 * srcData[r0 + 2] + wx1 * srcData[r0 + 6] + wx2 * srcData[r0 + 10] + wx3 * srcData[r0 + 14]) +
        wy1 * (wx0 * srcData[r1 + 2] + wx1 * srcData[r1 + 6] + wx2 * srcData[r1 + 10] + wx3 * srcData[r1 + 14]) +
        wy2 * (wx0 * srcData[r2 + 2] + wx1 * srcData[r2 + 6] + wx2 * srcData[r2 + 10] + wx3 * srcData[r2 + 14]) +
        wy3 * (wx0 * srcData[r3 + 2] + wx1 * srcData[r3 + 6] + wx2 * srcData[r3 + 10] + wx3 * srcData[r3 + 14]);
      dstData[idx + 3] = 255;
    }
  }

  return dstData;
}

// ============================================================================
// 4. DocScanner Adaptive Scan Filter Pixel Core (Shared Pure-TS Primitives)
// ============================================================================

/** Separable 1D grayscale morphological dilation or erosion */
export function morph1D(src: Float32Array, w: number, h: number, r: number, isMax: boolean): Float32Array {
  const tmp = new Float32Array(w * h);
  const dst = new Float32Array(w * h);

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let best = src[row + x];
      const xa = Math.max(0, x - r);
      const xb = Math.min(w - 1, x + r);
      for (let k = xa; k <= xb; k++) {
        const v = src[row + k];
        if (isMax ? v > best : v < best) best = v;
      }
      tmp[row + x] = best;
    }
  }

  for (let y = 0; y < h; y++) {
    const ya = Math.max(0, y - r);
    const yb = Math.min(h - 1, y + r);
    for (let x = 0; x < w; x++) {
      let best = tmp[y * w + x];
      for (let k = ya; k <= yb; k++) {
        const v = tmp[k * w + x];
        if (isMax ? v > best : v < best) best = v;
      }
      dst[y * w + x] = best;
    }
  }
  return dst;
}

/** Morphological closing (dilate -> erode) erases dark printed text/lines inside bright paper */
export function morphCloseChannel(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const dilated = morph1D(src, w, h, r, true);
  return morph1D(dilated, w, h, r, false);
}

/** Light 3x3 Gaussian smoothing */
export function gaussian3x3(src: Float32Array, w: number, h: number): Float32Array {
  const out = src.slice();
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      out[row + x] =
        (src[row - w + x - 1] +
          2 * src[row - w + x] +
          src[row - w + x + 1] +
          2 * src[row + x - 1] +
          4 * src[row + x] +
          2 * src[row + x + 1] +
          src[row + w + x - 1] +
          2 * src[row + w + x] +
          src[row + w + x + 1]) *
        0.0625;
    }
  }
  return out;
}

interface AxisLookup {
  i0: Int32Array;
  i1: Int32Array;
  frac: Float32Array;
}

function buildAxisLookup(len: number, gridLen: number, cellCenter = true): AxisLookup {
  const i0 = new Int32Array(len);
  const i1 = new Int32Array(len);
  const frac = new Float32Array(len);
  const gMax = gridLen - 1;
  if (cellCenter) {
    const scale = gridLen / Math.max(1, len);
    for (let x = 0; x < len; x++) {
      let fx = (x + 0.5) * scale - 0.5;
      if (fx < 0) fx = 0;
      else if (fx > gMax) fx = gMax;
      const x0 = fx | 0;
      i0[x] = x0;
      i1[x] = x0 < gMax ? x0 + 1 : gMax;
      frac[x] = fx - x0;
    }
  } else {
    const inv = 1 / Math.max(1, len - 1);
    for (let x = 0; x < len; x++) {
      let fx = x * inv * gridLen - 0.5;
      if (fx < 0) fx = 0;
      else if (fx > gMax) fx = gMax;
      const x0 = fx | 0;
      i0[x] = x0;
      i1[x] = x0 < gMax ? x0 + 1 : gMax;
      frac[x] = fx - x0;
    }
  }
  return { i0, i1, frac };
}

function boxBlurFloat(src: Float32Array | Uint8Array, w: number, h: number, r: number): Float32Array {
  const tmp = new Float32Array(w * h);
  const dst = new Float32Array(w * h);
  const invWin = 1 / (2 * r + 1);
  const wMax = w - 1;
  const hMax = h - 1;
  const xMidEnd = w - r - 1;

  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = src[row] * (r + 1);
    for (let k = 1; k <= r; k++) sum += src[row + (k < wMax ? k : wMax)];
    if (w > 2 * r + 2) {
      let x = 0;
      for (; x <= r; x++) {
        tmp[row + x] = sum * invWin;
        sum += src[row + x + r + 1] - src[row];
      }
      for (; x < xMidEnd; x++) {
        tmp[row + x] = sum * invWin;
        sum += src[row + x + r + 1] - src[row + x - r];
      }
      const lastVal = src[row + wMax];
      for (; x < w; x++) {
        tmp[row + x] = sum * invWin;
        const sx = x - r;
        sum += lastVal - src[row + (sx > 0 ? sx : 0)];
      }
    } else {
      for (let x = 0; x < w; x++) {
        tmp[row + x] = sum * invWin;
        const ax = x + r + 1;
        const sx = x - r;
        sum += src[row + (ax < wMax ? ax : wMax)] - src[row + (sx > 0 ? sx : 0)];
      }
    }
  }

  // Row-major running column sums: linear sequential memory access (avoids L1/L2 cache thrashing)
  const colSums = new Float32Array(w);
  const rPlus1 = r + 1;
  for (let x = 0; x < w; x++) colSums[x] = tmp[x] * rPlus1;
  for (let k = 1; k <= r; k++) {
    const kRow = (k < hMax ? k : hMax) * w;
    for (let x = 0; x < w; x++) colSums[x] += tmp[kRow + x];
  }
  for (let y = 0; y < h; y++) {
    const outRow = y * w;
    const ay = y + r + 1;
    const sy = y - r;
    const addRow = (ay < hMax ? ay : hMax) * w;
    const subRow = (sy > 0 ? sy : 0) * w;
    for (let x = 0; x < w; x++) {
      const sVal = colSums[x];
      dst[outRow + x] = sVal * invWin;
      colSums[x] = sVal + tmp[addRow + x] - tmp[subRow + x];
    }
  }

  return dst;
}

function estimateRgbPaperBackground(
  data: Uint8ClampedArray,
  w: number,
  h: number
): { bgR: Float32Array; bgG: Float32Array; bgB: Float32Array; gw: number; gh: number } {
  const cellSize = Math.max(6, Math.max(w, h) / 80);
  const gw = Math.max(1, Math.ceil(w / cellSize));
  const gh = Math.max(1, Math.ceil(h / cellSize));
  const channels = [new Float32Array(gw * gh), new Float32Array(gw * gh), new Float32Array(gw * gh)];
  const hist = new Uint32Array(64);
  const sums = new Float64Array(64 * 3);
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      hist.fill(0);
      sums.fill(0);
      let samples = 0;
      const x0 = Math.floor((gx * w) / gw);
      const x1 = Math.floor(((gx + 1) * w) / gw);
      const y0 = Math.floor((gy * h) / gh);
      const y1 = Math.floor(((gy + 1) * h) / gh);
      for (let y = y0; y < y1; y += 2) {
        for (let x = x0; x < x1; x += 2) {
          const i = (y * w + x) * 4;
          const bin = (77 * data[i] + 150 * data[i + 1] + 29 * data[i + 2]) >>> 10;
          hist[bin]++;
          for (let c = 0; c < 3; c++) sums[bin * 3 + c] += data[i + c];
          samples++;
        }
      }
      let seen = 0;
      let weight = 0;
      const cell = gy * gw + gx;
      for (let bin = 0; bin < 64; bin++) {
        const next = seen + hist[bin];
        const take = Math.min(next, samples * 0.9) - Math.max(seen, samples * 0.68);
        if (take > 0) {
          for (let c = 0; c < 3; c++) channels[c][cell] += (sums[bin * 3 + c] * take) / hist[bin];
          weight += take;
        }
        seen = next;
      }
      for (const channel of channels) channel[cell] = Math.max(32, channel[cell] / weight);
    }
  }
  const radius = Math.max(3, Math.round(Math.max(gw, gh) * 0.055));
  const process = (c: Float32Array) => boxBlurFloat(morphCloseChannel(c, gw, gh, radius), gw, gh, 1);
  return { bgR: process(channels[0]), bgG: process(channels[1]), bgB: process(channels[2]), gw, gh };
}

function computeLumPercentiles(lum: Float32Array): { p2: number; p10: number; p75: number } {
  const hist = new Uint32Array(256);
  const step = Math.max(1, Math.floor(lum.length / 45000));
  let total = 0;
  for (let i = 0; i < lum.length; i += step) {
    const bin = Math.max(0, Math.min(255, lum[i] | 0));
    hist[bin]++;
    total++;
  }
  const findP = (frac: number) => {
    const target = total * frac;
    let acc = 0;
    for (let b = 0; b < 256; b++) {
      acc += hist[b];
      if (acc >= target) return b;
    }
    return 255;
  };
  return { p2: findP(0.02), p10: findP(0.1), p75: findP(0.75) };
}

function clamp255(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

function estimateInk(luma: Uint8Array): number {
  const hist = new Uint32Array(192);
  const step = Math.max(1, Math.floor(luma.length / 120000));
  let count = 0;
  for (let i = 0; i < luma.length; i += step) {
    if (luma[i] < hist.length) {
      hist[luma[i]]++;
      count++;
    }
  }
  if (count < 12) return 28;
  let sum = 0;
  for (let i = 0; i < hist.length; i++) {
    sum += hist[i];
    if (sum >= count * 0.18) return Math.max(12, Math.min(120, i));
  }
  return 28;
}

function scanSoftness(luma: Uint8Array, w: number, h: number) {
  const block = Math.max(56, Math.ceil(Math.max(w, h) / 24));
  const cols = Math.ceil(w / block);
  const rows = Math.ceil(h / block);
  const values = new Float32Array(cols * rows);
  for (let by = 0; by < rows; by++) {
    for (let bx = 0; bx < cols; bx++) {
      const endX = Math.min(w - 1, Math.floor(((bx + 1) * w) / cols));
      const endY = Math.min(h - 1, Math.floor(((by + 1) * h) / rows));
      const startX = Math.max(1, Math.floor((bx * w) / cols));
      const startY = Math.max(1, Math.floor((by * h) / rows));
      let edges = 0;
      let gradientSum = 0;
      let curvatureSum = 0;
      let darkest = 255;
      let lightest = 0;
      for (let y = startY; y < endY; y += 2) {
        for (let x = startX; x < endX; x += 2) {
          const p = y * w + x;
          const left = luma[p - 1];
          const right = luma[p + 1];
          const top = luma[p - w];
          const bottom = luma[p + w];
          const gradient = 0.5 * Math.max(Math.abs(left - right), Math.abs(top - bottom));
          if (gradient < 11) continue;
          gradientSum += gradient;
          curvatureSum += Math.abs(left + right + top + bottom - 4 * luma[p]);
          darkest = Math.min(darkest, luma[p]);
          lightest = Math.max(lightest, luma[p]);
          edges++;
        }
      }
      if (edges >= 12 && lightest - darkest >= 55) {
        values[by * cols + bx] = Math.max(0, Math.min(1, (1.55 - curvatureSum / gradientSum) / 0.75));
      }
    }
  }
  return { values, cols, rows };
}

function ensureStage1Cache(cache: FlatScanCache): void {
  if (cache.stage1Data && cache.rawNormLum && cache.blurOptic && cache.softness) return;
  const { w, h, bgR, bgG, bgB, gw, gh } = cache;
  const count = w * h;
  const d = new Uint8ClampedArray(cache.rawData);

  // Clean any thin outer desk/shadow fringe (<= 1.8% border) leaked by curved or folded paper edges
  const borderBand = Math.min(28, Math.max(3, Math.round(Math.min(w, h) * 0.018)));
  if (Math.min(w, h) >= 120) {
    const isWarmDeskOrEdgeShadow = (idx: number, refLum: number, refWarm: number) => {
      const r = d[idx];
      const g = d[idx + 1];
      const b = d[idx + 2];
      const mx = r > g ? (r > b ? r : b) : g > b ? g : b;
      const mn = r < g ? (r < b ? r : b) : g < b ? g : b;
      const sat = mx > 12 ? (mx - mn) / mx : 0;
      const sumRgb = r + g + b;
      const warm = (r - b) / (sumRgb > 18 ? sumRgb : 18);
      const lum = r * 0.299 + g * 0.587 + b * 0.114;
      if (sat > 0.105 && warm - refWarm > 0.022) return true;
      if (lum < refLum * 0.88 && (lum > refLum * 0.54 || sat >= 0.1)) return true;
      return false;
    };

    const topDepth = new Int16Array(w);
    const botDepth = new Int16Array(w);
    for (let x = 0; x < w; x++) {
      const refT = (Math.min(h - 1, borderBand + 4) * w + x) * 4;
      const rTl = d[refT] * 0.299 + d[refT + 1] * 0.587 + d[refT + 2] * 0.114;
      const rTw = (d[refT] - d[refT + 2]) / Math.max(18, d[refT] + d[refT + 1] + d[refT + 2]);
      let kt = 0;
      while (kt < borderBand && isWarmDeskOrEdgeShadow((kt * w + x) * 4, rTl, rTw)) kt++;
      topDepth[x] = kt;

      const refB = (Math.max(0, h - 1 - borderBand - 4) * w + x) * 4;
      const rBl = d[refB] * 0.299 + d[refB + 1] * 0.587 + d[refB + 2] * 0.114;
      const rBw = (d[refB] - d[refB + 2]) / Math.max(18, d[refB] + d[refB + 1] + d[refB + 2]);
      let kb = 0;
      while (kb < borderBand && isWarmDeskOrEdgeShadow(((h - 1 - kb) * w + x) * 4, rBl, rBw)) kb++;
      botDepth[x] = kb;
    }
    for (let x = 0; x < w; x++) {
      const xL = x > 6 ? x - 6 : 0;
      const xR = x + 6 < w ? x + 6 : w - 1;
      if (topDepth[x] > 0 && (topDepth[xL] > 0 || topDepth[xR] > 0)) {
        const srcIdx = (Math.min(h - 1, topDepth[x] + 2) * w + x) * 4;
        const sr = d[srcIdx], sg = d[srcIdx + 1], sb = d[srcIdx + 2];
        for (let y = 0; y < topDepth[x]; y++) {
          const dstIdx = (y * w + x) * 4;
          d[dstIdx] = sr;
          d[dstIdx + 1] = sg;
          d[dstIdx + 2] = sb;
        }
      }
      if (botDepth[x] > 0 && (botDepth[xL] > 0 || botDepth[xR] > 0)) {
        const srcIdx = (Math.max(0, h - 1 - botDepth[x] - 2) * w + x) * 4;
        const sr = d[srcIdx], sg = d[srcIdx + 1], sb = d[srcIdx + 2];
        for (let y = 0; y < botDepth[x]; y++) {
          const dstIdx = ((h - 1 - y) * w + x) * 4;
          d[dstIdx] = sr;
          d[dstIdx + 1] = sg;
          d[dstIdx + 2] = sb;
        }
      }
    }

    const leftDepth = new Int16Array(h);
    const rightDepth = new Int16Array(h);
    for (let y = 0; y < h; y++) {
      const refL = (y * w + Math.min(w - 1, borderBand + 4)) * 4;
      const rLl = d[refL] * 0.299 + d[refL + 1] * 0.587 + d[refL + 2] * 0.114;
      const rLw = (d[refL] - d[refL + 2]) / Math.max(18, d[refL] + d[refL + 1] + d[refL + 2]);
      let kl = 0;
      while (kl < borderBand && isWarmDeskOrEdgeShadow((y * w + kl) * 4, rLl, rLw)) kl++;
      leftDepth[y] = kl;

      const refR = (y * w + Math.max(0, w - 1 - borderBand - 4)) * 4;
      const rRl = d[refR] * 0.299 + d[refR + 1] * 0.587 + d[refR + 2] * 0.114;
      const rRw = (d[refR] - d[refR + 2]) / Math.max(18, d[refR] + d[refR + 1] + d[refR + 2]);
      let kr = 0;
      while (kr < borderBand && isWarmDeskOrEdgeShadow((y * w + (w - 1 - kr)) * 4, rRl, rRw)) kr++;
      rightDepth[y] = kr;
    }
    for (let y = 0; y < h; y++) {
      const yU = y > 6 ? y - 6 : 0;
      const yD = y + 6 < h ? y + 6 : h - 1;
      if (leftDepth[y] > 0 && (leftDepth[yU] > 0 || leftDepth[yD] > 0)) {
        const srcIdx = (y * w + Math.min(w - 1, leftDepth[y] + 2)) * 4;
        const sr = d[srcIdx], sg = d[srcIdx + 1], sb = d[srcIdx + 2];
        for (let x = 0; x < leftDepth[y]; x++) {
          const dstIdx = (y * w + x) * 4;
          d[dstIdx] = sr;
          d[dstIdx + 1] = sg;
          d[dstIdx + 2] = sb;
        }
      }
      if (rightDepth[y] > 0 && (rightDepth[yU] > 0 || rightDepth[yD] > 0)) {
        const srcIdx = (y * w + Math.max(0, w - 1 - rightDepth[y] - 2)) * 4;
        const sr = d[srcIdx], sg = d[srcIdx + 1], sb = d[srcIdx + 2];
        for (let x = 0; x < rightDepth[y]; x++) {
          const dstIdx = (y * w + (w - 1 - x)) * 4;
          d[dstIdx] = sr;
          d[dstIdx + 1] = sg;
          d[dstIdx + 2] = sb;
        }
      }
    }
  }

  // Stage 1: Coarse per-channel RGB illumination white-balance using precomputed bilinear lookups
  const bgX = buildAxisLookup(w, gw, true);
  const bgY = buildAxisLookup(h, gh, true);
  const bx0 = bgX.i0, bx1 = bgX.i1, bxf = bgX.frac;
  const by0 = bgY.i0, by1 = bgY.i1, byf = bgY.frac;
  const rawNormLum = new Uint8Array(count);

  for (let y = 0; y < h; y++) {
    const ry0 = by0[y] * gw;
    const ry1 = by1[y] * gw;
    const dy = byf[y];
    const dy1 = 1 - dy;
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const p = row + x;
      const i = p * 4;
      const x0 = bx0[x];
      const x1 = bx1[x];
      const dx = bxf[x];
      const dx1 = 1 - dx;
      const k00 = ry0 + x0, k01 = ry0 + x1, k10 = ry1 + x0, k11 = ry1 + x1;
      const w00 = dx1 * dy1, w01 = dx * dy1, w10 = dx1 * dy, w11 = dx * dy;
      const rBg = bgR[k00] * w00 + bgR[k01] * w01 + bgR[k10] * w10 + bgR[k11] * w11;
      const gBg = bgG[k00] * w00 + bgG[k01] * w01 + bgG[k10] * w10 + bgG[k11] * w11;
      const bBg = bgB[k00] * w00 + bgB[k01] * w01 + bgB[k10] * w10 + bgB[k11] * w11;
      const nr = (255 * d[i]) / rBg;
      const ng = (255 * d[i + 1]) / gBg;
      const nb = (255 * d[i + 2]) / bBg;
      d[i] = nr;
      d[i + 1] = ng;
      d[i + 2] = nb;
      rawNormLum[p] = (77 * d[i] + 150 * d[i + 1] + 29 * d[i + 2] + 128) >>> 8;
    }
  }

  const rOptic = Math.max(2, Math.min(4, Math.round(Math.max(w, h) / 680)));
  const blurOptic = boxBlurFloat(boxBlurFloat(rawNormLum, w, h, rOptic), w, h, rOptic);
  const softness = scanSoftness(rawNormLum, w, h);

  // Build ink-protected fine crease envelope ONCE per warped page using sparse missing-cell frontier diffusion
  const fineStep = Math.max(4, Math.round(Math.max(w, h) / 340));
  const fw = Math.max(4, Math.ceil(w / fineStep));
  const fh = Math.max(4, Math.ceil(h / fineStep));
  const fn = fw * fh;
  const cellMax = new Float32Array(fn);
  const cellMin = new Float32Array(fn);
  const wMax = w - 1;
  const hMax = h - 1;

  for (let fy = 0; fy < fh; fy++) {
    const y0 = fy * fineStep;
    const y1 = Math.min(h, y0 + fineStep);
    const cRow = fy * fw;
    for (let fx = 0; fx < fw; fx++) {
      const x0 = fx * fineStep;
      const x1 = Math.min(w, x0 + fineStep);
      let mx = 0;
      let mn = 255;
      for (let y = y0; y < y1; y++) {
        const row = y * w;
        const above = (y > 0 ? y - 1 : 0) * w;
        const below = (y < hMax ? y + 1 : hMax) * w;
        for (let x = x0; x < x1; x++) {
          const p = row + x;
          const v = rawNormLum[p];
          const near =
            (rawNormLum[row + (x > 0 ? x - 1 : 0)] +
              rawNormLum[row + (x < wMax ? x + 1 : wMax)] +
              rawNormLum[above + x] +
              rawNormLum[below + x]) *
            0.25;
          const fine = v - near;
          const wide = v - blurOptic[p];
          const shift =
            fine > -3.2 && fine < 3.2 && wide > -4.2 && wide < 4.2
              ? -fine * 0.45
              : Math.max(-42, Math.min(28, fine * 0.65 + wide * 0.65));
          const lv = v + shift;
          if (lv > mx) mx = lv;
          if (lv < mn) mn = lv;
        }
      }
      cellMax[cRow + fx] = mx > 255 ? 255 : mx;
      cellMin[cRow + fx] = mn < 0 ? 0 : mn;
    }
  }

  const localCeil = morph1D(cellMax, fw, fh, 1, true);
  const localFloor = morph1D(cellMin, fw, fh, 1, false);
  const finePaper = new Float32Array(fn);
  const hasPaper = new Uint8Array(fn);
  let missingIdx = new Int32Array(fn);
  let missingCount = 0;

  for (let fy = 0; fy < fh; fy++) {
    const y0 = fy * fineStep;
    const y1 = Math.min(h, y0 + fineStep);
    const cRow = fy * fw;
    for (let fx = 0; fx < fw; fx++) {
      const cIdx = cRow + fx;
      if (localFloor[cIdx] < 136) {
        missingIdx[missingCount++] = cIdx;
        continue;
      }
      const ceil = localCeil[cIdx];
      const minAccept = ceil - 32 > 146 ? ceil - 32 : 146;
      const x0 = fx * fineStep;
      const x1 = Math.min(w, x0 + fineStep);
      let sum = 0;
      let sumSq = 0;
      let cnt = 0;
      for (let y = y0; y < y1; y++) {
        const row = y * w;
        for (let x = x0; x < x1; x++) {
          const p = row + x;
          const lv = rawNormLum[p];
          if (lv < minAccept) continue;
          const i = p * 4;
          const r = d[i], g = d[i + 1], b = d[i + 2];
          const mx = r > g ? (r > b ? r : b) : g > b ? g : b;
          const mn = r < g ? (r < b ? r : b) : g < b ? g : b;
          if (mx - mn <= 32) {
            sum += lv;
            sumSq += lv * lv;
            cnt++;
          }
        }
      }
      if (cnt >= 3) {
        const mean = sum / cnt;
        const variance = sumSq / cnt - mean * mean;
        if (variance <= 210.25) {
          finePaper[cIdx] = mean > 150 ? mean : 150;
          hasPaper[cIdx] = 1;
          continue;
        }
      }
      missingIdx[missingCount++] = cIdx;
    }
  }

  let nextMissing = new Int32Array(missingCount);
  const filledIdx = new Int32Array(missingCount);
  const filledVal = new Float32Array(missingCount);
  for (let pass = 0; pass < 12 && missingCount > 0; pass++) {
    let nextCount = 0;
    let filledCount = 0;
    for (let m = 0; m < missingCount; m++) {
      const cIdx = missingIdx[m];
      const fy = (cIdx / fw) | 0;
      const fx = cIdx - fy * fw;
      const yMin = fy > 0 ? fy - 1 : 0;
      const yMax = fy + 1 < fh ? fy + 1 : fh - 1;
      const xMin = fx > 0 ? fx - 1 : 0;
      const xMax = fx + 1 < fw ? fx + 1 : fw - 1;
      let sVal = 0;
      let sCnt = 0;
      for (let ny = yMin; ny <= yMax; ny++) {
        const nRow = ny * fw;
        for (let nx = xMin; nx <= xMax; nx++) {
          const nc = nRow + nx;
          if (hasPaper[nc]) {
            sVal += finePaper[nc];
            sCnt++;
          }
        }
      }
      if (sCnt > 0) {
        filledIdx[filledCount] = cIdx;
        filledVal[filledCount] = sVal / sCnt;
        filledCount++;
      } else {
        nextMissing[nextCount++] = cIdx;
      }
    }
    for (let k = 0; k < filledCount; k++) {
      const cIdx = filledIdx[k];
      finePaper[cIdx] = filledVal[k];
      hasPaper[cIdx] = 1;
    }
    const tmpM = missingIdx;
    missingIdx = nextMissing;
    nextMissing = tmpM;
    missingCount = nextCount;
  }
  for (let m = 0; m < missingCount; m++) {
    finePaper[missingIdx[m]] = 248;
  }

  cache.stage1Data = d;
  cache.rawNormLum = rawNormLum;
  cache.blurOptic = blurOptic;
  cache.softness = softness;
  cache.smoothFine = boxBlurFloat(finePaper, fw, fh, 1);
  cache.fw = fw;
  cache.fh = fh;
}

export function buildFlatScanCache(rawData: Uint8ClampedArray, w: number, h: number): FlatScanCache {
  const { bgR, bgG, bgB, gw, gh } = estimateRgbPaperBackground(rawData, w, h);
  return { w, h, rawData, bgR, bgG, bgB, gw, gh };
}

export function applyScanFilterPixelsCore(
  rawData: Uint8ClampedArray,
  w: number,
  h: number,
  filter: ComputeScanFilterId,
  strength = 60,
  existingCache?: FlatScanCache
): { data: Uint8ClampedArray; cache?: FlatScanCache } {
  if (filter === 'original') {
    return { data: new Uint8ClampedArray(rawData), cache: existingCache };
  }

  const cache =
    existingCache && existingCache.w === w && existingCache.h === h && existingCache.gw > 0
      ? existingCache
      : buildFlatScanCache(rawData, w, h);

  const count = w * h;
  const d = new Uint8ClampedArray(count * 4);
  const s = Math.max(0.1, Math.min(1, strength / 100));

  if (filter === 'magic' || filter === 'bw' || filter === 'photocopy') {
    ensureStage1Cache(cache);
    const stage1 = cache.stage1Data!;
    const rawNormLum = cache.rawNormLum!;
    const blurOptic = cache.blurOptic!;
    const softness = cache.softness!;
    const smoothFine = cache.smoothFine!;
    const fw = cache.fw!;
    const fh = cache.fh!;

    // Fused Stage 2 (Optical Deconvolution) + Stage 3 (Crease Flattening) in ONE single memory pass!
    const sX = buildAxisLookup(w, softness.cols, true);
    const sY = buildAxisLookup(h, softness.rows, true);
    const sx0 = sX.i0, sx1 = sX.i1, sxf = sX.frac;
    const sy0 = sY.i0, sy1 = sY.i1, syf = sY.frac;
    const sCols = softness.cols;
    const sVals = softness.values;

    const fX = buildAxisLookup(w, fw, true);
    const fY = buildAxisLookup(h, fh, true);
    const fx0 = fX.i0, fx1 = fX.i1, fxf = fX.frac;
    const fy0 = fY.i0, fy1 = fY.i1, fyf = fY.frac;

    const luma = new Uint8Array(count);
    const examMode = filter === 'photocopy';
    const baseFineGain = 0.42 + 0.34 * s;
    const baseWideGain = 0.48 + 0.42 * s;
    const negClampBase = examMode ? -56 : -48;
    const wMax = w - 1;
    const hMax = h - 1;

    for (let y = 0; y < h; y++) {
      const row = y * w;
      const above = (y > 0 ? y - 1 : 0) * w;
      const below = (y < hMax ? y + 1 : hMax) * w;
      const sry0 = sy0[y] * sCols;
      const sry1 = sy1[y] * sCols;
      const sdy = syf[y];
      const sdy1 = 1 - sdy;
      const fry0 = fy0[y] * fw;
      const fry1 = fy1[y] * fw;
      const fdy = fyf[y];
      const fdy1 = 1 - fdy;

      for (let x = 0; x < w; x++) {
        const p = row + x;
        const i = p * 4;
        const v = rawNormLum[p];
        const near =
          (rawNormLum[row + (x > 0 ? x - 1 : 0)] +
            rawNormLum[row + (x < wMax ? x + 1 : wMax)] +
            rawNormLum[above + x] +
            rawNormLum[below + x]) *
          0.25;
        const fine = v - near;
        const wide = v - blurOptic[p];
        const sdx = sxf[x];
        const sdx1 = 1 - sdx;
        const sk0 = sx0[x], sk1 = sx1[x];
        const soft =
          ((sVals[sry0 + sk0] * sdx1 + sVals[sry0 + sk1] * sdx) * sdy1 +
            (sVals[sry1 + sk0] * sdx1 + sVals[sry1 + sk1] * sdx) * sdy) *
          s;
        let shift: number;
        if (fine > -3.2 && fine < 3.2 && wide > -4.2 && wide < 4.2) {
          shift = -fine * 0.45;
        } else {
          const detail = fine * (baseFineGain + 0.55 * soft) + wide * (baseWideGain + 0.4 * soft);
          if (detail < 0) {
            const lo = negClampBase - 16 * soft;
            shift = detail < lo ? lo : detail;
          } else {
            const haloGuard = v <= 205 ? 1.0 : Math.max(0.12, (242 - v) / 37);
            const hi = (32 + 12 * soft) * haloGuard;
            shift = detail > hi ? hi : detail;
          }
        }

        const fdx = fxf[x], fdx1 = 1 - fdx;
        const fk0 = fx0[x], fk1 = fx1[x];
        const fBg =
          (smoothFine[fry0 + fk0] * fdx1 + smoothFine[fry0 + fk1] * fdx) * fdy1 +
          (smoothFine[fry1 + fk0] * fdx1 + smoothFine[fry1 + fk1] * fdx) * fdy;
        const scaleF = 252 / (fBg > 150 ? fBg : 150);

        let r = stage1[i] + shift;
        let g = stage1[i + 1] + shift;
        let b = stage1[i + 2] + shift;
        r = r <= 0 ? 0 : r >= 255 ? 255 : r;
        g = g <= 0 ? 0 : g >= 255 ? 255 : g;
        b = b <= 0 ? 0 : b >= 255 ? 255 : b;
        d[i] = r * scaleF;
        d[i + 1] = g * scaleF;
        d[i + 2] = b * scaleF;
        d[i + 3] = 255;
        luma[p] = (77 * d[i] + 150 * d[i + 1] + 29 * d[i + 2] + 128) >>> 8;
      }
    }

    // Stage 4: Adaptive Local-Ink Calibration + Smooth Fractional-Coverage Tone Mapping
    const ink = estimateInk(luma);
    const exam = filter === 'photocopy';
    const baseBlack = Math.min(exam ? 138 : 112, ink * (0.62 + 0.44 * s) + (exam ? 24 : 8) * s);
    const white = 238 - (exam ? 22 : 14) * s;

    const inkStep = Math.max(16, Math.round(Math.max(w, h) / 52));
    const iw = Math.max(2, Math.ceil(w / inkStep));
    const ih = Math.max(2, Math.ceil(h / inkStep));
    const inkGrid = new Float32Array(iw * ih);
    for (let iy = 0; iy < ih; iy++) {
      const y0 = iy * inkStep;
      const y1 = Math.min(h, y0 + inkStep);
      const iRow = iy * iw;
      for (let ix = 0; ix < iw; ix++) {
        const x0 = ix * inkStep;
        const x1 = Math.min(w, x0 + inkStep);
        let mn = 255;
        for (let y = y0; y < y1; y += 2) {
          const row = y * w;
          for (let x = x0; x < x1; x += 2) {
            const lv = luma[row + x];
            if (lv < mn) mn = lv;
          }
        }
        inkGrid[iRow + ix] = mn;
      }
    }
    const localDarkest = boxBlurFloat(morph1D(inkGrid, iw, ih, 1, false), iw, ih, 1);
    const curveAmt = exam ? 0.68 : 0.16 + 0.18 * s;
    const gammaExp = 1 + (exam ? 0.46 : 0.24) * s;
    const tone = new Uint8ClampedArray(1025);
    for (let i = 0; i < 1025; i++) {
      const t = i * (1 / 1024);
      const coverage = t + curveAmt * (t * t * (3 - 2 * t) - t);
      tone[i] = 255 * Math.pow(coverage, gammaExp);
    }

    const iX = buildAxisLookup(w, iw, true);
    const iY = buildAxisLookup(h, ih, true);
    const ix0 = iX.i0, ix1 = iX.i1, ixf = iX.frac;
    const iy0 = iY.i0, iy1 = iY.i1, iyf = iY.frac;
    const maxLiftCap = exam ? 142 : 124;
    const liftWeight = exam ? 0.88 : 0.72;
    const isMagic = filter === 'magic';

    for (let y = 0; y < h; y++) {
      const row = y * w;
      const ry0 = iy0[y] * iw;
      const ry1 = iy1[y] * iw;
      const dy = iyf[y];
      const dy1 = 1 - dy;
      for (let x = 0; x < w; x++) {
        const p = row + x, i = p * 4, v = luma[p];
        const x0 = ix0[x], x1 = ix1[x], dx = ixf[x], dx1 = 1 - dx;
        const regMin =
          (localDarkest[ry0 + x0] * dx1 + localDarkest[ry0 + x1] * dx) * dy1 +
          (localDarkest[ry1 + x0] * dx1 + localDarkest[ry1 + x1] * dx) * dy;
        let confidence = (160 - regMin) * 0.025;
        if (confidence < 0) confidence = 0;
        else if (confidence > 1) confidence = 1;
        let targetB = regMin * 0.85 + 18;
        if (targetB > maxLiftCap) targetB = maxLiftCap;
        const darkLift = targetB > baseBlack ? targetB - baseBlack : 0;
        const localBlack = baseBlack + darkLift * confidence * liftWeight;

        const span = white - localBlack;
        let t = (v - localBlack) / (span > 40 ? span : 40);
        if (t < 0) t = 0;
        else if (t > 1) t = 1;
        const value = tone[(t * 1024 + 0.5) | 0];

        if (!isMagic) {
          d[i] = value;
          d[i + 1] = value;
          d[i + 2] = value;
        } else {
          const r = d[i], g = d[i + 1], b = d[i + 2];
          const maxC = r > g ? (r > b ? r : b) : g > b ? g : b;
          const minC = r < g ? (r < b ? r : b) : g < b ? g : b;
          const chroma = maxC - minC;
          if (chroma > 28 && maxC > 10 && chroma > maxC * 0.18) {
            let color = (chroma - 28) * (1 / 38);
            if (color > 1) color = 1;
            const liftDiff = (v - value) * 0.55 - v;
            d[i] = value + color * (r + liftDiff);
            d[i + 1] = value + color * (g + liftDiff);
            d[i + 2] = value + color * (b + liftDiff);
          } else {
            d[i] = value;
            d[i + 1] = value;
            d[i + 2] = value;
          }
        }
      }
    }
  } else if (filter === 'gray') {
    const { rawData: cachedRaw, bgR, bgG, bgB, gw, gh } = cache;
    const bgX = buildAxisLookup(w, gw, false);
    const bgY = buildAxisLookup(h, gh, false);
    const bx0 = bgX.i0, bx1 = bgX.i1, bxf = bgX.frac;
    const by0 = bgY.i0, by1 = bgY.i1, byf = bgY.frac;
    const normLum = new Float32Array(count);
    for (let y = 0; y < h; y++) {
      const row = y * w;
      const ry0 = by0[y] * gw, ry1 = by1[y] * gw;
      const dy = byf[y], dy1 = 1 - dy;
      for (let x = 0; x < w; x++) {
        const p = row + x;
        const idx = p * 4;
        const x0 = bx0[x], x1 = bx1[x], dx = bxf[x], dx1 = 1 - dx;
        const k00 = ry0 + x0, k01 = ry0 + x1, k10 = ry1 + x0, k11 = ry1 + x1;
        const w00 = dx1 * dy1, w01 = dx * dy1, w10 = dx1 * dy, w11 = dx * dy;
        const r = clamp255(
          (cachedRaw[idx] / (bgR[k00] * w00 + bgR[k01] * w01 + bgR[k10] * w10 + bgR[k11] * w11)) * 254
        );
        const g = clamp255(
          (cachedRaw[idx + 1] / (bgG[k00] * w00 + bgG[k01] * w01 + bgG[k10] * w10 + bgG[k11] * w11)) * 254
        );
        const b = clamp255(
          (cachedRaw[idx + 2] / (bgB[k00] * w00 + bgB[k01] * w01 + bgB[k10] * w10 + bgB[k11] * w11)) * 254
        );
        normLum[p] = r * 0.299 + g * 0.587 + b * 0.114;
      }
    }
    const { p2, p75 } = computeLumPercentiles(normLum);
    const fineBlur = gaussian3x3(normLum, w, h);
    const blackPt = Math.max(14, Math.min(125, p2 + 12 + s * 34));
    const whitePt = Math.max(blackPt + 65, Math.min(242, p75 - (4 + s * 18)));
    const invSpan = 1 / Math.max(40, whitePt - blackPt);
    const gamma = 1.18 + s * 0.65;
    const usmAmt = 0.8 + s * 0.75;
    const grayLut = new Uint8ClampedArray(1025);
    for (let i = 0; i < 1025; i++) {
      const t = i * (1 / 1024);
      grayLut[i] = t >= 0.985 ? 255 : Math.pow(t, gamma) * 255;
    }

    for (let p = 0; p < count; p++) {
      const idx = p * 4;
      const v = clamp255(normLum[p] + (normLum[p] - fineBlur[p]) * usmAmt);
      let t = (v - blackPt) * invSpan;
      if (t < 0) t = 0;
      else if (t > 1) t = 1;
      const c = grayLut[(t * 1024 + 0.5) | 0];
      d[idx] = c;
      d[idx + 1] = c;
      d[idx + 2] = c;
      d[idx + 3] = 255;
    }
  } else if (filter === 'lighten') {
    const { rawData: cachedRaw, bgR, bgG, bgB, gw, gh } = cache;
    const bgX = buildAxisLookup(w, gw, false);
    const bgY = buildAxisLookup(h, gh, false);
    const bx0 = bgX.i0, bx1 = bgX.i1, bxf = bgX.frac;
    const by0 = bgY.i0, by1 = bgY.i1, byf = bgY.frac;
    const blend = 0.55 + s * 0.35;
    const invBlend = 1 - blend;
    const normLum = new Float32Array(count);
    const outR = new Float32Array(count);
    const outG = new Float32Array(count);
    const outB = new Float32Array(count);

    for (let y = 0; y < h; y++) {
      const row = y * w;
      const ry0 = by0[y] * gw, ry1 = by1[y] * gw;
      const dy = byf[y], dy1 = 1 - dy;
      for (let x = 0; x < w; x++) {
        const p = row + x;
        const idx = p * 4;
        const x0 = bx0[x], x1 = bx1[x], dx = bxf[x], dx1 = 1 - dx;
        const k00 = ry0 + x0, k01 = ry0 + x1, k10 = ry1 + x0, k11 = ry1 + x1;
        const w00 = dx1 * dy1, w01 = dx * dy1, w10 = dx1 * dy, w11 = dx * dy;
        const sr = cachedRaw[idx], sg = cachedRaw[idx + 1], sb = cachedRaw[idx + 2];
        const nr = clamp255(
          (sr / (bgR[k00] * w00 + bgR[k01] * w01 + bgR[k10] * w10 + bgR[k11] * w11)) * 255
        );
        const ng = clamp255(
          (sg / (bgG[k00] * w00 + bgG[k01] * w01 + bgG[k10] * w10 + bgG[k11] * w11)) * 255
        );
        const nb = clamp255(
          (sb / (bgB[k00] * w00 + bgB[k01] * w01 + bgB[k10] * w10 + bgB[k11] * w11)) * 255
        );
        const r = sr * invBlend + nr * blend;
        const g = sg * invBlend + ng * blend;
        const b = sb * invBlend + nb * blend;
        outR[p] = r;
        outG[p] = g;
        outB[p] = b;
        normLum[p] = r * 0.299 + g * 0.587 + b * 0.114;
      }
    }
    const fineBlur = gaussian3x3(normLum, w, h);
    const usmAmt = 0.5 + s * 0.5;
    for (let p = 0; p < count; p++) {
      const idx = p * 4;
      const delta = (normLum[p] - fineBlur[p]) * usmAmt;
      d[idx] = outR[p] + delta;
      d[idx + 1] = outG[p] + delta;
      d[idx + 2] = outB[p] + delta;
      d[idx + 3] = 255;
    }
  }

  return { data: d, cache };
}

// ============================================================================
// 5. Classic DedicatedWorker Message Handler (Guarded for Shared Import)
// ============================================================================

const isWorkerGlobal =
  typeof document === 'undefined' &&
  typeof self !== 'undefined' &&
  typeof (self as unknown as { importScripts?: unknown }).importScripts === 'function';

if (isWorkerGlobal) {
  const workerScope = self as unknown as DedicatedWorkerGlobalScope;
  // Single-entry LRU cache per worker for interactive DocScanner filter/strength tweaks
  let lastScanCacheKey: number | null = null;
  let lastScanCache: FlatScanCache | null = null;

  workerScope.onmessage = (event: MessageEvent<ComputeWorkerRequest>) => {
    const msg = event.data;
    if (!msg || typeof msg.id !== 'number') return;
    const jobId = msg.id;

    try {
      if (msg.type === 'upngEncode') {
        const pngBuf = encodeUpngCore(msg.rgbaBuffer, msg.width, msg.height, msg.cnum);
        const resp: ComputeWorkerResponse = { id: jobId, ok: true, buffer: pngBuf };
        workerScope.postMessage(resp, [pngBuf]);
        return;
      }

      if (msg.type === 'gifEncode') {
        const rgba = new Uint8ClampedArray(msg.rgbaBuffer);
        const gifBuf = encodeGif89aCore(rgba, msg.width, msg.height);
        const resp: ComputeWorkerResponse = { id: jobId, ok: true, buffer: gifBuf };
        workerScope.postMessage(resp, [gifBuf]);
        return;
      }

      if (msg.type === 'warpPerspective') {
        const src = new Uint8ClampedArray(msg.rgbaBuffer);
        const dst = warpPerspectivePixelsCore(
          src,
          msg.sw,
          msg.sh,
          msg.dstW,
          msg.dstH,
          msg.homography
        );
        const outBuf = dst.buffer as ArrayBuffer;
        const resp: ComputeWorkerResponse = { id: jobId, ok: true, buffer: outBuf };
        workerScope.postMessage(resp, [outBuf]);
        return;
      }

      if (msg.type === 'scanFilter') {
        const hasHit =
          msg.cacheKey !== undefined &&
          lastScanCacheKey === msg.cacheKey &&
          lastScanCache !== null &&
          lastScanCache.w === msg.width &&
          lastScanCache.h === msg.height;
        const raw = hasHit ? lastScanCache!.rawData : new Uint8ClampedArray(msg.rgbaBuffer);
        const res = applyScanFilterPixelsCore(
          raw,
          msg.width,
          msg.height,
          msg.filter,
          msg.strength,
          hasHit ? lastScanCache! : undefined
        );
        if (msg.cacheKey !== undefined && msg.filter !== 'original' && res.cache) {
          lastScanCacheKey = msg.cacheKey;
          lastScanCache = res.cache;
        }
        const outBuf = res.data.buffer as ArrayBuffer;
        const resp: ComputeWorkerResponse = { id: jobId, ok: true, buffer: outBuf };
        workerScope.postMessage(resp, [outBuf]);
        return;
      }

      if (msg.type === 'videoWmMatte') {
        const samples = msg.sampleBuffers.map((b) => new Uint8ClampedArray(b));
        const matte = estimateVideoWatermarkMatte(samples, msg.padding, msg.options);
        const resp: ComputeWorkerResponse = { id: jobId, ok: true, result: matte };
        workerScope.postMessage(resp, [
          matte.offsetRgba.buffer as ArrayBuffer,
          matte.keepRgba.buffer as ArrayBuffer,
          matte.coreMaskRgba.buffer as ArrayBuffer,
          matte.featherRgba.buffer as ArrayBuffer,
        ]);
        return;
      }

      if (msg.type === 'videoWmAutoJump') {
        const frames = msg.frameBuffers.map((b, idx) => ({
          t: msg.frameTimes[idx] ?? 0,
          rgba: new Uint8ClampedArray(b),
        }));
        const segs = detectJumpingWatermarkSegments(
          frames,
          msg.thumbW,
          msg.thumbH,
          msg.videoW,
          msg.videoH,
          msg.anchorBox,
          msg.duration
        );
        const resp: ComputeWorkerResponse = { id: jobId, ok: true, result: segs };
        workerScope.postMessage(resp);
        return;
      }

      if (msg.type === 'videoWmTrackDrift') {
        const frames = msg.frameBuffers.map((b, idx) => ({
          t: msg.frameTimes[idx] ?? 0,
          rgba: new Uint8ClampedArray(b),
        }));
        const kfs = trackDriftingWatermarkKeyframes(
          frames,
          msg.thumbW,
          msg.thumbH,
          msg.videoW,
          msg.videoH,
          msg.anchorBox
        );
        const resp: ComputeWorkerResponse = { id: jobId, ok: true, result: kfs };
        workerScope.postMessage(resp);
        return;
      }

      workerScope.postMessage({
        id: jobId,
        ok: false,
        error: 'UNKNOWN_COMPUTE_JOB',
      } satisfies ComputeWorkerResponse);
    } catch (err) {
      workerScope.postMessage({
        id: jobId,
        ok: false,
        error: err instanceof Error && err.message ? err.message : 'COMPUTE_WORKER_FAILED',
      } satisfies ComputeWorkerResponse);
    }
  };
}
