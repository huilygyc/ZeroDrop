import { scrubImageMetadata, type DetectedImageFormat, type ScrubResult, containerInfo, stripPngMetadataLossless } from './metadataScrubber';
import type { AiMetadataReport } from './aiMetadata';

export type PrivacyMode = 'standard' | 'deep' | 'strong';
export interface PixelReport { signatures: string[]; transparent: boolean }
type Container = ReturnType<typeof containerInfo>;
export interface PixelJob {
  mode: 'inspect' | 'auto' | 'deep' | 'strong';
  flatten: boolean;
  png: boolean;
  buffer: ArrayBuffer;
  width: number;
  height: number;
  orientation: number;
}
interface Result { report: PixelReport; blob?: Blob; error?: boolean }

// Blob.arrayBuffer is missing on older Android WebViews.
function readBytes(input: Blob) {
  return typeof input.arrayBuffer === 'function' ? input.arrayBuffer() : new Response(input).arrayBuffer();
}

// Keep at most one full-resolution decode/encode alive during batch inspection.
let queue = Promise.resolve();
function run(input: Blob, format: DetectedImageFormat, info: Container,
  mode: PixelJob['mode'], flatten = false) {
  const result = queue.then(async () => {
    if (info.animated) throw new Error('ANIMATED_IMAGE');
    const check = (w: number, h: number) => {
      if (!w || !h || w * h > 16777216) throw new Error('PIXEL_LIMIT');
    };
    let width: number, height: number, buffer: ArrayBuffer;
    const png = format === 'png';
    if (png) {
      const header = new DataView(await readBytes(input.slice(0, 24)));
      width = header.getUint32(16);
      height = header.getUint32(20);
      check(width, height);
      buffer = await readBytes(input);
    } else {
      const bitmap = await createImageBitmap(input);
      const canvas = document.createElement('canvas');
      try {
        width = bitmap.width;
        height = bitmap.height;
        check(width, height);
        canvas.width = width;
        canvas.height = height;
        const ctx = canvas.getContext('2d');
        if (!ctx) throw new Error('DECODE_FAILED');
        ctx.drawImage(bitmap, 0, 0);
        buffer = ctx.getImageData(0, 0, width, height).data.buffer;
      } finally {
        bitmap.close();
        canvas.width = canvas.height = 0;
      }
    }
    const worker = new Worker(new URL('./pixelPrivacy.worker.ts', import.meta.url), { type: 'module' });
    let timer: number | undefined;
    try {
      return await new Promise<Result>((resolve, reject) => {
        const fail = () => reject(new Error('PIXEL_FAILED'));
        timer = window.setTimeout(fail, 60000);
        worker.onerror = fail;
        worker.onmessage = (e: MessageEvent<Result>) => e.data.error ? fail() : resolve(e.data);
        const job: PixelJob = { mode, flatten, png, width, height, buffer, orientation: png ? info.orientation : 1 };
        worker.postMessage(job, [buffer]);
      });
    } finally {
      clearTimeout(timer);
      worker.terminate();
    }
  });
  queue = result.then(() => undefined, () => undefined);
  return result;
}

export async function inspectPixels(input: Blob, format: DetectedImageFormat, info: Container) {
  try {
    return (await run(input, format, info, 'inspect')).report;
  } catch {
    return null;
  }
}

export type PngPrivacyCheck = 'no-marker' | 'removed' | 'animated';

// Work from the raw channels before any canvas draw, crop or rotation can hide
// a marker while leaving its payload in the output. Do not flatten APNG frames.
export async function scrubWorkflowPng(file: File): Promise<{
  blob: Blob; lossless: boolean; check: PngPrivacyCheck;
}> {
  const bytes = new Uint8Array(await readBytes(file));
  const info = containerInfo(bytes, 'png');
  const stripped = stripPngMetadataLossless(bytes);
  if (!stripped) throw new Error('PIXEL_FAILED');
  if (info.animated) {
    if (info.orientation !== 1) throw new Error('ANIMATED_IMAGE');
    return { blob: stripped.blob, lossless: true, check: 'animated' };
  }
  const { blob, report } = await run(stripped.blob, 'png', info, 'auto');
  if (!blob) return { blob: stripped.blob, lossless: true, check: 'no-marker' };
  const verified = await run(blob, 'png', { ...info, orientation: 1 }, 'inspect');
  if (verified.report.signatures.length) throw new Error('PIXEL_FAILED');
  return { blob, lossless: false, check: report.signatures.length ? 'removed' : 'no-marker' };
}

export async function cleanImage(file: File, report: AiMetadataReport, mode: PrivacyMode,
  flatten: boolean): Promise<ScrubResult> {
  if (mode === 'standard') return scrubImageMetadata(file);
  const { blob } = await run(file, report.format, report.container, mode, mode === 'strong' && flatten);
  if (!blob) throw new Error('PIXEL_FAILED');
  return { blob, format: 'png', lossless: false, removedSegments: [],
    removedBytes: Math.max(0, file.size - blob.size) };
}
