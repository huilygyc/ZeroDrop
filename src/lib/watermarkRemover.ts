/**
 * Async Off-Thread Coordinator for ZeroDrop Smart Watermark Remover.
 *
 * Extracts ONLY the tight padded ROI around the user's painted mask, transfers its
 * raw ArrayBuffer with zero copy to a dedicated Web Worker (keeping the UI 60 FPS),
 * and automatically falls back to synchronous main-thread execution on older WebViews
 * that disallow Web Workers.
 */

import WatermarkWorker from '../workers/watermarkRemover.worker?worker';
import {
  processFullImageTiledWatermark,
  processWatermarkRoi,
  type WatermarkPolarity,
  type WatermarkRemoveMode,
  type WatermarkRemoveOptions,
  type WatermarkRoiResult,
} from './watermarkRemoverCore';

export type { WatermarkPolarity, WatermarkRemoveMode, WatermarkRemoveOptions };

export interface WatermarkRemoveResult extends WatermarkRoiResult {
  /** Tight region updated in source canvas coordinates */
  roi: { x: number; y: number; w: number; h: number };
}

interface PendingJob {
  resolve: (data: { rgba: Uint8ClampedArray; result: WatermarkRoiResult }) => void;
  reject: (err: Error) => void;
}

let workerInstance: Worker | null = null;
let workerFailed = false;
let nextJobId = 1;
const pendingJobs = new Map<number, PendingJob>();

function getWorker(): Worker | null {
  if (workerFailed || typeof Worker === 'undefined') return null;
  if (workerInstance) return workerInstance;
  try {
    // Vite `?worker` builds classic IIFE worker in production (100% compatible with Chrome 66 / Android 7-9!)
    const w = new WatermarkWorker();
    w.onmessage = (event: MessageEvent) => {
      const msg = event.data;
      if (!msg || typeof msg.jobId !== 'number') return;
      const pending = pendingJobs.get(msg.jobId);
      if (!pending) return;
      pendingJobs.delete(msg.jobId);
      if (msg.ok) {
        pending.resolve({
          rgba: new Uint8ClampedArray(msg.rgbaBuffer),
          result: msg.result as WatermarkRoiResult,
        });
      } else {
        pending.reject(new Error(msg.error || 'Worker processing failed'));
      }
    };
    w.onerror = () => {
      workerFailed = true;
      try {
        w.terminate();
      } catch {
        // ignore
      }
      workerInstance = null;
      for (const [, p] of pendingJobs) {
        p.reject(new Error('WORKER_UNAVAILABLE'));
      }
      pendingJobs.clear();
    };
    workerInstance = w;
    return w;
  } catch {
    workerFailed = true;
    return null;
  }
}

export function cancelActiveWatermarkJobs(): void {
  if (workerInstance && pendingJobs.size > 0) {
    workerInstance.terminate();
    workerInstance = null;
    for (const [, p] of pendingJobs) {
      p.reject(new Error('CANCELLED'));
    }
    pendingJobs.clear();
  }
}

export function disposeWatermarkWorker(): void {
  if (workerInstance) {
    workerInstance.terminate();
    workerInstance = null;
  }
  for (const [, p] of pendingJobs) {
    p.reject(new Error('CANCELLED'));
  }
  pendingJobs.clear();
}

/**
 * Removes watermarks or unwanted objects from `canvas` strictly inside `mask` (`> 0`),
 * executing off the main UI thread inside a Web Worker with zero-copy Transferables.
 */
