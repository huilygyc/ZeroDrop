import * as pdfjsLib from 'pdfjs-dist/legacy/build/pdf.mjs';
import { PDFDocument, degrees, type PDFImage, type PDFPage } from 'pdf-lib';
import PdfWorker from './pdf.worker?worker';

interface SharedPdfWorkerEntry {
  worker: pdfjsLib.PDFWorker;
  port: Worker;
  ready: boolean;
  failedError: Error | null;
  failListeners: Set<(err: Error) => void>;
  fail: (err: Error) => void;
}

const PDF_WORKER_STARTUP_TIMEOUT_MS = 20000;

let sharedWorkerEntry: SharedPdfWorkerEntry | null = null;

function resetSharedPdfWorker(targetPort?: Worker | null): void {
  if (targetPort && sharedWorkerEntry?.port !== targetPort) {
    return;
  }
  const entry = sharedWorkerEntry;
  sharedWorkerEntry = null;
  if (!entry) return;

  if (pdfjsLib.GlobalWorkerOptions.workerPort === entry.port) {
    pdfjsLib.GlobalWorkerOptions.workerPort = null;
  }
  if (!entry.worker.destroyed) {
    try {
      entry.worker.destroy();
    } catch {
      // ignore
    }
  }
  try {
    entry.port.terminate();
  } catch {
    // ignore
  }
}

function getSharedPdfWorkerEntry(): SharedPdfWorkerEntry | undefined {
  if (typeof Worker === 'undefined') return undefined;
  if (sharedWorkerEntry && !sharedWorkerEntry.failedError && !sharedWorkerEntry.worker.destroyed) {
    return sharedWorkerEntry;
  }
  resetSharedPdfWorker();

  let port: Worker | null = null;
  try {
    port = new PdfWorker();
    pdfjsLib.GlobalWorkerOptions.workerPort = port;
    const worker = new pdfjsLib.PDFWorker({ port: port as unknown as null });

    const entry: SharedPdfWorkerEntry = {
      worker,
      port,
      ready: false,
      failedError: null,
      failListeners: new Set(),
      fail(err: Error) {
        if (entry.failedError) return;
        entry.failedError = err;
        resetSharedPdfWorker(entry.port);
        const listeners = Array.from(entry.failListeners);
        entry.failListeners.clear();
        for (const listener of listeners) {
          try {
            listener(err);
          } catch {
            // ignore
          }
        }
      },
    };

    const onFirstMessage = () => {
      entry.ready = true;
      port?.removeEventListener('message', onFirstMessage);
    };
    const onWorkerError = (ev: Event) => {
      if (typeof ev.preventDefault === 'function') {
        ev.preventDefault();
      }
      const msg =
        'message' in ev && typeof (ev as ErrorEvent).message === 'string' && (ev as ErrorEvent).message
          ? `: ${(ev as ErrorEvent).message}`
          : '';
      entry.fail(
        new Error(
          `PDF worker failed to load${msg}. If you are offline, reload once while online so offline assets can finish caching.`
        )
      );
    };

    port.addEventListener('message', onFirstMessage);
    port.addEventListener('error', onWorkerError);
    port.addEventListener('messageerror', onWorkerError);

    sharedWorkerEntry = entry;
    return entry;
  } catch {
    if (port) {
      if (pdfjsLib.GlobalWorkerOptions.workerPort === port) {
        pdfjsLib.GlobalWorkerOptions.workerPort = null;
      }
      try {
        port.terminate();
      } catch {
        // ignore
      }
    }
    sharedWorkerEntry = null;
    return undefined;
  }
}

export { pdfjsLib };

/**
 * Safely opens a PDF with pdfjs-dist by cloning the underlying bytes first,
 * since pdf.js transfers the ArrayBuffer to its Web Worker (detaching the original).
 * Uses a Vite-transpiled ES2018 IIFE Worker (no module worker / Promise.withResolvers crash on older WebViews)
 * and fails cleanly instead of hanging forever if the worker script cannot load (e.g. offline without SW cache).
 */
export async function openPdfForRender(
  bytes: ArrayBuffer | Uint8Array
): Promise<pdfjsLib.PDFDocumentProxy> {
  const copy = bytes instanceof Uint8Array ? bytes.slice() : new Uint8Array(bytes.slice(0));
  const entry = getSharedPdfWorkerEntry();
  const loadingTask = pdfjsLib.getDocument(
    entry ? { data: copy, worker: entry.worker } : { data: copy }
  );
  if (!entry) {
    return loadingTask.promise;
  }

  let cleanupGuard: (() => void) | undefined;
  const workerGuard = new Promise<never>((_resolve, reject) => {
    if (entry.failedError) {
      reject(entry.failedError);
      return;
    }

    const onFail = (err: Error) => reject(err);
    entry.failListeners.add(onFail);

    let startupTimer: ReturnType<typeof setTimeout> | null = null;
    if (!entry.ready) {
      startupTimer = setTimeout(() => {
        if (!entry.ready && !entry.failedError) {
          entry.fail(
            new Error(
              'PDF worker initialization timed out. If you are offline, reload once while online so offline assets can finish caching.'
            )
          );
        }
      }, PDF_WORKER_STARTUP_TIMEOUT_MS);
    }

    cleanupGuard = () => {
      entry.failListeners.delete(onFail);
      if (startupTimer !== null) {
        clearTimeout(startupTimer);
      }
    };
  });

  try {
    return await Promise.race([loadingTask.promise, workerGuard]);
  } catch (err) {
    if (entry.failedError) {
      loadingTask.promise.catch(() => {});
      void loadingTask.destroy().catch(() => {});
    }
    throw err;
  } finally {
    cleanupGuard?.();
  }
}

