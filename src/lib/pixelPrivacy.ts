import PixelPrivacyWorker from './pixelPrivacy.worker?worker';
import {
  containerInfo,
  decodeImageForCanvas,
  readBlobBytes,
  scrubImageMetadata,
  stripJpegMetadataLossless,
  stripPngMetadataLossless,
  stripWebpMetadataLossless,
  type DetectedImageFormat,
  type ScrubResult,
} from './metadataScrubber';
import type { AiMetadataReport } from './aiMetadata';
import { processPixelsCore, type PixelJob, type PixelReport } from './pixelPrivacyCore';

export const MAX_PIXEL_PRIVACY_PIXELS = 16_777_216;

export type PrivacyMode = 'standard' | 'deep' | 'strong';
export type { PixelJob, PixelReport };
type Container = ReturnType<typeof containerInfo>;

interface WorkerResponse {
  id: number;
  report?: PixelReport;
  pngBuffer?: ArrayBuffer;
  error?: string;
}

interface Result {
  report: PixelReport;
  blob?: Blob;
}

interface ActiveWorkerJob {
  id: number;
  resolve: (res: Result) => void;
  reject: (err: Error) => void;
  timer: ReturnType<typeof setTimeout>;
}

const WORKER_IDLE_MS = 15_000;
const WORKER_JOB_TIMEOUT_MS = 60_000;

let workerInstance: Worker | null = null;
let workerFailed = false;
let idleTimer: ReturnType<typeof setTimeout> | null = null;
let activeJob: ActiveWorkerJob | null = null;
let nextJobId = 1;

function clearIdleTimer() {
  if (idleTimer !== null) {
    clearTimeout(idleTimer);
    idleTimer = null;
  }
}

function disposeWorker() {
  clearIdleTimer();
  if (workerInstance) {
    try {
      workerInstance.terminate();
    } catch {
      // ignore
    }
    workerInstance = null;
  }
}

function scheduleWorkerIdleDispose() {
  clearIdleTimer();
  if (!workerInstance || activeJob) return;
  idleTimer = setTimeout(() => {
    idleTimer = null;
    if (!activeJob) disposeWorker();
  }, WORKER_IDLE_MS);
}

function getPooledWorker(): Worker | null {
  if (workerFailed || typeof Worker === 'undefined') return null;
  clearIdleTimer();
  if (workerInstance) return workerInstance;
  try {
    // Vite `?worker` emits a classic IIFE worker in production (Chrome 66 / Android 7–9 safe)
    const w = new PixelPrivacyWorker();
    w.onmessage = (event: MessageEvent<WorkerResponse>) => {
      const msg = event.data;
      const pending = activeJob;
      if (!pending || !msg || msg.id !== pending.id) return;
      activeJob = null;
      clearTimeout(pending.timer);
      scheduleWorkerIdleDispose();
      if (msg.error || !msg.report) {
        pending.reject(new Error(msg.error || 'PIXEL_FAILED'));
      } else {
        const blob = msg.pngBuffer
          ? new Blob([msg.pngBuffer], { type: 'image/png' })
          : undefined;
        pending.resolve({ report: msg.report, blob });
      }
    };
    const handleWorkerFatal = () => {
      workerFailed = true;
      disposeWorker();
      const pending = activeJob;
      activeJob = null;
      if (pending) {
        clearTimeout(pending.timer);
        pending.reject(new Error('WORKER_UNAVAILABLE'));
      }
    };
    w.onerror = handleWorkerFatal;
    w.onmessageerror = handleWorkerFatal;
    workerInstance = w;
    return w;
  } catch {
    workerFailed = true;
    return null;
  }
}

function runOnWorker(worker: Worker, job: PixelJob): Promise<Result> {
  return new Promise<Result>((resolve, reject) => {
    const id = nextJobId++;
    const timer = setTimeout(() => {
      if (activeJob?.id === id) {
        activeJob = null;
        disposeWorker();
        reject(new Error('PIXEL_FAILED'));
      }
    }, WORKER_JOB_TIMEOUT_MS);
    activeJob = { id, resolve, reject, timer };
    try {
      worker.postMessage({ id, job }, [job.buffer]);
    } catch {
      activeJob = null;
      clearTimeout(timer);
      workerFailed = true;
      disposeWorker();
      reject(new Error('WORKER_UNAVAILABLE'));
    }
  });
}

