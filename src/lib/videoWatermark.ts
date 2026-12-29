/**
 * Video Watermark Orchestrator:
 *  - Offscreen <video> frame sampler (never jerks the user's preview player!)
 *  - Off-thread matte analysis, Auto-Jump detection & Drift tracking via `computeWorkerClient`
 *  - Instant single-frame Before/After preview generator
 *  - Full-speed zero-copy FFmpeg export (Desktop GPU hardware encode + Web/Android WASM)
 */

import {
  detectJumpingWatermarkSegmentsAsync,
  estimateVideoWatermarkMatteAsync,
  trackDriftingWatermarkKeyframesAsync,
} from './computeWorkerClient';
import {
  isNativeFFmpegAvailable,
  runFFmpegTask,
  runFFmpegTaskMedia,
  type DesktopFFmpegProgressStats,
  type DesktopHardwareEncoder,
  type FFmpegMediaResult,
} from './ffmpeg';
import { getFileExtension } from './format';
import {
  applyMatteToFramePatch,
  buildRoiInpaintExtractPlan,
  buildVideoWatermarkFFmpegPlan,
  computeRegionUniformPadding,
  encodeLosslessRgbaPng,
  getSortedKeyframes,
  interpolateRegionPosition,
  type AutoJumpSegment,
  type CompiledRegionExport,
  type RoiPadding,
  type TrackedKeyframe,
  type VideoCropRect,
  type VideoExportQuality,
  type VideoWatermarkMatteResult,
  type VideoWatermarkRegion,
} from './videoWatermarkCore';
import {
  computeVideoInpaintRoiBox,
  inpaintSingleFrameRgba,
  inpaintVideoRoiYuv420Chunk,
  mapMaskToInpaintRoi,
  type VideoRoiInpaintBox,
} from './videoWatermarkInpaint';
import type { DesktopVideoStreamProbe } from '../vite-env';

export type {
  AutoJumpSegment,
  RoiPadding,
  TrackedKeyframe,
  VideoCropRect,
  VideoExportQuality,
  VideoWatermarkMatteResult,
  VideoWatermarkRegion,
};

export interface CachedRegionMatte {
  signature: string;
  padding: RoiPadding;
  matte: VideoWatermarkMatteResult;
}

/**
 * Deterministic cache signature for a region's matte analysis so preview & export share work!
 */
export function buildRegionMatteSignature(
  region: VideoWatermarkRegion,
  videoW: number,
  videoH: number
): string {
  const kfs = getSortedKeyframes(region)
    .map((k) => `${k.t.toFixed(2)},${Math.round(k.x)},${Math.round(k.y)}`)
    .join(';');
  return [
    videoW,
    videoH,
    region.mode,
    Math.round(region.x),
    Math.round(region.y),
    Math.round(region.w),
    Math.round(region.h),
    region.startSec.toFixed(2),
    region.endSec.toFixed(2),
    region.sensitivity.toFixed(2),
    kfs,
  ].join('|');
}

function createHiddenSamplerVideo(videoUrl: string, signal?: AbortSignal): Promise<HTMLVideoElement> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const video = document.createElement('video');
    video.muted = true;
    video.playsInline = true;
    video.preload = 'auto';
    video.crossOrigin = 'anonymous';

    let settled = false;
    const cleanupListeners = () => {
      video.removeEventListener('loadeddata', onReady);
      video.removeEventListener('canplay', onReady);
      video.removeEventListener('error', onErr);
      signal?.removeEventListener('abort', onAbort);
    };
    const dispose = () => {
      cleanupListeners();
      try {
        video.pause();
        video.removeAttribute('src');
        video.load();
      } catch {
        // ignore
      }
    };
    const timer = setTimeout(() => {
      if (settled) return;
      settled = true;
      dispose();
      reject(new Error('Video frame sampler timed out while loading metadata'));
    }, 15_000);

    const onReady = () => {
      if (settled) return;
      if (video.readyState >= 2 && video.videoWidth > 0 && video.videoHeight > 0) {
        settled = true;
        clearTimeout(timer);
        cleanupListeners();
        resolve(video);
      }
    };
    const onErr = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      dispose();
      reject(new Error('Failed to decode video frames for watermark analysis'));
    };
    const onAbort = () => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      dispose();
      reject(new DOMException('Aborted', 'AbortError'));
    };

    video.addEventListener('loadeddata', onReady);
    video.addEventListener('canplay', onReady);
    video.addEventListener('error', onErr);
    signal?.addEventListener('abort', onAbort, { once: true });
    video.src = videoUrl;
    video.load();
  });
}

function disposeSamplerVideo(video: HTMLVideoElement): void {
  try {
    video.pause();
    video.removeAttribute('src');
    video.load();
  } catch {
    // ignore
  }
}

function seekVideoTo(video: HTMLVideoElement, targetSec: number, signal?: AbortSignal): Promise<void> {
  return new Promise((resolve, reject) => {
    if (signal?.aborted) {
      reject(new DOMException('Aborted', 'AbortError'));
      return;
    }
    const clamped = Math.max(0, Math.min(Math.max(0, (video.duration || 0) - 0.03), targetSec));
    if (Math.abs(video.currentTime - clamped) < 0.008 && video.readyState >= 2) {
      resolve();
      return;
    }
    let done = false;
    const cleanup = () => {
      video.removeEventListener('seeked', onSeeked);
      video.removeEventListener('error', onErr);
      signal?.removeEventListener('abort', onAbort);
    };
    const timer = setTimeout(() => {
      if (done) return;
      done = true;
      cleanup();
      resolve(); // proceed with best available frame instead of hanging on exotic MKV keyframes
    }, 2500);
    const onSeeked = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      cleanup();
      resolve();
    };
    const onErr = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      cleanup();
      reject(new Error('Video seek failed during frame sampling'));
    };
    const onAbort = () => {
      if (done) return;
      done = true;
      clearTimeout(timer);
      cleanup();
      reject(new DOMException('Aborted', 'AbortError'));
    };

    video.addEventListener('seeked', onSeeked, { once: true });
    video.addEventListener('error', onErr, { once: true });
    signal?.addEventListener('abort', onAbort, { once: true });
    try {
      video.currentTime = clamped;
    } catch {
      onSeeked();
    }
  });
}

function buildSampleTimestamps(startSec: number, endSec: number, duration: number, count: number): number[] {
  const safeEnd = Math.max(0.02, Math.min(duration - 0.04, endSec > startSec ? endSec : duration));
  const safeStart = Math.max(0, Math.min(safeEnd, startSec + 0.02));
  const span = Math.max(0, safeEnd - safeStart);
  if (span < 0.05 || count <= 1) return [safeStart];
  const n = Math.max(2, Math.min(count, Math.max(2, Math.round(span * 15))));
  const out: number[] = [];
  for (let i = 0; i < n; i++) {
    const t = safeStart + (span * i) / (n - 1);
    out.push(Math.round(t * 1000) / 1000);
  }
  return out;
}

