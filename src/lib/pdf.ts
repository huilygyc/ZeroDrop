import * as pdfjsLib from 'pdfjs-dist';
import pdfjsWorker from 'pdfjs-dist/build/pdf.worker.min.mjs?url';

// Strictly bind local bundled worker URL — prevents CDN worker loading failures & works offline
pdfjsLib.GlobalWorkerOptions.workerSrc = pdfjsWorker;

export { pdfjsLib };

/**
 * Safely opens a PDF with pdfjs-dist by cloning the underlying bytes first,
 * since pdf.js transfers the ArrayBuffer to its Web Worker (detaching the original).
 */
export async function openPdfForRender(bytes: ArrayBuffer | Uint8Array): Promise<pdfjsLib.PDFDocumentProxy> {
  const copy = bytes instanceof Uint8Array ? bytes.slice() : new Uint8Array(bytes.slice(0));
  const loadingTask = pdfjsLib.getDocument({ data: copy });
  return loadingTask.promise;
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
    if (!ctx) throw new Error('Canvas 2D context unavailable');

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
}