async function runOnMainThread(job: PixelJob): Promise<Result> {
  // Yield a frame so Android WebView UI never freezes or triggers ANR
  await new Promise<void>((resolve) => setTimeout(resolve, 0));
  const core = processPixelsCore(job);
  const blob = core.pngBuffer
    ? new Blob([core.pngBuffer], { type: 'image/png' })
    : undefined;
  return { report: core.report, blob };
}

function toOwnedArrayBuffer(bytes: Uint8Array | Uint8ClampedArray): ArrayBuffer {
  if (
    bytes.buffer instanceof ArrayBuffer &&
    bytes.byteOffset === 0 &&
    bytes.byteLength === bytes.buffer.byteLength
  ) {
    return bytes.buffer;
  }
  return bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength) as ArrayBuffer;
}

function checkDimensions(w: number, h: number) {
  if (!w || !h || w * h > MAX_PIXEL_PRIVACY_PIXELS) {
    throw new Error('PIXEL_LIMIT');
  }
}

async function preparePixelJob(
  input: Blob,
  format: DetectedImageFormat,
  info: Container,
  mode: PixelJob['mode'],
  flatten: boolean
): Promise<PixelJob> {
  if (info.animated) throw new Error('ANIMATED_IMAGE');

  const png = format === 'png';
  let width: number;
  let height: number;
  let buffer: ArrayBuffer;
  let orientation = 1;

  if (png) {
    const headerBytes = await readBlobBytes(input.slice(0, 24));
    if (headerBytes.byteLength < 24) throw new Error('PIXEL_FAILED');
    const header = new DataView(
      headerBytes.buffer,
      headerBytes.byteOffset,
      headerBytes.byteLength
    );
    // Validate 8-byte PNG signature + IHDR chunk tag before reading dimensions
    if (
      header.getUint32(0, false) !== 0x89504e47 ||
      header.getUint32(4, false) !== 0x0d0a1a0a ||
      header.getUint32(12, false) !== 0x49484452
    ) {
      throw new Error('PIXEL_FAILED');
    }
    width = header.getUint32(16, false);
    height = header.getUint32(20, false);
    checkDimensions(width, height);
    const fullBytes = await readBlobBytes(input);
    buffer = toOwnedArrayBuffer(fullBytes);
    orientation = info.orientation;
  } else {
    // Strip EXIF losslessly BEFORE decoding rotated JPEG / WebP so browsers cannot
    // ignore WebP EXIF or double-rotate, then bake orientation manually in pixelPrivacyCore.
    let decodeBlob: Blob = input;
    if (info.orientation !== 1 && (format === 'jpeg' || format === 'webp')) {
      const rawBytes = await readBlobBytes(input);
      const stripped =
        format === 'jpeg'
          ? stripJpegMetadataLossless(rawBytes)
          : stripWebpMetadataLossless(rawBytes);
      if (stripped) {
        decodeBlob = stripped.blob;
        orientation = info.orientation;
      }
    }
    const decoded = await decodeImageForCanvas(decodeBlob);
    const canvas = document.createElement('canvas');
    try {
      width = decoded.width;
      height = decoded.height;
      checkDimensions(width, height);
      canvas.width = width;
      canvas.height = height;
      const ctx = canvas.getContext('2d');
      if (!ctx) throw new Error('DECODE_FAILED');
      ctx.drawImage(decoded.source, 0, 0);
      const imgData = ctx.getImageData(0, 0, width, height).data;
      buffer = toOwnedArrayBuffer(imgData);
    } finally {
      decoded.close();
      canvas.width = 0;
      canvas.height = 0;
    }
  }

  return { mode, flatten, png, width, height, buffer, orientation };
}