const streamProbeCache = new WeakMap<File, Promise<DesktopVideoStreamProbe | null>>();

function getNativeSourcePath(file: File | null | undefined): string {
  if (!file || typeof window === 'undefined') return '';
  const attached = (file as File & { __zerodropNativePath?: string }).__zerodropNativePath;
  if (typeof attached === 'string' && attached.length > 0) return attached;
  const bridge = window.zeroDropDesktop;
  if (typeof bridge?.getPathForFile === 'function') {
    try {
      return bridge.getPathForFile(file) || '';
    } catch {
      return '';
    }
  }
  return '';
}

export function probeVideoFileMetadata(
  file: File | null | undefined
): Promise<DesktopVideoStreamProbe | null> {
  if (!file || !isNativeFFmpegAvailable()) return Promise.resolve(null);
  const existing = streamProbeCache.get(file);
  if (existing) return existing;
  const bridge = typeof window !== 'undefined' ? window.zeroDropDesktop : undefined;
  const sourcePath = getNativeSourcePath(file);
  if (!sourcePath || typeof bridge?.probeNativeVideo !== 'function') {
    return Promise.resolve(null);
  }
  const p = bridge.probeNativeVideo(sourcePath).catch(() => null);
  streamProbeCache.set(file, p);
  return p;
}

function extractCoreAndFeatherU8(matte: VideoWatermarkMatteResult): {
  coreBin: Uint8Array;
  featherU8: Uint8Array;
} {
  const n = matte.padW * matte.padH;
  const coreBin = new Uint8Array(n);
  const featherU8 = new Uint8Array(n);
  for (let i = 0; i < n; i++) {
    const p4 = i << 2;
    if (matte.coreMaskRgba[p4] > 127) coreBin[i] = 1;
    featherU8[i] = matte.featherRgba[p4];
  }
  return { coreBin, featherU8 };
}

function dilateBinaryMaskRoi(mask: Uint8Array, w: number, h: number, radius: number): Uint8Array {
  if (radius <= 0) return mask.slice();
  const n = w * h;
  const tmp = new Uint8Array(n);
  const out = new Uint8Array(n);

  for (let y = 0; y < h; y++) {
    const row = y * w;
    let cnt = 0;
    const initEnd = Math.min(w - 1, radius);
    for (let x = 0; x <= initEnd; x++) {
      if (mask[row + x]) cnt++;
    }
    for (let x = 0; x < w; x++) {
      tmp[row + x] = cnt > 0 ? 1 : 0;
      const addX = x + radius + 1;
      const subX = x - radius;
      if (addX < w && mask[row + addX]) cnt++;
      if (subX >= 0 && mask[row + subX]) cnt--;
    }
  }

  const colCnt = new Int32Array(w);
  const initYEnd = Math.min(h - 1, radius);
  for (let y = 0; y <= initYEnd; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (tmp[row + x]) colCnt[x]++;
    }
  }
  for (let y = 0; y < h; y++) {
    const row = y * w;
    const addY = y + radius + 1;
    const subY = y - radius;
    const addRow = addY < h ? addY * w : -1;
    const subRow = subY >= 0 ? subY * w : -1;
    for (let x = 0; x < w; x++) {
      out[row + x] = colCnt[x] > 0 ? 1 : 0;
      if (addRow >= 0 && tmp[addRow + x]) colCnt[x]++;
      if (subRow >= 0 && tmp[subRow + x]) colCnt[x]--;
    }
  }
  return out;
}

/**
 * Projects a region's tight core mask + feather map into the generous context-padded inpaint ROI,
 * and builds the lossless RGBA feather PNG used by FFmpeg `alphamerge` + `overlay`.
 *
 * Sets `compositeAlpha = 255` over `maskBin` dilated by +3px and snapped to full 2x2 4:2:0 chroma
 * blocks (with a clean 1px transition at +4px) so EVERY `extDist=1..2` ringing pixel and every
 * `cExtDist=1` chroma block repaired by `inpaintVideoRoiYuv420Chunk` composites at 100% strength!
 * Untouched pixels outside the repaired area in `cleaned_roi.yuv` are already bit-identical to the
 * input video, so full-strength alpha over the +3px chroma-snapped halo has zero exterior cost.
 * Unions the unblended translucent skirt when `matte.effectiveStrategy === 'hybrid'`.
 */
export function buildRoiInpaintMasksAndFeatherPng(
  matte: VideoWatermarkMatteResult,
  matteSrcX: number,
  matteSrcY: number,
  roi: VideoRoiInpaintBox
): {
  maskBin: Uint8Array;
  featherMap: Uint8Array;
  featherPngBytes: Uint8Array;
} {
  const { coreBin, featherU8 } = extractCoreAndFeatherU8(matte);
  const mapped = mapMaskToInpaintRoi(
    coreBin,
    featherU8,
    matteSrcX,
    matteSrcY,
    matte.padW,
    matte.padH,
    roi
  );

  const rw = roi.roiW;
  const rh = roi.roiH;
  const rn = rw * rh;
  const compositeAlpha = new Uint8Array(rn);
  for (let i = 0; i < rn; i++) {
    compositeAlpha[i] = mapped.maskBin[i] ? 255 : mapped.featherMap[i];
  }

  // Dilate `maskBin` by +3px and snap to full 2x2 4:2:0 chroma blocks so 100% of `maskBin`,
  // `extDist=1..2` ringing repairs, and `cExtDist=1` chroma-block repairs composite with alpha=255!
  const dil3 = dilateBinaryMaskRoi(mapped.maskBin, rw, rh, 3);
  const solid2x2 = new Uint8Array(rn);
  const cw = rw >> 1;
  const ch = rh >> 1;
  for (let uy = 0; uy < ch; uy++) {
    const r0 = (uy << 1) * rw;
    const r1 = r0 + rw;
    for (let ux = 0; ux < cw; ux++) {
      const x0 = ux << 1;
      if (
        dil3[r0 + x0] ||
        dil3[r0 + x0 + 1] ||
        dil3[r1 + x0] ||
        dil3[r1 + x0 + 1]
      ) {
        solid2x2[r0 + x0] = 1;
        solid2x2[r0 + x0 + 1] = 1;
        solid2x2[r1 + x0] = 1;
        solid2x2[r1 + x0 + 1] = 1;
        compositeAlpha[r0 + x0] = 255;
        compositeAlpha[r0 + x0 + 1] = 255;
        compositeAlpha[r1 + x0] = 255;
        compositeAlpha[r1 + x0 + 1] = 255;
      }
    }
  }

  // Clean 1px soft transition ring at +4px (immediately outside `solid2x2`)
  for (let y = 0; y < rh; y++) {
    const row = y * rw;
    const y0 = y > 0 ? y - 1 : 0;
    const y1 = y + 1 < rh ? y + 1 : rh - 1;
    for (let x = 0; x < rw; x++) {
      const idx = row + x;
      if (solid2x2[idx]) continue;
      const x0 = x > 0 ? x - 1 : 0;
      const x1 = x + 1 < rw ? x + 1 : rw - 1;
      let adj = false;
      for (let ny = y0; ny <= y1 && !adj; ny++) {
        const nRow = ny * rw;
        for (let nx = x0; nx <= x1; nx++) {
          if (solid2x2[nRow + nx]) {
            adj = true;
            break;
          }
        }
      }
      if (adj && compositeAlpha[idx] < 128) {
        compositeAlpha[idx] = 128;
      }
    }
  }

  // For hybrid regions, also include the translucent unblend skirt feather inside `roi`!
  if (matte.effectiveStrategy === 'hybrid') {
    const offX = matteSrcX - roi.roiX;
    const offY = matteSrcY - roi.roiY;
    for (let y = 0; y < matte.padH; y++) {
      const dy = offY + y;
      if (dy < 0 || dy >= rh) continue;
      const srcRow = y * matte.padW;
      const dstRow = dy * rw;
      for (let x = 0; x < matte.padW; x++) {
        const dx = offX + x;
        if (dx < 0 || dx >= rw) continue;
        const fv = matte.featherRgba[(srcRow + x) << 2];
        if (fv > compositeAlpha[dstRow + dx]) compositeAlpha[dstRow + dx] = fv;
      }
    }
  }

  const featherRgba = new Uint8ClampedArray(rn * 4);
  for (let i = 0; i < rn; i++) {
    const v = compositeAlpha[i];
    const p4 = i << 2;
    featherRgba[p4] = v;
    featherRgba[p4 + 1] = v;
    featherRgba[p4 + 2] = v;
    featherRgba[p4 + 3] = 255;
  }

  return {
    maskBin: mapped.maskBin,
    featherMap: mapped.featherMap,
    featherPngBytes: encodeLosslessRgbaPng(featherRgba, rw, rh),
  };
}

