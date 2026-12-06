/// <reference lib="webworker" />
import {
  processFullImageTiledWatermark,
  processWatermarkRoi,
  type WatermarkPolarity,
  type WatermarkRemoveOptions,
} from '../lib/watermarkRemoverCore';

type WorkerRequest =
  | {
      type: 'roi';
      jobId: number;
      rgbaBuffer: ArrayBuffer;
      maskBuffer: ArrayBuffer;
      rw: number;
      rh: number;
      maskW: number;
      maskH: number;
      options: WatermarkRemoveOptions;
    }
  | {
      type: 'tiled';
      jobId: number;
      rgbaBuffer: ArrayBuffer;
      w: number;
      h: number;
      polarity: WatermarkPolarity;
      sensitivity: number;
    };

self.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const msg = event.data;
  try {
    if (msg.type === 'roi') {
      const rgba = new Uint8ClampedArray(msg.rgbaBuffer);
      const roiMask = new Uint8Array(msg.maskBuffer);
      const result = processWatermarkRoi(
        rgba,
        roiMask,
        msg.rw,
        msg.rh,
        msg.maskW,
        msg.maskH,
        msg.options
      );
      self.postMessage(
        {
          ok: true,
          jobId: msg.jobId,
          rgbaBuffer: rgba.buffer,
          result,
        },
        [rgba.buffer]
      );
      return;
    }

    if (msg.type === 'tiled') {
      const rgba = new Uint8ClampedArray(msg.rgbaBuffer);
      const result = processFullImageTiledWatermark(
        rgba,
        msg.w,
        msg.h,
        msg.polarity,
        msg.sensitivity
      );
      self.postMessage(
        {
          ok: true,
          jobId: msg.jobId,
          rgbaBuffer: rgba.buffer,
          result,
        },
        [rgba.buffer]
      );
    }
  } catch (err) {
    self.postMessage({
      ok: false,
      jobId: msg.jobId,
      error: err instanceof Error ? err.message : String(err),
    });
  }
};