// Keep at most one full-resolution decode/encode alive during batch inspection.
let queue = Promise.resolve();

function run(
  input: Blob,
  format: DetectedImageFormat,
  info: Container,
  mode: PixelJob['mode'],
  flatten = false,
  signal?: AbortSignal
): Promise<Result> {
  if (signal?.aborted) {
    return Promise.reject(new Error('ABORTED'));
  }
  const result = queue.then(async () => {
    if (signal?.aborted) throw new Error('ABORTED');

    const job = await preparePixelJob(input, format, info, mode, flatten);
    if (signal?.aborted) throw new Error('ABORTED');

    const worker = getPooledWorker();
    if (worker) {
      try {
        return await runOnWorker(worker, job);
      } catch (err) {
        if (err instanceof Error && err.message === 'WORKER_UNAVAILABLE') {
          // Worker crashed / unsupported: rebuild transferred buffer and run main-thread fallback
          if (signal?.aborted) throw new Error('ABORTED');
          const fallbackJob = await preparePixelJob(input, format, info, mode, flatten);
          return runOnMainThread(fallbackJob);
        }
        throw err;
      }
    }
    return runOnMainThread(job);
  });
  queue = result.then(
    () => undefined,
    () => undefined
  );
  return result;
}

export async function inspectPixels(
  input: Blob,
  format: DetectedImageFormat,
  info: Container,
  signal?: AbortSignal
): Promise<PixelReport | null> {
  try {
    return (await run(input, format, info, 'inspect', false, signal)).report;
  } catch (err) {
    if (err instanceof Error && err.message === 'ABORTED') throw err;
    return null;
  }
}

export const inspectPixelPrivacy = inspectPixels;

export type PngPrivacyCheck = 'no-marker' | 'removed' | 'animated';

// Work from the raw channels before any canvas draw, crop or rotation can hide
// a marker while leaving its payload in the output. Do not flatten APNG frames.
export async function scrubWorkflowPng(file: File): Promise<{
  blob: Blob;
  lossless: boolean;
  check: PngPrivacyCheck;
}> {
  const bytes = await readBlobBytes(file);
  const info = containerInfo(bytes, 'png');
  const stripped = stripPngMetadataLossless(bytes);
  if (!stripped) throw new Error('PIXEL_FAILED');
  if (info.animated) {
    if (info.orientation !== 1) throw new Error('ANIMATED_IMAGE');
    return { blob: stripped.blob, lossless: true, check: 'animated' };
  }
  const { blob, report } = await run(stripped.blob, 'png', info, 'auto');
  if (!blob) {
    if (info.orientation !== 1) {
      const baked = await scrubImageMetadata(file);
      return { blob: baked.blob, lossless: baked.lossless, check: 'no-marker' };
    }
    return { blob: stripped.blob, lossless: true, check: 'no-marker' };
  }
  const verified = await run(blob, 'png', { ...info, orientation: 1 }, 'inspect');
  if (verified.report.signatures.length) throw new Error('PIXEL_FAILED');
  return { blob, lossless: false, check: report.signatures.length ? 'removed' : 'no-marker' };
}

export async function cleanImage(
  file: File,
  report: AiMetadataReport,
  mode: PrivacyMode,
  flatten: boolean
): Promise<ScrubResult> {
  if (mode === 'standard') return scrubImageMetadata(file);
  const { blob } = await run(
    file,
    report.format,
    report.container,
    mode,
    mode === 'strong' && flatten
  );
  if (!blob) {
    // Smart Deep mode: no stealth marker found -> delegate to scrubImageMetadata()
    // (lossless strip for upright images, format-preserving 0.95 orientation bake for rotated JPEG/WebP/PNG)
    if (mode === 'deep') return scrubImageMetadata(file);
    throw new Error('PIXEL_FAILED');
  }
  return {
    blob,
    format: 'png',
    lossless: false,
    removedSegments: [],
    removedBytes: Math.max(0, file.size - blob.size),
  };
}

export const cleanPixelPrivacy = cleanImage;