async function sampleStaticRoiPatchesViaNativeFFmpeg(params: {
  file: File;
  startSec: number;
  endSec: number;
  duration: number;
  sx: number;
  sy: number;
  padW: number;
  padH: number;
  targetCount: number;
  signal?: AbortSignal;
  onProgress?: (pct: number) => void;
}): Promise<Uint8ClampedArray[] | null> {
  const { file, startSec, endSec, duration, sx, sy, padW, padH, targetCount, signal, onProgress } =
    params;
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  const safeEnd = Math.max(0.05, Math.min(duration, endSec > startSec ? endSec : duration));
  const safeStart = Math.max(0, Math.min(safeEnd - 0.04, startSec));
  const span = Math.max(0.04, safeEnd - safeStart);
  // Sample evenly across the FULL active span (no 0.1 fps 360s truncation cap!)
  const fps = Math.max(0.002, Math.min(15, targetCount / Math.max(0.25, span)));
  const ext = getFileExtension(file.name) || 'mp4';
  const inputName = `probe_in.${ext}`;
  const outputName = 'roi_patches.yuv';

  const args: string[] = [];
  // For ultra-long spans (> 5 min), decode keyframes only so sampling covers the whole video in < 1s
  if (span > 300) {
    args.push('-skip_frame', 'nokey');
  }
  if (safeStart > 120) {
    args.push('-ss', (safeStart - 3).toFixed(3), '-i', inputName, '-ss', '3.000');
  } else {
    args.push('-i', inputName);
    if (safeStart > 0.05) {
      args.push('-ss', safeStart.toFixed(3));
    }
  }
  if (safeEnd < duration - 0.15) {
    args.push('-t', span.toFixed(3));
  }
  // Sample DIRECT planar `yuv420p` with `setparams=range=limited` BEFORE `format=yuv420p` so
  // full-range `yuvj420p` / `yuv420p(pc)` [0..255] streams are NEVER crushed to TV [16..235] by swscale!
  args.push(
    '-an',
    '-sn',
    '-dn',
    '-vf',
    `setparams=range=limited,fps=${fps.toFixed(5)},crop=${padW}:${padH}:${sx}:${sy}:exact=1,format=yuv420p`,
    '-frames:v',
    String(targetCount),
    '-f',
    'rawvideo',
    '-pix_fmt',
    'yuv420p',
    outputName
  );

  try {
    const blob = await runFFmpegTask({
      inputs: [{ name: inputName, file }],
      args,
      outputName,
      outputMime: 'application/octet-stream',
      signal,
      onProgress: (p) => onProgress?.(Math.round((p / 100) * 75)),
    });
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const bytes = new Uint8Array(await blob.arrayBuffer());
    const frameBytes = (padW * padH * 3) >> 1;
    const count = Math.min(targetCount, Math.floor(bytes.length / frameBytes));
    if (count < 2) {
      console.warn('[ZeroDrop] Native yuv420p ROI sampling returned < 2 frames; falling back to canvas sampler.');
      return null;
    }
    const patches: Uint8ClampedArray[] = new Array(count);
    for (let i = 0; i < count; i++) {
      const off = i * frameBytes;
      patches[i] = new Uint8ClampedArray(bytes.subarray(off, off + frameBytes));
    }
    onProgress?.(75);
    return patches;
  } catch (err) {
    if (
      signal?.aborted ||
      (err instanceof DOMException && err.name === 'AbortError')
    ) {
      throw new DOMException('Aborted', 'AbortError');
    }
    console.warn('[ZeroDrop] Native yuv420p ROI sampling failed; falling back to browser canvas sampler:', err);
    return null;
  }
}

/**
 * Samples padded ROI patches across `[startSec, endSec]` for a region and estimates its
 * pixel-accurate watermark matte off-thread inside `compute.worker`.
 * On Electron Desktop with native FFmpeg, extracts raw planar `yuv420p` directly so matte planes
 * match the export decoder bit-for-bit (zero RGB<->YUV matrix or TV/PC range drift!).
 */
