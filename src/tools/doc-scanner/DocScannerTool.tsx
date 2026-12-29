import React, { useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { PDFDocument } from 'pdf-lib';
import JSZip from 'jszip';
import {
  Archive,
  ArrowDown,
  ArrowUp,
  Camera,
  Check,
  ChevronLeft,
  ChevronRight,
  Columns2,
  Contrast,
  Copy,
  Crop,
  Download,
  Edit3,
  FileDown,
  Flashlight,
  Grid2x2,
  GripVertical,
  Layers,
  LayoutGrid,
  Loader2,
  Maximize2,
  Plus,
  RefreshCw,
  RotateCw,
  Rows2,
  ScanLine,
  ScanText,
  Scissors,
  Sparkles,
  SwitchCamera,
  Trash2,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import {
  applyScanFilterAsync,
  computeThumbMotion,
  detectDocumentCorners,
  detectDocumentCornersDetailed,
  detectDocumentCornersWithStatus,
  FULL_FRAME_CORNERS,
  isFullFrameQuad,
  isValidPaperBoundary,
  refineLockedCornersFast,
  refineQuadOnImageData,
  rotateCanvas90,
  rotateCorners90CW,
  warpPerspectiveDocumentAsync,
  type QuadCorners,
  type ScanFilterId,
} from '../../lib/documentScanner';
import { registerBackHandler } from '../../lib/backHandler';
import { estimateTableAxes, type TableAxes } from '../../lib/scanTableAlignment';
import { runPaddleOcrOnCanvas } from '../../lib/ocr';
import { downloadBlob } from '../../lib/format';
import { ProgressBar } from '../../components/ProgressBar';
import { NextToolHandoff } from '../../components/NextToolHandoff';
import { MobileSaveToVaultButton } from '../../components/MobileSaveToVaultButton';
import { useIsMobilePlatform } from '../../lib/mobilePlatform';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';

interface ScannedPage {
  id: string;
  name: string;
  rawCanvas: HTMLCanvasElement;
  corners: QuadCorners;
  tableAxes?: TableAxes;
  straightenRules?: boolean;
  filter: ScanFilterId;
  strength: number;
  enhancedCanvas: HTMLCanvasElement;
  previewUrl: string;
  /** True while page is freshly opened in 4-corner crop mode and hasn't been warped/filtered yet */
  needsEnhance?: boolean;
}

function ScanPagePreview({ page, locale }: { page: ScannedPage; locale: string }) {
  const [zoomed, setZoomed] = useState(false);
  const surface = useRef<HTMLDivElement>(null);
  useLayoutEffect(() => {
    const canvas = page.enhancedCanvas;
    const host = surface.current;
    if (!host) return;
    canvas.style.width = zoomed ? `${canvas.width / (window.devicePixelRatio || 1)}px` : '100%';
    canvas.style.height = zoomed ? `${canvas.height / (window.devicePixelRatio || 1)}px` : 'auto';
    canvas.className = zoomed ? 'block max-w-none' : 'block max-h-[70vh] object-contain';
    canvas.setAttribute('role', 'img');
    canvas.setAttribute('aria-label', page.name);
    host.appendChild(canvas);
    return () => { canvas.remove(); };
  }, [page.enhancedCanvas, page.name, zoomed]);
  return (
    <div>
      <div ref={surface} className={zoomed ? 'max-h-[70vh] overflow-auto rounded-lg bg-white' : 'rounded-lg bg-white'} />
      <button type="button" aria-pressed={zoomed} onClick={() => setZoomed(v => !v)}
        className="mt-2 inline-flex items-center gap-1.5 rounded-lg px-2 py-1 text-xs text-blue-600 dark:text-blue-300">
        <Maximize2 className="h-3.5 w-3.5" />
        {zoomed ? (locale === 'zh' ? '适合页面' : 'Fit page') : (locale === 'zh' ? '查看原始像素' : 'Actual pixels')}
      </button>
    </div>
  );
}

type CameraStatus = 'searching' | 'tracking' | 'locking' | 'wait-turn';
type StitchLayout = 'vertical' | 'horizontal' | 'grid-2' | 'a4-2v' | 'a4-2h' | 'a4-4';
type StitchGapStyle = 'gray' | 'dashed' | 'white';

function releaseCanvas(canvas: HTMLCanvasElement | null | undefined): void {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

function sanitizeDocTitle(title: string | null | undefined, fallback = 'ZeroDrop-Scan'): string {
  const cleaned = (title || fallback).replace(/[\\/:*?"<>|]/g, '_').trim();
  return cleaned || fallback;
}

async function copyTextWithFallback(text: string): Promise<boolean> {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fall back to execCommand below (WebView / non-HTTPS context)
    }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', 'true');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    ta.style.pointerEvents = 'none';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

function getA4PagesPerSheet(layout: StitchLayout): number {
  if (layout === 'a4-2v' || layout === 'a4-2h') return 2;
  if (layout === 'a4-4') return 4;
  return 0;
}

interface StitchRenderOptions {
  layout: StitchLayout;
  gapPx: number;
  outerMargin: number;
  gapStyle: StitchGapStyle;
  showPageNumbers: boolean;
}

function renderStitchedScanCanvas(
  sourcePages: ScannedPage[],
  opts: StitchRenderOptions,
  scaleFactor = 1,
  targetCanvas?: HTMLCanvasElement
): HTMLCanvasElement {
  const out = targetCanvas ?? document.createElement('canvas');
  if (sourcePages.length === 0) {
    out.width = 1;
    out.height = 1;
    return out;
  }

  const sf = Math.max(0.25, Math.min(1, scaleFactor));
  const { layout, gapPx, outerMargin, gapStyle, showPageNumbers } = opts;
  const gap = Math.max(0, Math.round(gapPx * sf));
  const pad = Math.max(0, Math.round(outerMargin * sf));
  const labelH = showPageNumbers ? Math.round(44 * sf) : 0;
  const bgFill = gapStyle === 'gray' ? '#ECEFF3' : '#FFFFFF';

  const ctxSetup = (w: number, h: number) => {
    const rw = Math.max(1, Math.round(w));
    const rh = Math.max(1, Math.round(h));
    if (out.width !== rw || out.height !== rh) {
      out.width = rw;
      out.height = rh;
    }
    const c = out.getContext('2d', { willReadFrequently: !targetCanvas });
    if (c) {
      c.fillStyle = bgFill;
      c.fillRect(0, 0, out.width, out.height);
      c.imageSmoothingEnabled = true;
      c.imageSmoothingQuality = sf < 0.99 ? 'medium' : 'high';
    }
    return c;
  };

  const drawPageCard = (
    ctx: CanvasRenderingContext2D,
    src: HTMLCanvasElement,
    x: number,
    y: number,
    w: number,
    h: number,
    pageNum: number
  ) => {
    ctx.save();
    if (gapStyle === 'gray') {
      ctx.shadowColor = 'rgba(15, 23, 42, 0.11)';
      ctx.shadowBlur = Math.round(14 * sf);
      ctx.shadowOffsetX = 0;
      ctx.shadowOffsetY = Math.round(4 * sf);
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(x, y, w, h);
      ctx.shadowColor = 'transparent';
    }
    ctx.drawImage(src, x, y, w, h);
    if (gapStyle === 'gray') {
      ctx.strokeStyle = '#D5DCE4';
      ctx.lineWidth = Math.max(1, 1.5 * sf);
      ctx.strokeRect(x + 0.75, y + 0.75, w - 1.5, h - 1.5);
    }
    if (showPageNumbers) {
      ctx.fillStyle = '#475569';
      ctx.font = `600 ${Math.max(11, Math.round(22 * sf))}px system-ui, -apple-system, BlinkMacSystemFont, sans-serif`;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(String(pageNum).padStart(2, '0'), x + w * 0.5, y + h + labelH * 0.52);
    }
    ctx.restore();
  };

  const drawDashedLine = (
    ctx: CanvasRenderingContext2D,
    x1: number,
    y1: number,
    x2: number,
    y2: number
  ) => {
    if (gapStyle !== 'dashed' || gap < Math.max(3, Math.round(6 * sf))) return;
    ctx.save();
    ctx.strokeStyle = '#94A3B8';
    ctx.lineWidth = Math.max(1, 2 * sf);
    ctx.setLineDash([Math.round(10 * sf), Math.round(8 * sf)]);
    ctx.beginPath();
    ctx.moveTo(x1, y1);
    ctx.lineTo(x2, y2);
    ctx.stroke();
    ctx.restore();
  };

  if (layout === 'vertical') {
    const targetW = Math.round(Math.min(1400, Math.max(600, ...sourcePages.map((p) => p.enhancedCanvas.width))) * sf);
    const heights = sourcePages.map((p) =>
      Math.max(1, Math.round((p.enhancedCanvas.height / Math.max(1, p.enhancedCanvas.width)) * targetW))
    );
    const totalH =
      pad * 2 +
      heights.reduce((a, b) => a + b + labelH, 0) +
      gap * Math.max(0, sourcePages.length - 1);
    const ctx = ctxSetup(targetW + pad * 2, totalH);
    if (!ctx) return out;

    let curY = pad;
    sourcePages.forEach((p, idx) => {
      drawPageCard(ctx, p.enhancedCanvas, pad, curY, targetW, heights[idx], idx + 1);
      if (idx < sourcePages.length - 1) {
        const lineY = curY + heights[idx] + labelH + gap * 0.5;
        drawDashedLine(ctx, pad, lineY, pad + targetW, lineY);
      }
      curY += heights[idx] + labelH + gap;
    });
    return out;
  }

  if (layout === 'horizontal') {
    const targetH = Math.round(Math.min(1200, Math.max(500, ...sourcePages.map((p) => p.enhancedCanvas.height))) * sf);
    const widths = sourcePages.map((p) =>
      Math.max(1, Math.round((p.enhancedCanvas.width / Math.max(1, p.enhancedCanvas.height)) * targetH))
    );
    const totalW =
      pad * 2 + widths.reduce((a, b) => a + b, 0) + gap * Math.max(0, sourcePages.length - 1);
    const ctx = ctxSetup(totalW, targetH + pad * 2 + labelH);
    if (!ctx) return out;

    let curX = pad;
    sourcePages.forEach((p, idx) => {
      drawPageCard(ctx, p.enhancedCanvas, curX, pad, widths[idx], targetH, idx + 1);
      if (idx < sourcePages.length - 1) {
        const lineX = curX + widths[idx] + gap * 0.5;
        drawDashedLine(ctx, lineX, pad, lineX, pad + targetH);
      }
      curX += widths[idx] + gap;
    });
    return out;
  }

  if (layout === 'grid-2') {
    const cols = 2;
    const rows = Math.ceil(sourcePages.length / cols);
    const cellW = Math.round(640 * sf);
    const rowHeights: number[] = [];
    for (let r = 0; r < rows; r++) {
      let maxH = Math.round(420 * sf);
      for (let c = 0; c < cols; c++) {
        const p = sourcePages[r * cols + c];
        if (!p) continue;
        const h = Math.round((p.enhancedCanvas.height / Math.max(1, p.enhancedCanvas.width)) * cellW);
        if (h > maxH) maxH = Math.min(Math.round(1080 * sf), h);
      }
      rowHeights.push(maxH);
    }
    const totalW = pad * 2 + cols * cellW + gap * (cols - 1);
    const totalH =
      pad * 2 +
      rowHeights.reduce((a, b) => a + b + labelH, 0) +
      gap * Math.max(0, rows - 1);
    const ctx = ctxSetup(totalW, totalH);
    if (!ctx) return out;

    let curY = pad;
    for (let r = 0; r < rows; r++) {
      const rh = rowHeights[r];
      for (let c = 0; c < cols; c++) {
        const idx = r * cols + c;
        const p = sourcePages[idx];
        if (!p) continue;
        const cellX = pad + c * (cellW + gap);
        const src = p.enhancedCanvas;
        const sc = Math.min(cellW / Math.max(1, src.width), rh / Math.max(1, src.height));
        const dw = Math.round(src.width * sc);
        const dh = Math.round(src.height * sc);
        drawPageCard(ctx, src, cellX + Math.round((cellW - dw) * 0.5), curY + Math.round((rh - dh) * 0.5), dw, dh, idx + 1);
      }
      if (r < rows - 1) {
        const lineY = curY + rh + labelH + gap * 0.5;
        drawDashedLine(ctx, pad, lineY, totalW - pad, lineY);
      }
      curY += rh + labelH + gap;
    }
    if (sourcePages.length > 1) {
      const lineX = pad + cellW + gap * 0.5;
      drawDashedLine(ctx, lineX, pad, lineX, totalH - pad);
    }
    return out;
  }

  // Standard print-ready A4 sheet imposition (2-up vertical, 2-up horizontal, or 4-up 2x2)
  // Supports multi-sheet pagination so >2 or >4 pages are never silently dropped!
  const isLand = layout === 'a4-2h';
  const a4W = Math.round((isLand ? 1754 : 1240) * sf);
  const a4H = Math.round((isLand ? 1240 : 1754) * sf);
  const cols = layout === 'a4-2v' ? 1 : 2;
  const rows = layout === 'a4-2h' ? 1 : 2;
  const perSheet = cols * rows;
  const sheetCount = Math.max(1, Math.ceil(sourcePages.length / perSheet));
  const sheetGap = sheetCount > 1 ? Math.max(Math.round(24 * sf), gap) : 0;
  const outerPad = Math.max(Math.round(16 * sf), pad);
  const innerGap = Math.max(0, gap);
  const cellW = (a4W - outerPad * 2 - innerGap * (cols - 1)) / cols;
  const cellH = (a4H - outerPad * 2 - innerGap * (rows - 1) - labelH * rows) / rows;
  const totalH = a4H * sheetCount + sheetGap * (sheetCount - 1);
  const ctx = ctxSetup(a4W, totalH);
  if (!ctx) return out;

  for (let sheetIdx = 0; sheetIdx < sheetCount; sheetIdx++) {
    const sheetY = sheetIdx * (a4H + sheetGap);
    if (sheetIdx > 0) {
      const sepY = sheetY - sheetGap * 0.5;
      drawDashedLine(ctx, outerPad, sepY, a4W - outerPad, sepY);
    }
    const startIdx = sheetIdx * perSheet;
    const slice = sourcePages.slice(startIdx, startIdx + perSheet);
    slice.forEach((p, idx) => {
      const col = idx % cols;
      const row = Math.floor(idx / cols);
      const cellX = outerPad + col * (cellW + innerGap);
      const cellY = sheetY + outerPad + row * (cellH + labelH + innerGap);
      const src = p.enhancedCanvas;
      const scale = Math.min(cellW / Math.max(1, src.width), cellH / Math.max(1, src.height));
      const dw = Math.round(src.width * scale);
      const dh = Math.round(src.height * scale);
      drawPageCard(
        ctx,
        src,
        cellX + Math.round((cellW - dw) * 0.5),
        cellY + Math.round((cellH - dh) * 0.5),
        dw,
        dh,
        startIdx + idx + 1
      );
    });
    if (rows > 1) {
      const lineY = sheetY + outerPad + cellH + labelH + innerGap * 0.5;
      drawDashedLine(ctx, outerPad, lineY, a4W - outerPad, lineY);
    }
    if (cols > 1) {
      const lineX = outerPad + cellW + innerGap * 0.5;
      drawDashedLine(ctx, lineX, sheetY + outerPad, lineX, sheetY + a4H - outerPad);
    }
  }

  return out;
}

interface ExtendedTrackCapabilities extends MediaTrackCapabilities {
  torch?: boolean;
  zoom?: { min: number; max: number; step: number };
  focusMode?: string[];
}

const FILTER_LIST: Array<{ id: ScanFilterId; en: string; zh: string; badge?: string }> = [
  { id: 'magic', en: 'Magic Color', zh: '增亮锐化' },
  { id: 'bw', en: 'Crisp B&W', zh: '超清黑白', badge: '白底黑字' },
  { id: 'photocopy', en: 'Super Contrast', zh: '强对比试卷' },
  { id: 'gray', en: 'Grayscale', zh: '灰度扫描' },
  { id: 'lighten', en: 'Lighten', zh: '柔和提亮' },
  { id: 'original', en: 'Original', zh: '原图矫正' },
];

async function blobOrFileToCanvas(source: Blob, maxDim = 3200): Promise<HTMLCanvasElement> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(source);
      try {
        const scale = Math.min(1, maxDim / Math.max(1, bitmap.width, bitmap.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(bitmap.width * scale));
        canvas.height = Math.max(1, Math.round(bitmap.height * scale));
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (ctx) {
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        }
        return canvas;
      } finally {
        bitmap.close();
      }
    } catch {
      // fallback below
    }
  }

  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(source);
    const img = new Image();
    img.onload = () => {
      try {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        const scale = Math.min(1, maxDim / Math.max(1, w, h));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(w * scale));
        canvas.height = Math.max(1, Math.round(h * scale));
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (ctx) {
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.fillStyle = '#fff';
          ctx.fillRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        }
        resolve(canvas);
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Failed to decode image'));
    };
    img.src = url;
  });
}

function canvasToJpegBlob(canvas: HTMLCanvasElement, quality = 0.94): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Canvas encode failed'))),
      'image/jpeg',
      quality
    );
  });
}

function canvasToPngBlob(canvas: HTMLCanvasElement): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Canvas encode failed'))),
      'image/png'
    );
  });
}

function scanThumbnail(canvas: HTMLCanvasElement, maxSide = 720): string {
  const preview = document.createElement('canvas');
  const scale = Math.min(1, maxSide / Math.max(1, canvas.width, canvas.height));
  preview.width = Math.max(1, Math.round(canvas.width * scale));
  preview.height = Math.max(1, Math.round(canvas.height * scale));
  const ctx = preview.getContext('2d');
  if (!ctx) return '';
  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, preview.width, preview.height);
  ctx.imageSmoothingQuality = 'medium';
  ctx.drawImage(canvas, 0, 0, preview.width, preview.height);
  const url = preview.toDataURL('image/jpeg', 0.88);
  preview.width = preview.height = 0;
  return url;
}

function nextFrame(): Promise<void> {
  return new Promise((resolve) => {
    requestAnimationFrame(() => resolve());
  });
}

/** Fast (~1ms) 140px exposure & Laplacian edge-sharpness probe used to compare
 * Android ImageCapture stills against the frozen live video frame. */
function probeCanvasQuality(source: HTMLCanvasElement): {
  meanLum: number;
  p85Lum: number;
  sharpness: number;
} {
  const maxSide = 140;
  const scale = Math.min(1, maxSide / Math.max(1, source.width, source.height));
  const w = Math.max(16, Math.round(source.width * scale));
  const h = Math.max(16, Math.round(source.height * scale));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  const ctx = c.getContext('2d', { willReadFrequently: true });
  if (!ctx) return { meanLum: 128, p85Lum: 180, sharpness: 1 };
  ctx.drawImage(source, 0, 0, w, h);
  const data = ctx.getImageData(0, 0, w, h).data;
  c.width = c.height = 0;

  const n = w * h;
  const lum = new Uint8Array(n);
  const hist = new Int32Array(256);
  let sumLum = 0;
  for (let p = 0, i = 0; p < n; p++, i += 4) {
    const lv = (77 * data[i] + 150 * data[i + 1] + 29 * data[i + 2] + 128) >>> 8;
    lum[p] = lv;
    hist[lv]++;
    sumLum += lv;
  }

  let acc = 0;
  let p85Lum = 180;
  const target85 = n * 0.85;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= target85) {
      p85Lum = v;
      break;
    }
  }

  let lapSum = 0;
  let lapCnt = 0;
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const p = row + x;
      const lap = Math.abs(
        lum[p - 1] + lum[p + 1] + lum[p - w] + lum[p + w] - 4 * lum[p]
      );
      if (lap > 10) {
        lapSum += lap;
        lapCnt++;
      }
    }
  }
  const sharpness = lapCnt > 12 ? lapSum / lapCnt : 0;
  return { meanLum: sumLum / Math.max(1, n), p85Lum, sharpness };
}

/** Fast (~0.2ms) 80px brightness probe for dim raw captures in the 4-corner crop preview.
 * Returns a GPU-accelerated ctx.filter string if lifting is needed, or null for already-bright shots. */
function computeCropBrightnessLift(source: HTMLCanvasElement): {
  filter: string;
  gain: number;
  gamma: number;
} | null {
  const probeSize = 80;
  const scale = Math.min(1, probeSize / Math.max(1, source.width, source.height));
  const pw = Math.max(16, Math.round(source.width * scale));
  const ph = Math.max(16, Math.round(source.height * scale));
  const tmp = document.createElement('canvas');
  tmp.width = pw;
  tmp.height = ph;
  const tCtx = tmp.getContext('2d', { willReadFrequently: true });
  if (!tCtx) return null;
  tCtx.drawImage(source, 0, 0, pw, ph);
  const d = tCtx.getImageData(0, 0, pw, ph).data;
  tmp.width = tmp.height = 0;

  const hist = new Int32Array(256);
  const n = pw * ph;
  for (let p = 0, i = 0; p < n; p++, i += 4) {
    const lv = (77 * d[i] + 150 * d[i + 1] + 29 * d[i + 2] + 128) >>> 8;
    hist[lv]++;
  }
  let acc = 0;
  let p85 = 215;
  const target85 = n * 0.85;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= target85) {
      p85 = v;
      break;
    }
  }
  // Only brighten genuinely dim photos (e.g. indoor under-exposed Android still captures)
  if (p85 >= 204 || p85 < 40) return null;

  const gain = Math.min(1.42, 220 / p85);
  const gamma = Math.max(0.82, 1 - (gain - 1) * 0.38);
  const brightness = Math.min(1.36, Math.max(1.06, (0.72 + 0.28 * gain) * Math.pow(0.65, gamma - 1)));
  return {
    filter: `brightness(${brightness.toFixed(3)}) contrast(1.04)`,
    gain,
    gamma,
  };
}