export async function renderPdfPageToCanvas(
  pdfDoc: pdfjsLib.PDFDocumentProxy,
  pageNumber: number,
  scale: number,
  maxSidePx?: number
): Promise<{ canvas: HTMLCanvasElement; width: number; height: number }> {
  const page = await pdfDoc.getPage(pageNumber);
  try {
    let effScale = scale;
    if (maxSidePx && maxSidePx > 0) {
      const baseVp = page.getViewport({ scale: 1 });
      const longest = Math.max(1, baseVp.width, baseVp.height);
      if (longest * effScale > maxSidePx) {
        effScale = maxSidePx / longest;
      }
    }
    const viewport = page.getViewport({ scale: Math.max(0.05, effScale) });
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.floor(viewport.width));
    canvas.height = Math.max(1, Math.floor(viewport.height));

    const ctx = canvas.getContext('2d');
    if (!ctx) {
      canvas.width = 0;
      canvas.height = 0;
      throw new Error('Canvas 2D context unavailable');
    }

    // Ensure opaque white page background
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, canvas.width, canvas.height);

    await page.render({
      canvasContext: ctx,
      viewport,
    }).promise;

    return { canvas, width: canvas.width, height: canvas.height };
  } finally {
    page.cleanup();
  }
}

/**
 * Loads a PDF into pdf-lib WITHOUT silently corrupting owner-locked / encrypted PDFs.
 * - Unencrypted PDFs load losslessly as full vector PDFs.
 * - Owner-locked / encrypted PDFs (very common in Chinese e-invoices & bank receipts) or malformed
 *   XRef PDFs are transparently rasterized via pdf.js into a crisp, visually-upright, unencrypted PDFDocument.
 */
export async function loadEditablePdfDocument(
  bytes: Uint8Array,
  options?: {
    maxSidePx?: number;
    scale?: number;
    jpegQuality?: number;
    onProgress?: (page: number, total: number) => void;
  }
): Promise<{ pdfDoc: PDFDocument; rasterized: boolean }> {
  try {
    const doc = await PDFDocument.load(bytes, {
      ignoreEncryption: false,
      throwOnInvalidObject: false,
    });
    if (!doc.isEncrypted) {
      return { pdfDoc: doc, rasterized: false };
    }
  } catch {
    // Encrypted or malformed for pdf-lib: fall back to crisp pdf.js rendering below
  }

  const maxSidePx = options?.maxSidePx ?? 2400;
  const scale = options?.scale ?? 2.0;
  const jpegQuality = options?.jpegQuality ?? 0.92;

  const renderDoc = await openPdfForRender(bytes);
  try {
    const outDoc = await PDFDocument.create();
    const total = renderDoc.numPages;

    for (let p = 1; p <= total; p++) {
      const page = await renderDoc.getPage(p);
      let baseW = 595.28;
      let baseH = 841.89;
      try {
        const vp = page.getViewport({ scale: 1 });
        baseW = Math.max(72, vp.width);
        baseH = Math.max(72, vp.height);
      } finally {
        page.cleanup();
      }

      const { canvas } = await renderPdfPageToCanvas(renderDoc, p, scale, maxSidePx);
      let jpgBytes: Uint8Array;
      try {
        const jpgBlob = await new Promise<Blob>((resolve, reject) => {
          canvas.toBlob(
            (b) => (b ? resolve(b) : reject(new Error('PDF rasterize encode failed'))),
            'image/jpeg',
            jpegQuality
          );
        });
        jpgBytes = new Uint8Array(await jpgBlob.arrayBuffer());
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }

      const embedded = await outDoc.embedJpg(jpgBytes);
      const outPage = outDoc.addPage([baseW, baseH]);
      outPage.drawImage(embedded, { x: 0, y: 0, width: baseW, height: baseH });
      options?.onProgress?.(p, total);
      await new Promise((r) => setTimeout(r, 0));
    }

    return { pdfDoc: outDoc, rasterized: true };
  } finally {
    await renderDoc.destroy();
  }
}

/**
 * Returns the visual (upright) page dimensions in PDF points after accounting for page /Rotate (90/270 swaps W/H).
 */
export function getVisualPageSize(page: PDFPage): { width: number; height: number; rotation: number } {
  const { width: pw, height: ph } = page.getSize();
  const rot = ((Math.round(page.getRotation().angle) % 360) + 360) % 360;
  if (rot === 90 || rot === 270) {
    return { width: ph, height: pw, rotation: rot };
  }
  return { width: pw, height: ph, rotation: rot };
}