export async function analyzeVideoRegionMatte(params: {
  file?: File | null;
  videoUrl: string;
  region: VideoWatermarkRegion;
  videoW: number;
  videoH: number;
  duration: number;
  sampleCount?: number;
  signal?: AbortSignal;
  onProgress?: (pct: number) => void;
}): Promise<CachedRegionMatte> {
  const { file, videoUrl, region, videoW, videoH, duration, signal, onProgress } = params;
  const padding = computeRegionUniformPadding(region, videoW, videoH, 10);
  const signature = buildRegionMatteSignature(region, videoW, videoH);
  const targetCount = params.sampleCount ?? 36;

  // Blur / mosaic / static delogo don't need multi-frame matte estimation
  const kfs = getSortedKeyframes(region);
  const isDrifting = kfs.length >= 2;
  if (region.mode === 'blur' || region.mode === 'mosaic' || (region.mode === 'delogo' && !isDrifting)) {
    const matte = await estimateVideoWatermarkMatteAsync([], padding, {
      mode: region.mode === 'delogo' ? 'delogo' : 'auto',
      sensitivity: region.sensitivity,
    });
    onProgress?.(100);
    return { signature, padding, matte };
  }

  const probe = file ? await probeVideoFileMetadata(file) : null;
  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  let patches: Uint8ClampedArray[] | null = null;
  let sampleFormat: 'rgba' | 'yuv420p' = 'rgba';

  // Fast, color-exact Native Desktop FFmpeg direct planar `yuv420p` ROI sampler!
  if (!isDrifting && file && isNativeFFmpegAvailable() && duration >= 0.25) {
    const sx = Math.max(0, Math.min(videoW - padding.padW, Math.round(region.x) - padding.padLeft));
    const sy = Math.max(0, Math.min(videoH - padding.padH, Math.round(region.y) - padding.padTop));
    patches = await sampleStaticRoiPatchesViaNativeFFmpeg({
      file,
      startSec: region.startSec,
      endSec: region.endSec,
      duration,
      sx,
      sy,
      padW: padding.padW,
      padH: padding.padH,
      targetCount,
      signal,
      onProgress,
    });
    if (patches) {
      sampleFormat = 'yuv420p';
    }
  }

  if (!patches) {
    const timestamps = buildSampleTimestamps(region.startSec, region.endSec, duration, targetCount);
    const video = await createHiddenSamplerVideo(videoUrl, signal);
    const canvas = document.createElement('canvas');
    canvas.width = padding.padW;
    canvas.height = padding.padH;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });

    patches = [];
    try {
      if (!ctx) throw new Error('Canvas 2D context unavailable');
      for (let i = 0; i < timestamps.length; i++) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        const t = timestamps[i];
        await seekVideoTo(video, t, signal);
        const pos = interpolateRegionPosition(region, t, videoW, videoH);
        const sx = Math.max(0, Math.min(videoW - padding.padW, Math.round(pos.x) - padding.padLeft));
        const sy = Math.max(0, Math.min(videoH - padding.padH, Math.round(pos.y) - padding.padTop));
        ctx.clearRect(0, 0, padding.padW, padding.padH);
        ctx.drawImage(video, sx, sy, padding.padW, padding.padH, 0, 0, padding.padW, padding.padH);
        const img = ctx.getImageData(0, 0, padding.padW, padding.padH);
        patches.push(new Uint8ClampedArray(img.data));
        onProgress?.(Math.round(((i + 1) / timestamps.length) * 75));
      }
    } finally {
      disposeSamplerVideo(video);
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');

  const resolvedBt709 =
    probe?.colorSpace === 'bt709'
      ? true
      : probe?.colorSpace === 'bt601'
        ? false
        : videoW >= 1024 || videoH >= 700;
  const resolvedFullRange =
    probe?.colorRange === 'pc'
      ? true
      : probe?.colorRange === 'tv'
        ? false
        : sampleFormat === 'yuv420p'
          ? undefined
          : false;

  const matte = await estimateVideoWatermarkMatteAsync(patches, padding, {
    mode: region.mode,
    sensitivity: region.sensitivity,
    alignPatches: isDrifting,
    useBt709: resolvedBt709,
    sampleFormat,
    isFullRange: resolvedFullRange,
  });
  onProgress?.(100);
  return { signature, padding, matte };
}

/**
 * Samples downscaled full video frames across `[0, duration]` for Auto-Jump & Drift Tracking.
 */
async function sampleThumbFrames(params: {
  videoUrl: string;
  videoW: number;
  videoH: number;
  duration: number;
  frameCount: number;
  maxThumbWidth: number;
  signal?: AbortSignal;
  onProgress?: (pct: number) => void;
}): Promise<{
  frames: Array<{ t: number; rgba: Uint8ClampedArray }>;
  thumbW: number;
  thumbH: number;
}> {
  const { videoUrl, videoW, videoH, duration, frameCount, maxThumbWidth, signal, onProgress } =
    params;
  const scale = Math.min(1, maxThumbWidth / Math.max(1, videoW));
  const thumbW = Math.max(64, Math.round(videoW * scale));
  const thumbH = Math.max(36, Math.round(videoH * scale));
  const timestamps = buildSampleTimestamps(0, duration, duration, frameCount);

  const video = await createHiddenSamplerVideo(videoUrl, signal);
  const canvas = document.createElement('canvas');
  canvas.width = thumbW;
  canvas.height = thumbH;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });

  const frames: Array<{ t: number; rgba: Uint8ClampedArray }> = [];
  try {
    if (!ctx) throw new Error('Canvas 2D context unavailable');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    for (let i = 0; i < timestamps.length; i++) {
      if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
      const t = timestamps[i];
      await seekVideoTo(video, t, signal);
      ctx.clearRect(0, 0, thumbW, thumbH);
      ctx.drawImage(video, 0, 0, videoW, videoH, 0, 0, thumbW, thumbH);
      const img = ctx.getImageData(0, 0, thumbW, thumbH);
      frames.push({ t, rgba: new Uint8ClampedArray(img.data) });
      onProgress?.(Math.round(((i + 1) / timestamps.length) * 75));
    }
  } finally {
    disposeSamplerVideo(video);
    canvas.width = 0;
    canvas.height = 0;
  }

  return { frames, thumbW, thumbH };
}

/**
 * 1-click Auto-Jump detector (Douyin / TikTok / Kuaishou): finds all corner jump segments.
 */