export async function removeWatermarkAsync(
  canvas: HTMLCanvasElement,
  mask: Uint8Array,
  options: WatermarkRemoveOptions
): Promise<WatermarkRemoveResult> {
  const t0 = performance.now();
  const imgW = canvas.width;
  const imgH = canvas.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx || mask.length !== imgW * imgH) {
    return {
      roi: { x: 0, y: 0, w: 0, h: 0 },
      repairedPixels: 0,
      effectiveMode: 'smart',
      elapsedMs: 0,
    };
  }

  // 1. Tight mask bounding box
  let minX = imgW;
  let minY = imgH;
  let maxX = -1;
  let maxY = -1;
  let rawMaskCount = 0;
  for (let y = 0; y < imgH; y++) {
    const row = y * imgW;
    for (let x = 0; x < imgW; x++) {
      if (mask[row + x]) {
        rawMaskCount++;
        if (x < minX) minX = x;
        if (x > maxX) maxX = x;
        if (y < minY) minY = y;
        if (y > maxY) maxY = y;
      }
    }
  }

  if (rawMaskCount === 0 || maxX < minX) {
    return {
      roi: { x: 0, y: 0, w: 0, h: 0 },
      repairedPixels: 0,
      effectiveMode: 'smart',
      elapsedMs: 0,
    };
  }

  const maskW = maxX - minX + 1;
  const maskH = maxY - minY + 1;
  const retryExpand = (options.seedOffset ?? 0) > 0 ? Math.min(80, (options.seedOffset ?? 0) * 32) : 0;

  // 2. Generous search padding around mask (widens slightly on Retry to pull fresh textures!)
  const needsLargePool = options.mode === 'smart' || options.mode === 'auto';
  const padX = needsLargePool
    ? Math.min(260, Math.max(96, Math.round(Math.max(maskW, maskH) * 1.35)) + retryExpand)
    : Math.min(110, Math.max(40, Math.round(Math.max(maskW, maskH) * 0.6)) + (retryExpand >> 1));
  const padY = padX;

  let rx0 = Math.max(0, minX - padX);
  let ry0 = Math.max(0, minY - padY);
  let rx1 = Math.min(imgW - 1, maxX + padX);
  let ry1 = Math.min(imgH - 1, maxY + padY);
  let rw = rx1 - rx0 + 1;
  let rh = ry1 - ry0 + 1;

  if (needsLargePool && rawMaskCount > rw * rh * 0.45) {
    rx0 = Math.max(0, rx0 - 160);
    ry0 = Math.max(0, ry0 - 160);
    rx1 = Math.min(imgW - 1, rx1 + 160);
    ry1 = Math.min(imgH - 1, ry1 + 160);
    rw = rx1 - rx0 + 1;
    rh = ry1 - ry0 + 1;
  }

  const imgData = ctx.getImageData(rx0, ry0, rw, rh);
  const roiMask = new Uint8Array(rw * rh);
  for (let y = 0; y < rh; y++) {
    const srcRow = (ry0 + y) * imgW + rx0;
    const dstRow = y * rw;
    for (let x = 0; x < rw; x++) {
      if (mask[srcRow + x]) roiMask[dstRow + x] = 1;
    }
  }

  const worker = getWorker();
  if (worker) {
    try {
      const jobId = nextJobId++;
      // Copy into dedicated buffers so Transferables detach cleanly
      const rgbaCopy = new Uint8ClampedArray(imgData.data);
      const maskCopy = roiMask.slice();

      const { rgba, result } = await new Promise<{
        rgba: Uint8ClampedArray;
        result: WatermarkRoiResult;
      }>((resolve, reject) => {
        pendingJobs.set(jobId, { resolve, reject });
        try {
          worker.postMessage(
            {
              type: 'roi',
              jobId,
              rgbaBuffer: rgbaCopy.buffer,
              maskBuffer: maskCopy.buffer,
              rw,
              rh,
              maskW,
              maskH,
              options,
            },
            [rgbaCopy.buffer, maskCopy.buffer]
          );
        } catch {
          pendingJobs.delete(jobId);
          workerFailed = true;
          try {
            worker.terminate();
          } catch {
            // ignore
          }
          workerInstance = null;
          reject(new Error('WORKER_UNAVAILABLE'));
        }
      });

      const outData = new ImageData(
        new Uint8ClampedArray(rgba.buffer as ArrayBuffer, rgba.byteOffset, rgba.byteLength),
        rw,
        rh
      );
      ctx.putImageData(outData, rx0, ry0);

      return {
        roi: { x: rx0, y: ry0, w: rw, h: rh },
        repairedPixels: result.repairedPixels,
        effectiveMode: result.effectiveMode,
        elapsedMs: performance.now() - t0,
      };
    } catch (err) {
      if (!(err instanceof Error && err.message === 'WORKER_UNAVAILABLE')) {
        throw err;
      }
      // Graceful fallback to synchronous main-thread execution ONLY when Worker cannot start
    }
  }

  const fallbackRes = processWatermarkRoi(imgData.data, roiMask, rw, rh, maskW, maskH, options);
  ctx.putImageData(imgData, rx0, ry0);
  return {
    roi: { x: rx0, y: ry0, w: rw, h: rh },
    repairedPixels: fallbackRes.repairedPixels,
    effectiveMode: fallbackRes.effectiveMode,
    elapsedMs: performance.now() - t0,
  };
}

/**
 * Full-image tiled semi-transparent watermark sweep (off-thread in Web Worker).
 * Automatically scans and unblends repeating semi-transparent text across the entire canvas!
 */
export async function removeFullImageTiledWatermarkAsync(
  canvas: HTMLCanvasElement,
  polarity: WatermarkPolarity = 'auto',
  sensitivity = 0.68
): Promise<WatermarkRemoveResult> {
  const t0 = performance.now();
  const w = canvas.width;
  const h = canvas.height;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx || w === 0 || h === 0) {
    return {
      roi: { x: 0, y: 0, w: 0, h: 0 },
      repairedPixels: 0,
      effectiveMode: 'translucent',
      elapsedMs: 0,
    };
  }

  const imgData = ctx.getImageData(0, 0, w, h);
  const worker = getWorker();
  if (worker) {
    try {
      const jobId = nextJobId++;
      const rgbaCopy = new Uint8ClampedArray(imgData.data);
      const { rgba, result } = await new Promise<{
        rgba: Uint8ClampedArray;
        result: WatermarkRoiResult;
      }>((resolve, reject) => {
        pendingJobs.set(jobId, { resolve, reject });
        try {
          worker.postMessage(
            {
              type: 'tiled',
              jobId,
              rgbaBuffer: rgbaCopy.buffer,
              w,
              h,
              polarity,
              sensitivity,
            },
            [rgbaCopy.buffer]
          );
        } catch {
          pendingJobs.delete(jobId);
          workerFailed = true;
          try {
            worker.terminate();
          } catch {
            // ignore
          }
          workerInstance = null;
          reject(new Error('WORKER_UNAVAILABLE'));
        }
      });

      if (result.repairedPixels > 0) {
        const outData = new ImageData(
          new Uint8ClampedArray(rgba.buffer as ArrayBuffer, rgba.byteOffset, rgba.byteLength),
          w,
          h
        );
        ctx.putImageData(outData, 0, 0);
      }

      return {
        roi: { x: 0, y: 0, w, h },
        repairedPixels: result.repairedPixels,
        effectiveMode: 'translucent',
        elapsedMs: performance.now() - t0,
      };
    } catch (err) {
      if (!(err instanceof Error && err.message === 'WORKER_UNAVAILABLE')) {
        throw err;
      }
    }
  }

  const res = processFullImageTiledWatermark(imgData.data, w, h, polarity, sensitivity);
  if (res.repairedPixels > 0) {
    ctx.putImageData(imgData, 0, 0);
  }
  return {
    roi: { x: 0, y: 0, w, h },
    repairedPixels: res.repairedPixels,
    effectiveMode: 'translucent',
    elapsedMs: performance.now() - t0,
  };
}
