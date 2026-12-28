/**
 * Pooled Classic-IIFE Compute Worker Client for ZeroDrop.
 *
 * Manages up to 2 classic IIFE Web Workers (`compute.worker?worker`, 100% compatible with
 * Android 7-9 Chrome 66-79 WebViews — zero `{ type: "module" }` workers), with:
 *  - Zero-copy ArrayBuffer transfers in both directions
 *  - Automatic 15 s idle termination per worker slot
 *  - Thread-safe FIFO queuing for concurrent batch jobs
 *  - `onerror` / `onmessageerror` / timeout recovery & automatic main-thread fallback
 */

import ComputeWorker from './compute.worker?worker';
import {
  applyScanFilterPixelsCore,
  encodeGif89aCore,
  encodeUpngCore,
  warpPerspectivePixelsCore,
  type ComputeScanFilterId,
  type ComputeWorkerRequest,
  type ComputeWorkerResponse,
} from './compute.worker';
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

const MAX_WORKERS = 2;
const WORKER_IDLE_MS = 15_000;
const WORKER_JOB_TIMEOUT_MS = 90_000;

interface ActiveJob {
  id: number;
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface WorkerSlot {
  worker: Worker;
  busy: boolean;
  hasSucceeded: boolean;
  idleTimer: ReturnType<typeof setTimeout> | null;
  activeJob: ActiveJob | null;
}

interface QueuedJob {
  id: number;
  payload: ComputeWorkerRequest;
  transfer: Transferable[];
  resolve: (value: unknown) => void;
  reject: (err: Error) => void;
}

const PRE_TRANSFER_ERR = 'WORKER_UNAVAILABLE_PRE_TRANSFER';
export const WORKER_UNAVAILABLE_ERR = 'WORKER_UNAVAILABLE';

const slots: WorkerSlot[] = [];
const pendingQueue: QueuedJob[] = [];
let workerPermanentlyFailed = false;
let nextJobId = 1;

function yieldMainThread(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

export function toOwnedArrayBuffer(
  input: Uint8ClampedArray | Uint8Array | ArrayBuffer
): ArrayBuffer {
  if (input instanceof ArrayBuffer) return input;
  if (
    input.buffer instanceof ArrayBuffer &&
    input.byteOffset === 0 &&
    input.byteLength === input.buffer.byteLength
  ) {
    return input.buffer;
  }
  return input.buffer.slice(input.byteOffset, input.byteOffset + input.byteLength) as ArrayBuffer;
}

function clearSlotIdleTimer(slot: WorkerSlot): void {
  if (slot.idleTimer !== null) {
    clearTimeout(slot.idleTimer);
    slot.idleTimer = null;
  }
}

function destroySlot(slot: WorkerSlot): void {
  clearSlotIdleTimer(slot);
  if (slot.activeJob) {
    clearTimeout(slot.activeJob.timer);
    slot.activeJob = null;
  }
  slot.busy = false;
  const idx = slots.indexOf(slot);
  if (idx >= 0) slots.splice(idx, 1);
  try {
    slot.worker.terminate();
  } catch {
    // ignore
  }
}

function scheduleSlotIdleDispose(slot: WorkerSlot): void {
  clearSlotIdleTimer(slot);
  if (slot.busy || slot.activeJob) return;
  slot.idleTimer = setTimeout(() => {
    slot.idleTimer = null;
    if (!slot.busy && !slot.activeJob) {
      destroySlot(slot);
    }
  }, WORKER_IDLE_MS);
}

function drainQueueWithPreTransferError(): void {
  while (pendingQueue.length > 0) {
    const q = pendingQueue.shift()!;
    q.reject(new Error(PRE_TRANSFER_ERR));
  }
}

function runJobOnSlot(slot: WorkerSlot, job: QueuedJob): void {
  clearSlotIdleTimer(slot);
  slot.busy = true;
  const timer = setTimeout(() => {
    if (slot.activeJob?.id === job.id) {
      const expired = slot.activeJob;
      slot.activeJob = null;
      destroySlot(slot);
      expired.reject(new Error(WORKER_UNAVAILABLE_ERR));
      pumpQueue();
    }
  }, WORKER_JOB_TIMEOUT_MS);

  slot.activeJob = {
    id: job.id,
    resolve: job.resolve,
    reject: job.reject,
    timer,
  };

  try {
    slot.worker.postMessage(job.payload, job.transfer);
  } catch {
    const failed = slot.activeJob;
    slot.activeJob = null;
    clearTimeout(timer);
    const hadSucceeded = slot.hasSucceeded;
    destroySlot(slot);
    if (!hadSucceeded && slots.length === 0) {
      workerPermanentlyFailed = true;
      drainQueueWithPreTransferError();
    } else {
      pumpQueue();
    }
    failed?.reject(new Error(PRE_TRANSFER_ERR));
  }
}

function createSlot(): WorkerSlot | null {
  if (workerPermanentlyFailed || typeof Worker === 'undefined') return null;
  try {
    // Vite `?worker` emits a classic IIFE worker in production (Chrome 66 / Android 7-9 safe)
    const worker = new ComputeWorker();
    const slot: WorkerSlot = {
      worker,
      busy: false,
      hasSucceeded: false,
      idleTimer: null,
      activeJob: null,
    };

    worker.onmessage = (event: MessageEvent<ComputeWorkerResponse>) => {
      const msg = event.data;
      const active = slot.activeJob;
      if (!active || !msg || msg.id !== active.id) return;
      slot.activeJob = null;
      clearTimeout(active.timer);
      slot.hasSucceeded = true;

      if (msg.ok && msg.buffer !== undefined) {
        active.resolve(msg.buffer);
      } else if (msg.ok && msg.result !== undefined) {
        active.resolve(msg.result);
      } else {
        active.reject(new Error(msg.error || 'COMPUTE_WORKER_FAILED'));
      }

      if (pendingQueue.length > 0) {
        const next = pendingQueue.shift()!;
        runJobOnSlot(slot, next);
      } else {
        slot.busy = false;
        scheduleSlotIdleDispose(slot);
      }
    };

    const handleFatal = () => {
      const active = slot.activeJob;
      const hadSucceeded = slot.hasSucceeded;
      slot.activeJob = null;
      if (active) clearTimeout(active.timer);
      destroySlot(slot);

      if (!hadSucceeded && slots.length === 0) {
        workerPermanentlyFailed = true;
        drainQueueWithPreTransferError();
      } else {
        pumpQueue();
      }

      active?.reject(new Error(WORKER_UNAVAILABLE_ERR));
    };

    worker.onerror = handleFatal;
    worker.onmessageerror = handleFatal;

    slots.push(slot);
    return slot;
  } catch {
    if (slots.length === 0) {
      workerPermanentlyFailed = true;
    }
    return null;
  }
}

function pumpQueue(): void {
  while (pendingQueue.length > 0) {
    let free = slots.find((s) => !s.busy) ?? null;
    if (!free && slots.length < MAX_WORKERS) {
      free = createSlot();
    }
    if (!free) {
      if (slots.length === 0 && workerPermanentlyFailed) {
        drainQueueWithPreTransferError();
      }
      return;
    }
    const next = pendingQueue.shift()!;
    runJobOnSlot(free, next);
  }
}

function submitToPoolAny<T>(
  buildRequest: (id: number) => ComputeWorkerRequest,
  transfer: Transferable[]
): Promise<T> {
  if (workerPermanentlyFailed || typeof Worker === 'undefined') {
    return Promise.reject(new Error(PRE_TRANSFER_ERR));
  }

  return new Promise<T>((resolve, reject) => {
    const id = nextJobId++;
    const job: QueuedJob = {
      id,
      payload: buildRequest(id),
      transfer,
      resolve: resolve as (v: unknown) => void,
      reject,
    };

    let free = slots.find((s) => !s.busy) ?? null;
    if (!free && slots.length < MAX_WORKERS) {
      free = createSlot();
    }

    if (free) {
      runJobOnSlot(free, job);
      return;
    }

    if (slots.length === 0) {
      reject(new Error(PRE_TRANSFER_ERR));
      return;
    }

    pendingQueue.push(job);
  });
}

function submitToPool(
  buildRequest: (id: number) => ComputeWorkerRequest,
  transfer: Transferable[]
): Promise<ArrayBuffer> {
  return submitToPoolAny<ArrayBuffer>(buildRequest, transfer);
}

export function disposeComputeWorkers(): void {
  drainQueueWithPreTransferError();
  while (slots.length > 0) {
    const slot = slots[0];
    const active = slot.activeJob;
    slot.activeJob = null;
    if (active) {
      clearTimeout(active.timer);
      active.reject(new Error(WORKER_UNAVAILABLE_ERR));
    }
    destroySlot(slot);
  }
}

/**
 * Off-thread UPNG palette quantization (`UPNG.encode`), transferring RGBA zero-copy
 * and automatically falling back to main-thread execution if Web Workers are unavailable.
 */
export async function upngEncodeAsync(
  rgba: Uint8ClampedArray | Uint8Array | ArrayBuffer,
  width: number,
  height: number,
  cnum: number
): Promise<ArrayBuffer> {
  const rgbaBuffer = toOwnedArrayBuffer(rgba);
  try {
    return await submitToPool(
      (id) => ({ id, type: 'upngEncode', rgbaBuffer, width, height, cnum }),
      [rgbaBuffer]
    );
  } catch (err) {
    if (err instanceof Error && err.message === PRE_TRANSFER_ERR) {
      await yieldMainThread();
      return encodeUpngCore(rgbaBuffer, width, height, cnum);
    }
    throw err;
  }
}

/**
 * Off-thread GIF89a 256-color Floyd-Steinberg + LZW encoding, transferring RGBA zero-copy
 * and automatically falling back to main-thread execution if Web Workers are unavailable.
 */
export async function encodeGif89aAsync(
  rgba: Uint8ClampedArray | Uint8Array | ArrayBuffer,
  width: number,
  height: number
): Promise<ArrayBuffer> {
  const rgbaBuffer = toOwnedArrayBuffer(rgba);
  try {
    return await submitToPool(
      (id) => ({ id, type: 'gifEncode', rgbaBuffer, width, height }),
      [rgbaBuffer]
    );
  } catch (err) {
    if (err instanceof Error && err.message === PRE_TRANSFER_ERR) {
      await yieldMainThread();
      return encodeGif89aCore(new Uint8ClampedArray(rgbaBuffer), width, height);
    }
    throw err;
  }
}

/**
 * Off-thread DocScanner perspective homography Catmull-Rom pixel warp (`Uint8ClampedArray` -> `Uint8ClampedArray`),
 * transferring buffers zero-copy with automatic main-thread fallback.
 */
export async function warpPerspectivePixelsAsync(
  srcData: Uint8ClampedArray | ArrayBuffer,
  sw: number,
  sh: number,
  dstW: number,
  dstH: number,
  homography: readonly number[]
): Promise<Uint8ClampedArray> {
  const rgbaBuffer = toOwnedArrayBuffer(srcData);
  const hArr = Array.isArray(homography) ? homography.slice() : Array.from(homography);
  try {
    const outBuf = await submitToPool(
      (id) => ({
        id,
        type: 'warpPerspective',
        rgbaBuffer,
        sw,
        sh,
        dstW,
        dstH,
        homography: hArr,
      }),
      [rgbaBuffer]
    );
    return new Uint8ClampedArray(outBuf);
  } catch (err) {
    if (err instanceof Error && err.message === PRE_TRANSFER_ERR) {
      await yieldMainThread();
      return warpPerspectivePixelsCore(
        new Uint8ClampedArray(rgbaBuffer),
        sw,
        sh,
        dstW,
        dstH,
        hArr
      );
    }
    throw err;
  }
}

/**
 * Off-thread DocScanner 4-stage adaptive scan filter (`Uint8ClampedArray` -> `Uint8ClampedArray`),
 * transferring buffers zero-copy with per-worker single-entry cache for slider/filter responsiveness
 * and automatic main-thread fallback.
 */
export async function applyScanFilterPixelsAsync(
  rawData: Uint8ClampedArray | ArrayBuffer,
  width: number,
  height: number,
  filter: ComputeScanFilterId,
  strength = 60,
  cacheKey?: number
): Promise<Uint8ClampedArray> {
  const rgbaBuffer = toOwnedArrayBuffer(rawData);
  try {
    const outBuf = await submitToPool(
      (id) => ({
        id,
        type: 'scanFilter',
        rgbaBuffer,
        width,
        height,
        filter,
        strength,
        cacheKey,
      }),
      [rgbaBuffer]
    );
    return new Uint8ClampedArray(outBuf);
  } catch (err) {
    if (err instanceof Error && err.message === PRE_TRANSFER_ERR) {
      await yieldMainThread();
      return applyScanFilterPixelsCore(
        new Uint8ClampedArray(rgbaBuffer),
        width,
        height,
        filter,
        strength
      ).data;
    }
    throw err;
  }
}

/**
 * Off-thread 2-pass + closed-loop multi-frame video watermark matte estimation.
 */
export async function estimateVideoWatermarkMatteAsync(
  samples: Uint8ClampedArray[],
  padding: RoiPadding,
  options: VideoMatteEstimateOptions
): Promise<VideoWatermarkMatteResult> {
  const sampleBuffers = samples.map((s) => toOwnedArrayBuffer(s));
  try {
    return await submitToPoolAny<VideoWatermarkMatteResult>(
      (id) => ({ id, type: 'videoWmMatte', sampleBuffers, padding, options }),
      sampleBuffers
    );
  } catch (err) {
    if (err instanceof Error && err.message === PRE_TRANSFER_ERR) {
      await yieldMainThread();
      return estimateVideoWatermarkMatte(
        sampleBuffers.map((b) => new Uint8ClampedArray(b)),
        padding,
        options
      );
    }
    throw err;
  }
}

/**
 * Off-thread Douyin/TikTok-style jumping watermark segment detection.
 */
export async function detectJumpingWatermarkSegmentsAsync(
  thumbFrames: Array<{ t: number; rgba: Uint8ClampedArray }>,
  thumbW: number,
  thumbH: number,
  videoW: number,
  videoH: number,
  anchorBox: { x: number; y: number; w: number; h: number; anchorTime: number },
  duration: number
): Promise<AutoJumpSegment[]> {
  const frameTimes = thumbFrames.map((f) => f.t);
  const frameBuffers = thumbFrames.map((f) => toOwnedArrayBuffer(f.rgba));
  try {
    return await submitToPoolAny<AutoJumpSegment[]>(
      (id) => ({
        id,
        type: 'videoWmAutoJump',
        frameTimes,
        frameBuffers,
        thumbW,
        thumbH,
        videoW,
        videoH,
        anchorBox,
        duration,
      }),
      frameBuffers
    );
  } catch (err) {
    if (err instanceof Error && err.message === PRE_TRANSFER_ERR) {
      await yieldMainThread();
      return detectJumpingWatermarkSegments(
        frameBuffers.map((b, i) => ({ t: frameTimes[i], rgba: new Uint8ClampedArray(b) })),
        thumbW,
        thumbH,
        videoW,
        videoH,
        anchorBox,
        duration
      );
    }
    throw err;
  }
}

/**
 * Off-thread drifting watermark keyframe trajectory auto-tracker.
 */
export async function trackDriftingWatermarkKeyframesAsync(
  thumbFrames: Array<{ t: number; rgba: Uint8ClampedArray }>,
  thumbW: number,
  thumbH: number,
  videoW: number,
  videoH: number,
  anchorBox: { x: number; y: number; w: number; h: number; anchorTime: number }
): Promise<TrackedKeyframe[]> {
  const frameTimes = thumbFrames.map((f) => f.t);
  const frameBuffers = thumbFrames.map((f) => toOwnedArrayBuffer(f.rgba));
  try {
    return await submitToPoolAny<TrackedKeyframe[]>(
      (id) => ({
        id,
        type: 'videoWmTrackDrift',
        frameTimes,
        frameBuffers,
        thumbW,
        thumbH,
        videoW,
        videoH,
        anchorBox,
      }),
      frameBuffers
    );
  } catch (err) {
    if (err instanceof Error && err.message === PRE_TRANSFER_ERR) {
      await yieldMainThread();
      return trackDriftingWatermarkKeyframes(
        frameBuffers.map((b, i) => ({ t: frameTimes[i], rgba: new Uint8ClampedArray(b) })),
        thumbW,
        thumbH,
        videoW,
        videoH,
        anchorBox
      );
    }
    throw err;
  }
}