/** CPU LUT fallback ONLY for legacy WebViews lacking Canvas2D ctx.filter support. */
function brightenCropDisplayCanvasFallback(
  canvas: HTMLCanvasElement,
  gain: number,
  gamma: number
): void {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return;
  const img = ctx.getImageData(0, 0, canvas.width, canvas.height);
  const d = img.data;
  const lut = new Uint8ClampedArray(256);
  for (let v = 0; v < 256; v++) {
    const lifted = Math.pow(v / 255, gamma) * 255 * (0.72 + 0.28 * gain);
    lut[v] = lifted >= 255 ? 255 : lifted <= 0 ? 0 : Math.round(lifted);
  }
  for (let i = 0; i < d.length; i += 4) {
    d[i] = lut[d[i]];
    d[i + 1] = lut[d[i + 1]];
    d[i + 2] = lut[d[i + 2]];
  }
  ctx.putImageData(img, 0, 0);
}

function defaultDocTitle(locale: 'en' | 'zh'): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  return locale === 'zh' ? `扫描文档 ${stamp}` : `Scan ${stamp}`;
}

let sharedShutterAudioCtx: AudioContext | null = null;

function playShutterFeedback(): void {
  try {
    navigator.vibrate?.(35);
  } catch {
    // ignore
  }
  // Fire WebAudio asynchronously & reuse one AudioContext so tapping shutter never blocks the UI thread
  window.setTimeout(() => {
    try {
      const AudioCtx =
        window.AudioContext ||
        (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
      if (!AudioCtx) return;
      if (!sharedShutterAudioCtx || sharedShutterAudioCtx.state === 'closed') {
        sharedShutterAudioCtx = new AudioCtx();
      }
      const ctx = sharedShutterAudioCtx;
      if (ctx.state === 'suspended') {
        void ctx.resume().catch(() => {});
      }
      const osc = ctx.createOscillator();
      const gain = ctx.createGain();
      osc.type = 'triangle';
      osc.frequency.setValueAtTime(1200, ctx.currentTime);
      osc.frequency.exponentialRampToValueAtTime(320, ctx.currentTime + 0.06);
      gain.gain.setValueAtTime(0.14, ctx.currentTime);
      gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.07);
      osc.connect(gain);
      gain.connect(ctx.destination);
      osc.start();
      osc.stop(ctx.currentTime + 0.075);
    } catch {
      // ignore audio errors
    }
  }, 0);
}

function maxCornerShift(a: QuadCorners, b: QuadCorners): number {
  let m = 0;
  for (let i = 0; i < 4; i++) {
    const d = Math.hypot(a[i].x - b[i].x, a[i].y - b[i].y);
    if (d > m) m = d;
  }
  return m;
}

function lerpCorners(prev: QuadCorners, next: QuadCorners, alpha: number): QuadCorners {
  return [
    { x: prev[0].x + (next[0].x - prev[0].x) * alpha, y: prev[0].y + (next[0].y - prev[0].y) * alpha },
    { x: prev[1].x + (next[1].x - prev[1].x) * alpha, y: prev[1].y + (next[1].y - prev[1].y) * alpha },
    { x: prev[2].x + (next[2].x - prev[2].x) * alpha, y: prev[2].y + (next[2].y - prev[2].y) * alpha },
    { x: prev[3].x + (next[3].x - prev[3].x) * alpha, y: prev[3].y + (next[3].y - prev[3].y) * alpha },
  ];
}

function extractTinyGrayThumb(canvas: HTMLCanvasElement): Uint8Array {
  const tw = 32;
  const th = 32;
  const tmp = document.createElement('canvas');
  tmp.width = tw;
  tmp.height = th;
  const ctx = tmp.getContext('2d', { willReadFrequently: true });
  const out = new Uint8Array(tw * th);
  if (!ctx) {
    releaseCanvas(tmp);
    return out;
  }
  ctx.drawImage(canvas, 0, 0, tw, th);
  const d = ctx.getImageData(0, 0, tw, th).data;
  tmp.width = 0;
  tmp.height = 0;
  for (let i = 0, p = 0; p < out.length; i += 4, p++) {
    out[p] = Math.round(d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114);
  }
  return out;
}