export async function detectVideoWatermarkJumps(params: {
  videoUrl: string;
  videoW: number;
  videoH: number;
  duration: number;
  anchorBox: { x: number; y: number; w: number; h: number; anchorTime: number };
  signal?: AbortSignal;
  onProgress?: (pct: number) => void;
}): Promise<AutoJumpSegment[]> {
  const frameCount = Math.max(20, Math.min(44, Math.round(params.duration * 2.5)));
  const { frames, thumbW, thumbH } = await sampleThumbFrames({
    videoUrl: params.videoUrl,
    videoW: params.videoW,
    videoH: params.videoH,
    duration: params.duration,
    frameCount,
    maxThumbWidth: 384,
    signal: params.signal,
    onProgress: params.onProgress,
  });
  if (params.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const segs = await detectJumpingWatermarkSegmentsAsync(
    frames,
    thumbW,
    thumbH,
    params.videoW,
    params.videoH,
    params.anchorBox,
    params.duration
  );
  params.onProgress?.(100);
  return segs;
}

/**
 * 1-click Drifting watermark trajectory tracker: returns clean simplified keyframes.
 */
export async function trackVideoWatermarkDrift(params: {
  videoUrl: string;
  videoW: number;
  videoH: number;
  duration: number;
  anchorBox: { x: number; y: number; w: number; h: number; anchorTime: number };
  signal?: AbortSignal;
  onProgress?: (pct: number) => void;
}): Promise<TrackedKeyframe[]> {
  const frameCount = Math.max(18, Math.min(36, Math.round(params.duration * 2.5)));
  const { frames, thumbW, thumbH } = await sampleThumbFrames({
    videoUrl: params.videoUrl,
    videoW: params.videoW,
    videoH: params.videoH,
    duration: params.duration,
    frameCount,
    maxThumbWidth: 384,
    signal: params.signal,
    onProgress: params.onProgress,
  });
  if (params.signal?.aborted) throw new DOMException('Aborted', 'AbortError');
  const kfs = await trackDriftingWatermarkKeyframesAsync(
    frames,
    thumbW,
    thumbH,
    params.videoW,
    params.videoH,
    params.anchorBox
  );
  params.onProgress?.(100);
  return kfs;
}

/**
 * Generates an instant pixel-accurate Before/After preview pair for the currently displayed
 * frame of `videoEl` so users can inspect results with BeforeAfterSlider BEFORE exporting!
 */
export async function renderSingleFrameBeforeAfter(params: {
  videoEl: HTMLVideoElement;
  currentTime: number;
  videoW: number;
  videoH: number;
  regions: VideoWatermarkRegion[];
  matteCache: Map<string, CachedRegionMatte>;
  cropRect?: VideoCropRect | null;
}): Promise<{ beforeUrl: string; afterUrl: string; width: number; height: number }> {
  const { videoEl, currentTime, videoW, videoH, regions, matteCache, cropRect } = params;
  const beforeCanvas = document.createElement('canvas');
  beforeCanvas.width = videoW;
  beforeCanvas.height = videoH;
  const bCtx = beforeCanvas.getContext('2d', { willReadFrequently: true });

  const afterCanvas = document.createElement('canvas');
  afterCanvas.width = videoW;
  afterCanvas.height = videoH;
  const aCtx = afterCanvas.getContext('2d', { willReadFrequently: true });

  try {
    if (!bCtx || !aCtx) throw new Error('Canvas 2D unavailable');
    bCtx.drawImage(videoEl, 0, 0, videoW, videoH);
    aCtx.drawImage(beforeCanvas, 0, 0);

    for (let i = 0; i < regions.length; i++) {
      const reg = regions[i];
      if (!reg.enabled) continue;
      if (currentTime < reg.startSec - 0.05 || currentTime > reg.endSec + 0.05) continue;

      const cached = matteCache.get(reg.id);
      const padding = cached?.padding ?? computeRegionUniformPadding(reg, videoW, videoH, 10);
      const pos = interpolateRegionPosition(reg, currentTime, videoW, videoH);
      const sx = Math.max(0, Math.min(videoW - padding.padW, Math.round(pos.x) - padding.padLeft));
      const sy = Math.max(0, Math.min(videoH - padding.padH, Math.round(pos.y) - padding.padTop));

      const matte = cached?.matte;
      // For opaque/hybrid inpaint regions, provide the full context-padded ROI (48..84px margin)
      // to `inpaintSingleFrameRgba` so preview matches export structure & texture sharpness!
      if (
        matte &&
        matte.hasCoreMask &&
        (matte.effectiveStrategy === 'inpaint' ||
          matte.effectiveStrategy === 'hybrid' ||
          matte.effectiveStrategy === 'silhouette') &&
        reg.mode !== 'blur' &&
        reg.mode !== 'mosaic' &&
        reg.mode !== 'delogo'
      ) {
        if (matte.effectiveStrategy === 'hybrid') {
          // Stage 1: apply translucent unblend on inner `padding` patch first
          const subImg = aCtx.getImageData(sx, sy, padding.padW, padding.padH);
          const unblendOnlyMatte: VideoWatermarkMatteResult = { ...matte, hasCoreMask: false };
          const unblended = applyMatteToFramePatch(
            new Uint8ClampedArray(subImg.data),
            unblendOnlyMatte,
            reg.mode,
            reg.blurStrength
          );
          aCtx.putImageData(new ImageData(new Uint8ClampedArray(unblended), padding.padW, padding.padH), sx, sy);
        }

        const roi = computeVideoInpaintRoiBox(
          { x: pos.x, y: pos.y, w: reg.w, h: reg.h },
          videoW,
          videoH
        );
        const roiImg = aCtx.getImageData(roi.roiX, roi.roiY, roi.roiW, roi.roiH);
        const roiWork = new Uint8ClampedArray(roiImg.data);
        const { coreBin, featherU8 } = extractCoreAndFeatherU8(matte);
        const mapped = mapMaskToInpaintRoi(
          coreBin,
          featherU8,
          sx,
          sy,
          padding.padW,
          padding.padH,
          roi
        );
        inpaintSingleFrameRgba(roiWork, roi.roiW, roi.roiH, mapped.maskBin, mapped.featherMap);
        aCtx.putImageData(new ImageData(roiWork, roi.roiW, roi.roiH), roi.roiX, roi.roiY);
        continue;
      }

      const srcImg = aCtx.getImageData(sx, sy, padding.padW, padding.padH);
      const fallbackMatte: VideoWatermarkMatteResult = matte ?? {
        padW: padding.padW,
        padH: padding.padH,
        innerX: padding.innerX,
        innerY: padding.innerY,
        innerW: padding.innerW,
        innerH: padding.innerH,
        effectiveStrategy: 'delogo',
        offsetRgba: new Uint8ClampedArray(padding.padW * padding.padH * 4),
        keepRgba: new Uint8ClampedArray(padding.padW * padding.padH * 4).fill(255),
        coreMaskRgba: new Uint8ClampedArray(padding.padW * padding.padH * 4),
        featherRgba: new Uint8ClampedArray(padding.padW * padding.padH * 4),
        hasCoreMask: false,
        strokeCoverage: 0,
        translucentFraction: 0,
        meanAlpha: 0,
        motionStd: 0,
        sampleCount: 0,
      };
      const repaired = applyMatteToFramePatch(
        new Uint8ClampedArray(srcImg.data),
        fallbackMatte,
        reg.mode,
        reg.blurStrength
      );
      const outImg = new ImageData(new Uint8ClampedArray(repaired), padding.padW, padding.padH);
      aCtx.putImageData(outImg, sx, sy);
    }

    // Optional crop preview so before/after match cropped framing cleanly
    let outBeforeCanvas = beforeCanvas;
    let outAfterCanvas = afterCanvas;
    let outW = videoW;
    let outH = videoH;

    if (cropRect && cropRect.enabled && cropRect.w >= 16 && cropRect.h >= 16) {
      const cx = Math.max(0, Math.min(videoW - 16, Math.round(cropRect.x)));
      const cy = Math.max(0, Math.min(videoH - 16, Math.round(cropRect.y)));
      const cw = Math.max(16, Math.min(videoW - cx, Math.round(cropRect.w)));
      const ch = Math.max(16, Math.min(videoH - cy, Math.round(cropRect.h)));
      outW = cw;
      outH = ch;

      const cb = document.createElement('canvas');
      cb.width = cw;
      cb.height = ch;
      cb.getContext('2d')?.drawImage(beforeCanvas, cx, cy, cw, ch, 0, 0, cw, ch);

      const ca = document.createElement('canvas');
      ca.width = cw;
      ca.height = ch;
      ca.getContext('2d')?.drawImage(afterCanvas, cx, cy, cw, ch, 0, 0, cw, ch);

      outBeforeCanvas = cb;
      outAfterCanvas = ca;
    }

    const toBlobUrl = (c: HTMLCanvasElement): Promise<string> =>
      new Promise((resolve, reject) => {
        c.toBlob(
          (blob) => {
            if (blob) resolve(URL.createObjectURL(blob));
            else reject(new Error('Preview snapshot failed'));
          },
          'image/png'
        );
      });

    const [beforeUrl, afterUrl] = await Promise.all([
      toBlobUrl(outBeforeCanvas),
      toBlobUrl(outAfterCanvas),
    ]);

    if (outBeforeCanvas !== beforeCanvas) {
      outBeforeCanvas.width = 0;
      outBeforeCanvas.height = 0;
    }
    if (outAfterCanvas !== afterCanvas) {
      outAfterCanvas.width = 0;
      outAfterCanvas.height = 0;
    }

    return { beforeUrl, afterUrl, width: outW, height: outH };
  } finally {
    beforeCanvas.width = 0;
    beforeCanvas.height = 0;
    afterCanvas.width = 0;
    afterCanvas.height = 0;
  }
}

export interface ExportCleanedVideoResult {
  media: FFmpegMediaResult;
  mattes: Map<string, CachedRegionMatte>;
  attemptLabelsZh: string[];
  attemptLabelsEn: string[];
}

/**
 * Full end-to-end local video watermark removal export:
 *  1. Analyzes any uncached regions via multi-frame off-thread matte recovery (direct yuv420p on Desktop)
 *  2. Runs chunked Spatio-Temporal ROI Inpainting for opaque/hybrid cores (< 45 MB peak RAM on Desktop,
 *     bounded RAM budget on Web/Android with seamless tight-mask fallback for ultra-long mobile clips)
 *  3. Builds mixed zero-seam FFmpeg filter graph (translucent + opaque in ONE pass!) + GPU hardware encode
 */
export async function exportCleanedVideo(params: {
  file: File;
  videoUrl: string;
  videoW: number;
  videoH: number;
  duration: number;
  regions: VideoWatermarkRegion[];
  existingMattes: Map<string, CachedRegionMatte>;
  cropRect?: VideoCropRect | null;
  quality: VideoExportQuality;
  stripAudio: boolean;
  encoderChoice: 'cpu' | DesktopHardwareEncoder['id'];
  hwEncoder?: DesktopHardwareEncoder;
  isMobile?: boolean;
  signal?: AbortSignal;
  onStage?: (stage: 'analyzing' | 'inpainting' | 'loading-ffmpeg' | 'encoding') => void;
  onProgress?: (pct: number) => void;
  onStats?: (stats: DesktopFFmpegProgressStats) => void;
}): Promise<ExportCleanedVideoResult> {
  const {
    file,
    videoUrl,
    videoW,
    videoH,
    duration,
    regions,
    existingMattes,
    cropRect,
    quality,
    stripAudio,
    encoderChoice,
    hwEncoder,
    isMobile = false,
    signal,
    onStage,
    onProgress,
    onStats,
  } = params;

  const isNative = isNativeFFmpegAvailable();
  const bridge = typeof window !== 'undefined' ? window.zeroDropDesktop : undefined;
  const activeRegions = regions.filter((r) => r.enabled);
  const mattes = new Map<string, CachedRegionMatte>(existingMattes);
  const compiledRegions: CompiledRegionExport[] = [];
  const streamProbe = await probeVideoFileMetadata(file);

  // Phase 1 (0..15%): Multi-frame matte analysis for every enabled region
  onStage?.('analyzing');
  for (let i = 0; i < activeRegions.length; i++) {
    if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
    const reg = activeRegions[i];
    const sig = buildRegionMatteSignature(reg, videoW, videoH);
    let cached = mattes.get(reg.id);
    if (!cached || cached.signature !== sig) {
      cached = await analyzeVideoRegionMatte({
        file,
        videoUrl,
        region: reg,
        videoW,
        videoH,
        duration,
        sampleCount: isMobile ? 16 : 36,
        signal,
        onProgress: (p) => {
          const base = (i / Math.max(1, activeRegions.length)) * 15;
          const span = (1 / Math.max(1, activeRegions.length)) * 15;
          onProgress?.(Math.round(base + (p / 100) * span));
        },
      });
      mattes.set(reg.id, cached);
    }
    compiledRegions.push({
      region: reg,
      padding: cached.padding,
      matte: cached.matte,
    });
  }
  onProgress?.(15);

  const ext = getFileExtension(file.name) || 'mp4';
  const inputName = `in_video.${ext}`;
  const outputName = 'cleaned_output.mp4';
  const syncFpsExpr = streamProbe?.fpsExpr || '30';
  const syncFpsNum = streamProbe?.fps || 30;
  const anyFullRange =
    streamProbe?.colorRange === 'pc' ||
    compiledRegions.some((c) => Boolean(c.matte?.isFullRange));
  const streamRangeTag: 'full' | 'limited' | null = anyFullRange
    ? 'full'
    : streamProbe?.colorRange === 'tv'
      ? 'limited'
      : null;

  // Identify static-position regions eligible for Spatio-Temporal ROI Inpainting
  const inpaintIndices: number[] = [];
  for (let i = 0; i < compiledRegions.length; i++) {
    const c = compiledRegions[i];
    const isDrifting = getSortedKeyframes(c.region).length >= 2;
    if (
      !isDrifting &&
      c.region.mode !== 'blur' &&
      c.region.mode !== 'mosaic' &&
      c.region.mode !== 'delogo' &&
      c.matte &&
      c.matte.hasCoreMask &&
      (c.matte.effectiveStrategy === 'inpaint' ||
        c.matte.effectiveStrategy === 'hybrid' ||
        c.matte.effectiveStrategy === 'silhouette')
    ) {
      inpaintIndices.push(i);
    }
  }

  const tempRoiTokensToRelease: string[] = [];
  const rawOverlayInputs: Array<{ name: string; file: File | Blob }> = [];

  try {
    // Phase 2 (15..55% when opaque/hybrid regions exist): Chunked Spatio-Temporal ROI Inpainting!
    const hasInpaintPhase = inpaintIndices.length > 0;
    const encodeStartPct = hasInpaintPhase ? 55 : 15;

    if (hasInpaintPhase) {
      onStage?.('inpainting');
      const canUseDesktopChunked =
        isNative &&
        typeof bridge?.createNativeTempRoiFile === 'function' &&
        typeof bridge?.releaseNativeTempRoiFile === 'function';
      const maxWasmRoiBytes = isMobile ? 24 * 1024 * 1024 : 36 * 1024 * 1024;

      for (let ii = 0; ii < inpaintIndices.length; ii++) {
        if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
        const idx = inpaintIndices[ii];
        const comp = compiledRegions[idx];
        const reg = comp.region;
        const matte = comp.matte!;
        const pad = comp.padding;
        const roi = computeVideoInpaintRoiBox(
          { x: reg.x, y: reg.y, w: reg.w, h: reg.h },
          videoW,
          videoH
        );
        const matteSrcX = Math.max(0, Math.min(videoW - pad.padW, Math.round(reg.x) - pad.padLeft));
        const matteSrcY = Math.max(0, Math.min(videoH - pad.padH, Math.round(reg.y) - pad.padTop));
        const frameBytes = (roi.roiW * roi.roiH * 3) >> 1;
        const activeSpan = Math.max(
          0.1,
          Math.min(duration, (reg.endSec > reg.startSec ? reg.endSec : duration) - Math.max(0, reg.startSec))
        );

        const regBasePct = 15 + (ii / inpaintIndices.length) * 40;
        const regSpanPct = (1 / inpaintIndices.length) * 40;

        // Check Web/Mobile RAM budget before attempting WASM ROI inpaint
        if (!canUseDesktopChunked) {
          const estBytes = Math.ceil(activeSpan * syncFpsNum) * frameBytes;
          if (estBytes > maxWasmRoiBytes) {
            console.info(
              `[ZeroDrop] ROI raw stream (~${Math.round(estBytes / (1024 * 1024))} MB) exceeds browser RAM budget; using tight-mask removelogo fallback.`
            );
            continue;
          }
        }

        const { maskBin, featherMap, featherPngBytes } = buildRoiInpaintMasksAndFeatherPng(
          matte,
          matteSrcX,
          matteSrcY,
          roi
        );
        const extractOutName = `raw_roi_${idx}.yuv`;
        const extractPlan = buildRoiInpaintExtractPlan({
          inputName,
          outputName: extractOutName,
          roi,
          syncFps: syncFpsExpr,
          startSec: reg.startSec,
          endSec: reg.endSec,
          duration,
          hybridUnblend:
            matte.effectiveStrategy === 'hybrid'
              ? { matte, matteSrcX, matteSrcY }
              : undefined,
          streamRangeTag,
        });

        const extractInputs: Array<{ name: string; file: File | Blob }> = [
          { name: inputName, file },
          ...extractPlan.extraInputs.map((asset) => ({
            name: asset.name,
            file: new Blob([asset.pngBytes as BlobPart], { type: 'image/png' }),
          })),
        ];

        const cleanedRawName = `cleaned_roi_${idx}.yuv`;

        if (canUseDesktopChunked && bridge?.createNativeTempRoiFile) {
          // Electron Desktop: extract ROI to disk via zero-copy `runFFmpegTaskMedia`, stream in
          // bounded <= 32 MiB chunks (up to 900 frames so typical 5-30s clips run in ONE unified
          // shot-aware pass with zero chunk seams), and crossfade multi-chunk overlaps safely when
          // no shot cut falls across the boundary!
          const extracted = await runFFmpegTaskMedia({
            inputs: extractInputs,
            args: extractPlan.args,
            outputName: extractOutName,
            outputMime: 'application/octet-stream',
            signal,
            onProgress: (ep) => onProgress?.(Math.round(regBasePct + (ep / 100) * regSpanPct * 0.25)),
          });

          try {
            const totalFrames = Math.floor(extracted.size / frameBytes);
            if (totalFrames < 1) continue;

            const tempRoi = await bridge.createNativeTempRoiFile(cleanedRawName);
            tempRoiTokensToRelease.push(tempRoi.token);

            const MAX_DESKTOP_ROI_CHUNK_BYTES = 32 * 1024 * 1024;
            const maxFramesByRam = Math.max(24, Math.floor(MAX_DESKTOP_ROI_CHUNK_BYTES / frameBytes));
            const singlePassCap = Math.min(900, maxFramesByRam);
            const needsChunking = totalFrames > singlePassCap;
            const overlap = needsChunking
              ? Math.min(16, Math.max(4, Math.floor(maxFramesByRam / 6)))
              : 0;
            const crossfadeFrames = needsChunking ? Math.min(12, overlap) : 0;
            const chunkFrames = needsChunking
              ? Math.max(24, Math.min(900, maxFramesByRam - 2 * overlap))
              : totalFrames;
            const localToken = bridge.localServerToken || '';

            // Compute consecutive-frame exterior luma MAD (skipping masked watermark pixels)
            // so we never crossfade across an actual shot cut inside a chunk overlap!
            const computeExteriorLumaMad = (buf: Uint8Array, offA: number, offB: number): number => {
              let sum = 0;
              let cnt = 0;
              const rw = roi.roiW;
              const rh = roi.roiH;
              for (let y = 0; y < rh; y += 2) {
                const row = y * rw;
                for (let x = 0; x < rw; x += 2) {
                  const p = row + x;
                  if (maskBin[p]) continue;
                  sum += Math.abs(buf[offA + p] - buf[offB + p]);
                  cnt++;
                }
              }
              return cnt > 0 ? sum / cnt : 0;
            };

            let prevTailBuf: Uint8Array | null = null;
            let prevTailCount = 0;

            for (let startF = 0; startF < totalFrames; startF += chunkFrames) {
              if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
              const endF = Math.min(totalFrames, startF + chunkFrames);
              const readStart = Math.max(0, startF - overlap);
              const readEnd = Math.min(totalFrames, endF + overlap);
              const readCount = readEnd - readStart;
              const byteStart = readStart * frameBytes;
              const byteEnd = readEnd * frameBytes - 1;

              const resp = await fetch(extracted.url, {
                headers: { Range: `bytes=${byteStart}-${byteEnd}` },
                signal,
              });
              if (!resp.ok) {
                throw new Error(`Failed to read ROI chunk (HTTP ${resp.status})`);
              }
              const chunkBuf = new Uint8Array(await resp.arrayBuffer());
              const actualCount = Math.min(readCount, Math.floor(chunkBuf.byteLength / frameBytes));
              if (actualCount < 1) continue;

              const chunkFracBase = startF / totalFrames;
              const chunkFracSpan = (endF - startF) / totalFrames;
              await inpaintVideoRoiYuv420Chunk(
                chunkBuf,
                actualCount,
                roi.roiW,
                roi.roiH,
                maskBin,
                featherMap,
                {
                  fps: syncFpsNum,
                  isFullRange: Boolean(matte.isFullRange ?? anyFullRange),
                  isAborted: () => Boolean(signal?.aborted),
                  onProgress: (f) => {
                    const overall = chunkFracBase + f * chunkFracSpan;
                    onProgress?.(Math.round(regBasePct + (0.25 + overall * 0.75) * regSpanPct));
                  },
                }
              );

              if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
              const keepStartRel = startF - readStart;
              const keepEndRel = Math.min(actualCount, endF - readStart);

              // Smooth 12-frame linear crossfade across multi-chunk seam when no shot cut lies in
              // the overlap window (prevents any 1-frame texture pop on long continuous shots!)
              if (prevTailBuf && prevTailCount > 0 && crossfadeFrames > 0 && keepStartRel >= 1) {
                const blendCount = Math.min(crossfadeFrames, keepEndRel - keepStartRel, prevTailCount);
                if (blendCount > 0) {
                  let hasShotCut = false;
                  for (let k = 0; k < blendCount; k++) {
                    const fRel = keepStartRel + k;
                    const mad = computeExteriorLumaMad(
                      chunkBuf,
                      (fRel - 1) * frameBytes,
                      fRel * frameBytes
                    );
                    if (mad >= 14.0) {
                      hasShotCut = true;
                      break;
                    }
                  }
                  if (!hasShotCut) {
                    const den = blendCount + 1;
                    const half = den >> 1;
                    for (let k = 0; k < blendCount; k++) {
                      const wNew = k + 1;
                      const wOld = den - wNew;
                      const prevOff = k * frameBytes;
                      const curOff = (keepStartRel + k) * frameBytes;
                      for (let b = 0; b < frameBytes; b++) {
                        const pVal = prevTailBuf[prevOff + b];
                        const cVal = chunkBuf[curOff + b];
                        if (pVal !== cVal) {
                          chunkBuf[curOff + b] = ((pVal * wOld + cVal * wNew + half) / den) | 0;
                        }
                      }
                    }
                  }
                }
              }

              const validSlice = chunkBuf.subarray(keepStartRel * frameBytes, keepEndRel * frameBytes);

              const appendResp = await fetch(`/__roi-append/${encodeURIComponent(tempRoi.token)}`, {
                method: 'POST',
                body: validSlice as BodyInit,
                headers: localToken ? { 'x-zerodrop-token': localToken } : undefined,
                signal,
              });
              if (!appendResp.ok) {
                throw new Error(`Failed to write cleaned ROI chunk (HTTP ${appendResp.status})`);
              }

              // Retain the next chunk's leading overlap frames (computed in this chunk) for crossfading
              if (endF < totalFrames && crossfadeFrames > 0 && keepEndRel < actualCount) {
                const tailEndRel = Math.min(actualCount, keepEndRel + crossfadeFrames);
                prevTailCount = tailEndRel - keepEndRel;
                prevTailBuf = chunkBuf.slice(keepEndRel * frameBytes, tailEndRel * frameBytes);
              } else {
                prevTailBuf = null;
                prevTailCount = 0;
              }
            }

            // Attach native OS temp file path directly via `__zerodropNativePath` (0 IPC bytes!)
            const nativeStub = new Blob([], { type: 'application/octet-stream' }) as Blob & {
              __zerodropNativePath?: string;
            };
            nativeStub.__zerodropNativePath = tempRoi.filePath;
            rawOverlayInputs.push({ name: cleanedRawName, file: nativeStub });
            comp.inpaintOverlay = {
              rawInputName: cleanedRawName,
              roi,
              syncFps: syncFpsExpr,
              startOffsetSec: extractPlan.startOffsetSec,
              featherPngBytes,
              isFullRange: Boolean(matte.isFullRange ?? anyFullRange),
            };
          } finally {
            extracted.release();
          }
        } else {
          // Web / Android WASM: bounded in-memory ROI extraction & spatio-temporal inpainting
          const rawBlob = await runFFmpegTask({
            inputs: extractInputs,
            args: extractPlan.args,
            outputName: extractOutName,
            outputMime: 'application/octet-stream',
            signal,
            onProgress: (ep) => onProgress?.(Math.round(regBasePct + (ep / 100) * regSpanPct * 0.25)),
          });
          if (signal?.aborted) throw new DOMException('Aborted', 'AbortError');
          const packed = new Uint8Array(await rawBlob.arrayBuffer());
          const totalFrames = Math.floor(packed.byteLength / frameBytes);
          if (totalFrames < 1) continue;

          await inpaintVideoRoiYuv420Chunk(
            packed,
            totalFrames,
            roi.roiW,
            roi.roiH,
            maskBin,
            featherMap,
            {
              fps: syncFpsNum,
              isFullRange: Boolean(matte.isFullRange ?? anyFullRange),
              isAborted: () => Boolean(signal?.aborted),
              onProgress: (f) => {
                onProgress?.(Math.round(regBasePct + (0.25 + f * 0.75) * regSpanPct));
              },
            }
          );

          rawOverlayInputs.push({
            name: cleanedRawName,
            file: new Blob([packed as BlobPart], { type: 'application/octet-stream' }),
          });
          comp.inpaintOverlay = {
            rawInputName: cleanedRawName,
            roi,
            syncFps: syncFpsExpr,
            startOffsetSec: extractPlan.startOffsetSec,
            featherPngBytes,
            isFullRange: Boolean(matte.isFullRange ?? anyFullRange),
          };
        }
      }
      onProgress?.(encodeStartPct);
    }

    // Phase 3 (encodeStartPct..100%): Unified single-pass composite & GPU/CPU encode!
    const plan = buildVideoWatermarkFFmpegPlan({
      inputName,
      inputExt: ext,
      outputName,
      videoW,
      videoH,
      duration,
      compiledRegions,
      cropRect,
      quality,
      stripAudio,
      isNativeDesktop: isNative,
      encoderChoice,
      hwEncoder,
      streamProbe,
    });

    const ffInputs: Array<{ name: string; file: File | Blob }> = [
      { name: inputName, file },
      ...rawOverlayInputs,
      ...plan.extraInputs.map((asset) => ({
        name: asset.name,
        file: new Blob([asset.pngBytes as BlobPart], { type: 'image/png' }),
      })),
    ];

    onStage?.('loading-ffmpeg');
    let startedEncoding = false;

    const media = await runFFmpegTaskMedia({
      inputs: ffInputs,
      args: plan.primaryArgs,
      fallbackArgs: plan.fallbackArgs,
      outputName,
      outputMime: 'video/mp4',
      signal,
      onLoadProgress: (lp) => {
        if (lp >= 100 && !startedEncoding) {
          startedEncoding = true;
          onStage?.('encoding');
        }
      },
      onProgress: (ep) => {
        if (!startedEncoding) {
          startedEncoding = true;
          onStage?.('encoding');
        }
        onProgress?.(encodeStartPct + Math.round((ep / 100) * (100 - encodeStartPct)));
      },
      onStats,
    });

    onProgress?.(100);
    return {
      media,
      mattes,
      attemptLabelsZh: plan.attemptLabelsZh,
      attemptLabelsEn: plan.attemptLabelsEn,
    };
  } finally {
    for (let i = 0; i < tempRoiTokensToRelease.length; i++) {
      void bridge?.releaseNativeTempRoiFile?.(tempRoiTokensToRelease[i]);
    }
  }
}