/**
 * Draws an image onto a pdf-lib page using visual upright top-down coordinates (matching pdf.js canvas preview),
 * compensating exactly for 0° / 90° / 180° / 270° page rotation so signatures and watermarks never land sideways or shifted.
 */
export function drawImageInVisualCoords(
  page: PDFPage,
  image: PDFImage,
  box: { x: number; y: number; width: number; height: number }
): void {
  const { width: pw, height: ph } = page.getSize();
  const rot = ((Math.round(page.getRotation().angle) % 360) + 360) % 360;
  const { x: vx, y: vy, width: dw, height: dh } = box;

  if (rot === 90) {
    page.drawImage(image, {
      x: vy + dh,
      y: vx,
      width: dw,
      height: dh,
      rotate: degrees(90),
    });
  } else if (rot === 180) {
    page.drawImage(image, {
      x: pw - vx,
      y: vy + dh,
      width: dw,
      height: dh,
      rotate: degrees(180),
    });
  } else if (rot === 270) {
    page.drawImage(image, {
      x: pw - (vy + dh),
      y: ph - vx,
      width: dw,
      height: dh,
      rotate: degrees(270),
    });
  } else {
    page.drawImage(image, {
      x: vx,
      y: ph - vy - dh,
      width: dw,
      height: dh,
    });
  }
}

/**
 * Renders a memory-safe, dimension-capped JPEG Blob thumbnail and immediately releases GPU canvas RAM.
 */
export async function renderPdfThumbnailBlob(
  pdfDoc: pdfjsLib.PDFDocumentProxy,
  pageNumber: number,
  maxSidePx = 280
): Promise<Blob> {
  const { canvas } = await renderPdfPageToCanvas(pdfDoc, pageNumber, 0.45, maxSidePx);
  try {
    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('Thumbnail encode failed'))),
        'image/jpeg',
        0.76
      );
    });
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export interface DiagonalWatermarkConfig {
  text: string;
  fontSize: number;
  opacity: number;
  angle: number; // degrees, e.g. -35
  color: string;
  spacing: number; // multiplier 1.0 - 3.0
}

/**
 * Renders a crisp transparent diagonal tiled watermark layer onto an offscreen Canvas.
 * Supports full CJK (Chinese/Japanese/Korean), Latin, and Emoji natively without loading giant font files.
 */
export function drawDiagonalWatermarkOnContext(
  ctx: CanvasRenderingContext2D,
  width: number,
  height: number,
  config: DiagonalWatermarkConfig,
  scaleFactor = 1
): void {
  const text = config.text.trim();
  if (!text) return;

  ctx.save();
  const scaledFontSize = Math.max(10, config.fontSize * scaleFactor);
  ctx.font = `600 ${scaledFontSize}px "PingFang SC", "Microsoft YaHei", "Hiragino Sans GB", "Noto Sans CJK SC", "Inter", system-ui, sans-serif`;
  ctx.fillStyle = config.color;
  ctx.globalAlpha = Math.max(0.03, Math.min(1, config.opacity));
  ctx.textAlign = 'center';
  ctx.textBaseline = 'middle';

  const metrics = ctx.measureText(text);
  const textWidth = Math.max(metrics.width, scaledFontSize * 3);
  const stepX = textWidth + scaledFontSize * 2.4 * config.spacing;
  const stepY = scaledFontSize * 4.2 * config.spacing;

  // Rotate around center and cover entire bounding diagonal
  ctx.translate(width / 2, height / 2);
  ctx.rotate((config.angle * Math.PI) / 180);

  const diagonal = Math.hypot(width, height) * 1.15;
  const halfDiag = diagonal / 2;

  let rowIdx = 0;
  for (let y = -halfDiag; y <= halfDiag; y += stepY) {
    const xOffset = (rowIdx % 2) * (stepX / 2);
    for (let x = -halfDiag - stepX; x <= halfDiag + stepX; x += stepX) {
      ctx.fillText(text, x + xOffset, y);
    }
    rowIdx += 1;
  }

  ctx.restore();
}

export async function generateWatermarkOverlayPng(
  pageWidthPt: number,
  pageHeightPt: number,
  config: DiagonalWatermarkConfig
): Promise<Uint8Array> {
  // 2x high-DPI crisp rasterization capped at reasonable dimensions to avoid memory spikes
  const maxDim = 2200;
  const baseScale = 2;
  const rawW = pageWidthPt * baseScale;
  const rawH = pageHeightPt * baseScale;
  const clampScale = Math.min(1, maxDim / Math.max(rawW, rawH));
  const finalScale = baseScale * clampScale;

  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(pageWidthPt * finalScale));
  canvas.height = Math.max(1, Math.round(pageHeightPt * finalScale));

  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable');

    drawDiagonalWatermarkOnContext(ctx, canvas.width, canvas.height, config, finalScale);

    const blob = await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('Failed to export watermark layer'))),
        'image/png'
      );
    });

    return new Uint8Array(await blob.arrayBuffer());
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}