export default function DocScannerTool({
  initialFiles,
  onConsumeInitialFiles,
  onHandoffToTool,
}: ToolComponentProps) {
  const { locale, t } = useLanguage();
  const isMobile = useIsMobilePlatform();

  // Active document session
  const [activeDocTitle, setActiveDocTitle] = useState(() => defaultDocTitle(locale));
  const [editingTitle, setEditingTitle] = useState(false);

  // Active pages in current document
  const [pages, setPages] = useState<ScannedPage[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mode, setMode] = useState<'view' | 'crop' | 'stitch'>('view');
  const [preferredPreset, setPreferredPreset] = useState<ScanFilterId>('magic');

  // CamScanner-style Multi-Page Gap Stitch & Touch Drag-to-Reorder state
  const [stitchLayout, setStitchLayout] = useState<StitchLayout>('vertical');
  const [stitchGap, setStitchGap] = useState<number>(32);
  const [stitchOuterMargin, setStitchOuterMargin] = useState<number>(20);
  const [stitchGapStyle, setStitchGapStyle] = useState<StitchGapStyle>('gray');
  const [stitchShowPageNumbers, setStitchShowPageNumbers] = useState<boolean>(false);
  const [stitchPreviewTab, setStitchPreviewTab] = useState<'board' | 'final'>('board');
  const [stitchExcludedIds, setStitchExcludedIds] = useState<Set<string>>(new Set());
  const stitchPreviewCanvasRef = useRef<HTMLCanvasElement>(null);
  const stitchPreviewRafRef = useRef<number | null>(null);
  // Original separate pages backed up when merged into 1 combined page (enables 1-tap Split back to separate images!)
  const [preMergePages, setPreMergePages] = useState<ScannedPage[] | null>(null);
  const mergedPageIdRef = useRef<string | null>(null);
  const [focusReticle, setFocusReticle] = useState<{ x: number; y: number } | null>(null);

  // Unified touch & mouse drag-to-reorder state (moves floating ghost via GPU transform ref, zero 60Hz React re-renders!)
  const [draggingPageId, setDraggingPageId] = useState<string | null>(null);
  const [dragInitPos, setDragInitPos] = useState<{ x: number; y: number } | null>(null);
  const dragGhostRef = useRef<HTMLDivElement | null>(null);
  const [pagesGridView, setPagesGridView] = useState<boolean>(false);
  const [capturingStill, setCapturingStill] = useState<boolean>(false);
  const [launcherDragOver, setLauncherDragOver] = useState<boolean>(false);
  const [sliderStrength, setSliderStrength] = useState<number>(65);
  const [processingPage, setProcessingPage] = useState<boolean>(false);
  const strengthDebounceRef = useRef<number | null>(null);
  const enhanceSeqRef = useRef<number>(0);
  const dragSessionRef = useRef<{
    pageId: string;
    pointerId: number;
    startX: number;
    startY: number;
    active: boolean;
    longPressTimer: number | null;
  } | null>(null);
  const stitchCardRefs = useRef<Map<string, HTMLDivElement>>(new Map());
  const lastSwapAtRef = useRef<number>(0);

  // 4-corner manual crop state + zero-re-render drag refs (locked 60 FPS on phones & desktop!)
  const [draftCorners, setDraftCorners] = useState<QuadCorners>(FULL_FRAME_CORNERS);
  const draftCornersRef = useRef<QuadCorners>(FULL_FRAME_CORNERS);
  const draggingCornerRef = useRef<number | null>(null);
  const cropBaseRef = useRef<{ raw: HTMLCanvasElement; scaled: HTMLCanvasElement } | null>(null);
  const cropRafRef = useRef<number | null>(null);
  const [autoDetectHint, setAutoDetectHint] = useState<{ found: boolean; text: string } | null>(null);
  const autoDetectHintTimerRef = useRef<number | null>(null);

  // CamScanner-style Wide-FOV Live Camera state (default: manual shutter + single page; user toggles batch/auto on demand!)
  const [cameraOpen, setCameraOpen] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [autoCapture, setAutoCapture] = useState(false);
  const [batchMode, setBatchMode] = useState(false);
  const [cameraStatus, setCameraStatus] = useState<CameraStatus>('searching');
  const [lockProgress, setLockProgress] = useState(0);
  const [shutterFlash, setShutterFlash] = useState(false);
  const [sessionShots, setSessionShots] = useState(0);
  const [lastShotThumb, setLastShotThumb] = useState<string | null>(null);
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);

  // Hardware wide-angle zoom & multi-lens rear camera controls
  const [zoomRange, setZoomRange] = useState<{ min: number; max: number } | null>(null);
  const [currentZoom, setCurrentZoom] = useState<number>(1);
  const [rearCameras, setRearCameras] = useState<MediaDeviceInfo[]>([]);
  const [activeRearIndex, setActiveRearIndex] = useState(0);

  // Export & OCR states
  const [exportingPdf, setExportingPdf] = useState(false);
  const [exportingZip, setExportingZip] = useState(false);
  const [ocrRunning, setOcrRunning] = useState(false);
  const [ocrProgress, setOcrProgress] = useState(0);
  const [ocrStatusText, setOcrStatusText] = useState('');
  const [ocrText, setOcrText] = useState<string | null>(null);
  const [copiedOcr, setCopiedOcr] = useState(false);
  const [savedNotes, setSavedNotes] = useState<Record<string, string>>({});
  const [batchImportHint, setBatchImportHint] = useState<string | null>(null);
  const ocrRunSeqRef = useRef(0);
  const ocrAbortRef = useRef<AbortController | null>(null);

  const cameraInputRef = useRef<HTMLInputElement>(null);
  const albumInputRef = useRef<HTMLInputElement>(null);
  const bwQuickInputRef = useRef<HTMLInputElement>(null);
  const cropCanvasRef = useRef<HTMLCanvasElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);

  // Mutable tracking refs for live auto-capture loop
  const autoCaptureRef = useRef(autoCapture);
  autoCaptureRef.current = autoCapture;
  const batchModeRef = useRef(batchMode);
  batchModeRef.current = batchMode;
  const preferredPresetRef = useRef(preferredPreset);
  preferredPresetRef.current = preferredPreset;
  const pagesLenRef = useRef(pages.length);
  pagesLenRef.current = pages.length;

  const smoothedCornersRef = useRef<QuadCorners | null>(null);
  const lastRawCornersRef = useRef<QuadCorners | null>(null);
  const prevThumbRef = useRef<Uint8Array | null>(null);
  const capturedThumbRef = useRef<Uint8Array | null>(null);
  const stableStartMsRef = useRef<number | null>(null);
  const waitTurnRef = useRef(false);
  const capturingLockRef = useRef(false);
  const probeCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const cachedPhotoSettingsRef = useRef<{ imageWidth?: number; imageHeight?: number } | undefined>(
    undefined
  );
  const bgStillCleanupRef = useRef<(() => void) | null>(null);
  const modeRef = useRef(mode);
  modeRef.current = mode;
  const mountedRef = useRef(true);
  const cameraSessionRef = useRef(0);

  const cancelBgStillUpgrade = useCallback(() => {
    if (bgStillCleanupRef.current) {
      bgStillCleanupRef.current();
      bgStillCleanupRef.current = null;
    }
  }, []);

  const stopCameraTracksOnly = useCallback(() => {
    cameraSessionRef.current += 1;
    cancelBgStillUpgrade();
    cachedPhotoSettingsRef.current = undefined;
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }
    if (videoRef.current) {
      videoRef.current.srcObject = null;
    }
  }, [cancelBgStillUpgrade]);

  const stopLiveCamera = useCallback(() => {
    stopCameraTracksOnly();
    if (probeCanvasRef.current) {
      probeCanvasRef.current.width = 0;
      probeCanvasRef.current.height = 0;
      probeCanvasRef.current = null;
    }
    smoothedCornersRef.current = null;
    lastRawCornersRef.current = null;
    prevThumbRef.current = null;
    capturedThumbRef.current = null;
    stableStartMsRef.current = null;
    waitTurnRef.current = false;
    capturingLockRef.current = false;
    setTorchOn(false);
    setTorchSupported(false);
    setZoomRange(null);
    setCameraStatus('searching');
    setLockProgress(0);
    setCameraOpen(false);
    setCapturingStill(false);
  }, [stopCameraTracksOnly]);

  const pagesStateRef = useRef<ScannedPage[]>([]);
  pagesStateRef.current = pages;
  const preMergeStateRef = useRef<ScannedPage[] | null>(null);
  preMergeStateRef.current = preMergePages;

  // Only the page being edited needs a cached, unfiltered warp. Other pages
  // keep their raw capture for recropping and the enhanced canvas for export.
  const flatCache = useRef<{ raw: HTMLCanvasElement; corners: QuadCorners; flat: HTMLCanvasElement } | null>(null);

  const isCanvasReferenced = useCallback((candidate: HTMLCanvasElement): boolean => {
    if (flatCache.current?.flat === candidate) return true;
    for (const p of pagesStateRef.current) {
      if (p.rawCanvas === candidate || p.enhancedCanvas === candidate) return true;
    }
    if (preMergeStateRef.current) {
      for (const p of preMergeStateRef.current) {
        if (p.rawCanvas === candidate || p.enhancedCanvas === candidate) return true;
      }
    }
    return false;
  }, []);

  const clearFlatCache = useCallback(() => {
    const cached = flatCache.current;
    flatCache.current = null;
    if (cached?.flat && cached.flat !== cached.raw && !isCanvasReferenced(cached.flat)) {
      releaseCanvas(cached.flat);
    }
  }, [isCanvasReferenced]);

  const releaseIfUnusedSoon = useCallback(
    (candidates: Array<HTMLCanvasElement | null | undefined>) => {
      const unique = Array.from(new Set(candidates.filter((c): c is HTMLCanvasElement => Boolean(c))));
      if (unique.length === 0) return;
      window.setTimeout(() => {
        for (const c of unique) {
          if (!isCanvasReferenced(c)) {
            releaseCanvas(c);
          }
        }
      }, 60);
    },
    [isCanvasReferenced]
  );

  const releaseAllSessionCanvases = useCallback(() => {
    const unique = new Set<HTMLCanvasElement>();
    for (const p of pagesStateRef.current) {
      unique.add(p.rawCanvas);
      unique.add(p.enhancedCanvas);
    }
    if (preMergeStateRef.current) {
      for (const p of preMergeStateRef.current) {
        unique.add(p.rawCanvas);
        unique.add(p.enhancedCanvas);
      }
    }
    if (flatCache.current?.flat) {
      unique.add(flatCache.current.flat);
    }
    if (cropBaseRef.current?.scaled) {
      unique.add(cropBaseRef.current.scaled);
    }
    for (const c of unique) {
      releaseCanvas(c);
    }
    flatCache.current = null;
    cropBaseRef.current = null;
    releaseCanvas(cropCanvasRef.current);
    releaseCanvas(stitchPreviewCanvasRef.current);
  }, []);

  useUnmountCleanup(() => {
    mountedRef.current = false;
    if (strengthDebounceRef.current !== null) {
      window.clearTimeout(strengthDebounceRef.current);
      strengthDebounceRef.current = null;
    }
    stopCameraTracksOnly();
    releaseAllSessionCanvases();
    releaseCanvas(probeCanvasRef.current);
    probeCanvasRef.current = null;
  });

  const getFlatAsync = useCallback(async (raw: HTMLCanvasElement, corners: QuadCorners) => {
    const cached = flatCache.current;
    if (cached?.raw === raw && cached.corners === corners) return cached.flat;
    const flat = await warpPerspectiveDocumentAsync(raw, corners);
    if (!mountedRef.current) {
      if (flat !== raw) releaseCanvas(flat);
      return flat;
    }
    const latest = flatCache.current;
    if (latest?.flat && latest.flat !== latest.raw && latest.flat !== flat) {
      releaseCanvas(latest.flat);
    }
    flatCache.current = { raw, corners, flat };
    return flat;
  }, []);

  const ensurePageProcessed = useCallback(
    async (page: ScannedPage, overrideCorners?: QuadCorners): Promise<ScannedPage> => {
      if (!page.needsEnhance && !overrideCorners) return page;
      const corners = overrideCorners ?? page.corners;
      const tableAxes = corners === page.corners ? page.tableAxes : undefined;
      const flatCanvas = await getFlatAsync(page.rawCanvas, corners);
      if (!mountedRef.current) {
        return page;
      }
      const enhancedCanvas = await applyScanFilterAsync(
        flatCanvas,
        page.filter,
        page.strength,
        page.straightenRules ? tableAxes : undefined
      );
      if (!mountedRef.current) {
        if (enhancedCanvas !== page.rawCanvas && enhancedCanvas !== page.enhancedCanvas) {
          releaseCanvas(enhancedCanvas);
        }
        return page;
      }
      return {
        ...page,
        corners,
        tableAxes,
        enhancedCanvas,
        previewUrl: scanThumbnail(enhancedCanvas),
        needsEnhance: false,
      };
    },
    [getFlatAsync]
  );

  const withProcessedPage = useCallback(
    async <T,>(rawPage: ScannedPage, fn: (page: ScannedPage) => Promise<T> | T): Promise<T> => {
      const processed = rawPage.needsEnhance ? await ensurePageProcessed(rawPage) : rawPage;
      try {
        return await fn(processed);
      } finally {
        if (
          processed !== rawPage &&
          processed.enhancedCanvas !== rawPage.rawCanvas &&
          processed.enhancedCanvas !== rawPage.enhancedCanvas
        ) {
          releaseCanvas(processed.enhancedCanvas);
        }
      }
    },
    [ensurePageProcessed]
  );

  const withProcessedPages = useCallback(
    async <T,>(rawPages: ScannedPage[], fn: (pages: ScannedPage[]) => Promise<T> | T): Promise<T> => {
      const transient: HTMLCanvasElement[] = [];
      try {
        const processed: ScannedPage[] = [];
        for (const rawPage of rawPages) {
          if (!rawPage.needsEnhance) {
            processed.push(rawPage);
            continue;
          }
          const next = await ensurePageProcessed(rawPage);
          if (
            next.enhancedCanvas !== rawPage.rawCanvas &&
            next.enhancedCanvas !== rawPage.enhancedCanvas
          ) {
            transient.push(next.enhancedCanvas);
          }
          processed.push(next);
        }
        return await fn(processed);
      } finally {
        for (const c of transient) {
          releaseCanvas(c);
        }
      }
    },
    [ensurePageProcessed]
  );

  const ingestCanvas = useCallback(
    async (
      rawCanvas: HTMLCanvasElement,
      name: string,
      openCrop: boolean,
      filterOverride?: ScanFilterId,
      explicitCorners?: QuadCorners
    ): Promise<ScannedPage> => {
      if (pagesLenRef.current === 0) {
        setActiveDocTitle(defaultDocTitle(locale));
      }
      const detected = explicitCorners ?? detectDocumentCorners(rawCanvas);
      // Defer table-axis analysis until「确认拉平」when entering 4-corner crop mode first!
      const tableAxes =
        !openCrop && isFullFrameQuad(detected) ? estimateTableAxes(rawCanvas) : undefined;
      const chosenFilter: ScanFilterId = filterOverride || preferredPresetRef.current;
      const defaultStrength = chosenFilter === 'bw' || chosenFilter === 'photocopy' ? 68 : 65;

      // When opening 4-corner crop editor first, skip redundant warp+filter until user clicks「确认拉平」!
      let enhancedCanvas: HTMLCanvasElement;
      let previewUrl: string;
      let needsEnhance = false;
      if (openCrop) {
        enhancedCanvas = rawCanvas;
        previewUrl = scanThumbnail(rawCanvas, 240);
        needsEnhance = true;
      } else {
        const flatCanvas = await getFlatAsync(rawCanvas, detected);
        if (!mountedRef.current) {
          releaseCanvas(rawCanvas);
          return {
            id: '',
            name,
            rawCanvas,
            corners: detected,
            tableAxes,
            straightenRules: !!tableAxes,
            filter: chosenFilter,
            strength: defaultStrength,
            enhancedCanvas: rawCanvas,
            previewUrl: '',
            needsEnhance: true,
          };
        }
        enhancedCanvas = await applyScanFilterAsync(flatCanvas, chosenFilter, defaultStrength, tableAxes);
        if (!mountedRef.current) {
          if (enhancedCanvas !== rawCanvas) releaseCanvas(enhancedCanvas);
          releaseCanvas(rawCanvas);
          return {
            id: '',
            name,
            rawCanvas,
            corners: detected,
            tableAxes,
            straightenRules: !!tableAxes,
            filter: chosenFilter,
            strength: defaultStrength,
            enhancedCanvas: rawCanvas,
            previewUrl: '',
            needsEnhance: true,
          };
        }
        previewUrl = scanThumbnail(enhancedCanvas);
      }

      const newPage: ScannedPage = {
        id: `scan-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name,
        rawCanvas,
        corners: detected,
        tableAxes,
        straightenRules: !!tableAxes,
        filter: chosenFilter,
        strength: defaultStrength,
        enhancedCanvas,
        previewUrl,
        needsEnhance,
      };

      setPages((prev) => [...prev, newPage]);
      setSelectedId(newPage.id);
      setOcrText(null);
      if (openCrop) {
        draftCornersRef.current = detected;
        setDraftCorners(detected);
        setMode('crop');
      } else {
        setMode('view');
      }
      return newPage;
    },
    [locale, getFlatAsync]
  );

  const addFiles = useCallback(
    async (incoming: File[], filterOverride?: ScanFilterId, skipCrop = false) => {
      const valid = incoming.filter(
        (f) => f.type.startsWith('image/') || /\.(png|jpe?g|webp|bmp)$/i.test(f.name)
      );
      if (valid.length === 0) return;

      setProcessingPage(true);
      await nextFrame();
      try {
        for (let i = 0; i < valid.length; i++) {
          const f = valid[i];
          const rawCanvas = await blobOrFileToCanvas(f);
          if (!mountedRef.current) {
            releaseCanvas(rawCanvas);
            return;
          }
          await ingestCanvas(
            rawCanvas,
            f.name,
            !skipCrop && valid.length === 1,
            filterOverride
          );
          if (i + 1 < valid.length) await nextFrame();
        }
        if (mountedRef.current && valid.length > 1) {
          setBatchImportHint(
            locale === 'zh'
              ? `已批量导入 ${valid.length} 张图片：若包含非纸张截图或边界不准，点任意页即可「重新裁切」或切回「原图」。`
              : `Imported ${valid.length} images: tap any page to adjust crop corners or switch filter back to Original.`
          );
        }
      } catch (err) {
        console.error('[DocScanner] Failed to load image:', err);
      } finally {
        if (mountedRef.current) setProcessingPage(false);
      }
    },
    [ingestCanvas, locale]
  );

  useInitialFiles(initialFiles, onConsumeInitialFiles, (files) => {
    void addFiles(files);
  });

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      for (const item of Array.from(e.clipboardData?.items || [])) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) {
            void addFiles([f]);
            break;
          }
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [addFiles]);

  const clearCurrentSession = useCallback(() => {
    enhanceSeqRef.current++;
    ocrRunSeqRef.current++;
    ocrAbortRef.current?.abort();
    ocrAbortRef.current = null;
    cancelBgStillUpgrade();
    releaseAllSessionCanvases();
    mergedPageIdRef.current = null;
    setPreMergePages(null);
    setPages([]);
    setSelectedId(null);
    setMode('view');
    setOcrRunning(false);
    setOcrStatusText('');
    setOcrText(null);
    setBatchImportHint(null);
    setSavedNotes({});
    setEditingTitle(false);
  }, [cancelBgStillUpgrade, releaseAllSessionCanvases]);

  // Deterministic hierarchical Android Back-button interceptor:
  // Live Camera -> Crop/Stitch Mode -> Document Workbench (back to launcher) -> App Home!
  useEffect(() => {
    if (!cameraOpen && pages.length === 0) return;
    return registerBackHandler(() => {
      if (cameraOpen) {
        stopLiveCamera();
        return true;
      }
      if (mode === 'crop' || mode === 'stitch') {
        setMode('view');
        return true;
      }
      clearCurrentSession();
      return true;
    });
  }, [cameraOpen, pages.length, mode, stopLiveCamera, clearCurrentSession]);

  const stitchActivePages = useMemo(
    () => pages.filter((p) => !stitchExcludedIds.has(p.id)),
    [pages, stitchExcludedIds]
  );

  const stitchRenderOpts = useMemo<StitchRenderOptions>(
    () => ({
      layout: stitchLayout,
      gapPx: stitchGap,
      outerMargin: stitchOuterMargin,
      gapStyle: stitchGapStyle,
      showPageNumbers: stitchShowPageNumbers,
    }),
    [stitchLayout, stitchGap, stitchOuterMargin, stitchGapStyle, stitchShowPageNumbers]
  );

  const stitchResetKey = `${stitchLayout}-${stitchGap}-${stitchOuterMargin}-${stitchGapStyle}-${stitchShowPageNumbers}-${stitchActivePages.map((p) => p.id).join(',')}`;

  const buildStitchedPdfBlob = useCallback(async (): Promise<Blob> => {
    return withProcessedPages(stitchActivePages, async (processedPages) => {
      const pdfDoc = await PDFDocument.create();
      const perSheet = getA4PagesPerSheet(stitchRenderOpts.layout);
      const chunks: ScannedPage[][] =
        perSheet > 0 && processedPages.length > perSheet
          ? Array.from({ length: Math.ceil(processedPages.length / perSheet) }, (_, i) =>
              processedPages.slice(i * perSheet, (i + 1) * perSheet)
            )
          : [processedPages];

      for (const chunk of chunks) {
        const c = renderStitchedScanCanvas(chunk, stitchRenderOpts);
        try {
          const blob = await canvasToPngBlob(c);
          const img = await pdfDoc.embedPng(new Uint8Array(await blob.arrayBuffer()));
          const isLand = c.width > c.height;
          const pw = isLand ? 841.89 : 595.28;
          const ph = isLand ? 595.28 : 841.89;
          const m = 14;
          const sc = Math.min((pw - m * 2) / Math.max(1, c.width), (ph - m * 2) / Math.max(1, c.height));
          const dw = c.width * sc;
          const dh = c.height * sc;
          const p = pdfDoc.addPage([pw, ph]);
          p.drawImage(img, { x: (pw - dw) / 2, y: (ph - dh) / 2, width: dw, height: dh });
        } finally {
          releaseCanvas(c);
        }
      }

      const bytes = await pdfDoc.save({ useObjectStreams: true });
      return new Blob([bytes as BlobPart], { type: 'application/pdf' });
    });
  }, [stitchActivePages, stitchRenderOpts, withProcessedPages]);

  const buildStitchedPngBlob = useCallback(async (): Promise<Blob> => {
    return withProcessedPages(stitchActivePages, async (processedPages) => {
      const c = renderStitchedScanCanvas(processedPages, stitchRenderOpts);
      try {
        return await canvasToPngBlob(c);
      } finally {
        releaseCanvas(c);
      }
    });
  }, [stitchActivePages, stitchRenderOpts, withProcessedPages]);

  /**
   * Merges the active pages into ONE combined page (replacing the current page list instead of appending a 3rd page!),
   * while keeping the original separate pages safely backed up so the user can tap「拆分还原」anytime!
   */
  const handleConfirmMerge = useCallback(async () => {
    if (stitchActivePages.length === 0) return;
    setProcessingPage(true);
    const transient: HTMLCanvasElement[] = [];
    let c: HTMLCanvasElement;
    try {
      const processed: ScannedPage[] = [];
      for (const rawPage of stitchActivePages) {
        if (!rawPage.needsEnhance) {
          processed.push(rawPage);
          continue;
        }
        const next = await ensurePageProcessed(rawPage);
        if (
          next.enhancedCanvas !== rawPage.rawCanvas &&
          next.enhancedCanvas !== rawPage.enhancedCanvas
        ) {
          transient.push(next.enhancedCanvas);
        }
        processed.push(next);
      }
      if (!mountedRef.current) return;
      c = renderStitchedScanCanvas(processed, stitchRenderOpts);
    } finally {
      for (const tc of transient) releaseCanvas(tc);
      if (mountedRef.current) setProcessingPage(false);
    }
    const mergedPage: ScannedPage = {
      id: `scan-merged-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
      name: `${sanitizeDocTitle(activeDocTitle)}-${stitchLayout}.png`,
      rawCanvas: c,
      corners: FULL_FRAME_CORNERS,
      filter: 'original',
      strength: 65,
      enhancedCanvas: c,
      previewUrl: scanThumbnail(c),
    };
    const oldMergedId = mergedPageIdRef.current;
    const oldMerged = oldMergedId ? pages.find((p) => p.id === oldMergedId) : undefined;
    setPreMergePages((prev) => prev ?? pages);
    mergedPageIdRef.current = mergedPage.id;
    clearFlatCache();
    setPages([mergedPage]);
    setSelectedId(mergedPage.id);
    setStitchExcludedIds(new Set());
    setOcrText(null);
    setMode('view');
    if (oldMerged) {
      releaseIfUnusedSoon([oldMerged.rawCanvas, oldMerged.enhancedCanvas]);
    }
  }, [stitchActivePages, stitchRenderOpts, activeDocTitle, stitchLayout, pages, ensurePageProcessed, clearFlatCache, releaseIfUnusedSoon]);

  /**
   * Splits a merged page right back into the original separate pages so each image can be edited or saved separately!
   */
  const handleSplitMergedPages = useCallback(() => {
    if (!preMergePages || preMergePages.length === 0) return;
    const mId = mergedPageIdRef.current;
    const discarded = mId ? pages.filter((p) => p.id === mId) : [];
    const extraNewPages = mId ? pages.filter((p) => p.id !== mId) : [];
    const restored = [...preMergePages, ...extraNewPages];
    mergedPageIdRef.current = null;
    clearFlatCache();
    setPreMergePages(null);
    setPages(restored);
    setSelectedId(restored[0]?.id ?? null);
    setOcrText(null);
    setMode('view');
    releaseIfUnusedSoon(discarded.flatMap((p) => [p.rawCanvas, p.enhancedCanvas]));
  }, [preMergePages, pages, clearFlatCache, releaseIfUnusedSoon]);

  // Reorder pages cleanly by dragging pageId onto targetId's slot (live swap!)
  const reorderPagesById = useCallback((dragId: string, targetId: string) => {
    if (dragId === targetId) return;
    setPages((prev) => {
      const fromIdx = prev.findIndex((p) => p.id === dragId);
      const toIdx = prev.findIndex((p) => p.id === targetId);
      if (fromIdx < 0 || toIdx < 0 || fromIdx === toIdx) return prev;
      const next = [...prev];
      const [moved] = next.splice(fromIdx, 1);
      next.splice(toIdx, 0, moved);
      return next;
    });
  }, []);

  const startCardDrag = useCallback(
    (pageId: string, e: React.PointerEvent, immediate: boolean) => {
      if (e.button !== 0 && e.pointerType === 'mouse') return;
      if (dragSessionRef.current?.longPressTimer) {
        window.clearTimeout(dragSessionRef.current.longPressTimer);
      }

      if (immediate) {
        e.preventDefault();
        e.stopPropagation();
        dragSessionRef.current = {
          pageId,
          pointerId: e.pointerId,
          startX: e.clientX,
          startY: e.clientY,
          active: true,
          longPressTimer: null,
        };
        setDraggingPageId(pageId);
        setDragInitPos({ x: e.clientX, y: e.clientY });
        try {
          navigator.vibrate?.(18);
        } catch {
          // ignore
        }
        return;
      }

      const startX = e.clientX;
      const startY = e.clientY;
      const pointerId = e.pointerId;
      const timer = window.setTimeout(() => {
        const s = dragSessionRef.current;
        if (!s || s.pageId !== pageId || s.pointerId !== pointerId) return;
        s.active = true;
        s.longPressTimer = null;
        setDraggingPageId(pageId);
        setDragInitPos({ x: s.startX, y: s.startY });
        try {
          navigator.vibrate?.(25);
        } catch {
          // ignore
        }
      }, 220);

      dragSessionRef.current = {
        pageId,
        pointerId,
        startX,
        startY,
        active: false,
        longPressTimer: timer,
      };
    },
    []
  );

  // Global touch + mouse drag tracking:
  // - Cancels long-press if user swipes to scroll
  // - Locks native touch scroll ONLY while a drag is actively in progress
  // - Live-reorders cards smoothly in vertical, horizontal, and 2D grid layouts
  useEffect(() => {
    const clearSession = () => {
      const s = dragSessionRef.current;
      if (s?.longPressTimer) window.clearTimeout(s.longPressTimer);
      dragSessionRef.current = null;
      setDraggingPageId(null);
      setDragInitPos(null);
    };

    const onPointerMove = (e: PointerEvent) => {
      const s = dragSessionRef.current;
      if (!s || e.pointerId !== s.pointerId) return;

      if (!s.active) {
        if (Math.hypot(e.clientX - s.startX, e.clientY - s.startY) > 9) {
          clearSession();
        }
        return;
      }

      if (dragGhostRef.current) {
        dragGhostRef.current.style.transform = `translate3d(${e.clientX}px, ${e.clientY}px, 0) translate(-50%, -50%)`;
      }

      const now = performance.now();
      if (now - lastSwapAtRef.current < 120) return;

      let hitId: string | null = null;
      for (const [id, el] of stitchCardRefs.current.entries()) {
        if (id === s.pageId || !el.isConnected) continue;
        const r = el.getBoundingClientRect();
        if (e.clientX >= r.left && e.clientX <= r.right && e.clientY >= r.top && e.clientY <= r.bottom) {
          hitId = id;
          break;
        }
      }

      if (hitId) {
        lastSwapAtRef.current = now;
        reorderPagesById(s.pageId, hitId);
        try {
          navigator.vibrate?.(10);
        } catch {
          // ignore
        }
      }
    };

    const onPointerUp = (e: PointerEvent) => {
      const s = dragSessionRef.current;
      if (s && e.pointerId === s.pointerId) {
        clearSession();
      }
    };

    window.addEventListener('pointermove', onPointerMove, { passive: true });
    window.addEventListener('pointerup', onPointerUp);
    window.addEventListener('pointercancel', onPointerUp);
    return () => {
      window.removeEventListener('pointermove', onPointerMove);
      window.removeEventListener('pointerup', onPointerUp);
      window.removeEventListener('pointercancel', onPointerUp);
    };
  }, [reorderPagesById]);

  // Attach non-passive touchmove scroll lock ONLY while a drag session is actively dragging
  useEffect(() => {
    if (!draggingPageId) return;
    const onTouchMove = (e: TouchEvent) => {
      if (dragSessionRef.current?.active) {
        e.preventDefault();
      }
    };
    window.addEventListener('touchmove', onTouchMove, { passive: false });
    return () => {
      window.removeEventListener('touchmove', onTouchMove);
    };
  }, [draggingPageId]);

  // Live final-export canvas preview (rAF-coalesced, 0 PNG encoding overhead!)
  useEffect(() => {
    if (mode !== 'stitch' || stitchPreviewTab !== 'final' || stitchActivePages.length === 0) {
      return;
    }
    if (stitchPreviewRafRef.current !== null) {
      cancelAnimationFrame(stitchPreviewRafRef.current);
    }
    stitchPreviewRafRef.current = requestAnimationFrame(() => {
      stitchPreviewRafRef.current = null;
      const target = stitchPreviewCanvasRef.current;
      if (!target) return;
      renderStitchedScanCanvas(stitchActivePages, stitchRenderOpts, 0.62, target);
    });
    return () => {
      if (stitchPreviewRafRef.current !== null) {
        cancelAnimationFrame(stitchPreviewRafRef.current);
        stitchPreviewRafRef.current = null;
      }
    };
  }, [mode, stitchPreviewTab, stitchActivePages, stitchRenderOpts]);

  const selectedPage = useMemo(
    () => pages.find((p) => p.id === selectedId) ?? pages[0] ?? null,
    [pages, selectedId]
  );

  useEffect(() => {
    if (!selectedPage) return;
    setOcrText(savedNotes[selectedPage.id] ?? null);
    setSliderStrength(selectedPage.strength);
    setAutoDetectHint(null);
  }, [selectedPage, savedNotes]);

  useUnmountCleanup(() => {
    ocrRunSeqRef.current++;
    ocrAbortRef.current?.abort();
    if (strengthDebounceRef.current !== null) {
      window.clearTimeout(strengthDebounceRef.current);
    }
    if (autoDetectHintTimerRef.current !== null) {
      window.clearTimeout(autoDetectHintTimerRef.current);
    }
    if (cropRafRef.current !== null) {
      cancelAnimationFrame(cropRafRef.current);
    }
    if (cropBaseRef.current) {
      cropBaseRef.current.scaled.width = 0;
      cropBaseRef.current.scaled.height = 0;
      cropBaseRef.current = null;
    }
  });

  const captureFrameFromLiveCamera = useCallback(
    async (lockedCorners?: QuadCorners, isAuto = false) => {
      if (capturingLockRef.current) return;
      const vid = videoRef.current;
      const stream = streamRef.current;
      if (!stream || !vid || !vid.videoWidth || !vid.videoHeight) return;

      capturingLockRef.current = true;
      setCapturingStill(true);
      let timer: number | undefined;
      try {
        playShutterFeedback();
        setShutterFlash(true);
        setTimeout(() => setShutterFlash(false), 140);

        // 1. Grab crisp video frame immediately (~3-5ms, zero shutter lag, exact viewfinder FOV!)
        const frame = document.createElement('canvas');
        const scale = Math.min(1, 3200 / Math.max(vid.videoWidth, vid.videoHeight));
        frame.width = Math.max(1, Math.round(vid.videoWidth * scale));
        frame.height = Math.max(1, Math.round(vid.videoHeight * scale));
        const ctx = frame.getContext('2d', { willReadFrequently: true });
        if (!ctx) return;
        ctx.drawImage(vid, 0, 0, frame.width, frame.height);

        const frameLong = Math.max(frame.width, frame.height);
        const useBatch = batchModeRef.current;
        const openCrop = !useBatch && !isAuto;
        const track = stream.getVideoTracks()[0];
        const ImageCaptureCtor = (window as unknown as {
          ImageCapture?: new (t: MediaStreamTrack) => {
            getPhotoCapabilities?: () => Promise<{
              imageWidth?: { min: number; max: number };
              imageHeight?: { min: number; max: number };
            }>;
            takePhoto: (settings?: { imageWidth?: number; imageHeight?: number }) => Promise<Blob>;
          };
        }).ImageCapture;

        // Fast corner resolver: if live viewfinder ALREADY locked onto the document, refine in ~4ms
        // instead of re-running full 280px Canny/Hough/MBD detection!
        const resolveCornersFast = (target: HTMLCanvasElement, fallback?: QuadCorners): QuadCorners => {
          if (fallback && !isFullFrameQuad(fallback)) {
            const fast = refineLockedCornersFast(target, fallback);
            if (fast.valid) return fast.corners;
          }
          return detectDocumentCorners(target, fallback);
        };

        // 2A. INSTANT SHUTTER-TO-CROP PATH (Single-Page Manual Shutter -> 4-Corner Crop Screen!)
        // Enters the 4-corner crop screen in ~15-35ms without EVER blocking on slow Android takePhoto()!
        if (openCrop) {
          const cornersToUse = resolveCornersFast(frame, lockedCorners);
          const needBgStill =
            frameLong < 1440 && track?.readyState === 'live' && Boolean(ImageCaptureCtor);

          // If the live stream is low-res (<1440px), kick off takePhoto() silently in background
          // while ALREADY opening the crop screen on `frame` immediately!
          let bgPhotoPromise: Promise<Blob> | null = null;
          let bgStream: MediaStream | null = null;
          if (needBgStill && ImageCaptureCtor && track) {
            try {
              const ic = new ImageCaptureCtor(track);
              const photoSettings = cachedPhotoSettingsRef.current;
              bgPhotoPromise = photoSettings
                ? ic.takePhoto(photoSettings).catch(() => ic.takePhoto())
                : ic.takePhoto();
              // Detach stream from live refs BEFORE stopLiveCamera so tracks stay alive only for this still
              bgStream = stream;
              streamRef.current = null;
              if (videoRef.current) videoRef.current.srcObject = null;
            } catch {
              bgPhotoPromise = null;
              bgStream = null;
            }
          }

          stableStartMsRef.current = null;
          setLockProgress(0);
          const page = await ingestCanvas(
            frame,
            `scan-${pagesLenRef.current + 1}.jpg`,
            true,
            preferredPresetRef.current,
            cornersToUse
          );
          setLastShotThumb(page.previewUrl);
          setSessionShots((n) => n + 1);
          stopLiveCamera();

          if (bgPhotoPromise && bgStream) {
            let cancelled = false;
            const streamToStop = bgStream;
            let bgTimer = 0;
            const stopBgStream = () => {
              cancelled = true;
              window.clearTimeout(bgTimer);
              for (const t of streamToStop.getTracks()) t.stop();
            };
            bgStillCleanupRef.current = stopBgStream;

            void (async () => {
              try {
                const photo = await Promise.race([
                  bgPhotoPromise,
                  new Promise<never>((_, reject) => {
                    bgTimer = window.setTimeout(() => reject(new Error('BG still timeout')), 1200);
                  }),
                ]);
                if (cancelled || modeRef.current !== 'crop') return;
                const still = await blobOrFileToCanvas(photo, 2600);
                if (cancelled || modeRef.current !== 'crop' || draggingCornerRef.current !== null) {
                  still.width = still.height = 0;
                  return;
                }
                const stillLong = Math.max(still.width, still.height);
                const sameOrientation =
                  (still.width >= still.height) === (frame.width >= frame.height);
                const sameAspect =
                  Math.abs(
                    still.width / Math.max(1, still.height) -
                      frame.width / Math.max(1, frame.height)
                  ) < 0.06;
                const frameQ = probeCanvasQuality(frame);
                const stillQ = probeCanvasQuality(still);
                const notSeverelyDark =
                  stillQ.p85Lum >= 85 || stillQ.meanLum >= frameQ.meanLum * 0.58;
                const notMotionBlurred =
                  frameQ.sharpness <= 1 ||
                  stillQ.sharpness >= frameQ.sharpness * 0.65 ||
                  stillLong >= frameLong * 1.45;
                // Only silently upgrade when FOV matches 1:1 (zero visual jump under user's eyes!)
                const current = pagesStateRef.current.find((p) => p.id === page.id);
                if (
                  current &&
                  current.needsEnhance &&
                  current.rawCanvas === frame &&
                  sameOrientation &&
                  sameAspect &&
                  stillLong >= frameLong * 1.15 &&
                  notSeverelyDark &&
                  notMotionBlurred
                ) {
                  setPages((prev) =>
                    prev.map((p) =>
                      p.id === page.id && p.needsEnhance && p.rawCanvas === frame
                        ? { ...p, rawCanvas: still, enhancedCanvas: still }
                        : p
                    )
                  );
                  // Safely release superseded frame once React commits the upgraded rawCanvas
                  window.setTimeout(() => {
                    if (
                      !pagesStateRef.current.some(
                        (p) => p.rawCanvas === frame || p.enhancedCanvas === frame
                      )
                    ) {
                      frame.width = frame.height = 0;
                    }
                  }, 600);
                } else {
                  still.width = still.height = 0;
                }
              } catch {
                // Keep instant frozen video frame cleanly
              } finally {
                stopBgStream();
                if (bgStillCleanupRef.current === stopBgStream) {
                  bgStillCleanupRef.current = null;
                }
              }
            })();
          }
          return;
        }

        // 2B. BATCH / AUTO-CAPTURE PATH (skips takePhoto when live 4:3 video is already >=1440px crisp!)
        const thumb = extractTinyGrayThumb(frame);
        let fullCanvas = frame;
        if (frameLong < 1440 && track?.readyState === 'live' && ImageCaptureCtor) {
          try {
            const ic = new ImageCaptureCtor(track);
            const photoSettings = cachedPhotoSettingsRef.current;
            const capturePhoto = () =>
              photoSettings
                ? ic.takePhoto(photoSettings).catch(() => ic.takePhoto())
                : ic.takePhoto();
            const photo = await Promise.race([
              capturePhoto(),
              new Promise<never>((_, reject) => {
                timer = window.setTimeout(() => reject(new Error('Photo timeout')), 1400);
              }),
            ]);
            if (streamRef.current !== stream) {
              releaseCanvas(frame);
              return;
            }
            const still = await blobOrFileToCanvas(photo, 2600);
            if (streamRef.current !== stream) {
              releaseCanvas(still);
              releaseCanvas(frame);
              return;
            }
            const stillLong = Math.max(still.width, still.height);
            const sameOrientation =
              (still.width >= still.height) === (frame.width >= frame.height);
            const frameQ = probeCanvasQuality(frame);
            const stillQ = probeCanvasQuality(still);
            const notSeverelyDark = stillQ.p85Lum >= 85 || stillQ.meanLum >= frameQ.meanLum * 0.55;
            const notMotionBlurred =
              frameQ.sharpness <= 1 ||
              stillQ.sharpness >= frameQ.sharpness * 0.62 ||
              stillLong >= frameLong * 1.45;
            const useStill = sameOrientation
              ? stillLong >= frameLong * 0.95 && notSeverelyDark && notMotionBlurred
              : (frameLong < 1100 && stillLong >= frameLong * 1.15 && notSeverelyDark) ||
                (Math.min(still.width, still.height) >= frameLong * 1.35 &&
                  stillQ.sharpness >= frameQ.sharpness * 0.72 &&
                  notSeverelyDark);
            if (useStill) {
              fullCanvas = still;
            } else {
              still.width = still.height = 0;
            }
          } catch {
            // Keep instant frozen video frame
          }
        }
        if (streamRef.current !== stream) {
          releaseCanvas(fullCanvas);
          if (fullCanvas !== frame) releaseCanvas(frame);
          return;
        }
        const sameAspect =
          Math.abs(
            fullCanvas.width / Math.max(1, fullCanvas.height) -
              frame.width / Math.max(1, frame.height)
          ) < 0.08;
        const fallback = fullCanvas === frame || sameAspect ? lockedCorners : undefined;
        const cornersToUse = resolveCornersFast(fullCanvas, fallback);
        if (fullCanvas !== frame) frame.width = frame.height = 0;
        capturedThumbRef.current = thumb;
        stableStartMsRef.current = null;
        setLockProgress(0);

        // Yield 1 paint frame so the shutter flash displays cleanly before warp+filter runs
        await nextFrame();
        const page = await ingestCanvas(
          fullCanvas,
          `scan-${pagesLenRef.current + 1}.jpg`,
          false,
          preferredPresetRef.current,
          cornersToUse
        );
        setLastShotThumb(page.previewUrl);
        setSessionShots((n) => n + 1);

        if (!useBatch) {
          stopLiveCamera();
        } else {
          waitTurnRef.current = true;
          setCameraStatus('wait-turn');
        }
      } finally {
        window.clearTimeout(timer);
        if (!streamRef.current || streamRef.current === stream) {
          capturingLockRef.current = false;
          setCapturingStill(false);
        }
      }
    },
    [ingestCanvas, stopLiveCamera]
  );

  // Start or switch camera stream using TRUE 4:3 full-sensor FOV (eliminates Android 16:9 EIS zoom crop!)
  const startCameraStream = useCallback(
    async (explicitDeviceId?: string) => {
      stopCameraTracksOnly();
      const session = ++cameraSessionRef.current;
      setCameraError(null);
      setTorchOn(false);

      const isPortrait = typeof window !== 'undefined' && window.innerHeight >= window.innerWidth;
      // Native 4:3 full photo sensor at highest crisp 8MP resolution (avoids Android 16:9 EIS zoom crop!)
      const videoConstraints: MediaTrackConstraints = explicitDeviceId
        ? {
            deviceId: { exact: explicitDeviceId },
            width: { ideal: isPortrait ? 2448 : 3264 },
            height: { ideal: isPortrait ? 3264 : 2448 },
            aspectRatio: { ideal: isPortrait ? 3 / 4 : 4 / 3 },
          }
        : {
            facingMode: { ideal: 'environment' },
            width: { ideal: isPortrait ? 2448 : 3264 },
            height: { ideal: isPortrait ? 3264 : 2448 },
            aspectRatio: { ideal: isPortrait ? 3 / 4 : 4 / 3 },
          };

      let stream: MediaStream;
      try {
        stream = await navigator.mediaDevices.getUserMedia({
          video: videoConstraints,
          audio: false,
        });
      } catch {
        if (!mountedRef.current || cameraSessionRef.current !== session) return;
        // Safe fallback if a device rejects aspectRatio constraint
        stream = await navigator.mediaDevices.getUserMedia({
          video: explicitDeviceId
            ? { deviceId: { exact: explicitDeviceId } }
            : { facingMode: { ideal: 'environment' } },
          audio: false,
        });
      }

      // Immediately release hardware camera tracks if unmounted, closed, or superseded mid-open!
      if (!mountedRef.current || cameraSessionRef.current !== session) {
        for (const t of stream.getTracks()) t.stop();
        return;
      }

      streamRef.current = stream;
      const track = stream.getVideoTracks()[0];

      // Inspect hardware capabilities: pull zoom out to WIDEST available FOV + enable continuous AF!
      if (track && typeof track.getCapabilities === 'function') {
        const caps = track.getCapabilities() as ExtendedTrackCapabilities;
        setTorchSupported(Boolean(caps?.torch));

        const advanced: Record<string, unknown>[] = [];
        if (caps?.focusMode && caps.focusMode.includes('continuous')) {
          advanced.push({ focusMode: 'continuous' });
        }
        if (caps?.zoom && typeof caps.zoom.min === 'number' && typeof caps.zoom.max === 'number') {
          const zMin = caps.zoom.min;
          const zMax = caps.zoom.max;
          if (zMax > zMin + 0.05) {
            setZoomRange({ min: zMin, max: zMax });
            const nativeZoom = Math.max(zMin, Math.min(1, zMax));
            setCurrentZoom(nativeZoom);
            advanced.push({ zoom: nativeZoom });
          } else {
            setZoomRange(null);
          }
        } else {
          setZoomRange(null);
        }

        if (advanced.length > 0) {
          await track
            .applyConstraints({ advanced: advanced as MediaTrackConstraintSet[] })
            .catch(() => {});
          if (!mountedRef.current || cameraSessionRef.current !== session || streamRef.current !== stream) {
            for (const t of stream.getTracks()) t.stop();
            return;
          }
        }
      }

      // Discover all rear-facing lenses (e.g., Main + 0.6x Ultra-Wide on Android!)
      if (navigator.mediaDevices?.enumerateDevices) {
        try {
          const allDevs = await navigator.mediaDevices.enumerateDevices();
          if (!mountedRef.current || cameraSessionRef.current !== session || streamRef.current !== stream) {
            return;
          }
          const backs = allDevs.filter((d) => {
            if (d.kind !== 'videoinput') return false;
            const lbl = (d.label || '').toLowerCase();
            if (/front|user|selfie|前置/.test(lbl)) return false;
            return true;
          });
          if (backs.length > 1) {
            setRearCameras(backs);
            const activeId = track?.getSettings?.().deviceId;
            const idx = backs.findIndex((b) => b.deviceId === activeId);
            if (idx >= 0) setActiveRearIndex(idx);
          }
        } catch {
          // ignore
        }
      }

      // Pre-warm ImageCapture photo capabilities asynchronously ONCE on camera start (0ms at shutter!)
      const ImageCaptureCtor = (window as unknown as {
        ImageCapture?: new (t: MediaStreamTrack) => {
          getPhotoCapabilities?: () => Promise<{
            imageWidth?: { min: number; max: number };
            imageHeight?: { min: number; max: number };
          }>;
        };
      }).ImageCapture;
      if (track && ImageCaptureCtor) {
        try {
          const ic = new ImageCaptureCtor(track);
          if (typeof ic.getPhotoCapabilities === 'function') {
            void ic
              .getPhotoCapabilities()
              .then((caps) => {
                if (streamRef.current !== stream) return;
                if (caps?.imageWidth?.max && caps?.imageHeight?.max) {
                  cachedPhotoSettingsRef.current = {
                    imageWidth: Math.max(caps.imageWidth.min, Math.min(2400, caps.imageWidth.max)),
                    imageHeight: Math.max(caps.imageHeight.min, Math.min(2400, caps.imageHeight.max)),
                  };
                }
              })
              .catch(() => {});
          }
        } catch {
          // ignore
        }
      }

      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => {});
      } else {
        requestAnimationFrame(() => {
          if (videoRef.current && streamRef.current === stream) {
            videoRef.current.srcObject = stream;
            void videoRef.current.play().catch(() => {});
          }
        });
      }
    },
    [stopCameraTracksOnly]
  );

  // Open Full-Screen CamScanner Live Camera
  const openLiveCamera = async () => {
    setCameraError(null);
    setSessionShots(0);
    setLastShotThumb(null);
    setCameraStatus('searching');
    setLockProgress(0);
    waitTurnRef.current = false;
    capturingLockRef.current = false;
    smoothedCornersRef.current = null;
    lastRawCornersRef.current = null;
    prevThumbRef.current = null;
    capturedThumbRef.current = null;
    stableStartMsRef.current = null;
    setCameraOpen(true);

    try {
      await startCameraStream();
    } catch (err) {
      setCameraError(
        err instanceof Error
          ? err.message
          : locale === 'zh'
            ? '无法访问实时摄像头，可改用「系统相机拍照」按钮'
            : 'Live camera unavailable — use System Camera button instead.'
      );
    }
  };

  const applyZoomLevel = async (targetZoom: number) => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track || !zoomRange) return;
    const clamped = Math.max(zoomRange.min, Math.min(zoomRange.max, targetZoom));
    try {
      await track.applyConstraints({
        advanced: [{ zoom: clamped } as MediaTrackConstraintSet],
      });
      setCurrentZoom(clamped);
    } catch {
      // ignore unsupported zoom value
    }
  };

  const switchRearLens = async () => {
    if (rearCameras.length <= 1) return;
    const nextIdx = (activeRearIndex + 1) % rearCameras.length;
    setActiveRearIndex(nextIdx);
    smoothedCornersRef.current = null;
    lastRawCornersRef.current = null;
    stableStartMsRef.current = null;
    try {
      await startCameraStream(rearCameras[nextIdx].deviceId);
    } catch {
      // ignore
    }
  };

  const toggleTorch = async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    const next = !torchOn;
    try {
      await track.applyConstraints({
        advanced: [{ torch: next } as MediaTrackConstraintSet],
      });
      setTorchOn(next);
    } catch {
      // ignore unsupported torch
    }
  };

  const handleCameraTapFocus = async (e: React.MouseEvent<HTMLDivElement>) => {
    const rect = e.currentTarget.getBoundingClientRect();
    const relX = Math.max(0.05, Math.min(0.95, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const relY = Math.max(0.05, Math.min(0.95, (e.clientY - rect.top) / Math.max(1, rect.height)));
    setFocusReticle({ x: e.clientX - rect.left, y: e.clientY - rect.top });
    window.setTimeout(() => setFocusReticle(null), 950);

    const track = streamRef.current?.getVideoTracks()[0];
    if (!track || typeof track.applyConstraints !== 'function') return;
    try {
      await track.applyConstraints({
        advanced: [
          {
            focusMode: 'single-shot',
            pointsOfInterest: [{ x: relX, y: relY }],
          } as unknown as MediaTrackConstraintSet,
        ],
      });
      window.setTimeout(() => {
        void track
          .applyConstraints({
            advanced: [{ focusMode: 'continuous' } as unknown as MediaTrackConstraintSet],
          })
          .catch(() => {});
      }, 1100);
    } catch {
      // ignore if device HAL only supports continuous AF
    }
  };

  // Real-time ~8 FPS Document Edge Tracking + Steady Auto-Capture + Page-Turn Detection Loop
  useEffect(() => {
    if (!cameraOpen || cameraError) return;
    let alive = true;
    let timerId: number | null = null;
    let missedFrames = 0;

    const tick = () => {
      if (!alive) return;
      const vid = videoRef.current;
      const overlay = overlayCanvasRef.current;
      if (!vid || !overlay || vid.readyState < 2 || vid.videoWidth === 0 || capturingLockRef.current) {
        timerId = window.setTimeout(tick, 140);
        return;
      }

      let probe = probeCanvasRef.current;
      if (!probe) {
        probe = document.createElement('canvas');
        probeCanvasRef.current = probe;
      }
      const scale = Math.min(1, 200 / Math.max(vid.videoWidth, vid.videoHeight));
      const pw = Math.max(48, Math.round(vid.videoWidth * scale));
      const ph = Math.max(48, Math.round(vid.videoHeight * scale));
      if (probe.width !== pw || probe.height !== ph) {
        probe.width = pw;
        probe.height = ph;
      }
      const pCtx = probe.getContext('2d', { willReadFrequently: true });
      if (!pCtx) {
        timerId = window.setTimeout(tick, 90);
        return;
      }
      pCtx.drawImage(vid, 0, 0, pw, ph);

      const currThumb = extractTinyGrayThumb(probe);
      const frameMotion = computeThumbMotion(prevThumbRef.current, currThumb);
      prevThumbRef.current = currThumb;

      const det = detectDocumentCornersDetailed(probe, 200);
      const probePixels = det.found ? pCtx.getImageData(0, 0, pw, ph).data : null;
      const rawRefined =
        det.found && probePixels
          ? refineQuadOnImageData(det.corners, probePixels, pw, ph, 0.0032)
          : det.corners;
      const foundValid =
        det.found && probePixels !== null && isValidPaperBoundary(rawRefined, probePixels, pw, ph);
      const refinedCorners = foundValid ? rawRefined : det.corners;
      const now = performance.now();

      let progressPct = 0;

      if (waitTurnRef.current) {
        const diffFromCaptured = computeThumbMotion(capturedThumbRef.current, currThumb);
        if (diffFromCaptured > 16 || !foundValid) {
          waitTurnRef.current = false;
          stableStartMsRef.current = null;
          setCameraStatus(foundValid ? 'tracking' : 'searching');
        } else {
          setCameraStatus('wait-turn');
        }
      } else if (foundValid) {
        missedFrames = 0;
        const smoothed = smoothedCornersRef.current
          ? lerpCorners(smoothedCornersRef.current, refinedCorners, 0.4)
          : refinedCorners;
        smoothedCornersRef.current = smoothed;

        const cornerDelta = lastRawCornersRef.current
          ? maxCornerShift(lastRawCornersRef.current, refinedCorners)
          : 1;
        lastRawCornersRef.current = refinedCorners;

        if (autoCaptureRef.current && cornerDelta < 0.028 && frameMotion < 13) {
          if (stableStartMsRef.current === null) {
            stableStartMsRef.current = now;
          }
          const elapsed = now - stableStartMsRef.current;
          const holdMs = 780;
          progressPct = Math.min(100, Math.round((elapsed / holdMs) * 100));
          setLockProgress(progressPct);
          setCameraStatus('locking');

          if (elapsed >= holdMs) {
            void captureFrameFromLiveCamera(smoothed, true);
            timerId = window.setTimeout(tick, 320);
            return;
          }
        } else {
          stableStartMsRef.current = null;
          setLockProgress(0);
          setCameraStatus('tracking');
        }
      } else {
        missedFrames++;
        if (missedFrames >= 4 || frameMotion > 18) {
          smoothedCornersRef.current = null;
          lastRawCornersRef.current = null;
          stableStartMsRef.current = null;
          setLockProgress(0);
          setCameraStatus('searching');
        } else {
          stableStartMsRef.current = null;
          setLockProgress(0);
        }
      }

      // Paint real-time quad overlay aligned accurately with video `object-contain`
      const rect = overlay.getBoundingClientRect();
      const cw = Math.max(1, Math.round(rect.width));
      const ch = Math.max(1, Math.round(rect.height));
      if (overlay.width !== cw || overlay.height !== ch) {
        overlay.width = cw;
        overlay.height = ch;
      }
      const oCtx = overlay.getContext('2d');
      if (oCtx) {
        oCtx.clearRect(0, 0, cw, ch);

        const drawQuad = smoothedCornersRef.current;
        if (drawQuad && (foundValid || missedFrames < 4)) {
          const containScale = Math.min(cw / vid.videoWidth, ch / vid.videoHeight);
          const dispW = vid.videoWidth * containScale;
          const dispH = vid.videoHeight * containScale;
          const offX = (cw - dispW) * 0.5;
          const offY = (ch - dispH) * 0.5;

          const pts = drawQuad.map((pt) => ({
            x: offX + pt.x * dispW,
            y: offY + pt.y * dispH,
          }));

          const isLocking = progressPct > 0;
          const isWait = waitTurnRef.current;
          const strokeCol = isWait ? '#F59E0B' : isLocking ? '#10B981' : '#3B82F6';
          const fillCol = isWait
            ? 'rgba(245, 158, 11, 0.12)'
            : isLocking
              ? 'rgba(16, 185, 129, 0.18)'
              : 'rgba(59, 130, 246, 0.16)';

          oCtx.save();
          oCtx.beginPath();
          oCtx.moveTo(pts[0].x, pts[0].y);
          oCtx.lineTo(pts[1].x, pts[1].y);
          oCtx.lineTo(pts[2].x, pts[2].y);
          oCtx.lineTo(pts[3].x, pts[3].y);
          oCtx.closePath();
          oCtx.fillStyle = fillCol;
          oCtx.fill();
          oCtx.lineWidth = 3;
          oCtx.strokeStyle = strokeCol;
          oCtx.stroke();

          for (const pt of pts) {
            oCtx.beginPath();
            oCtx.arc(pt.x, pt.y, 7, 0, Math.PI * 2);
            oCtx.fillStyle = strokeCol;
            oCtx.fill();
            oCtx.lineWidth = 2.5;
            oCtx.strokeStyle = '#FFFFFF';
            oCtx.stroke();
          }

          if (isLocking && progressPct > 5) {
            const cx = (pts[0].x + pts[1].x + pts[2].x + pts[3].x) * 0.25;
            const cy = (pts[0].y + pts[1].y + pts[2].y + pts[3].y) * 0.25;
            oCtx.beginPath();
            oCtx.arc(cx, cy, 26, 0, Math.PI * 2);
            oCtx.fillStyle = 'rgba(0, 0, 0, 0.55)';
            oCtx.fill();
            oCtx.beginPath();
            oCtx.arc(
              cx,
              cy,
              22,
              -Math.PI / 2,
              -Math.PI / 2 + (Math.PI * 2 * progressPct) / 100
            );
            oCtx.strokeStyle = '#10B981';
            oCtx.lineWidth = 4;
            oCtx.lineCap = 'round';
            oCtx.stroke();
          }
          oCtx.restore();
        }
      }

      timerId = window.setTimeout(tick, 70);
    };

    timerId = window.setTimeout(tick, 120);
    return () => {
      alive = false;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [cameraOpen, cameraError, captureFrameFromLiveCamera]);

  // Imperative 60 FPS 4-corner crop renderer using a cached display-sized base canvas
  // (never reallocates a 30MB backing store or re-renders React on pointermove!)
  const paintCropCanvas = useCallback(
    (raw: HTMLCanvasElement, corners: QuadCorners, activeCorner: number | null) => {
      const canvas = cropCanvasRef.current;
      if (!canvas) return;

      let base = cropBaseRef.current;
      if (!base || base.raw !== raw) {
        if (base) {
          base.scaled.width = 0;
          base.scaled.height = 0;
        }
        const maxSide = isMobile ? 1120 : 1600;
        const scale = Math.min(1, maxSide / Math.max(1, raw.width, raw.height));
        const sw = Math.max(1, Math.round(raw.width * scale));
        const sh = Math.max(1, Math.round(raw.height * scale));
        const scaled = document.createElement('canvas');
        scaled.width = sw;
        scaled.height = sh;
        const sCtx = scaled.getContext('2d');
        if (sCtx) {
          sCtx.imageSmoothingEnabled = true;
          sCtx.imageSmoothingQuality = 'medium';
          const lift = computeCropBrightnessLift(raw);
          if (lift && 'filter' in sCtx) {
            sCtx.filter = lift.filter;
            sCtx.drawImage(raw, 0, 0, sw, sh);
            sCtx.filter = 'none';
          } else {
            sCtx.drawImage(raw, 0, 0, sw, sh);
            if (lift) {
              brightenCropDisplayCanvasFallback(scaled, lift.gain, lift.gamma);
            }
          }
        }
        base = { raw, scaled };
        cropBaseRef.current = base;
      }

      const w = base.scaled.width;
      const h = base.scaled.height;
      if (canvas.width !== w || canvas.height !== h) {
        canvas.width = w;
        canvas.height = h;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      ctx.drawImage(base.scaled, 0, 0);

      const pts = corners.map((c) => ({ x: c.x * w, y: c.y * h }));
      ctx.save();
      ctx.fillStyle = 'rgba(11, 12, 15, 0.30)';
      ctx.beginPath();
      ctx.rect(0, 0, w, h);
      ctx.moveTo(pts[0].x, pts[0].y);
      ctx.lineTo(pts[3].x, pts[3].y);
      ctx.lineTo(pts[2].x, pts[2].y);
      ctx.lineTo(pts[1].x, pts[1].y);
      ctx.closePath();
      ctx.fill('evenodd');
      ctx.restore();

      const unit = Math.max(2, Math.round(Math.max(w, h) / 320));
      ctx.save();
      ctx.strokeStyle = '#3B82F6';
      ctx.lineWidth = unit * 1.4;
      ctx.beginPath();
      ctx.moveTo(pts[0].x, pts[0].y);
      ctx.lineTo(pts[1].x, pts[1].y);
      ctx.lineTo(pts[2].x, pts[2].y);
      ctx.lineTo(pts[3].x, pts[3].y);
      ctx.closePath();
      ctx.stroke();

      const handleR = Math.max(12, Math.round(Math.max(w, h) / 42));
      pts.forEach((pt, idx) => {
        ctx.beginPath();
        ctx.arc(pt.x, pt.y, handleR, 0, Math.PI * 2);
        ctx.fillStyle = activeCorner === idx ? '#10B981' : '#2563EB';
        ctx.fill();
        ctx.lineWidth = unit * 1.3;
        ctx.strokeStyle = '#FFFFFF';
        ctx.stroke();
      });

      if (activeCorner !== null) {
        const pt = pts[activeCorner];
        const loupeR = Math.max(46, Math.round(Math.min(w, h) * 0.13));
        const loupeX = Math.max(loupeR + 12, Math.min(w - loupeR - 12, pt.x));
        const loupeY = pt.y > loupeR * 2.5 ? pt.y - loupeR * 1.7 : pt.y + loupeR * 1.7;

        ctx.save();
        ctx.beginPath();
        ctx.arc(loupeX, loupeY, loupeR, 0, Math.PI * 2);
        ctx.clip();
        const zoom = 2.4;
        // Sample directly from high-res raw inside the small loupe circle for crisp precision!
        const rawPtX = corners[activeCorner].x * raw.width;
        const rawPtY = corners[activeCorner].y * raw.height;
        const srcR = (loupeR / zoom) * (raw.width / Math.max(1, w));
        ctx.drawImage(
          raw,
          rawPtX - srcR,
          rawPtY - srcR,
          srcR * 2,
          srcR * 2,
          loupeX - loupeR,
          loupeY - loupeR,
          loupeR * 2,
          loupeR * 2
        );
        ctx.strokeStyle = '#10B981';
        ctx.lineWidth = Math.max(1.5, unit * 0.7);
        ctx.beginPath();
        ctx.moveTo(loupeX - 14, loupeY);
        ctx.lineTo(loupeX + 14, loupeY);
        ctx.moveTo(loupeX, loupeY - 14);
        ctx.lineTo(loupeX, loupeY + 14);
        ctx.stroke();
        ctx.restore();

        ctx.beginPath();
        ctx.arc(loupeX, loupeY, loupeR, 0, Math.PI * 2);
        ctx.lineWidth = unit * 1.5;
        ctx.strokeStyle = '#FFFFFF';
        ctx.stroke();
      }

      ctx.restore();
    },
    [isMobile]
  );

  // Sync paint when entering crop mode, switching page, or resetting corners via buttons
  useEffect(() => {
    if (mode !== 'crop' || !selectedPage || !cropCanvasRef.current) return;
    draftCornersRef.current = draftCorners;
    paintCropCanvas(selectedPage.rawCanvas, draftCorners, draggingCornerRef.current);
  }, [mode, selectedPage, draftCorners, paintCropCanvas]);

  const toNormCoords = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const c = cropCanvasRef.current!;
    const rect = c.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width))),
      y: Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height))),
    };
  };

  const handleCropPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!cropCanvasRef.current || !selectedPage) return;
    const pt = toNormCoords(e);
    let bestIdx = 0;
    let bestDist = Infinity;
    draftCornersRef.current.forEach((c, idx) => {
      const d = Math.hypot(c.x - pt.x, c.y - pt.y);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = idx;
      }
    });
    if (bestDist < 0.2) {
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      draggingCornerRef.current = bestIdx;
      paintCropCanvas(selectedPage.rawCanvas, draftCornersRef.current, bestIdx);
    }
  };

  const handleCropPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const idx = draggingCornerRef.current;
    if (idx === null || !selectedPage) return;
    const pt = toNormCoords(e);
    const next = [...draftCornersRef.current] as QuadCorners;
    next[idx] = pt;
    draftCornersRef.current = next;
    if (cropRafRef.current === null) {
      const raw = selectedPage.rawCanvas;
      cropRafRef.current = requestAnimationFrame(() => {
        cropRafRef.current = null;
        paintCropCanvas(raw, draftCornersRef.current, draggingCornerRef.current);
      });
    }
  };

  const handleCropPointerUp = () => {
    if (draggingCornerRef.current === null) return;
    draggingCornerRef.current = null;
    if (cropRafRef.current !== null) {
      cancelAnimationFrame(cropRafRef.current);
      cropRafRef.current = null;
    }
    const committed = draftCornersRef.current;
    setDraftCorners(committed);
    if (selectedPage) {
      paintCropCanvas(selectedPage.rawCanvas, committed, null);
    }
  };

  const applyDraftCrop = async () => {
    if (!selectedPage) return;
    cancelBgStillUpgrade();
    const seq = ++enhanceSeqRef.current;
    const targetPage = selectedPage;
    const oldEnhanced = targetPage.enhancedCanvas;
    const finalCorners = draftCornersRef.current;
    setProcessingPage(true);
    await nextFrame();
    try {
      const tableAxes = isFullFrameQuad(finalCorners)
        ? targetPage.tableAxes ?? estimateTableAxes(targetPage.rawCanvas)
        : undefined;
      const flatCanvas = await getFlatAsync(targetPage.rawCanvas, finalCorners);
      if (!mountedRef.current || enhanceSeqRef.current !== seq) return;
      const enhancedCanvas = await applyScanFilterAsync(
        flatCanvas,
        targetPage.filter,
        targetPage.strength,
        targetPage.straightenRules ? tableAxes : undefined
      );
      if (!mountedRef.current || enhanceSeqRef.current !== seq) {
        if (enhancedCanvas !== targetPage.rawCanvas && enhancedCanvas !== oldEnhanced) {
          releaseCanvas(enhancedCanvas);
        }
        return;
      }
      const previewUrl = scanThumbnail(enhancedCanvas);

      setPages((prev) =>
        prev.map((p) =>
          p.id === targetPage.id
            ? { ...p, corners: finalCorners, tableAxes, enhancedCanvas, previewUrl, needsEnhance: false }
            : p
        )
      );
      setMode('view');
      if (oldEnhanced !== targetPage.rawCanvas && oldEnhanced !== enhancedCanvas) {
        releaseIfUnusedSoon([oldEnhanced]);
      }
    } finally {
      if (mountedRef.current && enhanceSeqRef.current === seq) {
        setProcessingPage(false);
      }
    }
  };

  const rotateSelectedPage = () => {
    if (!selectedPage) return;
    enhanceSeqRef.current++;
    if (strengthDebounceRef.current !== null) {
      window.clearTimeout(strengthDebounceRef.current);
      strengthDebounceRef.current = null;
    }
    const oldRaw = selectedPage.rawCanvas;
    const oldEnhanced = selectedPage.enhancedCanvas;
    const rotatedRaw = rotateCanvas90(oldRaw, true);
    const activeCorners = mode === 'crop' ? draftCornersRef.current : selectedPage.corners;
    const rotatedCorners = rotateCorners90CW(activeCorners);
    const prior = activeCorners === selectedPage.corners ? selectedPage.tableAxes : undefined;
    const tableAxes = prior ? { horizontal: -prior.vertical, vertical: -prior.horizontal } : undefined;

    // Fast direct rotation! Never re-warp or re-run 4-stage filter just to rotate 90°!
    if (mode === 'crop' || selectedPage.needsEnhance) {
      clearFlatCache();
      const previewUrl = scanThumbnail(rotatedRaw, 420);
      draftCornersRef.current = rotatedCorners;
      setDraftCorners(rotatedCorners);
      setPages((prev) =>
        prev.map((p) =>
          p.id === selectedPage.id
            ? {
                ...p,
                rawCanvas: rotatedRaw,
                corners: rotatedCorners,
                tableAxes,
                enhancedCanvas: rotatedRaw,
                previewUrl,
                needsEnhance: true,
              }
            : p
        )
      );
      releaseIfUnusedSoon([oldRaw, oldEnhanced]);
      return;
    }

    const rotatedEnhanced = rotateCanvas90(oldEnhanced, true);
    clearFlatCache();
    const previewUrl = scanThumbnail(rotatedEnhanced, 560);

    setPages((prev) =>
      prev.map((p) =>
        p.id === selectedPage.id
          ? {
              ...p,
              rawCanvas: rotatedRaw,
              corners: rotatedCorners,
              tableAxes,
              enhancedCanvas: rotatedEnhanced,
              previewUrl,
              needsEnhance: false,
            }
          : p
      )
    );
    releaseIfUnusedSoon([oldRaw, oldEnhanced]);
  };

  const updateFilterOrStrength = useCallback(
    async (
      nextFilter: ScanFilterId,
      nextStrength: number,
      commitCrop = false,
      straightenRules = selectedPage?.straightenRules
    ) => {
      if (!selectedPage) return;
      if (strengthDebounceRef.current !== null) {
        window.clearTimeout(strengthDebounceRef.current);
        strengthDebounceRef.current = null;
      }
      const seq = ++enhanceSeqRef.current;
      const targetPage = selectedPage;
      const oldEnhanced = targetPage.enhancedCanvas;
      setPreferredPreset(nextFilter);
      setSliderStrength(nextStrength);
      setProcessingPage(true);
      await nextFrame();
      try {
        const activeCorners = commitCrop ? draftCornersRef.current : targetPage.corners;
        const tableAxes = activeCorners === targetPage.corners ? targetPage.tableAxes : undefined;
        const flatCanvas = await getFlatAsync(targetPage.rawCanvas, activeCorners);
        if (!mountedRef.current || enhanceSeqRef.current !== seq) return;
        const enhancedCanvas = await applyScanFilterAsync(
          flatCanvas,
          nextFilter,
          nextStrength,
          straightenRules ? tableAxes : undefined
        );
        if (!mountedRef.current || enhanceSeqRef.current !== seq) {
          if (enhancedCanvas !== targetPage.rawCanvas && enhancedCanvas !== oldEnhanced) {
            releaseCanvas(enhancedCanvas);
          }
          return;
        }
        const previewUrl = scanThumbnail(enhancedCanvas);
        setPages((prev) =>
          prev.map((p) =>
            p.id === targetPage.id
              ? {
                  ...p,
                  corners: activeCorners,
                  tableAxes,
                  straightenRules,
                  filter: nextFilter,
                  strength: nextStrength,
                  enhancedCanvas,
                  previewUrl,
                  needsEnhance: false,
                }
              : p
          )
        );
        if (commitCrop) {
          setMode('view');
        }
        if (oldEnhanced !== targetPage.rawCanvas && oldEnhanced !== enhancedCanvas) {
          releaseIfUnusedSoon([oldEnhanced]);
        }
      } finally {
        if (mountedRef.current && enhanceSeqRef.current === seq) {
          setProcessingPage(false);
        }
      }
    },
    [selectedPage, getFlatAsync, releaseIfUnusedSoon]
  );

  const handleStrengthSliderChange = (nextVal: number) => {
    setSliderStrength(nextVal);
    if (!selectedPage) return;
    if (strengthDebounceRef.current !== null) {
      window.clearTimeout(strengthDebounceRef.current);
    }
    const filter = selectedPage.filter;
    strengthDebounceRef.current = window.setTimeout(() => {
      strengthDebounceRef.current = null;
      void updateFilterOrStrength(filter, nextVal);
    }, 110);
  };

  const movePage = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    setPages((prev) => {
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item);
      return next;
    });
  };

  const removePage = (id: string) => {
    enhanceSeqRef.current++;
    const removed = pagesStateRef.current.find((p) => p.id === id);
    clearFlatCache();
    setPages((prev) => {
      const next = prev.filter((p) => p.id !== id);
      if (selectedId === id) setSelectedId(next[0]?.id ?? null);
      if (next.length === 0) setMode('view');
      return next;
    });
    if (removed) {
      releaseIfUnusedSoon([removed.rawCanvas, removed.enhancedCanvas]);
    }
  };

  const buildPdfFile = async (sourcePages: ScannedPage[], title: string): Promise<File> => {
    const pdfDoc = await PDFDocument.create();
    const A4_W = 595.28;
    const A4_H = 841.89;

    for (const rawPage of sourcePages) {
      await withProcessedPage(rawPage, async (page) => {
        const textScan = page.filter !== 'original' && page.filter !== 'lighten';
        const blob = textScan
          ? await canvasToPngBlob(page.enhancedCanvas)
          : await canvasToJpegBlob(page.enhancedCanvas);
        const bytes = new Uint8Array(await blob.arrayBuffer());
        const img = textScan ? await pdfDoc.embedPng(bytes) : await pdfDoc.embedJpg(bytes);
        const isLandscape = page.enhancedCanvas.width > page.enhancedCanvas.height;
        const pw = isLandscape ? A4_H : A4_W;
        const ph = isLandscape ? A4_W : A4_H;
        const margin = 16;
        const scale = Math.min(
          (pw - margin * 2) / page.enhancedCanvas.width,
          (ph - margin * 2) / page.enhancedCanvas.height
        );
        const dw = page.enhancedCanvas.width * scale;
        const dh = page.enhancedCanvas.height * scale;

        const outPage = pdfDoc.addPage([pw, ph]);
        outPage.drawImage(img, {
          x: (pw - dw) / 2,
          y: (ph - dh) / 2,
          width: dw,
          height: dh,
        });
      });
    }

    const bytes = await pdfDoc.save({ useObjectStreams: true });
    const safeTitle = sanitizeDocTitle(title);
    return new File([bytes as BlobPart], `${safeTitle}.pdf`, { type: 'application/pdf' });
  };

  const handleExportPdf = async () => {
    if (pages.length === 0) return;
    setExportingPdf(true);
    try {
      const pdfFile = await buildPdfFile(pages, activeDocTitle);
      downloadBlob(pdfFile, pdfFile.name);
    } catch (err) {
      console.error('[DocScanner] PDF export failed:', err);
    } finally {
      setExportingPdf(false);
    }
  };

  const handleDownloadImages = async () => {
    if (pages.length === 0) return;
    if (pages.length === 1) {
      try {
        const blob = await withProcessedPage(pages[0], (p0) => canvasToPngBlob(p0.enhancedCanvas));
        downloadBlob(blob, `${sanitizeDocTitle(activeDocTitle)}.png`);
      } catch (err) {
        console.error('[DocScanner] Image export failed:', err);
      }
      return;
    }
    setExportingZip(true);
    try {
      const zip = new JSZip();
      for (let i = 0; i < pages.length; i++) {
        const blob = await withProcessedPage(pages[i], (pi) => canvasToPngBlob(pi.enhancedCanvas));
        zip.file(`scan-page-${String(i + 1).padStart(2, '0')}.png`, blob);
      }
      const zipBlob = await zip.generateAsync({ type: 'blob' });
      downloadBlob(zipBlob, `${sanitizeDocTitle(activeDocTitle, 'ZeroDrop-Scans')}-${pages.length}p.zip`);
    } catch (err) {
      console.error('[DocScanner] ZIP export failed:', err);
    } finally {
      setExportingZip(false);
    }
  };

  const handleStopOcr = () => {
    ocrRunSeqRef.current++;
    ocrAbortRef.current?.abort();
    ocrAbortRef.current = null;
    setOcrRunning(false);
    setOcrStatusText('');
  };

  const handleExtractOcr = async () => {
    if (!selectedPage || ocrRunning) return;
    // If current single page is actually a multi-page stitched sheet, automatically OCR each un-stitched source page!
    if (preMergePages && preMergePages.length > 1 && pages.length === 1) {
      await handleExtractAllPagesOcr();
      return;
    }
    const runSeq = ++ocrRunSeqRef.current;
    ocrAbortRef.current?.abort();
    const controller = new AbortController();
    ocrAbortRef.current = controller;
    const targetPageId = selectedPage.id;

    setOcrRunning(true);
    setOcrProgress(8);
    setOcrStatusText(
      locale === 'zh'
        ? '正在调用本地 PaddleOCR v4 提取当前页文字...'
        : 'Extracting text from current page with local PaddleOCR v4...'
    );
    setOcrText(null);
    try {
      const res = await withProcessedPage(selectedPage, (targetPage) =>
        runPaddleOcrOnCanvas(
          targetPage.enhancedCanvas,
          0.4,
          (pct) => {
            if (runSeq === ocrRunSeqRef.current && mountedRef.current) {
              setOcrProgress(pct);
            }
          },
          { preprocessMode: 'auto', signal: controller.signal }
        )
      );
      if (runSeq !== ocrRunSeqRef.current || !mountedRef.current || controller.signal.aborted) {
        return;
      }
      const text =
        res.text ||
        (locale === 'zh' ? '未检测到清晰文字，可尝试切换「超清黑白」或「原图」后重试。' : 'No clear text detected.');
      setSavedNotes((prev) => ({ ...prev, [targetPageId]: text }));
      if (selectedPage.id === targetPageId) {
        setOcrText(text);
      }
    } catch (err) {
      if (
        runSeq === ocrRunSeqRef.current &&
        mountedRef.current &&
        !(err instanceof DOMException && err.name === 'AbortError')
      ) {
        setOcrText(`Error: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      if (ocrAbortRef.current === controller) ocrAbortRef.current = null;
      if (runSeq === ocrRunSeqRef.current && mountedRef.current) {
        setOcrRunning(false);
        setOcrStatusText('');
      }
    }
  };

  const handleExtractAllPagesOcr = async () => {
    const sourcePages =
      preMergePages && preMergePages.length > 1 ? preMergePages : pages;
    if (sourcePages.length === 0 || ocrRunning) return;

    const runSeq = ++ocrRunSeqRef.current;
    ocrAbortRef.current?.abort();
    const controller = new AbortController();
    ocrAbortRef.current = controller;
    const activeTargetId = selectedPage?.id ?? pages[0]?.id ?? '';

    setOcrRunning(true);
    setOcrProgress(5);
    setOcrText(null);

    const chunks: string[] = [];
    try {
      for (let i = 0; i < sourcePages.length; i++) {
        if (runSeq !== ocrRunSeqRef.current || !mountedRef.current || controller.signal.aborted) {
          break;
        }
        const pg = sourcePages[i];
        setOcrStatusText(
          locale === 'zh'
            ? `正在逐页高精度识别第 ${i + 1} / ${sourcePages.length} 页...`
            : `Extracting page ${i + 1} / ${sourcePages.length}...`
        );
        const res = await withProcessedPage(pg, (targetPage) =>
          runPaddleOcrOnCanvas(
            targetPage.enhancedCanvas,
            0.4,
            (pct) => {
              if (runSeq === ocrRunSeqRef.current && mountedRef.current) {
                const overall = Math.round(((i + pct / 100) / sourcePages.length) * 100);
                setOcrProgress(Math.max(5, Math.min(99, overall)));
              }
            },
            { preprocessMode: 'auto', signal: controller.signal }
          )
        );
        if (runSeq !== ocrRunSeqRef.current || !mountedRef.current || controller.signal.aborted) {
          break;
        }
        const pageText =
          res.text ||
          (locale === 'zh' ? '（本页未检测到清晰文字）' : '(No readable text detected)');
        chunks.push(`--- ${locale === 'zh' ? `第 ${i + 1} 页` : `Page ${i + 1}`} ---\n${pageText}`);
        setSavedNotes((prev) => ({ ...prev, [pg.id]: pageText }));
        // Stream combined text progressively so stopping mid-batch still keeps finished pages
        const partial = chunks.join('\n\n');
        setOcrText(partial);
        if (activeTargetId) {
          setSavedNotes((prev) => ({ ...prev, [activeTargetId]: partial }));
        }
        await nextFrame();
      }
      if (runSeq === ocrRunSeqRef.current && mountedRef.current && !controller.signal.aborted) {
        setOcrProgress(100);
      }
    } catch (err) {
      if (
        runSeq === ocrRunSeqRef.current &&
        mountedRef.current &&
        !(err instanceof DOMException && err.name === 'AbortError')
      ) {
        setOcrText(`Error: ${err instanceof Error ? err.message : String(err)}`);
      }
    } finally {
      if (ocrAbortRef.current === controller) ocrAbortRef.current = null;
      if (runSeq === ocrRunSeqRef.current && mountedRef.current) {
        setOcrRunning(false);
        setOcrStatusText('');
      }
    }
  };

  const cameraHudLabel = useMemo(() => {
    if (cameraStatus === 'wait-turn') {
      return locale === 'zh'
        ? `已自动拍下第 ${sessionShots} 页！请翻页继续，或点右下角完成`
        : `Captured #${sessionShots}! Turn page or tap Done`;
    }
    if (cameraStatus === 'locking') {
      return locale === 'zh'
        ? `已锁定纸张边框 · 保持静止自动拍 (${lockProgress}%)`
        : `Hold steady — auto-capturing (${lockProgress}%)`;
    }
    if (cameraStatus === 'tracking') {
      return autoCapture
        ? locale === 'zh'
          ? '已识别文档边框 · 请稳住手机'
          : 'Document detected — hold steady'
        : locale === 'zh'
          ? '已识别边框 · 点击下方快门拍摄'
          : 'Document aligned — tap shutter';
    }
    return locale === 'zh'
      ? '请将 A4 纸完整置于镜头内，自动寻边中…'
      : 'Frame the entire document inside view…';
  }, [autoCapture, cameraStatus, locale, lockProgress, sessionShots]);

  // Compute zoom preset pills if device camera supports zoom range
  const zoomPresets = useMemo(() => {
    if (!zoomRange) return [];
    const { min, max } = zoomRange;
    const vals: number[] = [min];
    if (min < 0.95 && max >= 1) vals.push(1);
    if (max >= 1.5) vals.push(1.5);
    return vals;
  }, [zoomRange]);

  return (
    <div className="space-y-4 sm:space-y-5">
      {/* Hidden native rear-camera capture + album + 1-click B&W scan inputs */}
      <input
        ref={cameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        onChange={(e) => {
          const files = Array.from(e.target.files || []);
          if (files.length > 0) void addFiles(files);
          e.target.value = '';
        }}
        className="hidden"
      />
      <input
        ref={albumInputRef}
        type="file"
        accept="image/*"
        multiple
        onChange={(e) => {
          const files = Array.from(e.target.files || []);
          if (files.length > 0) void addFiles(files);
          e.target.value = '';
        }}
        className="hidden"
      />
      <input
        ref={bwQuickInputRef}
        type="file"
        accept="image/*"
        multiple
        onChange={(e) => {
          const files = Array.from(e.target.files || []);
          if (files.length > 0) void addFiles(files, 'bw', true);
          e.target.value = '';
        }}
        className="hidden"
      />

      {/* Full-Screen Wide-FOV CamScanner Live Auto-Detect & Auto-Capture Camera */}
      {cameraOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div className="fixed inset-0 z-[100] flex h-[100dvh] w-screen flex-col overflow-hidden bg-black text-white">
            {/* Top Camera Controls */}
            <div className="flex shrink-0 items-center justify-between gap-2 bg-black/95 px-3.5 py-3">
              <button
                type="button"
                onClick={stopLiveCamera}
                className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20"
                aria-label="Close camera"
              >
                <X className="h-5 w-5" />
              </button>

              <div className="flex flex-wrap items-center justify-center gap-1.5">
                <button
                  type="button"
                  onClick={() => {
                    setAutoCapture((v) => !v);
                    stableStartMsRef.current = null;
                    setLockProgress(0);
                  }}
                  className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1.5 text-[11px] font-semibold transition-colors ${
                    autoCapture ? 'bg-emerald-500 text-white' : 'bg-white/15 text-slate-200'
                  }`}
                >
                  <Zap className="h-3.5 w-3.5" />
                  <span>
                    {autoCapture
                      ? locale === 'zh'
                        ? '自动拍: 开'
                        : 'Auto: ON'
                      : locale === 'zh'
                        ? '手动拍'
                        : 'Manual'}
                  </span>
                </button>

                <button
                  type="button"
                  onClick={() => setBatchMode((v) => !v)}
                  className={`inline-flex items-center gap-1 rounded-full px-2.5 py-1.5 text-[11px] font-semibold transition-colors ${
                    batchMode ? 'bg-blue-600 text-white' : 'bg-white/15 text-slate-200'
                  }`}
                >
                  <Layers className="h-3.5 w-3.5" />
                  <span>
                    {batchMode
                      ? locale === 'zh'
                        ? '连续连拍'
                        : 'Batch'
                      : locale === 'zh'
                        ? '单页'
                        : 'Single'}
                  </span>
                </button>

                {rearCameras.length > 1 && (
                  <button
                    type="button"
                    onClick={() => void switchRearLens()}
                    className="inline-flex items-center gap-1 rounded-full bg-white/15 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-white/25"
                    title={locale === 'zh' ? '切换广角/主摄镜头' : 'Switch rear lens'}
                  >
                    <SwitchCamera className="h-3.5 w-3.5" />
                    <span>
                      {locale === 'zh'
                        ? `镜头 ${activeRearIndex + 1}/${rearCameras.length}`
                        : `Lens ${activeRearIndex + 1}/${rearCameras.length}`}
                    </span>
                  </button>
                )}
              </div>

              {torchSupported ? (
                <button
                  type="button"
                  onClick={() => void toggleTorch()}
                  className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-full transition-colors ${
                    torchOn ? 'bg-amber-500 text-black' : 'bg-white/10 text-white'
                  }`}
                  aria-label="Toggle flashlight"
                >
                  <Flashlight className="h-4 w-4" />
                </button>
              ) : (
                <div className="h-9 w-9 shrink-0" />
              )}
            </div>

            {/* Center Wide 4:3 Live Video + Real-Time Document Quad Overlay */}
            {cameraError ? (
              <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
                <p className="max-w-sm text-sm text-rose-300">{cameraError}</p>
                <button
                  type="button"
                  onClick={() => {
                    stopLiveCamera();
                    cameraInputRef.current?.click();
                  }}
                  className="mt-5 rounded-2xl bg-blue-600 px-5 py-3 text-sm font-semibold text-white"
                >
                  {locale === 'zh' ? '改用系统相机拍照' : 'Use System Camera'}
                </button>
              </div>
            ) : (
              <div
                onClick={(e) => void handleCameraTapFocus(e)}
                className="relative min-h-0 flex-1 overflow-hidden bg-black"
              >
                <video
                  ref={videoRef}
                  playsInline
                  muted
                  autoPlay
                  className="h-full w-full object-contain"
                />
                <canvas
                  ref={overlayCanvasRef}
                  className="pointer-events-none absolute inset-0 h-full w-full"
                />
                {focusReticle && (
                  <div
                    className="pointer-events-none absolute h-14 w-14 -translate-x-1/2 -translate-y-1/2 rounded-lg border-2 border-emerald-400 shadow-[0_0_12px_rgba(16,185,129,0.65)] transition-transform"
                    style={{ left: `${focusReticle.x}px`, top: `${focusReticle.y}px` }}
                  />
                )}
                {shutterFlash && (
                  <div className="pointer-events-none absolute inset-0 bg-white/75 transition-opacity" />
                )}
                {/* Top Floating Status Pill */}
                <div className="pointer-events-none absolute inset-x-4 top-3 flex justify-center">
                  <div
                    className={`rounded-full px-3.5 py-1.5 text-xs font-semibold shadow-lg ${
                      cameraStatus === 'wait-turn'
                        ? 'bg-amber-500/90 text-black'
                        : cameraStatus === 'locking'
                          ? 'bg-emerald-600/90 text-white'
                          : cameraStatus === 'tracking'
                            ? 'bg-blue-600/85 text-white'
                            : 'bg-black/65 text-slate-100'
                    }`}
                  >
                    {cameraHudLabel}
                  </div>
                </div>

                {/* Bottom-Center Floating Wide-Angle Zoom Selector (when hardware supports zoom) */}
                {zoomPresets.length > 1 && (
                  <div className="absolute inset-x-0 bottom-3 flex justify-center">
                    <div className="inline-flex items-center gap-1 rounded-full bg-black/80 p-1">
                      {zoomPresets.map((z) => {
                        const active = Math.abs(currentZoom - z) < 0.08;
                        return (
                          <button
                            key={z}
                            type="button"
                            onClick={() => void applyZoomLevel(z)}
                            className={`rounded-full px-2.5 py-1 font-mono text-[11px] font-bold transition-colors ${
                              active ? 'bg-amber-400 text-black' : 'text-white/85 hover:text-white'
                            }`}
                          >
                            {z < 0.95
                              ? `${z.toFixed(1)}×${locale === 'zh' ? '广角' : ' Wide'}`
                              : `${z.toFixed(1).replace('.0', '')}×`}
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}

            {/* Bottom Shutter Bar */}
            {!cameraError && (
              <div className="shrink-0 bg-black/95 px-4 pb-5 pt-3">
                <div className="mb-3 flex justify-center gap-1.5">
                  {(
                    [
                      { id: 'magic', zh: '增亮锐化', en: 'Magic' },
                      { id: 'bw', zh: '白底黑字', en: 'B&W' },
                      { id: 'photocopy', zh: '强对比试卷', en: 'Exam' },
                    ] as const
                  ).map((preset) => (
                    <button
                      key={preset.id}
                      type="button"
                      onClick={() => setPreferredPreset(preset.id)}
                      className={`rounded-full px-3 py-1 text-[11px] font-semibold transition-colors ${
                        preferredPreset === preset.id
                          ? 'bg-white text-black'
                          : 'bg-white/10 text-slate-300'
                      }`}
                    >
                      {locale === 'zh' ? preset.zh : preset.en}
                    </button>
                  ))}
                </div>

                <div className="mx-auto flex max-w-md items-center justify-between">
                  <button
                    type="button"
                    onClick={() => {
                      stopLiveCamera();
                      albumInputRef.current?.click();
                    }}
                    className="flex h-12 w-20 flex-col items-center justify-center rounded-xl bg-white/10 text-[10px] font-medium text-slate-200 hover:bg-white/20"
                  >
                    <Upload className="mb-0.5 h-4 w-4" />
                    <span>{locale === 'zh' ? '相册导入' : 'Album'}</span>
                  </button>

                  <button
                    type="button"
                    disabled={capturingStill}
                    onClick={() =>
                      void captureFrameFromLiveCamera(smoothedCornersRef.current ?? undefined, false)
                    }
                    className="flex h-16 w-16 items-center justify-center rounded-full border-4 border-white bg-blue-600 text-white shadow-xl transition-transform active:scale-90 disabled:opacity-80"
                    aria-label="Manual capture"
                  >
                    {capturingStill ? (
                      <Loader2 className="h-6 w-6 animate-spin" />
                    ) : (
                      <Camera className="h-6 w-6" />
                    )}
                  </button>

                  {sessionShots > 0 ? (
                    <button
                      type="button"
                      onClick={stopLiveCamera}
                      className="relative flex h-12 min-w-[92px] items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-2.5 text-xs font-bold text-white shadow-lg"
                    >
                      {lastShotThumb && (
                        <img
                          src={lastShotThumb}
                          alt=""
                          className="h-8 w-6 rounded object-cover ring-1 ring-white/50"
                        />
                      )}
                      <span>
                        {locale === 'zh' ? '完成' : 'Done'} ({sessionShots})
                      </span>
                    </button>
                  ) : (
                    <button
                      type="button"
                      onClick={() => {
                        stopLiveCamera();
                        cameraInputRef.current?.click();
                      }}
                      className="flex h-12 w-20 flex-col items-center justify-center rounded-xl bg-white/10 text-[10px] font-medium text-slate-200 hover:bg-white/20"
                    >
                      <Camera className="mb-0.5 h-4 w-4" />
                      <span>{locale === 'zh' ? '系统相机' : 'Native'}</span>
                    </button>
                  )}
                </div>
              </div>
            )}
          </div>,
          document.body
        )}

      {pages.length === 0 ? (
        /* Clean CamScanner Launcher (universal Mobile File Vault now lives at the app level) */
        <div className="mx-auto max-w-4xl">
          <div
            onDragOver={(e) => {
              e.preventDefault();
              if (!launcherDragOver) setLauncherDragOver(true);
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node | null)) {
                setLauncherDragOver(false);
              }
            }}
            onDrop={(e) => {
              e.preventDefault();
              setLauncherDragOver(false);
              const dropped = Array.from(e.dataTransfer?.files || []).filter(
                (f) => f.type.startsWith('image/') || /\.(png|jpe?g|webp|bmp|gif|avif|heic)$/i.test(f.name)
              );
              if (dropped.length > 0) void addFiles(dropped);
            }}
            className={`zd-panel p-5 transition-all sm:p-7 ${
              launcherDragOver ? 'ring-2 ring-blue-500 ring-offset-2 dark:ring-offset-[#0B0C0F]' : ''
            }`}
          >
            <div className="flex items-center gap-3">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-blue-500/20 bg-blue-500/10 text-blue-600 dark:text-blue-400">
                <ScanLine className="h-6 w-6" />
              </div>
              <div>
                <h2 className="font-display text-base font-bold text-slate-900 dark:text-white sm:text-lg">
                  {locale === 'zh'
                    ? isMobile
                      ? '智能巡边自动抓拍 · 超清白底黑字增强'
                      : '智能巡边去折痕 · 超清白底黑字与自由拼接'
                    : isMobile
                      ? 'Auto-Edge Live Scanner · Studio Scan Enhancement'
                      : 'Auto-Edge Crease Removal · Studio Scan & Collage'}
                </h2>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                  {locale === 'zh'
                    ? isMobile
                      ? '采用原生 4:3 广角画幅完整拍下整张 A4 纸，自动框出四边并稳态抓拍；支持一键超清白底黑字、试卷强对比与无水印 PDF。'
                      : '支持拖放多张照片、Ctrl+V 粘贴或摄像头扫描，自动巡边纠偏、去折痕增白锐化、上下/左右带隙拼接与无水印 PDF。'
                    : isMobile
                      ? 'Wide 4:3 framing fits full A4 pages cleanly, with real-time edge tracking, steady auto-capture, Sauvola B&W enhancement & clean PDF.'
                      : 'Drag & drop photos, press Ctrl+V, or use webcam — auto edge crop, crease removal, crisp B&W enhancement, gap collage & clean PDF.'}
                </p>
              </div>
            </div>

            <div className={`mt-5 grid gap-2.5 ${isMobile ? 'grid-cols-2 sm:grid-cols-4' : 'grid-cols-1 sm:grid-cols-3'}`}>
              {isMobile ? (
                <>
                  <button
                    type="button"
                    onClick={() => void openLiveCamera()}
                    className="inline-flex items-center justify-center gap-2 rounded-2xl bg-blue-600 px-3.5 py-3 text-xs font-semibold text-white shadow-md shadow-blue-600/20 transition-colors hover:bg-blue-700 sm:text-sm"
                  >
                    <ScanLine className="h-4 w-4 shrink-0" />
                    <span>{locale === 'zh' ? '智能自动扫描' : 'Auto Scanner'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => bwQuickInputRef.current?.click()}
                    className="inline-flex items-center justify-center gap-2 rounded-2xl border border-emerald-500/25 bg-emerald-500/[0.08] px-3.5 py-3 text-xs font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/15 dark:text-emerald-300 sm:text-sm"
                  >
                    <Contrast className="h-4 w-4 shrink-0" />
                    <span>{locale === 'zh' ? '一键白底黑字' : 'Instant B&W'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => albumInputRef.current?.click()}
                    className="inline-flex items-center justify-center gap-2 rounded-2xl border border-slate-900/10 bg-well-light px-3.5 py-3 text-xs font-semibold text-slate-800 transition-colors hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-100 sm:text-sm"
                  >
                    <Upload className="h-4 w-4 shrink-0 text-blue-500" />
                    <span>{locale === 'zh' ? '相册导入' : 'Import'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => cameraInputRef.current?.click()}
                    className="inline-flex items-center justify-center gap-2 rounded-2xl border border-slate-900/10 bg-well-light px-3.5 py-3 text-xs font-semibold text-slate-800 transition-colors hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-100 sm:text-sm"
                  >
                    <Camera className="h-4 w-4 shrink-0 text-violet-500" />
                    <span>{locale === 'zh' ? '系统相机拍照' : 'System Camera'}</span>
                  </button>
                </>
              ) : (
                <>
                  <button
                    type="button"
                    onClick={() => albumInputRef.current?.click()}
                    className="inline-flex items-center justify-center gap-2 rounded-2xl bg-blue-600 px-4 py-3 text-sm font-semibold text-white shadow-md shadow-blue-600/20 transition-colors hover:bg-blue-700"
                  >
                    <Upload className="h-4 w-4 shrink-0" />
                    <span>{locale === 'zh' ? '选择文档照片扫描' : 'Import Photos to Scan'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => bwQuickInputRef.current?.click()}
                    className="inline-flex items-center justify-center gap-2 rounded-2xl border border-emerald-500/25 bg-emerald-500/[0.08] px-4 py-3 text-sm font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/15 dark:text-emerald-300"
                  >
                    <Contrast className="h-4 w-4 shrink-0" />
                    <span>{locale === 'zh' ? '一键白底黑字' : 'Instant B&W'}</span>
                  </button>

                  <button
                    type="button"
                    onClick={() => void openLiveCamera()}
                    className="inline-flex items-center justify-center gap-2 rounded-2xl border border-slate-900/10 bg-well-light px-4 py-3 text-sm font-semibold text-slate-800 transition-colors hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-100"
                  >
                    <ScanLine className="h-4 w-4 shrink-0 text-blue-500" />
                    <span>{locale === 'zh' ? '摄像头实时扫描' : 'Live Webcam Scan'}</span>
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      ) : (
        /* Active Document Workbench */
        <div className="space-y-4">
          <div className="zd-panel flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5 sm:px-4">
            <div className="flex min-w-0 items-center gap-2">
              {editingTitle ? (
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={activeDocTitle}
                    onChange={(e) => setActiveDocTitle(e.target.value)}
                    onBlur={() => setEditingTitle(false)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') setEditingTitle(false);
                    }}
                    autoFocus
                    className="w-44 rounded-lg border border-blue-500 bg-white px-2 py-1 text-xs font-semibold text-slate-900 outline-none dark:bg-[#0F1116] dark:text-white sm:w-64"
                  />
                  <button
                    type="button"
                    onClick={() => setEditingTitle(false)}
                    className="rounded-lg bg-blue-600 p-1 text-white"
                  >
                    <Check className="h-3.5 w-3.5" />
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setEditingTitle(true)}
                  className="inline-flex min-w-0 items-center gap-1.5 rounded-lg px-1.5 py-1 text-left hover:bg-slate-500/10"
                >
                  <span className="truncate text-xs font-bold text-slate-900 dark:text-white sm:text-sm">
                    {activeDocTitle}
                  </span>
                  <Edit3 className="h-3 w-3 shrink-0 text-slate-400" />
                </button>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {preMergePages && preMergePages.length > 1 && (
                <button
                  type="button"
                  onClick={handleSplitMergedPages}
                  className="inline-flex items-center gap-1 rounded-xl border border-amber-500/35 bg-amber-500/12 px-2.5 py-1.5 text-xs font-semibold text-amber-800 transition-colors hover:bg-amber-500/20 dark:text-amber-300"
                >
                  <Scissors className="h-3.5 w-3.5" />
                  <span>
                    {locale === 'zh'
                      ? `拆分还原（${preMergePages.length}张）`
                      : `Split (${preMergePages.length})`}
                  </span>
                </button>
              )}
              <button
                type="button"
                onClick={async () => {
                  if (mode === 'stitch') {
                    setMode('view');
                    return;
                  }
                  // If currently merged into 1 page, restore original separate pages so user can re-adjust stitch!
                  if (preMergePages && preMergePages.length > 0) {
                    const mId = mergedPageIdRef.current;
                    const extras = mId ? pages.filter((p) => p.id !== mId) : [];
                    const restored = [...preMergePages, ...extras];
                    mergedPageIdRef.current = null;
                    setPreMergePages(null);
                    setPages(restored);
                    setSelectedId(restored[0]?.id ?? null);
                  } else if (pages.some((p) => p.needsEnhance)) {
                    setProcessingPage(true);
                    const created: HTMLCanvasElement[] = [];
                    let committed = false;
                    try {
                      const updated: ScannedPage[] = [];
                      for (const p of pages) {
                        if (!p.needsEnhance) {
                          updated.push(p);
                          continue;
                        }
                        const next = await ensurePageProcessed(p);
                        if (
                          next.enhancedCanvas !== p.rawCanvas &&
                          next.enhancedCanvas !== p.enhancedCanvas
                        ) {
                          created.push(next.enhancedCanvas);
                        }
                        updated.push(next);
                      }
                      if (!mountedRef.current) return;
                      committed = true;
                      setPages(updated);
                    } finally {
                      if (!committed) {
                        for (const c of created) releaseCanvas(c);
                      }
                      if (mountedRef.current) setProcessingPage(false);
                    }
                  }
                  setMode('stitch');
                }}
                className={`inline-flex items-center gap-1 rounded-xl px-2.5 py-1.5 text-xs font-semibold transition-colors ${
                  mode === 'stitch'
                    ? 'bg-blue-600 text-white shadow-sm'
                    : 'border border-blue-500/25 bg-blue-500/[0.08] text-blue-700 hover:bg-blue-500/15 dark:text-blue-300'
                }`}
              >
                <LayoutGrid className="h-3.5 w-3.5" />
                <span>{locale === 'zh' ? '上下/左右合成' : 'Stitch Pages'}</span>
              </button>
              <button
                type="button"
                onClick={clearCurrentSession}
                className="inline-flex items-center gap-1 rounded-xl border border-slate-900/10 bg-well-light px-2.5 py-1.5 text-xs font-semibold text-slate-600 hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-300"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>{locale === 'zh' ? '重新扫描' : 'New Scan'}</span>
              </button>
            </div>
          </div>

          {mode === 'stitch' ? (
            /* CamScanner-Style Gap Collage & Direct Touch Drag-to-Reorder Workbench */
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
              <div className="space-y-4 lg:col-span-7">
                <div className="zd-panel p-3.5 sm:p-5">
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex items-center gap-1.5">
                      <span className="rounded-lg bg-blue-500/10 px-2.5 py-1 text-xs font-bold text-blue-700 dark:text-blue-300">
                        {locale === 'zh'
                          ? `按住卡片拖动调序（${stitchActivePages.length} 页）`
                          : `Drag cards to reorder (${stitchActivePages.length})`}
                      </span>
                    </div>
                    <div className="flex items-center gap-1.5">
                      <div className="inline-flex rounded-lg border border-slate-900/10 bg-well-light p-0.5 text-[11px] font-semibold dark:border-white/10 dark:bg-[#1A1D24]">
                        <button
                          type="button"
                          onClick={() => setStitchPreviewTab('board')}
                          className={`rounded-md px-2 py-1 transition-colors ${
                            stitchPreviewTab === 'board'
                              ? 'bg-blue-600 text-white shadow-sm'
                              : 'text-slate-600 dark:text-slate-300'
                          }`}
                        >
                          {locale === 'zh' ? '拖动排布' : 'Drag Board'}
                        </button>
                        <button
                          type="button"
                          onClick={() => setStitchPreviewTab('final')}
                          className={`rounded-md px-2 py-1 transition-colors ${
                            stitchPreviewTab === 'final'
                              ? 'bg-blue-600 text-white shadow-sm'
                              : 'text-slate-600 dark:text-slate-300'
                          }`}
                        >
                          {locale === 'zh' ? '成品预览' : 'Final PNG'}
                        </button>
                      </div>
                      <button
                        type="button"
                        onClick={() => setMode('view')}
                        className="rounded-lg border border-slate-900/10 bg-well-light px-2.5 py-1 text-xs font-semibold text-slate-600 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-300"
                      >
                        {locale === 'zh' ? '返回' : 'Back'}
                      </button>
                    </div>
                  </div>

                  {stitchActivePages.length === 0 ? (
                    <div className="flex min-h-[260px] flex-col items-center justify-center rounded-xl border border-dashed border-slate-300 p-6 text-center text-xs text-slate-500 dark:border-white/15">
                      <p>{locale === 'zh' ? '请至少保留 1 页参与拼接' : 'Include at least 1 page to stitch'}</p>
                    </div>
                  ) : stitchPreviewTab === 'final' ? (
                    <div className="checkerboard flex min-h-[300px] items-center justify-center overflow-auto rounded-xl border border-slate-900/[0.08] p-3 dark:border-white/[0.08]">
                      <canvas
                        ref={stitchPreviewCanvasRef}
                        aria-label="Stitched scan preview"
                        className="max-h-[540px] max-w-full rounded border border-slate-900/10 bg-white object-contain shadow-md"
                      />
                    </div>
                  ) : (
                    /* WYSIWYG CamScanner Draggable Gap Canvas */
                    <div
                      className={`overflow-auto rounded-2xl border border-slate-900/10 transition-colors dark:border-white/10 ${
                        stitchGapStyle === 'gray' ? 'bg-[#ECEFF3]' : 'bg-white'
                      }`}
                      style={{
                        padding: `${Math.max(8, Math.round(stitchOuterMargin * 0.6))}px`,
                      }}
                    >
                      <div
                        data-stitch-board="true"
                        className={
                          stitchLayout === 'horizontal' || stitchLayout === 'a4-2h'
                            ? 'flex flex-row items-stretch'
                            : stitchLayout === 'grid-2' || stitchLayout === 'a4-4'
                              ? 'grid grid-cols-2 items-start'
                              : 'flex flex-col'
                        }
                        style={{
                          gap: `${Math.round(stitchGap * 0.6)}px`,
                        }}
                      >
                        {stitchActivePages.map((p, activeIdx) => {
                          const isDragging = draggingPageId === p.id;
                          const isHoriz = stitchLayout === 'horizontal' || stitchLayout === 'a4-2h';
                          const cardOrderNum = String(activeIdx + 1).padStart(2, '0');
                          return (
                            <div
                              key={p.id}
                              data-stitch-card-id={p.id}
                              data-stitch-index={activeIdx}
                              ref={(el) => {
                                if (el) stitchCardRefs.current.set(p.id, el);
                                else stitchCardRefs.current.delete(p.id);
                              }}
                              onPointerDown={(e) => {
                                const target = e.target as HTMLElement | null;
                                if (target?.closest('button, input')) return;
                                startCardDrag(p.id, e, false);
                              }}
                              className={`group relative select-none overflow-hidden rounded-lg transition-all ${
                                isHoriz ? 'w-44 shrink-0 sm:w-52' : 'w-full'
                              } ${
                                isDragging
                                  ? 'scale-[0.98] border-2 border-dashed border-blue-500 bg-blue-500/10 opacity-45'
                                  : stitchGapStyle === 'gray'
                                    ? 'bg-white shadow-[0_3px_12px_rgba(15,23,42,0.09)] ring-1 ring-slate-900/[0.08]'
                                    : stitchGapStyle === 'dashed'
                                      ? 'bg-white ring-1 ring-dashed ring-slate-400/70'
                                      : 'bg-white ring-1 ring-slate-200/80'
                              }`}
                            >
                              {/* Dedicated Instant Touch Drag Handle Bar */}
                              <div
                                data-drag-handle="true"
                                onPointerDown={(e) => startCardDrag(p.id, e, true)}
                                className="flex cursor-grab touch-none items-center justify-between gap-1.5 border-b border-slate-100 bg-slate-50/95 px-2 py-1.5 text-[11px] font-semibold text-slate-600 active:cursor-grabbing"
                              >
                                <div className="flex items-center gap-1">
                                  <GripVertical className="h-3.5 w-3.5 text-blue-600" />
                                  <span className="rounded bg-blue-600 px-1.5 py-0.5 font-mono text-[10px] font-bold text-white">
                                    {cardOrderNum}
                                  </span>
                                  <span className="text-[10px] text-slate-500">
                                    {locale === 'zh' ? '按住拖动' : 'Drag'}
                                  </span>
                                </div>
                                <button
                                  type="button"
                                  title={locale === 'zh' ? '暂不参与此拼图' : 'Exclude from stitch'}
                                  onClick={(e) => {
                                    e.stopPropagation();
                                    setStitchExcludedIds((prev) => new Set(prev).add(p.id));
                                  }}
                                  className="rounded p-0.5 text-slate-400 hover:bg-rose-50 hover:text-rose-500"
                                >
                                  <X className="h-3.5 w-3.5" />
                                </button>
                              </div>

                              {/* Crisp Scanned Sheet Image */}
                              <img
                                src={p.previewUrl}
                                alt={`Page ${cardOrderNum}`}
                                draggable={false}
                                className="pointer-events-none block w-full bg-white object-contain"
                              />

                              {stitchShowPageNumbers && (
                                <div className="bg-transparent py-1 text-center font-mono text-xs font-semibold text-slate-600">
                                  {cardOrderNum}
                                </div>
                              )}
                            </div>
                          );
                        })}

                        {/* Quick + Add Page tile right inside the board (like CamScanner's collage card) */}
                        {!draggingPageId && (
                          <div
                            className={`flex items-center justify-center gap-2 rounded-lg border border-dashed border-slate-400/60 bg-white/75 p-3 text-xs font-semibold text-slate-500 ${
                              stitchLayout === 'horizontal' || stitchLayout === 'a4-2h'
                                ? 'w-32 shrink-0 flex-col'
                                : 'min-h-[72px]'
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => void openLiveCamera()}
                              className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-2.5 py-1.5 text-[11px] font-semibold text-white"
                            >
                              <Camera className="h-3.5 w-3.5" />
                              <span>{locale === 'zh' ? '加拍' : 'Scan'}</span>
                            </button>
                            <button
                              type="button"
                              onClick={() => albumInputRef.current?.click()}
                              className="inline-flex items-center gap-1 rounded-lg border border-slate-300 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-slate-700"
                            >
                              <Plus className="h-3.5 w-3.5" />
                              <span>{locale === 'zh' ? '加图' : 'Add'}</span>
                            </button>
                          </div>
                        )}
                      </div>
                    </div>
                  )}

                  {/* Immediate Top Save-Locally (Mobile only) & Confirm-Merge Bar */}
                  {stitchActivePages.length > 0 && (
                    <div className="mt-3 space-y-2 border-t border-slate-900/[0.07] pt-3 dark:border-white/[0.07]">
                      {isMobile && (
                        <div className="grid grid-cols-2 gap-2">
                          <MobileSaveToVaultButton
                            sourceToolId="doc-scanner"
                            resetKey={stitchResetKey}
                            disabled={stitchActivePages.length === 0}
                            labelZh="保存图片本地"
                            labelEn="Save PNG Local"
                            className="w-full"
                            getFiles={async () => {
                              const blob = await buildStitchedPngBlob();
                              return [
                                {
                                  blob,
                                  filename: `${sanitizeDocTitle(activeDocTitle)}-${stitchLayout}.png`,
                                },
                              ];
                            }}
                          />
                          <MobileSaveToVaultButton
                            sourceToolId="doc-scanner"
                            resetKey={`pdf-${stitchResetKey}`}
                            disabled={stitchActivePages.length === 0}
                            labelZh="保存 PDF 本地"
                            labelEn="Save PDF Local"
                            className="w-full"
                            getFiles={async () => {
                              const pdfBlob = await buildStitchedPdfBlob();
                              return [
                                {
                                  blob: pdfBlob,
                                  filename: `${sanitizeDocTitle(activeDocTitle)}-${stitchLayout}.pdf`,
                                },
                              ];
                            }}
                          />
                        </div>
                      )}
                      <button
                        type="button"
                        onClick={handleConfirmMerge}
                        className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-blue-600 px-4 py-2.5 text-xs font-semibold text-white shadow-sm hover:bg-blue-700"
                      >
                        <Check className="h-4 w-4" />
                        <span>
                          {locale === 'zh'
                            ? `确认合并为 1 张（后续可随时拆分还原）`
                            : `Confirm Merge into 1 Page (Reversible)`}
                        </span>
                      </button>
                    </div>
                  )}

                  {/* Re-include excluded pages with 1 tap */}
                  {stitchExcludedIds.size > 0 && (
                    <div className="mt-3 flex flex-wrap items-center gap-1.5 rounded-xl bg-well-light px-3 py-2 text-[11px] text-slate-600 dark:bg-well-dark dark:text-slate-300">
                      <span>{locale === 'zh' ? '已隐藏页面（点击恢复）：' : 'Excluded (tap to restore):'}</span>
                      {pages
                        .filter((p) => stitchExcludedIds.has(p.id))
                        .map((p) => (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() =>
                              setStitchExcludedIds((prev) => {
                                const next = new Set(prev);
                                next.delete(p.id);
                                return next;
                              })
                            }
                            className="inline-flex items-center gap-1 rounded-full bg-white px-2 py-0.5 font-semibold text-blue-600 shadow-sm ring-1 ring-slate-200 dark:bg-[#1A1D24] dark:text-blue-300 dark:ring-white/10"
                          >
                            <Plus className="h-3 w-3" />
                            <span>{p.name}</span>
                          </button>
                        ))}
                    </div>
                  )}
                </div>
              </div>

              <div className="space-y-4 lg:col-span-5">
                <div className="zd-panel space-y-4 p-4 sm:p-5">
                  {/* Direction & Layout Selector */}
                  <div>
                    <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
                      {locale === 'zh' ? '拼接方向与版式' : 'Stitch Layout'}
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                      {(
                        [
                          { id: 'vertical', zh: '上下带隙拼图', en: 'Vertical Gaps', icon: Rows2 },
                          { id: 'horizontal', zh: '左右带隙拼图', en: 'Horizontal Gaps', icon: Columns2 },
                          { id: 'grid-2', zh: '双列网格拼图', en: '2-Col Grid', icon: LayoutGrid },
                          { id: 'a4-2v', zh: 'A4 上下 2 合 1', en: 'A4 2-Up Vertical', icon: Layers },
                          { id: 'a4-2h', zh: 'A4 左右 2 合 1', en: 'A4 2-Up Side', icon: Columns2 },
                          { id: 'a4-4', zh: 'A4 四宫格 4 合 1', en: 'A4 4-Up Grid', icon: Grid2x2 },
                        ] as const
                      ).map((opt) => {
                        const Icon = opt.icon;
                        return (
                          <button
                            key={opt.id}
                            type="button"
                            onClick={() => setStitchLayout(opt.id)}
                            className={`flex items-center gap-1.5 rounded-xl border px-2.5 py-2 text-xs font-semibold transition-colors ${
                              stitchLayout === opt.id
                                ? 'border-blue-600 bg-blue-600 text-white'
                                : 'border-slate-900/10 bg-well-light text-slate-700 dark:border-white/10 dark:bg-well-dark dark:text-slate-300'
                            }`}
                          >
                            <Icon className="h-3.5 w-3.5 shrink-0" />
                            <span className="truncate">{locale === 'zh' ? opt.zh : opt.en}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>

                  {/* Gap Backdrop Style (CamScanner Light Gray / Dashed / Pure White) */}
                  <div>
                    <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
                      {locale === 'zh' ? '空隙底色样式' : 'Gap Style'}
                    </p>
                    <div className="grid grid-cols-3 gap-1.5">
                      {(
                        [
                          { id: 'gray', zh: '浅灰间隔', en: 'Soft Gray' },
                          { id: 'dashed', zh: '虚线分隔', en: 'Dashed Cut' },
                          { id: 'white', zh: '纯白留白', en: 'Pure White' },
                        ] as const
                      ).map((st) => (
                        <button
                          key={st.id}
                          type="button"
                          onClick={() => setStitchGapStyle(st.id)}
                          className={`rounded-xl border px-2 py-2 text-xs font-semibold transition-colors ${
                            stitchGapStyle === st.id
                              ? 'border-blue-600 bg-blue-600 text-white'
                              : 'border-slate-900/10 bg-well-light text-slate-700 dark:border-white/10 dark:bg-well-dark dark:text-slate-300'
                          }`}
                        >
                          {locale === 'zh' ? st.zh : st.en}
                        </button>
                      ))}
                    </div>
                  </div>

                  {/* Page Gap & Outer Margin Sliders */}
                  <div className="space-y-3">
                    <div>
                      <div className="mb-1 flex justify-between text-xs">
                        <span className="font-medium text-slate-600 dark:text-slate-300">
                          {locale === 'zh' ? '页间空隙大小' : 'Gap Between Pages'}
                        </span>
                        <span className="font-mono text-slate-500">{stitchGap}px</span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={96}
                        step={4}
                        value={stitchGap}
                        onChange={(e) => setStitchGap(Number(e.target.value))}
                        className="zd-range"
                      />
                    </div>

                    <div>
                      <div className="mb-1 flex justify-between text-xs">
                        <span className="font-medium text-slate-600 dark:text-slate-300">
                          {locale === 'zh' ? '四周外边距留白' : 'Outer Canvas Margin'}
                        </span>
                        <span className="font-mono text-slate-500">{stitchOuterMargin}px</span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={64}
                        step={4}
                        value={stitchOuterMargin}
                        onChange={(e) => setStitchOuterMargin(Number(e.target.value))}
                        className="zd-range"
                      />
                    </div>

                    <label className="flex cursor-pointer items-center justify-between rounded-xl border border-slate-900/[0.07] bg-well-light/70 px-3 py-2 text-xs font-medium text-slate-700 dark:border-white/[0.07] dark:bg-well-dark dark:text-slate-200">
                      <span>{locale === 'zh' ? '底部标注页码（01 / 02 / 03）' : 'Show Page Numbers (01 / 02)'}</span>
                      <input
                        type="checkbox"
                        checked={stitchShowPageNumbers}
                        onChange={(e) => setStitchShowPageNumbers(e.target.checked)}
                        className="h-4 w-4 rounded text-blue-600"
                      />
                    </label>
                  </div>

                  {/* Quick Tap Fallback Order Controls alongside Direct Drag */}
                  <div className="rounded-xl border border-slate-900/[0.07] bg-well-light/50 p-2.5 dark:border-white/[0.07] dark:bg-well-dark/60">
                    <p className="mb-2 text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                      {locale === 'zh'
                        ? '卡片可直接按住拖动换位，也可点箭头微调：'
                        : 'Drag cards directly to reorder, or fine-tune with arrows:'}
                    </p>
                    <div className="max-h-36 space-y-1 overflow-y-auto pr-0.5">
                      {pages.map((p, idx) => {
                        const included = !stitchExcludedIds.has(p.id);
                        return (
                          <div
                            key={p.id}
                            className={`flex items-center gap-2 rounded-lg bg-white px-2 py-1.5 text-xs shadow-sm dark:bg-[#1A1D24] ${
                              included ? '' : 'opacity-45'
                            }`}
                          >
                            <span className="font-mono text-[11px] font-bold text-blue-600 dark:text-blue-400">
                              {String(idx + 1).padStart(2, '0')}
                            </span>
                            <img
                              src={p.previewUrl}
                              alt=""
                              className="h-7 w-7 shrink-0 rounded border border-slate-200 bg-white object-cover"
                            />
                            <span className="min-w-0 flex-1 truncate text-[11px] font-medium text-slate-700 dark:text-slate-200">
                              {p.name}
                            </span>
                            <button
                              type="button"
                              disabled={idx === 0}
                              onClick={() => movePage(idx, -1)}
                              title={locale === 'zh' ? '前移' : 'Move earlier'}
                              className="flex h-6 w-6 items-center justify-center rounded border border-slate-200 text-slate-600 disabled:opacity-30 dark:border-white/10 dark:text-slate-300"
                            >
                              <ArrowUp className="h-3 w-3" />
                            </button>
                            <button
                              type="button"
                              disabled={idx === pages.length - 1}
                              onClick={() => movePage(idx, 1)}
                              title={locale === 'zh' ? '后移' : 'Move later'}
                              className="flex h-6 w-6 items-center justify-center rounded border border-slate-200 text-slate-600 disabled:opacity-30 dark:border-white/10 dark:text-slate-300"
                            >
                              <ArrowDown className="h-3 w-3" />
                            </button>
                          </div>
                        );
                      })}
                    </div>
                  </div>

                  {/* Stitch Export & Save Locally Actions */}
                  <div className="space-y-2 border-t border-slate-900/[0.07] pt-3.5 dark:border-white/[0.07]">
                    <div className="grid grid-cols-2 gap-2">
                      <MobileSaveToVaultButton
                        sourceToolId="doc-scanner"
                        resetKey={stitchResetKey}
                        disabled={stitchActivePages.length === 0}
                        labelZh="保存合成图本地"
                        labelEn="Save PNG Local"
                        className="w-full"
                        getFiles={async () => {
                          const blob = await buildStitchedPngBlob();
                          return [
                            {
                              blob,
                              filename: `${sanitizeDocTitle(activeDocTitle)}-${stitchLayout}.png`,
                            },
                          ];
                        }}
                      />
                      <MobileSaveToVaultButton
                        sourceToolId="doc-scanner"
                        resetKey={`pdf-${stitchResetKey}`}
                        disabled={stitchActivePages.length === 0}
                        labelZh="保存合成 PDF 本地"
                        labelEn="Save PDF Local"
                        className="w-full"
                        getFiles={async () => {
                          const pdfBlob = await buildStitchedPdfBlob();
                          return [
                            {
                              blob: pdfBlob,
                              filename: `${sanitizeDocTitle(activeDocTitle)}-${stitchLayout}.pdf`,
                            },
                          ];
                        }}
                      />
                    </div>

                    <button
                      type="button"
                      disabled={stitchActivePages.length === 0}
                      onClick={handleConfirmMerge}
                      className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-2.5 text-xs font-semibold text-white shadow-sm hover:bg-blue-700 disabled:opacity-50"
                    >
                      <Check className="h-4 w-4" />
                      <span>
                        {locale === 'zh'
                          ? '确认合并为 1 张（后续可拆分还原）'
                          : 'Confirm Merge into 1 Page'}
                      </span>
                    </button>

                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        disabled={stitchActivePages.length === 0}
                        onClick={async () => {
                          const blob = await buildStitchedPngBlob();
                          downloadBlob(blob, `${sanitizeDocTitle(activeDocTitle)}-${stitchLayout}.png`);
                        }}
                        className="inline-flex items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-3 py-2.5 text-xs font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:opacity-50"
                      >
                        <Download className="h-3.5 w-3.5" />
                        <span>{locale === 'zh' ? '导出高清 PNG' : 'Export PNG'}</span>
                      </button>

                      <button
                        type="button"
                        disabled={stitchActivePages.length === 0}
                        onClick={async () => {
                          const pdfBlob = await buildStitchedPdfBlob();
                          downloadBlob(pdfBlob, `${sanitizeDocTitle(activeDocTitle)}-${stitchLayout}.pdf`);
                        }}
                        className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-900/10 bg-well-light px-3 py-2.5 text-xs font-semibold text-slate-700 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                      >
                        <FileDown className="h-3.5 w-3.5 text-emerald-600" />
                        <span>{locale === 'zh' ? '导出合成 PDF' : 'Export PDF'}</span>
                      </button>
                    </div>
                  </div>
                </div>
              </div>
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            {/* Left Main Stage */}
            <div className="space-y-4 lg:col-span-8">
              {selectedPage && (
                <div className="zd-panel p-3.5 sm:p-5">
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <span className="rounded-lg bg-blue-500/10 px-2.5 py-1 font-mono text-xs font-bold text-blue-700 dark:text-blue-300">
                      {mode === 'crop'
                        ? locale === 'zh'
                          ? '拖动 4 个角点微调文档边缘'
                          : 'Drag 4 corners to align paper'
                        : `${locale === 'zh' ? '第' : 'Page'} ${pages.findIndex((p) => p.id === selectedPage.id) + 1} / ${pages.length}`}
                    </span>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {mode === 'crop' ? (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              const strictRes = detectDocumentCornersWithStatus(
                                selectedPage.rawCanvas
                              );
                              const res = strictRes.found
                                ? strictRes
                                : detectDocumentCornersWithStatus(
                                    selectedPage.rawCanvas,
                                    FULL_FRAME_CORNERS,
                                    { relaxed: true }
                                  );
                              const next = [...res.corners] as QuadCorners;
                              draftCornersRef.current = next;
                              setDraftCorners(next);
                              if (autoDetectHintTimerRef.current !== null) {
                                window.clearTimeout(autoDetectHintTimerRef.current);
                              }
                              setAutoDetectHint({
                                found: res.found,
                                text: res.found
                                  ? locale === 'zh'
                                    ? '已自动定位文档四边'
                                    : 'Document edges detected'
                                  : locale === 'zh'
                                    ? '未识别到明显纸张边界，请手动拖动四角微调'
                                    : 'No clear paper border found — drag corners manually',
                              });
                              autoDetectHintTimerRef.current = window.setTimeout(() => {
                                autoDetectHintTimerRef.current = null;
                                setAutoDetectHint(null);
                              }, 2800);
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-200/70 active:scale-[0.98] dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                          >
                            <Sparkles className="h-3.5 w-3.5 text-blue-500" />
                            <span>{locale === 'zh' ? '自动寻边' : 'Auto'}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              const next = [...FULL_FRAME_CORNERS] as QuadCorners;
                              draftCornersRef.current = next;
                              setDraftCorners(next);
                              setAutoDetectHint(null);
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-200/70 active:scale-[0.98] dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                          >
                            <Maximize2 className="h-3.5 w-3.5" />
                            <span>{locale === 'zh' ? '全图' : 'Full'}</span>
                          </button>
                          <button
                            type="button"
                            onClick={rotateSelectedPage}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                          >
                            <RotateCw className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={processingPage}
                            onClick={() => void applyDraftCrop()}
                            className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:opacity-60"
                          >
                            {processingPage ? (
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                            ) : (
                              <Check className="h-3.5 w-3.5" />
                            )}
                            <span>{locale === 'zh' ? '确认拉平' : 'Flatten'}</span>
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              draftCornersRef.current = selectedPage.corners;
                              setDraftCorners(selectedPage.corners);
                              setMode('crop');
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                          >
                            <Crop className="h-3.5 w-3.5 text-blue-500" />
                            <span>{locale === 'zh' ? '重调四角' : 'Re-crop'}</span>
                          </button>
                          {selectedPage.tableAxes && (
                            <button type="button" aria-pressed={!!selectedPage.straightenRules}
                              onClick={() => void updateFilterOrStrength(selectedPage.filter, selectedPage.strength, false, !selectedPage.straightenRules)}
                              className="rounded-lg border border-slate-900/10 px-2.5 py-1.5 text-xs font-medium dark:border-white/10">
                              {selectedPage.straightenRules
                                ? (locale === 'zh' ? '恢复原角度' : 'Restore angle')
                                : (locale === 'zh' ? '摆正表格' : 'Straighten table')}
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={rotateSelectedPage}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                          >
                            <RotateCw className="h-3.5 w-3.5" />
                            <span>{locale === 'zh' ? '旋转' : 'Rotate'}</span>
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  {mode === 'crop' && autoDetectHint && (
                    <div
                      role="status"
                      className={`mb-2.5 flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-medium ${
                        autoDetectHint.found
                          ? 'border border-emerald-500/25 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                          : 'border border-amber-500/25 bg-amber-500/10 text-amber-800 dark:text-amber-300'
                      }`}
                    >
                      <Sparkles className="h-3.5 w-3.5 shrink-0" />
                      <span>{autoDetectHint.text}</span>
                    </div>
                  )}

                  <div className={mode === 'crop' ? "flex min-h-[300px] items-center justify-center rounded-xl bg-well-light p-2.5 dark:bg-well-dark" : "-mx-2 sm:mx-0"}>
                    {mode === 'crop' ? (
                      <canvas
                        ref={cropCanvasRef}
                        onPointerDown={handleCropPointerDown}
                        onPointerMove={handleCropPointerMove}
                        onPointerUp={handleCropPointerUp}
                        onPointerCancel={handleCropPointerUp}
                        className="max-h-[520px] max-w-full cursor-crosshair touch-none rounded shadow-md"
                      />
                    ) : (
                      <ScanPagePreview key={selectedPage.id} page={selectedPage} locale={locale} />
                    )}
                  </div>

                  {batchImportHint && mode === 'view' && (
                    <div className="mb-2.5 flex items-center justify-between gap-2 rounded-lg border border-blue-500/20 bg-blue-500/[0.07] px-3 py-1.5 text-[11px] text-blue-800 dark:text-blue-200">
                      <span>{batchImportHint}</span>
                      <button
                        type="button"
                        onClick={() => setBatchImportHint(null)}
                        aria-label="Dismiss hint"
                        className="shrink-0 rounded p-0.5 hover:bg-blue-500/15"
                      >
                        <X className="h-3 w-3" />
                      </button>
                    </div>
                  )}

                  {ocrRunning && (
                    <div className="mt-4 space-y-2 rounded-xl border border-blue-500/20 bg-blue-500/[0.05] p-3.5">
                      <ProgressBar
                        percent={ocrProgress}
                        label={
                          ocrStatusText ||
                          (locale === 'zh'
                            ? '正在调用本地 PaddleOCR v4 提取扫描件文字...'
                            : 'Extracting text locally with PaddleOCR v4...')
                        }
                      />
                      <div className="flex justify-end">
                        <button
                          type="button"
                          onClick={handleStopOcr}
                          className="rounded-lg border border-rose-500/35 bg-rose-500/10 px-2.5 py-1 text-[11px] font-semibold text-rose-700 hover:bg-rose-500/20 dark:text-rose-300"
                        >
                          {locale === 'zh' ? '停止识别' : 'Stop OCR'}
                        </button>
                      </div>
                    </div>
                  )}

                  {ocrText !== null && !ocrRunning && (
                    <div className="mt-4 space-y-2 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.06] p-3.5">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                          {locale === 'zh' ? '扫描件 OCR 提取结果' : 'Scan OCR Result'}
                        </span>
                        <button
                          type="button"
                          onClick={async () => {
                            const ok = await copyTextWithFallback(ocrText);
                            if (ok) {
                              setCopiedOcr(true);
                              setTimeout(() => setCopiedOcr(false), 1600);
                            }
                          }}
                          className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-700"
                        >
                          {copiedOcr ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                          <span>{copiedOcr ? t.common.copied : locale === 'zh' ? '复制' : 'Copy'}</span>
                        </button>
                      </div>
                      <textarea
                        value={ocrText}
                        onChange={(e) => {
                          setOcrText(e.target.value);
                          setSavedNotes((prev) => ({ ...prev, [selectedPage.id]: e.target.value }));
                        }}
                        rows={5}
                        className="w-full rounded-lg border border-slate-900/10 bg-white p-2.5 text-xs text-slate-900 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-100"
                      />
                    </div>
                  )}
                </div>
              )}

              {/* Multi-Page Filmstrip / CamScanner 2-Column Draggable Grid */}
              <div className="zd-panel p-3.5 sm:p-4">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                      {locale === 'zh'
                        ? `全部页面 (${pages.length} 页 · 可拖动调序)`
                        : `Pages (${pages.length} · Drag to reorder)`}
                    </span>
                    {pages.length >= 2 && (
                      <button
                        type="button"
                        onClick={() => setPagesGridView((v) => !v)}
                        title={locale === 'zh' ? '切换网格/横向视图' : 'Toggle grid / strip view'}
                        className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-well-light px-2 py-1 text-[11px] font-semibold text-slate-600 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-300"
                      >
                        {pagesGridView ? <Rows2 className="h-3 w-3" /> : <LayoutGrid className="h-3 w-3" />}
                        <span>{pagesGridView ? (locale === 'zh' ? '横排' : 'Strip') : (locale === 'zh' ? '网格' : 'Grid')}</span>
                      </button>
                    )}
                  </div>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void openLiveCamera()}
                      className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-700"
                    >
                      <ScanLine className="h-3.5 w-3.5" />
                      <span>{locale === 'zh' ? '继续扫描' : 'Scan More'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => albumInputRef.current?.click()}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>{locale === 'zh' ? '加图' : 'Add'}</span>
                    </button>
                  </div>
                </div>

                <div
                  className={
                    pagesGridView
                      ? 'grid grid-cols-2 gap-3 rounded-xl bg-[#ECEFF3] p-2.5 dark:bg-[#151820]'
                      : 'flex gap-2.5 overflow-x-auto pb-1'
                  }
                >
                  {pages.map((p, idx) => {
                    const isDragging = draggingPageId === p.id;
                    return (
                      <div
                        key={p.id}
                        ref={(el) => {
                          if (el) stitchCardRefs.current.set(p.id, el);
                          else stitchCardRefs.current.delete(p.id);
                        }}
                        onPointerDown={(e) => {
                          const target = e.target as HTMLElement | null;
                          if (target?.closest('button')) return;
                          startCardDrag(p.id, e, false);
                        }}
                        onClick={() => {
                          if (draggingPageId) return;
                          setSelectedId(p.id);
                          setMode('view');
                        }}
                        className={`group relative select-none cursor-pointer rounded-xl border p-1.5 transition-all ${
                          pagesGridView ? 'w-full bg-white shadow-sm dark:bg-[#1A1D24]' : 'w-24 shrink-0'
                        } ${
                          isDragging
                            ? 'scale-95 border-2 border-dashed border-blue-500 opacity-45'
                            : selectedPage?.id === p.id
                              ? 'border-blue-600 bg-blue-500/10 ring-1 ring-blue-500/30'
                              : 'border-slate-900/[0.08] bg-well-light/60 dark:border-white/[0.08] dark:bg-well-dark'
                        }`}
                      >
                        <div className="relative">
                          <img
                            src={p.previewUrl}
                            alt={`Scan ${idx + 1}`}
                            draggable={false}
                            className="pointer-events-none aspect-[3/4] w-full rounded-lg bg-white object-contain"
                          />
                          <button
                            type="button"
                            data-drag-handle="true"
                            onPointerDown={(e) => startCardDrag(p.id, e, true)}
                            title={locale === 'zh' ? '按住拖动调序' : 'Drag to reorder'}
                            className="absolute left-1 top-1 flex h-6 w-6 cursor-grab touch-none items-center justify-center rounded-md bg-black/70 text-white active:cursor-grabbing"
                          >
                            <GripVertical className="h-3.5 w-3.5" />
                          </button>
                        </div>
                        <div className="mt-1 flex items-center justify-between gap-0.5 font-mono text-[10px] text-slate-500">
                          <div className="flex items-center">
                            <button
                              type="button"
                              disabled={idx === 0}
                              onClick={(e) => {
                                e.stopPropagation();
                                movePage(idx, -1);
                              }}
                              className="rounded p-0.5 hover:bg-slate-200 disabled:opacity-25 dark:hover:bg-white/10"
                            >
                              <ChevronLeft className="h-3 w-3" />
                            </button>
                            <span className="font-bold">{String(idx + 1).padStart(2, '0')}</span>
                            <button
                              type="button"
                              disabled={idx === pages.length - 1}
                              onClick={(e) => {
                                e.stopPropagation();
                                movePage(idx, 1);
                              }}
                              className="rounded p-0.5 hover:bg-slate-200 disabled:opacity-25 dark:hover:bg-white/10"
                            >
                              <ChevronRight className="h-3 w-3" />
                            </button>
                          </div>
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              removePage(p.id);
                            }}
                            className="rounded p-0.5 text-slate-400 hover:text-rose-500"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            </div>

            {/* Right Inspector */}
            <div className="space-y-4 lg:col-span-4">
              {selectedPage && (
                <div className="zd-panel space-y-5 p-4 sm:p-5">
                  <div>
                    <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
                      {locale === 'zh' ? '扫描增强滤镜（锐化 / 白底黑字）' : 'Scan Enhancement Filter'}
                    </p>
                    <div className="grid grid-cols-2 gap-1.5">
                      {FILTER_LIST.map((f) => (
                        <button
                          key={f.id}
                          type="button"
                          onClick={() => {
                            void updateFilterOrStrength(f.id, sliderStrength, mode === 'crop');
                          }}
                          className={`flex flex-col items-center justify-center rounded-xl border px-2.5 py-2 text-xs font-semibold transition-colors ${
                            selectedPage.filter === f.id
                              ? 'border-blue-600 bg-blue-600 text-white'
                              : 'border-slate-900/[0.08] bg-well-light text-slate-700 hover:bg-slate-200/70 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                          }`}
                        >
                          <span>{locale === 'zh' ? f.zh : f.en}</span>
                          {f.badge && locale === 'zh' && (
                            <span
                              className={`mt-0.5 text-[9px] font-normal ${
                                selectedPage.filter === f.id ? 'text-blue-100' : 'text-slate-400'
                              }`}
                            >
                              {f.badge}
                            </span>
                          )}
                        </button>
                      ))}
                    </div>
                  </div>

                  {selectedPage.filter !== 'original' && (
                    <div>
                      <div className="mb-1 flex justify-between text-xs">
                        <span className="font-medium text-slate-600 dark:text-slate-300">
                          {selectedPage.filter === 'bw' || selectedPage.filter === 'photocopy'
                            ? locale === 'zh'
                              ? '字迹黑度 / 对比度'
                              : 'Ink Darkness & Contrast'
                            : locale === 'zh'
                              ? '锐化增白强度'
                              : 'Sharpness & Whitening'}
                        </span>
                        <span className="font-mono text-slate-500">{sliderStrength}%</span>
                      </div>
                      <input
                        type="range"
                        min={15}
                        max={95}
                        step={5}
                        value={sliderStrength}
                        onChange={(e) => handleStrengthSliderChange(Number(e.target.value))}
                        className="zd-range"
                      />
                    </div>
                  )}

                  <div className="space-y-2 border-t border-slate-900/[0.07] pt-4 dark:border-white/[0.07]">
                    <button
                      type="button"
                      disabled={exportingPdf}
                      onClick={() => void handleExportPdf()}
                      className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-sm font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:opacity-50"
                    >
                      {exportingPdf ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <FileDown className="h-4 w-4" />
                      )}
                      <span>
                        {locale === 'zh'
                          ? `导出无水印 PDF（${pages.length} 页）`
                          : `Export Clean A4 PDF (${pages.length}p)`}
                      </span>
                    </button>

                    {/* Reversible Split Button when pages were merged into 1 combined sheet */}
                    {preMergePages && preMergePages.length > 1 && (
                      <button
                        type="button"
                        onClick={handleSplitMergedPages}
                        className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-amber-500/35 bg-amber-500/12 px-3.5 py-2.5 text-xs font-semibold text-amber-800 transition-colors hover:bg-amber-500/20 dark:text-amber-300"
                      >
                        <Scissors className="h-3.5 w-3.5" />
                        <span>
                          {locale === 'zh'
                            ? isMobile
                              ? `拆分还原为原来的 ${preMergePages.length} 张图片（分开保存）`
                              : `拆分还原为原来的 ${preMergePages.length} 张图片（可分开导出）`
                            : `Split Back into ${preMergePages.length} Separate Pages`}
                        </span>
                      </button>
                    )}

                    {/* Save Locally buttons (saves into configured folder on Desktop, Documents/Vault on Mobile) */}
                    {pages.length > 1 ? (
                      <div className="space-y-2">
                        <div className="grid grid-cols-2 gap-2">
                          <MobileSaveToVaultButton
                            sourceToolId="doc-scanner"
                            resetKey={`cur-${selectedPage.id}-${selectedPage.filter}-${selectedPage.strength}`}
                            labelZh={`保存当前页(第${pages.findIndex((p) => p.id === selectedPage.id) + 1}张)`}
                            labelEn="Save Current"
                            className="w-full"
                            getFiles={async () => {
                              const idx = Math.max(0, pages.findIndex((p) => p.id === selectedPage.id));
                              const blob = await withProcessedPage(selectedPage, (p) =>
                                canvasToPngBlob(p.enhancedCanvas)
                              );
                              return [
                                {
                                  blob,
                                  filename: `${sanitizeDocTitle(activeDocTitle)}-p${idx + 1}.png`,
                                },
                              ];
                            }}
                          />
                          <MobileSaveToVaultButton
                            sourceToolId="doc-scanner"
                            resetKey={`all-${pages.map((p) => `${p.id}-${p.filter}-${p.strength}`).join(',')}`}
                            labelZh={`保存全部 ${pages.length} 张到本地`}
                            labelEn={`Save All (${pages.length})`}
                            className="w-full"
                            getFiles={async () => {
                              const results: Array<{ blob: Blob; filename: string }> = [];
                              for (let i = 0; i < pages.length; i++) {
                                const blob = await withProcessedPage(pages[i], (p) =>
                                  canvasToPngBlob(p.enhancedCanvas)
                                );
                                results.push({
                                  blob,
                                  filename: `${sanitizeDocTitle(activeDocTitle)}-p${i + 1}.png`,
                                });
                              }
                              return results;
                            }}
                          />
                        </div>
                        <MobileSaveToVaultButton
                          sourceToolId="doc-scanner"
                          resetKey={`pdf-${pages.map((p) => `${p.id}-${p.filter}-${p.strength}`).join(',')}`}
                          labelZh={`保存多页 PDF 本地（${pages.length}页）`}
                          labelEn="Save PDF Local"
                          className="w-full"
                          getFiles={async () => {
                            const pdf = await buildPdfFile(pages, activeDocTitle);
                            return [{ blob: pdf, filename: pdf.name }];
                          }}
                        />
                      </div>
                    ) : (
                      <div className="grid grid-cols-2 gap-2">
                        <MobileSaveToVaultButton
                          sourceToolId="doc-scanner"
                          resetKey={`one-${selectedPage.id}-${selectedPage.filter}-${selectedPage.strength}`}
                          labelZh={preMergePages ? '保存合成图本地' : '保存图片本地'}
                          labelEn="Save Img"
                          className="w-full"
                          getFiles={async () => {
                            const blob = await withProcessedPage(selectedPage, (p) =>
                              canvasToPngBlob(p.enhancedCanvas)
                            );
                            return [{ blob, filename: `${sanitizeDocTitle(activeDocTitle)}.png` }];
                          }}
                        />
                        <MobileSaveToVaultButton
                          sourceToolId="doc-scanner"
                          resetKey={`onepdf-${selectedPage.id}-${selectedPage.filter}-${selectedPage.strength}`}
                          labelZh="保存 PDF 本地"
                          labelEn="Save PDF"
                          className="w-full"
                          getFiles={async () => {
                            const pdf = await buildPdfFile(pages, activeDocTitle);
                            return [{ blob: pdf, filename: pdf.name }];
                          }}
                        />
                      </div>
                    )}

                    {/* Desktop quick single-page PNG export when multiple separate pages are loaded */}
                    {!isMobile && pages.length > 1 && (
                      <button
                        type="button"
                        onClick={async () => {
                          const idx = Math.max(0, pages.findIndex((p) => p.id === selectedPage.id));
                          const blob = await withProcessedPage(selectedPage, (p) =>
                            canvasToPngBlob(p.enhancedCanvas)
                          );
                          downloadBlob(blob, `${sanitizeDocTitle(activeDocTitle)}-p${idx + 1}.png`);
                        }}
                        className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-blue-500/25 bg-blue-500/[0.08] px-3 py-2 text-xs font-semibold text-blue-700 hover:bg-blue-500/15 dark:text-blue-300"
                      >
                        <Download className="h-3.5 w-3.5" />
                        <span>
                          {locale === 'zh'
                            ? `导出当前页 PNG（第 ${pages.findIndex((p) => p.id === selectedPage.id) + 1} 张）`
                            : `Export Current Page PNG (#${pages.findIndex((p) => p.id === selectedPage.id) + 1})`}
                        </span>
                      </button>
                    )}

                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        disabled={exportingZip}
                        onClick={() => void handleDownloadImages()}
                        className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-900/10 bg-well-light px-3 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-200/70 disabled:opacity-50 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-100"
                      >
                        {exportingZip ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : pages.length > 1 ? (
                          <Archive className="h-3.5 w-3.5" />
                        ) : (
                          <Download className="h-3.5 w-3.5" />
                        )}
                        <span>{pages.length > 1 ? 'ZIP' : 'PNG'}</span>
                      </button>

                      <button
                        type="button"
                        disabled={ocrRunning}
                        onClick={() => void handleExtractOcr()}
                        className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-blue-500/30 bg-blue-500/[0.08] px-3 py-2 text-xs font-semibold text-blue-700 hover:bg-blue-500/15 disabled:opacity-50 dark:text-blue-300"
                      >
                        <ScanText className="h-3.5 w-3.5" />
                        <span>
                          {preMergePages && preMergePages.length > 1 && pages.length === 1
                            ? locale === 'zh'
                              ? `逐页提字 (${preMergePages.length}页)`
                              : `OCR ${preMergePages.length} Pages`
                            : locale === 'zh'
                              ? '提取文字'
                              : 'OCR Text'}
                        </span>
                      </button>
                    </div>

                    {pages.length > 1 && (
                      <button
                        type="button"
                        disabled={ocrRunning}
                        onClick={() => void handleExtractAllPagesOcr()}
                        className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-blue-500/30 bg-blue-500/[0.06] px-3 py-2 text-xs font-semibold text-blue-700 hover:bg-blue-500/15 disabled:opacity-50 dark:text-blue-300"
                      >
                        <ScanText className="h-3.5 w-3.5" />
                        <span>
                          {locale === 'zh'
                            ? `逐页批量提取全部文字（${pages.length} 页）`
                            : `Batch OCR All ${pages.length} Pages`}
                        </span>
                      </button>
                    )}

                    <div className="pt-2">
                      <NextToolHandoff
                        targetToolIds={['pdf-watermark', 'pdf-sign-protect', 'pdf-compressor', 'invoice-layout']}
                        getFiles={async () => [await buildPdfFile(pages, activeDocTitle)]}
                        onHandoffToTool={onHandoffToTool}
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
          )}
        </div>
      )}

      {/* Floating Tactile Drag Preview Card (GPU-composited translate3d, zero React re-renders during drag) */}
      {draggingPageId &&
        dragInitPos &&
        typeof document !== 'undefined' &&
        (() => {
          const dragIdx = pages.findIndex((p) => p.id === draggingPageId);
          const dragPage = dragIdx >= 0 ? pages[dragIdx] : null;
          if (!dragPage) return null;
          return createPortal(
            <div
              ref={dragGhostRef}
              className="pointer-events-none fixed left-0 top-0 z-[140] w-28 overflow-hidden rounded-xl border-2 border-blue-500 bg-white shadow-2xl ring-4 ring-blue-500/20 will-change-transform"
              style={{
                transform: `translate3d(${dragInitPos.x}px, ${dragInitPos.y}px, 0) translate(-50%, -50%)`,
              }}
            >
              <div className="flex items-center justify-between bg-blue-600 px-2 py-0.5 text-[10px] font-bold text-white">
                <span>{String(dragIdx + 1).padStart(2, '0')}</span>
                <span>{locale === 'zh' ? '移动中' : 'Moving'}</span>
              </div>
              <img
                src={dragPage.previewUrl}
                alt=""
                className="max-h-32 w-full bg-white object-contain p-1"
              />
            </div>,
            document.body
          );
        })()}
    </div>
  );
}
