/// <reference lib="webworker" />
import { processPixelsCore, type PixelJob } from './pixelPrivacyCore';

interface WorkerRequest {
  id: number;
  job: PixelJob;
}

self.onmessage = (event: MessageEvent<WorkerRequest>) => {
  const { id, job } = event.data;
  try {
    const result = processPixelsCore(job);
    if (result.pngBuffer) {
      self.postMessage(
        { id, report: result.report, pngBuffer: result.pngBuffer },
        [result.pngBuffer]
      );
    } else {
      self.postMessage({ id, report: result.report });
    }
  } catch (err) {
    self.postMessage({
      id,
      error: err instanceof Error && err.message ? err.message : 'PIXEL_FAILED',
    });
  }
};
