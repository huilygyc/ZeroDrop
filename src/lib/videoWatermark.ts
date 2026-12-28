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
  buildVideoWatermarkFFmpegPlan,
  computeRegionUniformPadding,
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
  const fps = Math.max(0.1, Math.min(15, targetCount / Math.max(0.25, span)));
  const ext = getFileExtension(file.name) || 'mp4';
  const inputName = `probe_in.${ext}`;
  const outputName = 'roi_patches.raw';

  // Hybrid fast+accurate seek for long videos (> 2 min), exact frame-accurate seek otherwise
  const args: string[] = [];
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
  args.push(
    '-an',
    '-sn',
    '-dn',
    '-vf',
    `fps=${fps.toFixed(4)},crop=${padW}:${padH}:${sx}:${sy}:exact=1,format=rgba`,
    '-frames:v',
    String(targetCount),
    '-f',
    'rawvideo',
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
    const frameBytes = padW * padH * 4;
    const count = Math.min(targetCount, Math.floor(bytes.length / frameBytes));
    if (count < 2) return null;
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
    return null;
  }
}

/**
 * Samples padded ROI patches across `[startSec, endSec]` for a region and estimates its
 * pixel-accurate watermark matte off-thread inside `compute.worker`.
 * On Electron Desktop with native FFmpeg, extracts patches directly via FFmpeg so matte colors
 * match the export decoder bit-for-bit (eliminating browser GPU YUV->RGB gamma/black-level bias!).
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

  let patches: Uint8ClampedArray[] | null = null;

  // Fast, color-exact Native Desktop FFmpeg ROI sampler (avoids Chromium D3D11 +1.6 Y color shift!)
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
        let sx = Math.max(0, Math.min(videoW - padding.padW, pos.x - padding.padLeft));
        let sy = Math.max(0, Math.min(videoH - padding.padH, pos.y - padding.padTop));
        // Match FFmpeg's even 2px chroma grid snapping on drifting trajectories (`2*floor(.../2)`)
        if (isDrifting) {
          sx = Math.floor(sx / 2) * 2;
          sy = Math.floor(sy / 2) * 2;
        }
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

  const matte = await estimateVideoWatermarkMatteAsync(patches, padding, {
    mode: region.mode,
    sensitivity: region.sensitivity,
    alignPatches: isDrifting,
    useBt709: videoW >= 1024 || videoH >= 700,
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
      let sx = Math.max(0, Math.min(videoW - padding.padW, pos.x - padding.padLeft));
      let sy = Math.max(0, Math.min(videoH - padding.padH, pos.y - padding.padTop));
      if (getSortedKeyframes(reg).length >= 2) {
        sx = Math.floor(sx / 2) * 2;
        sy = Math.floor(sy / 2) * 2;
      }

      const srcImg = aCtx.getImageData(sx, sy, padding.padW, padding.padH);
      const fallbackMatte: VideoWatermarkMatteResult = cached?.matte ?? {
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
 *  1. Analyzes any uncached regions via multi-frame off-thread matte recovery
 *  2. Builds zero-seam FFmpeg filter graph + GPU hardware encoder fallback plan
 *  3. Runs native Desktop FFmpeg (zero-copy + GPU) or Web/Android WASM FFmpeg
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
  onStage?: (stage: 'analyzing' | 'loading-ffmpeg' | 'encoding') => void;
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

  const activeRegions = regions.filter((r) => r.enabled);
  const mattes = new Map<string, CachedRegionMatte>(existingMattes);
  const compiledRegions: CompiledRegionExport[] = [];

  // Phase 1 (0..18%): Multi-frame matte analysis for every enabled region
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
          const base = (i / Math.max(1, activeRegions.length)) * 18;
          const span = (1 / Math.max(1, activeRegions.length)) * 18;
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
  onProgress?.(18);

  const ext = getFileExtension(file.name) || 'mp4';
  const inputName = `in_video.${ext}`;
  const outputName = 'cleaned_output.mp4';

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
    isNativeDesktop: isNativeFFmpegAvailable(),
    encoderChoice,
    hwEncoder,
  });

  const ffInputs: Array<{ name: string; file: File | Blob }> = [
    { name: inputName, file },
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
      onProgress?.(18 + Math.round((ep / 100) * 82));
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
}
