import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  Columns2,
  Copy,
  Download,
  Eraser,
  Eye,
  Film,
  Grid2x2,
  Hand,
  History,
  Image as ImageIcon,
  Loader2,
  Paintbrush,
  Redo2,
  RefreshCw,
  RotateCcw,
  Shuffle,
  Sparkles,
  Square,
  Trash2,
  Undo2,
  Wand2,
  X,
  ZoomIn,
} from 'lucide-react';
import VideoWatermarkPanel from './VideoWatermarkPanel';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import { FileDropArea } from '../../components/FileDropArea';
import { BeforeAfterSlider } from '../../components/BeforeAfterSlider';
import { NextToolHandoff } from '../../components/NextToolHandoff';
import { MobileSaveToVaultButton } from '../../components/MobileSaveToVaultButton';
import { useIsMobilePlatform } from '../../lib/mobilePlatform';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';
import { copyImageBlobToClipboard, downloadBlob, getBaseName } from '../../lib/format';
import {
  cancelActiveWatermarkJobs,
  disposeWatermarkWorker,
  removeFullImageTiledWatermarkAsync,
  removeWatermarkAsync,
  type WatermarkPolarity,
  type WatermarkRemoveMode,
} from '../../lib/watermarkRemover';

type DrawTool = 'brush' | 'rect' | 'restore' | 'pan';

interface RoiHistoryEntry {
  roi: { x: number; y: number; w: number; h: number };
  before: ImageData;
  after: ImageData;
  retryable?: boolean;
}

interface LastAppliedRequest {
  binMask: Uint8Array;
  roi: { x: number; y: number; w: number; h: number };
  mode: WatermarkRemoveMode;
  polarity: WatermarkPolarity;
  sensitivity: number;
  seedOffset: number;
}

const MAX_WORKING_SIDE = 2800;
const MAX_MOBILE_WORKING_SIDE = 1600;
const MAX_HISTORY = 20;
const MAX_HISTORY_BYTES = 64 * 1024 * 1024;

function getHistoryEntryBytes(entry: RoiHistoryEntry): number {
  return entry.before.data.byteLength + entry.after.data.byteLength;
}

async function decodeFileToCanvas(
  file: File,
  maxSide = MAX_WORKING_SIDE
): Promise<{ canvas: HTMLCanvasElement; origW: number; origH: number }> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(file);
      try {
        const origW = bmp.width;
        const origH = bmp.height;
        const scale = Math.min(1, maxSide / Math.max(1, origW, origH));
        const w = Math.max(1, Math.round(origW * scale));
        const h = Math.max(1, Math.round(origH * scale));
        const canvas = document.createElement('canvas');
        canvas.width = w;
        canvas.height = h;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (ctx) {
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(bmp, 0, 0, w, h);
        }
        return { canvas, origW, origH };
      } finally {
        bmp.close();
      }
    } catch {
      // Fall back to HTMLImageElement
    }
  }

  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to load image'));
      el.src = url;
    });
    const origW = img.naturalWidth || img.width;
    const origH = img.naturalHeight || img.height;
    const scale = Math.min(1, maxSide / Math.max(1, origW, origH));
    const w = Math.max(1, Math.round(origW * scale));
    const h = Math.max(1, Math.round(origH * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (ctx) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(img, 0, 0, w, h);
    }
    return { canvas, origW, origH };
  } finally {
    URL.revokeObjectURL(url);
  }
}

function canvasToBlob(canvas: HTMLCanvasElement, mime: 'image/png' | 'image/jpeg', quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Failed to encode image'))),
      mime,
      quality
    );
  });
}

function canvasToPreviewUrl(canvas: HTMLCanvasElement, maxSide = 1280): string {
  const scale = Math.min(1, maxSide / Math.max(1, canvas.width, canvas.height));
  const tmp = document.createElement('canvas');
  tmp.width = Math.max(1, Math.round(canvas.width * scale));
  tmp.height = Math.max(1, Math.round(canvas.height * scale));
  const ctx = tmp.getContext('2d');
  if (ctx) {
    ctx.drawImage(canvas, 0, 0, tmp.width, tmp.height);
  }
  const url = tmp.toDataURL('image/jpeg', 0.92);
  tmp.width = 0;
  tmp.height = 0;
  return url;
}

export default function WatermarkRemoverTool({
  initialFiles,
  onConsumeInitialFiles,
  onHandoffToTool,
}: ToolComponentProps) {
  const { locale } = useLanguage();
  const isMobile = useIsMobilePlatform();

  const [mediaMode, setMediaMode] = useState<'image' | 'video'>(() => {
    const first = initialFiles?.[0];
    if (
      first &&
      (first.type.startsWith('video/') || /\.(mp4|mov|webm|mkv|m4v|avi|ts|flv)$/i.test(first.name))
    ) {
      return 'video';
    }
    return 'image';
  });
  const [pendingVideoFile, setPendingVideoFile] = useState<File | null>(null);

  const [file, setFile] = useState<File | null>(null);
  const [dims, setDims] = useState<{ w: number; h: number } | null>(null);
  const [drawTool, setDrawTool] = useState<DrawTool>('brush');
  const [removeMode, setRemoveMode] = useState<WatermarkRemoveMode>('auto');
  const [polarity, setPolarity] = useState<WatermarkPolarity>('auto');
  const [sensitivity, setSensitivity] = useState<number>(68);
  const [brushSize, setBrushSize] = useState<number>(36);
  const [autoApply, setAutoApply] = useState<boolean>(true);
  const [zoom, setZoom] = useState<1 | 2 | 3>(1);
  const [spacePanning, setSpacePanning] = useState(false);

  const [hasPendingMask, setHasPendingMask] = useState(false);
  const [processing, setProcessing] = useState(false);
  const [processingLabel, setProcessingLabel] = useState('');
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [canRetry, setCanRetry] = useState(false);
  const [lastStats, setLastStats] = useState<{
    elapsedMs: number;
    count: number;
    effectiveMode: 'translucent' | 'smart' | 'smooth';
  } | null>(null);
  const [historyLen, setHistoryLen] = useState(0);
  const [redoLen, setRedoLen] = useState(0);
  const [holdingCompare, setHoldingCompare] = useState(false);
  const [splitCompare, setSplitCompare] = useState(false);
  const [splitUrls, setSplitUrls] = useState<{ before: string; after: string } | null>(null);
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [editRev, setEditRev] = useState(0);

  // Offscreen full-resolution buffers (zero React re-renders during painting!)
  const originalCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const workingCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const maskCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const displayCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const brushCursorRef = useRef<HTMLDivElement | null>(null);
  const stageWrapRef = useRef<HTMLDivElement | null>(null);

  const historyRef = useRef<RoiHistoryEntry[]>([]);
  const redoRef = useRef<RoiHistoryEntry[]>([]);
  const lastAppliedRef = useRef<LastAppliedRequest | null>(null);

  // Interactive stroke & pan state
  const drawingRef = useRef(false);
  const lastPtRef = useRef<{ x: number; y: number } | null>(null);
  const rectStartRef = useRef<{ x: number; y: number } | null>(null);
  const rectCurrentRef = useRef<{ x: number; y: number } | null>(null);
  const panStartRef = useRef<{ clientX: number; clientY: number; scrollLeft: number; scrollTop: number } | null>(null);

  // Restore brush live pattern + temporary pre-stroke snapshot (disposed on pointerUp!)
  const restoreBeforeRef = useRef<HTMLCanvasElement | null>(null);
  const restorePatternRef = useRef<CanvasPattern | null>(null);
  const restoreBoundsRef = useRef<{ minX: number; minY: number; maxX: number; maxY: number } | null>(null);

  const paintRafRef = useRef<number | null>(null);
  const loadSeqRef = useRef(0);
  const holdingCompareRef = useRef(false);
  holdingCompareRef.current = holdingCompare;

  const effectiveTool: DrawTool = spacePanning && zoom > 1 ? 'pan' : drawTool;

  const paintDisplay = useCallback(() => {
    const disp = displayCanvasRef.current;
    const work = holdingCompareRef.current ? originalCanvasRef.current : workingCanvasRef.current;
    const maskC = maskCanvasRef.current;
    if (!disp || !work) return;

    const maxPreview = isMobile ? 960 : 1280;
    const scale = Math.min(1, maxPreview / Math.max(1, work.width, work.height));
    const dw = Math.max(1, Math.round(work.width * scale));
    const dh = Math.max(1, Math.round(work.height * scale));
    if (disp.width !== dw || disp.height !== dh) {
      disp.width = dw;
      disp.height = dh;
    }

    const ctx = disp.getContext('2d');
    if (!ctx) return;
    ctx.clearRect(0, 0, dw, dh);
    ctx.drawImage(work, 0, 0, dw, dh);

    if (!holdingCompareRef.current) {
      if (maskC) {
        ctx.save();
        ctx.globalAlpha = 0.52;
        ctx.drawImage(maskC, 0, 0, dw, dh);
        ctx.restore();
      }
      if (rectStartRef.current && rectCurrentRef.current) {
        const s = rectStartRef.current;
        const c = rectCurrentRef.current;
        const rx = Math.min(s.x, c.x) * dw;
        const ry = Math.min(s.y, c.y) * dh;
        const rw = Math.abs(c.x - s.x) * dw;
        const rh = Math.abs(c.y - s.y) * dh;
        ctx.save();
        ctx.fillStyle = 'rgba(244, 63, 94, 0.32)';
        ctx.fillRect(rx, ry, rw, rh);
        ctx.strokeStyle = '#F43F5E';
        ctx.lineWidth = Math.max(2, dw / 420);
        ctx.setLineDash([7, 5]);
        ctx.strokeRect(rx, ry, rw, rh);
        ctx.restore();
      }
    }
  }, [isMobile]);

  const schedulePaint = useCallback(() => {
    if (paintRafRef.current !== null) return;
    paintRafRef.current = requestAnimationFrame(() => {
      paintRafRef.current = null;
      paintDisplay();
    });
  }, [paintDisplay]);

  const clearMaskBuffer = useCallback(() => {
    const mc = maskCanvasRef.current;
    if (mc) {
      const mCtx = mc.getContext('2d');
      mCtx?.clearRect(0, 0, mc.width, mc.height);
    }
    rectStartRef.current = null;
    rectCurrentRef.current = null;
    setHasPendingMask(false);
    schedulePaint();
  }, [schedulePaint]);

  const cleanupRestoreDraft = useCallback((revertPixels: boolean) => {
    const pre = restoreBeforeRef.current;
    if (pre) {
      if (revertPixels && workingCanvasRef.current && workingCanvasRef.current.width > 0) {
        const wCtx = workingCanvasRef.current.getContext('2d', { willReadFrequently: true });
        if (wCtx) {
          wCtx.clearRect(0, 0, workingCanvasRef.current.width, workingCanvasRef.current.height);
          wCtx.drawImage(pre, 0, 0);
        }
      }
      pre.width = 0;
      pre.height = 0;
      restoreBeforeRef.current = null;
    }
    restoreBoundsRef.current = null;
    restorePatternRef.current = null;
  }, []);

  const pushHistory = useCallback((entry: RoiHistoryEntry) => {
    historyRef.current.push(entry);
    while (historyRef.current.length > MAX_HISTORY) {
      historyRef.current.shift();
    }
    // Bound undo stack memory (~64 MB) while always preserving the latest entry
    let totalBytes = historyRef.current.reduce((sum, e) => sum + getHistoryEntryBytes(e), 0);
    while (historyRef.current.length > 1 && totalBytes > MAX_HISTORY_BYTES) {
      const removed = historyRef.current.shift()!;
      totalBytes -= getHistoryEntryBytes(removed);
    }
    redoRef.current = [];
  }, []);

  const disposeBuffers = useCallback(() => {
    cancelActiveWatermarkJobs();
    cleanupRestoreDraft(false);
    for (const ref of [originalCanvasRef, workingCanvasRef, maskCanvasRef, restoreBeforeRef]) {
      if (ref.current) {
        ref.current.width = 0;
        ref.current.height = 0;
        ref.current = null;
      }
    }
    restorePatternRef.current = null;
    historyRef.current = [];
    redoRef.current = [];
    lastAppliedRef.current = null;
  }, [cleanupRestoreDraft]);

  useUnmountCleanup(() => {
    loadSeqRef.current += 1;
    if (paintRafRef.current !== null) cancelAnimationFrame(paintRafRef.current);
    disposeBuffers();
    disposeWatermarkWorker();
  });

  const loadFiles = useCallback(
    async (incoming: File[]) => {
      const vid = incoming.find(
        (item) =>
          item.type.startsWith('video/') || /\.(mp4|mov|webm|mkv|m4v|avi|ts|flv)$/i.test(item.name)
      );
      const f = incoming.find(
        (item) => item.type.startsWith('image/') || /\.(png|jpe?g|webp|bmp|avif)$/i.test(item.name)
      );
      if (vid && !f) {
        setPendingVideoFile(vid);
        setMediaMode('video');
        return;
      }
      if (!f) return;
      setMediaMode('image');
      const seq = ++loadSeqRef.current;
      setError(null);
      setStatusNotice(null);
      try {
        const maxWorkSide =
          isMobile || (typeof window !== 'undefined' && window.innerWidth < 768)
            ? MAX_MOBILE_WORKING_SIDE
            : MAX_WORKING_SIDE;
        const { canvas: decoded } = await decodeFileToCanvas(f, maxWorkSide);
        if (seq !== loadSeqRef.current) {
          decoded.width = 0;
          decoded.height = 0;
          return;
        }
        disposeBuffers();

        const orig = document.createElement('canvas');
        orig.width = decoded.width;
        orig.height = decoded.height;
        orig.getContext('2d', { willReadFrequently: true })?.drawImage(decoded, 0, 0);

        const maskC = document.createElement('canvas');
        maskC.width = decoded.width;
        maskC.height = decoded.height;

        originalCanvasRef.current = orig;
        workingCanvasRef.current = decoded;
        maskCanvasRef.current = maskC;

        setFile(f);
        setDims({ w: decoded.width, h: decoded.height });
        setProcessing(false);
        setZoom(1);
        setDrawTool('brush');
        setHistoryLen(0);
        setRedoLen(0);
        setCanRetry(false);
        setHasPendingMask(false);
        setLastStats(null);
        setSplitCompare(false);
        setSplitUrls(null);
        setEditRev((r) => r + 1);
        requestAnimationFrame(() => paintDisplay());
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        setError(
          err instanceof Error
            ? err.message
            : locale === 'zh'
              ? '无法解码该图片文件'
              : 'Could not decode image file'
        );
      }
    },
    [disposeBuffers, isMobile, locale, paintDisplay]
  );

  useInitialFiles(initialFiles, onConsumeInitialFiles, (files) => {
    void loadFiles(files);
  });

  // Global Ctrl+V paste support
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      for (const item of Array.from(e.clipboardData?.items || [])) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const pasted = item.getAsFile();
          if (pasted) {
            void loadFiles([pasted]);
            break;
          }
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [loadFiles]);

  // If user zooms back to 1x while on pan tool, switch back to brush automatically
  useEffect(() => {
    if (zoom === 1 && drawTool === 'pan') {
      setDrawTool('brush');
    }
  }, [zoom, drawTool]);

  useEffect(() => {
    if (!splitCompare && file) {
      paintDisplay();
    }
  }, [holdingCompare, splitCompare, file, paintDisplay]);

  const applyMaskRemoval = useCallback(async () => {
    const work = workingCanvasRef.current;
    const maskC = maskCanvasRef.current;
    if (!work || !maskC || processing) return;

    const mCtx = maskC.getContext('2d', { willReadFrequently: true });
    const wCtx = work.getContext('2d', { willReadFrequently: true });
    if (!mCtx || !wCtx) return;

    const w = work.width;
    const h = work.height;
    const mData = mCtx.getImageData(0, 0, w, h).data;
    const binMask = new Uint8Array(w * h);
    let minX = w, minY = h, maxX = -1, maxY = -1;
    let count = 0;

    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const p = row + x;
        if (mData[p * 4 + 3] > 20) {
          binMask[p] = 1;
          count++;
          if (x < minX) minX = x;
          if (x > maxX) maxX = x;
          if (y < minY) minY = y;
          if (y > maxY) maxY = y;
        }
      }
    }

    if (count === 0) {
      clearMaskBuffer();
      return;
    }

    const seq = loadSeqRef.current;
    setProcessing(true);
    setStatusNotice(null);
    setProcessingLabel(locale === 'zh' ? '后台线程正在智能修补纹理...' : 'Inpainting in background worker...');
    try {
      const snapPad = 24;
      const sx0 = Math.max(0, minX - snapPad);
      const sy0 = Math.max(0, minY - snapPad);
      const sx1 = Math.min(w - 1, maxX + snapPad);
      const sy1 = Math.min(h - 1, maxY + snapPad);
      const sw = sx1 - sx0 + 1;
      const sh = sy1 - sy0 + 1;
      const beforeSnap = wCtx.getImageData(sx0, sy0, sw, sh);

      const res = await removeWatermarkAsync(work, binMask, {
        mode: removeMode,
        polarity,
        sensitivity: sensitivity / 100,
        seedOffset: 0,
      });

      if (seq !== loadSeqRef.current || !workingCanvasRef.current || workingCanvasRef.current.width === 0) {
        return;
      }

      const afterSnap = wCtx.getImageData(sx0, sy0, sw, sh);
      pushHistory({
        roi: { x: sx0, y: sy0, w: sw, h: sh },
        before: beforeSnap,
        after: afterSnap,
        retryable: true,
      });
      lastAppliedRef.current = {
        binMask,
        roi: { x: sx0, y: sy0, w: sw, h: sh },
        mode: removeMode,
        polarity,
        sensitivity: sensitivity / 100,
        seedOffset: 0,
      };
      setHistoryLen(historyRef.current.length);
      setRedoLen(0);
      setCanRetry(true);

      mCtx.clearRect(0, 0, w, h);
      rectStartRef.current = null;
      rectCurrentRef.current = null;
      setHasPendingMask(false);
      setLastStats({
        elapsedMs: Math.round(res.elapsedMs),
        count: res.repairedPixels,
        effectiveMode: res.effectiveMode,
      });
      setEditRev((r) => r + 1);
      paintDisplay();
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      if (!(err instanceof Error && err.message === 'CANCELLED')) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (seq === loadSeqRef.current) setProcessing(false);
    }
  }, [clearMaskBuffer, locale, paintDisplay, polarity, processing, pushHistory, removeMode, sensitivity]);

  // Retry last removal with fresh PatchMatch random seed & slightly wider texture search context!
  const handleRetryTexture = useCallback(async () => {
    const work = workingCanvasRef.current;
    const lastReq = lastAppliedRef.current;
    const topHist = historyRef.current[historyRef.current.length - 1];
    if (!work || !lastReq || !topHist || !topHist.retryable || processing) return;

    const wCtx = work.getContext('2d', { willReadFrequently: true });
    if (!wCtx) return;

    const seq = loadSeqRef.current;
    setProcessing(true);
    setStatusNotice(null);
    setProcessingLabel(locale === 'zh' ? '正在切换采样纹理重新修补...' : 'Retrying with fresh texture samples...');
    try {
      // Restore pre-edit ROI cleanly before re-running with seedOffset + 1
      wCtx.putImageData(topHist.before, topHist.roi.x, topHist.roi.y);
      const nextSeed = lastReq.seedOffset + 1;

      const res = await removeWatermarkAsync(work, lastReq.binMask, {
        mode: lastReq.mode,
        polarity: lastReq.polarity,
        sensitivity: lastReq.sensitivity,
        seedOffset: nextSeed,
      });

      if (seq !== loadSeqRef.current || !workingCanvasRef.current || workingCanvasRef.current.width === 0) {
        return;
      }

      const afterSnap = wCtx.getImageData(topHist.roi.x, topHist.roi.y, topHist.roi.w, topHist.roi.h);
      topHist.after = afterSnap;
      lastReq.seedOffset = nextSeed;
      redoRef.current = [];
      setRedoLen(0);
      setLastStats({
        elapsedMs: Math.round(res.elapsedMs),
        count: res.repairedPixels,
        effectiveMode: res.effectiveMode,
      });
      setEditRev((r) => r + 1);
      if (splitCompare && originalCanvasRef.current) {
        setSplitUrls({
          before: canvasToPreviewUrl(originalCanvasRef.current),
          after: canvasToPreviewUrl(work),
        });
      } else {
        paintDisplay();
      }
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      // Always restore previous committed snapshot if retry fails or is cancelled
      if (workingCanvasRef.current && workingCanvasRef.current.width > 0) {
        wCtx.putImageData(topHist.after, topHist.roi.x, topHist.roi.y);
        paintDisplay();
      }
      if (!(err instanceof Error && err.message === 'CANCELLED')) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (seq === loadSeqRef.current) setProcessing(false);
    }
  }, [locale, paintDisplay, processing, splitCompare]);

  // One-click full-image tiled semi-transparent watermark sweep (runs in Web Worker!)
  const handleFullTiledSweep = useCallback(async () => {
    const work = workingCanvasRef.current;
    if (!work || processing) return;
    const wCtx = work.getContext('2d', { willReadFrequently: true });
    if (!wCtx) return;

    const seq = loadSeqRef.current;
    setProcessing(true);
    setStatusNotice(null);
    setProcessingLabel(
      locale === 'zh' ? '正在整图扫描并剥离满屏半透明水印...' : 'Scanning full image for tiled watermarks...'
    );
    try {
      const w = work.width;
      const h = work.height;
      const beforeSnap = wCtx.getImageData(0, 0, w, h);

      const res = await removeFullImageTiledWatermarkAsync(work, polarity, sensitivity / 100);
      if (seq !== loadSeqRef.current || !workingCanvasRef.current || workingCanvasRef.current.width === 0) {
        return;
      }

      if (res.repairedPixels === 0) {
        setStatusNotice(
          locale === 'zh'
            ? '未在整图中检测到明显的满屏半透明文字，建议直接用消除笔/框选精准涂抹。'
            : 'No obvious tiled translucent text detected — try brushing or box-selecting directly.'
        );
        return;
      }

      const afterSnap = wCtx.getImageData(0, 0, w, h);
      pushHistory({
        roi: { x: 0, y: 0, w, h },
        before: beforeSnap,
        after: afterSnap,
        retryable: false,
      });
      lastAppliedRef.current = null;
      setHistoryLen(historyRef.current.length);
      setRedoLen(0);
      setCanRetry(false);
      setLastStats({
        elapsedMs: Math.round(res.elapsedMs),
        count: res.repairedPixels,
        effectiveMode: 'translucent',
      });
      setStatusNotice(
        locale === 'zh'
          ? '已完成整图半透明水印剥离；若有局部细节需要微调，可用「还原笔」擦回原图或「消除笔」补修。'
          : 'Full-image translucent sweep done! Use Restore Brush for fine touch-ups if needed.'
      );
      setEditRev((r) => r + 1);
      if (splitCompare && originalCanvasRef.current) {
        setSplitUrls({
          before: canvasToPreviewUrl(originalCanvasRef.current),
          after: canvasToPreviewUrl(work),
        });
      } else {
        paintDisplay();
      }
    } catch (err) {
      if (seq !== loadSeqRef.current) return;
      if (!(err instanceof Error && err.message === 'CANCELLED')) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (seq === loadSeqRef.current) setProcessing(false);
    }
  }, [locale, paintDisplay, polarity, processing, pushHistory, sensitivity, splitCompare]);

  const handleUndo = useCallback(() => {
    if (processing) return;
    const work = workingCanvasRef.current;
    const entry = historyRef.current.pop();
    if (!work || !entry) return;
    const wCtx = work.getContext('2d', { willReadFrequently: true });
    wCtx?.putImageData(entry.before, entry.roi.x, entry.roi.y);
    redoRef.current.push(entry);
    let redoBytes = redoRef.current.reduce((sum, e) => sum + getHistoryEntryBytes(e), 0);
    while (redoRef.current.length > 1 && redoBytes > MAX_HISTORY_BYTES) {
      const removed = redoRef.current.shift()!;
      redoBytes -= getHistoryEntryBytes(removed);
    }
    setHistoryLen(historyRef.current.length);
    setRedoLen(redoRef.current.length);
    setCanRetry(false);
    setEditRev((r) => r + 1);
    if (historyRef.current.length === 0 && drawTool === 'restore') {
      setDrawTool('brush');
    }
    if (splitCompare && originalCanvasRef.current) {
      setSplitUrls({
        before: canvasToPreviewUrl(originalCanvasRef.current),
        after: canvasToPreviewUrl(work),
      });
    } else {
      paintDisplay();
    }
  }, [drawTool, paintDisplay, processing, splitCompare]);

  const handleRedo = useCallback(() => {
    if (processing) return;
    const work = workingCanvasRef.current;
    const entry = redoRef.current.pop();
    if (!work || !entry) return;
    const wCtx = work.getContext('2d', { willReadFrequently: true });
    wCtx?.putImageData(entry.after, entry.roi.x, entry.roi.y);
    historyRef.current.push(entry);
    let histBytes = historyRef.current.reduce((sum, e) => sum + getHistoryEntryBytes(e), 0);
    while (historyRef.current.length > 1 && histBytes > MAX_HISTORY_BYTES) {
      const removed = historyRef.current.shift()!;
      histBytes -= getHistoryEntryBytes(removed);
    }
    setHistoryLen(historyRef.current.length);
    setRedoLen(redoRef.current.length);
    setCanRetry(false);
    setEditRev((r) => r + 1);
    if (splitCompare && originalCanvasRef.current) {
      setSplitUrls({
        before: canvasToPreviewUrl(originalCanvasRef.current),
        after: canvasToPreviewUrl(work),
      });
    } else {
      paintDisplay();
    }
  }, [paintDisplay, processing, splitCompare]);

  const handleResetOriginal = useCallback(() => {
    const orig = originalCanvasRef.current;
    const work = workingCanvasRef.current;
    if (!orig || !work) return;
    loadSeqRef.current++;
    cancelActiveWatermarkJobs();
    cleanupRestoreDraft(false);
    setProcessing(false);
    const wCtx = work.getContext('2d', { willReadFrequently: true });
    if (wCtx) {
      wCtx.clearRect(0, 0, work.width, work.height);
      wCtx.drawImage(orig, 0, 0);
    }
    historyRef.current = [];
    redoRef.current = [];
    lastAppliedRef.current = null;
    setHistoryLen(0);
    setRedoLen(0);
    setCanRetry(false);
    setLastStats(null);
    setStatusNotice(null);
    if (drawTool === 'restore') setDrawTool('brush');
    clearMaskBuffer();
    setSplitCompare(false);
    setEditRev((r) => r + 1);
    paintDisplay();
  }, [cleanupRestoreDraft, clearMaskBuffer, drawTool, paintDisplay]);

  // Keyboard shortcuts: Ctrl+Z / Ctrl+Shift+Z / Ctrl+Y + Spacebar temporary hand pan when zoomed!
  useEffect(() => {
    if (!file) return;
    const onKeyDown = (e: KeyboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' ||
          target.tagName === 'TEXTAREA' ||
          target.tagName === 'SELECT' ||
          target.isContentEditable)
      ) {
        return;
      }
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (processing) return;
        if (e.shiftKey) handleRedo();
        else handleUndo();
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        if (processing) return;
        handleRedo();
      } else if (e.code === 'Space' && zoom > 1 && !splitCompare) {
        e.preventDefault();
        if (drawingRef.current || rectStartRef.current || restoreBeforeRef.current) {
          drawingRef.current = false;
          rectStartRef.current = null;
          rectCurrentRef.current = null;
          lastPtRef.current = null;
          cleanupRestoreDraft(true);
          schedulePaint();
        }
        setSpacePanning(true);
      }
    };
    const onKeyUp = (e: KeyboardEvent) => {
      if (e.code === 'Space') {
        if (rectStartRef.current) {
          rectStartRef.current = null;
          rectCurrentRef.current = null;
          schedulePaint();
        }
        setSpacePanning(false);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('keyup', onKeyUp);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('keyup', onKeyUp);
    };
  }, [cleanupRestoreDraft, file, handleRedo, handleUndo, processing, schedulePaint, splitCompare, zoom]);

  const toggleSplitCompare = () => {
    if (splitCompare) {
      setSplitCompare(false);
      return;
    }
    if (!originalCanvasRef.current || !workingCanvasRef.current) return;
    setSplitUrls({
      before: canvasToPreviewUrl(originalCanvasRef.current),
      after: canvasToPreviewUrl(workingCanvasRef.current),
    });
    setSplitCompare(true);
  };

  const getNormPoint = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const disp = displayCanvasRef.current!;
    const rect = disp.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width))),
      y: Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height))),
      rectW: rect.width,
      rectH: rect.height,
      localX: e.clientX - rect.left,
      localY: e.clientY - rect.top,
    };
  };

  const stampBrushSegment = (
    from: { x: number; y: number },
    to: { x: number; y: number },
    cssWidth: number
  ) => {
    const mc = maskCanvasRef.current;
    if (!mc) return;
    const mCtx = mc.getContext('2d');
    if (!mCtx) return;

    const pxDiameter = Math.max(4, brushSize * (mc.width / Math.max(1, cssWidth)));
    mCtx.save();
    mCtx.strokeStyle = '#F43F5E';
    mCtx.fillStyle = '#F43F5E';
    mCtx.lineWidth = pxDiameter;
    mCtx.lineCap = 'round';
    mCtx.lineJoin = 'round';
    mCtx.beginPath();
    mCtx.moveTo(from.x * mc.width, from.y * mc.height);
    mCtx.lineTo(to.x * mc.width, to.y * mc.height);
    mCtx.stroke();
    mCtx.restore();
  };

  // GPU-accelerated local restore brush: strokes originalCanvas pattern directly back onto workingCanvas!
  const stampRestoreSegment = (
    from: { x: number; y: number },
    to: { x: number; y: number },
    cssWidth: number
  ) => {
    const work = workingCanvasRef.current;
    const orig = originalCanvasRef.current;
    if (!work || !orig) return;
    const wCtx = work.getContext('2d', { willReadFrequently: true });
    if (!wCtx) return;

    if (!restorePatternRef.current) {
      restorePatternRef.current = wCtx.createPattern(orig, 'no-repeat');
    }
    const pat = restorePatternRef.current;
    if (!pat) return;

    const pxDiameter = Math.max(6, brushSize * (work.width / Math.max(1, cssWidth)));
    const x0 = from.x * work.width;
    const y0 = from.y * work.height;
    const x1 = to.x * work.width;
    const y1 = to.y * work.height;

    wCtx.save();
    wCtx.strokeStyle = pat;
    wCtx.lineWidth = pxDiameter;
    wCtx.lineCap = 'round';
    wCtx.lineJoin = 'round';
    wCtx.beginPath();
    wCtx.moveTo(x0, y0);
    wCtx.lineTo(x1, y1);
    wCtx.stroke();
    wCtx.restore();

    const rad = Math.ceil(pxDiameter * 0.5) + 4;
    const b = restoreBoundsRef.current;
    const loX = Math.max(0, Math.floor(Math.min(x0, x1) - rad));
    const hiX = Math.min(work.width - 1, Math.ceil(Math.max(x0, x1) + rad));
    const loY = Math.max(0, Math.floor(Math.min(y0, y1) - rad));
    const hiY = Math.min(work.height - 1, Math.ceil(Math.max(y0, y1) + rad));
    if (!b) {
      restoreBoundsRef.current = { minX: loX, minY: loY, maxX: hiX, maxY: hiY };
    } else {
      if (loX < b.minX) b.minX = loX;
      if (hiX > b.maxX) b.maxX = hiX;
      if (loY < b.minY) b.minY = loY;
      if (hiY > b.maxY) b.maxY = hiY;
    }
  };

  const handleCanvasPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (processing || holdingCompare || !displayCanvasRef.current || !maskCanvasRef.current) return;
    if (e.button !== 0 && e.pointerType === 'mouse') return;

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }

    if (effectiveTool === 'pan') {
      const wrap = stageWrapRef.current;
      if (wrap) {
        drawingRef.current = true;
        panStartRef.current = {
          clientX: e.clientX,
          clientY: e.clientY,
          scrollLeft: wrap.scrollLeft,
          scrollTop: wrap.scrollTop,
        };
      }
      return;
    }

    const pt = getNormPoint(e);
    drawingRef.current = true;

    if (effectiveTool === 'brush') {
      lastPtRef.current = { x: pt.x, y: pt.y };
      stampBrushSegment(pt, pt, pt.rectW);
      setHasPendingMask(true);
      schedulePaint();
    } else if (effectiveTool === 'restore') {
      const work = workingCanvasRef.current;
      if (work) {
        cleanupRestoreDraft(false);
        const snap = document.createElement('canvas');
        snap.width = work.width;
        snap.height = work.height;
        snap.getContext('2d', { willReadFrequently: true })?.drawImage(work, 0, 0);
        restoreBeforeRef.current = snap;
        restoreBoundsRef.current = null;
        restorePatternRef.current = null;
      }
      lastPtRef.current = { x: pt.x, y: pt.y };
      stampRestoreSegment(pt, pt, pt.rectW);
      schedulePaint();
    } else if (effectiveTool === 'rect') {
      rectStartRef.current = { x: pt.x, y: pt.y };
      rectCurrentRef.current = { x: pt.x, y: pt.y };
      schedulePaint();
    }
  };

  const handleCanvasPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const disp = displayCanvasRef.current;
    if (!disp) return;
    const pt = getNormPoint(e);

    if (
      brushCursorRef.current &&
      e.pointerType === 'mouse' &&
      (effectiveTool === 'brush' || effectiveTool === 'restore') &&
      !holdingCompare
    ) {
      brushCursorRef.current.style.opacity = '1';
      brushCursorRef.current.style.width = `${brushSize}px`;
      brushCursorRef.current.style.height = `${brushSize}px`;
      brushCursorRef.current.style.transform = `translate3d(${pt.localX}px, ${pt.localY}px, 0) translate(-50%, -50%)`;
    } else if (brushCursorRef.current) {
      brushCursorRef.current.style.opacity = '0';
    }

    if (!drawingRef.current) return;

    if (effectiveTool === 'pan' && panStartRef.current && stageWrapRef.current) {
      const dx = e.clientX - panStartRef.current.clientX;
      const dy = e.clientY - panStartRef.current.clientY;
      stageWrapRef.current.scrollLeft = panStartRef.current.scrollLeft - dx;
      stageWrapRef.current.scrollTop = panStartRef.current.scrollTop - dy;
      return;
    }

    if (effectiveTool === 'brush' && lastPtRef.current) {
      stampBrushSegment(lastPtRef.current, { x: pt.x, y: pt.y }, pt.rectW);
      lastPtRef.current = { x: pt.x, y: pt.y };
      schedulePaint();
    } else if (effectiveTool === 'restore' && lastPtRef.current) {
      stampRestoreSegment(lastPtRef.current, { x: pt.x, y: pt.y }, pt.rectW);
      lastPtRef.current = { x: pt.x, y: pt.y };
      schedulePaint();
    } else if (effectiveTool === 'rect' && rectStartRef.current) {
      rectCurrentRef.current = { x: pt.x, y: pt.y };
      schedulePaint();
    }
  };

  const handleCanvasPointerUp = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current) return;
    drawingRef.current = false;
    try {
      if (e.currentTarget.hasPointerCapture(e.pointerId)) {
        e.currentTarget.releasePointerCapture(e.pointerId);
      }
    } catch {
      // ignore
    }

    if (panStartRef.current) {
      panStartRef.current = null;
      return;
    }

    if (restoreBeforeRef.current) {
      const work = workingCanvasRef.current;
      const pre = restoreBeforeRef.current;
      const b = restoreBoundsRef.current;
      if (work && b) {
        const sw = b.maxX - b.minX + 1;
        const sh = b.maxY - b.minY + 1;
        const preCtx = pre.getContext('2d', { willReadFrequently: true });
        const wCtx = work.getContext('2d', { willReadFrequently: true });
        if (preCtx && wCtx && sw > 0 && sh > 0) {
          const beforeSnap = preCtx.getImageData(b.minX, b.minY, sw, sh);
          const afterSnap = wCtx.getImageData(b.minX, b.minY, sw, sh);
          pushHistory({
            roi: { x: b.minX, y: b.minY, w: sw, h: sh },
            before: beforeSnap,
            after: afterSnap,
            retryable: false,
          });
          lastAppliedRef.current = null;
          setHistoryLen(historyRef.current.length);
          setRedoLen(0);
          setCanRetry(false);
          setEditRev((r) => r + 1);
        }
      }
      pre.width = 0;
      pre.height = 0;
      restoreBeforeRef.current = null;
      restoreBoundsRef.current = null;
      restorePatternRef.current = null;
      lastPtRef.current = null;
      paintDisplay();
      return;
    }

    if (effectiveTool === 'rect' && rectStartRef.current && rectCurrentRef.current && maskCanvasRef.current) {
      const s = rectStartRef.current;
      const c = rectCurrentRef.current;
      const mc = maskCanvasRef.current;
      const rx = Math.min(s.x, c.x) * mc.width;
      const ry = Math.min(s.y, c.y) * mc.height;
      const rw = Math.abs(c.x - s.x) * mc.width;
      const rh = Math.abs(c.y - s.y) * mc.height;
      rectStartRef.current = null;
      rectCurrentRef.current = null;

      if (rw >= 4 && rh >= 4) {
        const mCtx = mc.getContext('2d');
        if (mCtx) {
          mCtx.fillStyle = '#F43F5E';
          mCtx.fillRect(rx, ry, rw, rh);
        }
        setHasPendingMask(true);
        paintDisplay();
        if (autoApply) {
          void applyMaskRemoval();
        }
      } else {
        paintDisplay();
      }
      return;
    }

    lastPtRef.current = null;
    if (autoApply) {
      void applyMaskRemoval();
    }
  };

  const handleExport = async (format: 'png' | 'jpg') => {
    const work = workingCanvasRef.current;
    if (!work || !file || processing) return;
    try {
      let blob: Blob;
      if (format === 'png') {
        blob = await canvasToBlob(work, 'image/png');
      } else {
        // Composite onto white matte before JPG export so transparent PNGs never turn black
        const matte = document.createElement('canvas');
        matte.width = work.width;
        matte.height = work.height;
        try {
          const mCtx = matte.getContext('2d');
          if (!mCtx) throw new Error('Canvas 2D context unavailable');
          mCtx.fillStyle = '#FFFFFF';
          mCtx.fillRect(0, 0, matte.width, matte.height);
          mCtx.drawImage(work, 0, 0);
          blob = await canvasToBlob(matte, 'image/jpeg', 0.94);
        } finally {
          matte.width = 0;
          matte.height = 0;
        }
      }
      downloadBlob(blob, `${getBaseName(file.name)}-clean.${format}`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const handleCopy = async () => {
    const work = workingCanvasRef.current;
    if (!work || processing) return;
    try {
      const blob = await canvasToBlob(work, 'image/png');
      const ok = await copyImageBlobToClipboard(blob);
      if (ok) {
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const renderMediaModeTabs = () => (
    <div className="mb-4 flex flex-wrap items-center justify-between gap-2">
      <div className="inline-flex rounded-xl border border-slate-200/80 bg-slate-100/80 p-1 dark:border-slate-800 dark:bg-slate-900/70">
        <button
          type="button"
          onClick={() => setMediaMode('image')}
          className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
            mediaMode === 'image'
              ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-white'
              : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
          }`}
        >
          <ImageIcon className="h-3.5 w-3.5 text-rose-500" />
          {locale === 'zh' ? '图片去水印' : 'Image Watermark'}
        </button>
        <button
          type="button"
          onClick={() => setMediaMode('video')}
          className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition ${
            mediaMode === 'video'
              ? 'bg-white text-slate-900 shadow-sm dark:bg-slate-800 dark:text-white'
              : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-slate-200'
          }`}
        >
          <Film className="h-3.5 w-3.5 text-blue-500" />
          {locale === 'zh' ? '视频去水印' : 'Video Watermark'}
          <span className="rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-bold text-rose-600 dark:text-rose-400">
            NEW
          </span>
        </button>
      </div>
    </div>
  );

  if (mediaMode === 'video') {
    return (
      <div>
        {renderMediaModeTabs()}
        <VideoWatermarkPanel
          initialVideoFile={pendingVideoFile}
          onConsumeInitialVideo={() => setPendingVideoFile(null)}
          onHandoffToTool={onHandoffToTool}
          onSwitchToImage={(imgFile) => {
            setMediaMode('image');
            if (imgFile) void loadFiles([imgFile]);
          }}
        />
      </div>
    );
  }

  if (!file) {
    return (
      <div className="mx-auto max-w-3xl space-y-4">
        {renderMediaModeTabs()}
        <FileDropArea
          accept="image/png,image/jpeg,image/webp,image/bmp,image/avif,video/mp4,video/webm,video/quicktime,.mp4,.mov,.webm,.mkv,.m4v"
          multiple={false}
          onFiles={loadFiles}
          title={
            locale === 'zh'
              ? '拖入需要去水印的图片（或直接拖入视频自动切换）'
              : 'Drop an image (or a video to auto-switch to Video mode)'
          }
          subtitle={
            locale === 'zh'
              ? '图片支持豆包/小红书/抖音半透明字迹与杂物 PatchMatch 无痕修补；视频支持多帧无损反推、自动寻跳与漂移轨迹追踪 · 100% 本地零上传'
              : 'Image: PatchMatch + Poisson seamless blending & tiled sweep; Video: multi-frame inverse matte, auto-jump & drift tracking · 100% local'
          }
        />
        {error && (
          <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-xs text-rose-700 dark:text-rose-300">
            {error}
          </div>
        )}
      </div>
    );
  }

  const modeCards: Array<{ id: WatermarkRemoveMode; zh: string; en: string; descZh: string; descEn: string }> = [
    {
      id: 'auto',
      zh: '智能去水印（推荐）',
      en: 'Smart Auto (Recommended)',
      descZh: '自动扣豆包/小红书/抖音等字迹保底图，贴纸自动补纹理+泊松融合',
      descEn: 'Auto-detects text watermarks to preserve background, else PatchMatch + Poisson',
    },
    {
      id: 'translucent',
      zh: '半透明文字专精',
      en: 'Translucent Text Only',
      descZh: '支持白字/黑字/彩色半透明字迹扣字，保留底层褶皱与纹理',
      descEn: 'Light, dark & colored translucent text removal keeping edges crisp',
    },
    {
      id: 'smart',
      zh: '物体 / 贴纸纹理消除',
      en: 'Object / Logo PatchMatch',
      descZh: 'Criminisi 斜线优先 + 泊松无色差融合，抹除实色角标与路人杂物',
      descEn: 'Criminisi structure-priority PatchMatch + Poisson illumination blend',
    },
    {
      id: 'smooth',
      zh: '快速平滑修补',
      en: 'Smooth Gradient Fill',
      descZh: '纯色 / 渐变 / 截图 / 文档白底极速无痕过渡',
      descEn: 'Solid, gradient & flat backgrounds',
    },
  ];

  const canvasCursorClass =
    effectiveTool === 'pan'
      ? 'cursor-grab active:cursor-grabbing'
      : effectiveTool === 'brush' || effectiveTool === 'restore'
        ? 'cursor-none'
        : 'cursor-crosshair';

  return (
    <div>
      {renderMediaModeTabs()}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
      {/* Left Interactive Canvas Workbench */}
      <div className="space-y-3.5 lg:col-span-8">
        <div className="zd-panel p-3.5 sm:p-4">
          {/* Top Compact Toolbar */}
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setSplitCompare(false);
                  setDrawTool('brush');
                }}
                className={`inline-flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-xs font-semibold transition-colors ${
                  !splitCompare && effectiveTool === 'brush'
                    ? 'bg-rose-600 text-white shadow-sm'
                    : 'border border-slate-900/10 bg-well-light text-slate-700 hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200'
                }`}
              >
                <Paintbrush className="h-3.5 w-3.5" />
                <span>{locale === 'zh' ? '涂抹消除笔' : 'Brush'}</span>
              </button>

              <button
                type="button"
                onClick={() => {
                  setSplitCompare(false);
                  setDrawTool('rect');
                }}
                className={`inline-flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-xs font-semibold transition-colors ${
                  !splitCompare && effectiveTool === 'rect'
                    ? 'bg-rose-600 text-white shadow-sm'
                    : 'border border-slate-900/10 bg-well-light text-slate-700 hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200'
                }`}
              >
                <Square className="h-3.5 w-3.5" />
                <span>{locale === 'zh' ? '框选消除' : 'Box'}</span>
              </button>

              <button
                type="button"
                disabled={historyLen === 0}
                onClick={() => {
                  setSplitCompare(false);
                  setDrawTool('restore');
                }}
                title={locale === 'zh' ? '涂抹局部擦回原图，修补过头时精准挽回' : 'Brush to restore original pixels locally'}
                className={`inline-flex items-center gap-1.5 rounded-xl px-2.5 py-1.5 text-xs font-semibold transition-colors disabled:opacity-35 ${
                  !splitCompare && effectiveTool === 'restore'
                    ? 'bg-teal-600 text-white shadow-sm'
                    : 'border border-slate-900/10 bg-well-light text-slate-700 hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200'
                }`}
              >
                <History className="h-3.5 w-3.5" />
                <span>{locale === 'zh' ? '还原笔' : 'Restore'}</span>
              </button>

              {!splitCompare && zoom > 1 && (
                <button
                  type="button"
                  onClick={() => setDrawTool((prev) => (prev === 'pan' ? 'brush' : 'pan'))}
                  title={locale === 'zh' ? '拖动画布（电脑端也可按住空格键拖拽）' : 'Pan zoomed canvas (or hold Space)'}
                  className={`inline-flex items-center gap-1 rounded-xl px-2.5 py-1.5 text-xs font-semibold transition-colors ${
                    effectiveTool === 'pan'
                      ? 'bg-blue-600 text-white shadow-sm'
                      : 'border border-slate-900/10 bg-well-light text-slate-700 hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200'
                  }`}
                >
                  <Hand className="h-3.5 w-3.5" />
                  <span>{locale === 'zh' ? '拖动' : 'Pan'}</span>
                </button>
              )}

              {!splitCompare && (
                <div className="inline-flex items-center rounded-xl border border-slate-900/10 bg-well-light p-0.5 dark:border-white/10 dark:bg-[#1A1D24]">
                  {([1, 2, 3] as const).map((z) => (
                    <button
                      key={z}
                      type="button"
                      onClick={() => setZoom(z)}
                      className={`inline-flex items-center gap-0.5 rounded-lg px-2 py-1 font-mono text-[11px] font-semibold transition-colors ${
                        zoom === z
                          ? 'bg-white text-slate-950 shadow-sm dark:bg-[#2A2E39] dark:text-white'
                          : 'text-slate-500 hover:text-slate-800 dark:text-slate-400'
                      }`}
                    >
                      {z === 1 ? <ZoomIn className="h-3 w-3 opacity-70" /> : null}
                      <span>{z}×</span>
                    </button>
                  ))}
                </div>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {canRetry && (
                <button
                  type="button"
                  disabled={processing}
                  onClick={() => void handleRetryTexture()}
                  title={locale === 'zh' ? '切换采样纹理种子重新生成本次修补' : 'Re-run last repair with fresh texture samples'}
                  className="inline-flex items-center gap-1 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2 py-1.5 text-xs font-semibold text-amber-700 hover:bg-amber-500/20 disabled:opacity-35 dark:text-amber-300"
                >
                  <Shuffle className="h-3.5 w-3.5" />
                  <span>{locale === 'zh' ? '换纹理重试' : 'Retry'}</span>
                </button>
              )}

              <button
                type="button"
                disabled={historyLen === 0 || processing}
                onClick={handleUndo}
                title="Ctrl+Z"
                className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-well-light px-2 py-1.5 text-xs font-medium text-slate-700 disabled:opacity-35 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
              >
                <Undo2 className="h-3.5 w-3.5" />
                <span className="hidden sm:inline">{locale === 'zh' ? '撤销' : 'Undo'}</span>
              </button>

              <button
                type="button"
                disabled={redoLen === 0 || processing}
                onClick={handleRedo}
                title="Ctrl+Shift+Z"
                className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-well-light px-2 py-1.5 text-xs font-medium text-slate-700 disabled:opacity-35 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
              >
                <Redo2 className="h-3.5 w-3.5" />
              </button>

              <button
                type="button"
                disabled={historyLen === 0}
                onPointerDown={() => setHoldingCompare(true)}
                onPointerUp={() => setHoldingCompare(false)}
                onPointerLeave={() => setHoldingCompare(false)}
                onPointerCancel={() => setHoldingCompare(false)}
                className={`inline-flex select-none items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors disabled:opacity-35 ${
                  holdingCompare
                    ? 'border-blue-500 bg-blue-600 text-white'
                    : 'border-slate-900/10 bg-well-light text-slate-700 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200'
                }`}
              >
                <Eye className="h-3.5 w-3.5" />
                <span>{locale === 'zh' ? '按住看原图' : 'Hold Original'}</span>
              </button>

              <button
                type="button"
                disabled={historyLen === 0}
                onClick={toggleSplitCompare}
                className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors disabled:opacity-35 ${
                  splitCompare
                    ? 'border-emerald-600 bg-emerald-600 text-white'
                    : 'border-slate-900/10 bg-well-light text-slate-700 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200'
                }`}
              >
                <Columns2 className="h-3.5 w-3.5" />
                <span>{locale === 'zh' ? '分屏对比' : 'Split'}</span>
              </button>
            </div>
          </div>

          {/* Canvas / Split Comparison Stage */}
          {splitCompare && splitUrls ? (
            <BeforeAfterSlider
              beforeSrc={splitUrls.before}
              afterSrc={splitUrls.after}
              beforeLabel={locale === 'zh' ? '原图（带水印）' : 'Original'}
              afterLabel={locale === 'zh' ? '去水印后' : 'Cleaned'}
            />
          ) : (
            <div
              ref={stageWrapRef}
              className={`checkerboard relative flex min-h-[220px] sm:min-h-[340px] max-h-[68vh] items-center justify-center rounded-xl border border-slate-900/[0.08] p-2 dark:border-white/[0.08] ${
                zoom > 1 ? 'items-start justify-start overflow-auto' : 'overflow-hidden'
              }`}
            >
              <div
                className="relative inline-block"
                style={zoom > 1 ? { width: `${zoom * 100}%`, maxWidth: 'none' } : { maxWidth: '100%' }}
              >
                <canvas
                  ref={displayCanvasRef}
                  onPointerDown={handleCanvasPointerDown}
                  onPointerMove={handleCanvasPointerMove}
                  onPointerUp={handleCanvasPointerUp}
                  onPointerCancel={handleCanvasPointerUp}
                  onPointerLeave={() => {
                    if (brushCursorRef.current) brushCursorRef.current.style.opacity = '0';
                  }}
                  className={`block touch-none rounded shadow-md ${canvasCursorClass} ${
                    zoom > 1 ? 'w-full' : 'max-h-[64vh] max-w-full object-contain'
                  }`}
                />
                {/* Desktop Live Circular Brush / Restore Cursor */}
                <div
                  ref={brushCursorRef}
                  style={{ opacity: 0 }}
                  className={`pointer-events-none absolute left-0 top-0 rounded-full border-2 shadow-[0_0_0_1px_rgba(255,255,255,0.85)] will-change-transform ${
                    effectiveTool === 'restore'
                      ? 'border-teal-500 bg-teal-500/20'
                      : 'border-rose-500 bg-rose-500/20'
                  }`}
                />
              </div>

              {processing && (
                <div className="absolute inset-0 flex items-center justify-center bg-slate-950/25">
                  <div className="inline-flex items-center gap-2.5 rounded-full bg-slate-900/92 px-4 py-2 text-xs font-semibold text-white shadow-lg">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-rose-400" />
                    <span>{processingLabel || (locale === 'zh' ? '正在本地智能修补...' : 'Inpainting...')}</span>
                    <button
                      type="button"
                      onClick={() => cancelActiveWatermarkJobs()}
                      className="ml-1 inline-flex items-center gap-0.5 rounded-full bg-white/15 px-2 py-0.5 text-[11px] hover:bg-white/25"
                    >
                      <X className="h-3 w-3" />
                      <span>{locale === 'zh' ? '取消' : 'Cancel'}</span>
                    </button>
                  </div>
                </div>
              )}

              {holdingCompare && (
                <div className="pointer-events-none absolute left-3 top-3 rounded-lg bg-blue-600 px-2.5 py-1 text-[11px] font-semibold text-white shadow">
                  {locale === 'zh' ? '正在查看原图' : 'Showing Original'}
                </div>
              )}

              {!processing && !holdingCompare && effectiveTool === 'restore' && (
                <div className="pointer-events-none absolute left-3 top-3 rounded-lg bg-teal-600/95 px-2.5 py-1 text-[11px] font-semibold text-white shadow">
                  {locale === 'zh' ? '局部还原笔：涂抹区域将擦回原图' : 'Restore Brush: paints original pixels back'}
                </div>
              )}

              {!processing && !holdingCompare && zoom > 1 && effectiveTool === 'pan' && (
                <div className="pointer-events-none absolute left-3 top-3 rounded-lg bg-blue-600/95 px-2.5 py-1 text-[11px] font-semibold text-white shadow">
                  {locale === 'zh' ? '抓手模式：按住拖动画布定位细节' : 'Pan Mode: drag to move canvas'}
                </div>
              )}
            </div>
          )}

          {statusNotice && (
            <div className="mt-2.5 rounded-xl border border-blue-500/20 bg-blue-500/[0.07] px-3 py-2 text-[11px] text-blue-700 dark:text-blue-300">
              {statusNotice}
            </div>
          )}

          {error && (
            <div className="mt-2.5 rounded-xl border border-rose-500/30 bg-rose-500/10 px-3 py-2 text-[11px] text-rose-700 dark:text-rose-300">
              {error}
            </div>
          )}

          {/* Status & Helper Footer */}
          <div className="mt-2.5 flex flex-wrap items-center justify-between gap-2 text-[11px] text-slate-500 dark:text-slate-400">
            <div className="flex flex-wrap items-center gap-2">
              <span className="max-w-[200px] truncate font-medium text-slate-700 dark:text-slate-300">
                {file.name}
              </span>
              {dims && (
                <span className="font-mono tabular-nums">
                  {dims.w} × {dims.h}
                </span>
              )}
              {lastStats && (
                <span className="inline-flex items-center gap-1 rounded-md bg-emerald-500/10 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                  <Sparkles className="h-3 w-3" />
                  {locale === 'zh'
                    ? `上次修补耗时 ${lastStats.elapsedMs}ms · ${
                        lastStats.effectiveMode === 'translucent'
                          ? '扣字保底图'
                          : lastStats.effectiveMode === 'smooth'
                            ? '平滑过渡'
                            : '纹理+泊松融合'
                      }`
                    : `Repaired in ${lastStats.elapsedMs}ms · ${lastStats.effectiveMode}`}
                </span>
              )}
            </div>
            <button
              type="button"
              onClick={() => {
                disposeBuffers();
                setFile(null);
                setDims(null);
              }}
              className="inline-flex items-center gap-1 rounded-lg px-2 py-1 text-[11px] font-medium text-slate-500 hover:bg-slate-200/70 hover:text-slate-800 dark:hover:bg-white/10 dark:hover:text-slate-200"
            >
              <RefreshCw className="h-3 w-3" />
              <span>{locale === 'zh' ? '换一张图' : 'Change Image'}</span>
            </button>
          </div>
        </div>
      </div>

      {/* Right Control Inspector */}
      <div className="space-y-4 lg:col-span-4">
        <div className="zd-panel space-y-4 p-4 sm:p-5">
          {/* Algorithm Mode Selector */}
          <div>
            <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
              {locale === 'zh' ? '去水印修补引擎（100% 本地后台线程）' : 'Inpainting Engine (100% Local Worker)'}
            </p>
            <div className="space-y-1.5">
              {modeCards.map((m) => (
                <button
                  key={m.id}
                  type="button"
                  onClick={() => setRemoveMode(m.id)}
                  className={`flex w-full flex-col items-start rounded-xl border px-3 py-2 text-left transition-colors ${
                    removeMode === m.id
                      ? 'border-rose-500 bg-rose-500/[0.09] text-rose-700 dark:border-rose-400 dark:bg-rose-500/15 dark:text-rose-200'
                      : 'border-slate-900/[0.08] bg-well-light text-slate-700 hover:bg-slate-200/70 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                  }`}
                >
                  <span className="text-xs font-semibold">{locale === 'zh' ? m.zh : m.en}</span>
                  <span className="mt-0.5 text-[10px] opacity-75">
                    {locale === 'zh' ? m.descZh : m.descEn}
                  </span>
                </button>
              ))}
            </div>
          </div>

          {/* Translucent Watermark Sub-Options (Light / Dark / Colored) */}
          {removeMode === 'translucent' && (
            <div className="space-y-3 rounded-xl border border-slate-900/[0.07] bg-well-light/60 p-3 dark:border-white/[0.07] dark:bg-well-dark/60">
              <div>
                <p className="mb-1.5 text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                  {locale === 'zh' ? '半透明水印色调' : 'Watermark Tone'}
                </p>
                <div className="grid grid-cols-2 gap-1.5 sm:grid-cols-4">
                  {(
                    [
                      { id: 'auto', zh: '自动', en: 'Auto' },
                      { id: 'light', zh: '浅色白字', en: 'Light' },
                      { id: 'dark', zh: '深色灰黑', en: 'Dark' },
                      { id: 'color', zh: '彩色字标', en: 'Colored' },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setPolarity(opt.id)}
                      className={`rounded-lg border py-1.5 text-[11px] font-semibold transition-colors ${
                        polarity === opt.id
                          ? 'border-blue-600 bg-blue-600 text-white'
                          : 'border-slate-900/10 bg-white text-slate-600 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-300'
                      }`}
                    >
                      {locale === 'zh' ? opt.zh : opt.en}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <div className="mb-1 flex justify-between text-[11px]">
                  <span className="font-medium text-slate-600 dark:text-slate-300">
                    {locale === 'zh' ? '字迹识别灵敏度' : 'Stroke Sensitivity'}
                  </span>
                  <span className="font-mono text-slate-500">{sensitivity}%</span>
                </div>
                <input
                  type="range"
                  min={20}
                  max={100}
                  step={4}
                  value={sensitivity}
                  onChange={(e) => setSensitivity(Number(e.target.value))}
                  className="zd-range"
                />
              </div>
            </div>
          )}

          {/* One-Click Full-Image Tiled Semi-Transparent Watermark Sweep */}
          {(removeMode === 'auto' || removeMode === 'translucent') && (
            <button
              type="button"
              disabled={processing}
              onClick={() => void handleFullTiledSweep()}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-indigo-500/30 bg-indigo-500/[0.08] px-3 py-2 text-xs font-semibold text-indigo-700 transition-colors hover:bg-indigo-500/15 disabled:opacity-45 dark:border-indigo-400/30 dark:bg-indigo-500/15 dark:text-indigo-200"
            >
              <Grid2x2 className="h-3.5 w-3.5" />
              <span>{locale === 'zh' ? '一键清除满屏半透明水印' : 'Sweep Full-Image Tiled Watermarks'}</span>
            </button>
          )}

          {/* Brush / Restore Size Control */}
          {(effectiveTool === 'brush' || effectiveTool === 'restore') && (
            <div>
              <div className="mb-1 flex items-center justify-between text-xs">
                <span className="font-medium text-slate-600 dark:text-slate-300">
                  {effectiveTool === 'restore'
                    ? locale === 'zh'
                      ? '还原笔大小'
                      : 'Restore Size'
                    : locale === 'zh'
                      ? '消除笔大小'
                      : 'Brush Size'}
                </span>
                <span className="inline-flex items-center gap-1.5 font-mono text-slate-500">
                  <span
                    className={`inline-block rounded-full ${
                      effectiveTool === 'restore' ? 'bg-teal-500/80' : 'bg-rose-500/80'
                    }`}
                    style={{
                      width: `${Math.max(8, Math.min(20, brushSize * 0.25))}px`,
                      height: `${Math.max(8, Math.min(20, brushSize * 0.25))}px`,
                    }}
                  />
                  {brushSize}px
                </span>
              </div>
              <input
                type="range"
                min={10}
                max={100}
                step={2}
                value={brushSize}
                onChange={(e) => setBrushSize(Number(e.target.value))}
                className="zd-range"
              />
            </div>
          )}

          {/* Auto-apply vs Batch Mark toggle */}
          <div className="space-y-2 border-t border-slate-900/[0.07] pt-3.5 dark:border-white/[0.07]">
            <label className="flex cursor-pointer items-center justify-between rounded-xl border border-slate-900/[0.07] bg-well-light/70 px-3 py-2 text-xs font-medium text-slate-700 dark:border-white/[0.07] dark:bg-well-dark/70 dark:text-slate-200">
              <span>{locale === 'zh' ? '涂抹/框选松手后自动消除' : 'Auto-erase on release'}</span>
              <input
                type="checkbox"
                checked={autoApply}
                onChange={(e) => setAutoApply(e.target.checked)}
                className="h-4 w-4 rounded text-rose-600"
              />
            </label>

            {(!autoApply || hasPendingMask) && (
              <div className="grid grid-cols-3 gap-2">
                <button
                  type="button"
                  disabled={!hasPendingMask || processing}
                  onClick={() => void applyMaskRemoval()}
                  className="col-span-2 inline-flex items-center justify-center gap-1.5 rounded-xl bg-rose-600 px-3 py-2.5 text-xs font-semibold text-white shadow-sm hover:bg-rose-700 disabled:opacity-45"
                >
                  {processing ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Wand2 className="h-3.5 w-3.5" />}
                  <span>{locale === 'zh' ? '一键消除选区' : 'Erase Selection'}</span>
                </button>
                <button
                  type="button"
                  disabled={!hasPendingMask || processing}
                  onClick={clearMaskBuffer}
                  className="inline-flex items-center justify-center gap-1 rounded-xl border border-slate-900/10 bg-well-light px-2.5 py-2.5 text-xs font-semibold text-slate-600 disabled:opacity-40 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-300"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                  <span>{locale === 'zh' ? '清除' : 'Clear'}</span>
                </button>
              </div>
            )}
          </div>

          {/* Export Actions */}
          <div className="space-y-2 border-t border-slate-900/[0.07] pt-3.5 dark:border-white/[0.07]">
            <button
              type="button"
              disabled={processing}
              onClick={() => void handleExport('png')}
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-sm font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:opacity-45"
            >
              <Download className="h-4 w-4" />
              <span>{locale === 'zh' ? '导出高清无损 PNG' : 'Export Lossless PNG'}</span>
            </button>

            <div className="grid grid-cols-3 gap-1.5">
              <button
                type="button"
                disabled={processing}
                onClick={() => void handleExport('jpg')}
                className="inline-flex items-center justify-center gap-1 rounded-xl border border-slate-900/10 bg-well-light px-2.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-200/70 disabled:opacity-40 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
              >
                <Download className="h-3.5 w-3.5 text-emerald-600" />
                <span>JPG</span>
              </button>

              <button
                type="button"
                disabled={processing}
                onClick={() => void handleCopy()}
                className="inline-flex items-center justify-center gap-1 rounded-xl border border-slate-900/10 bg-well-light px-2.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-200/70 disabled:opacity-40 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
              >
                {copied ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                <span>{copied ? (locale === 'zh' ? '已复制' : 'Copied') : locale === 'zh' ? '复制' : 'Copy'}</span>
              </button>

              <button
                type="button"
                disabled={historyLen === 0 || processing}
                onClick={handleResetOriginal}
                className="inline-flex items-center justify-center gap-1 rounded-xl border border-slate-900/10 bg-well-light px-2.5 py-2 text-xs font-semibold text-slate-700 hover:bg-slate-200/70 disabled:opacity-40 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
              >
                <RotateCcw className="h-3.5 w-3.5" />
                <span>{locale === 'zh' ? '重置' : 'Reset'}</span>
              </button>
            </div>

            {/* Save Locally button (writes to configured folder on Desktop, Documents/Vault on Mobile) */}
            <MobileSaveToVaultButton
              sourceToolId="watermark-remover"
              disabled={processing}
              resetKey={`wm-${editRev}`}
              labelZh="保存去水印图片到本地"
              labelEn="Save Cleaned Image Locally"
              className="w-full"
              getFiles={async () => {
                const work = workingCanvasRef.current;
                if (!work || !file) return [];
                const blob = await canvasToBlob(work, 'image/png');
                return [{ blob, filename: `${getBaseName(file.name)}-clean.png` }];
              }}
            />

            <div className="pt-1">
              <NextToolHandoff
                targetToolIds={['image-compressor', 'image-studio', 'id-photo', 'privacy-blur']}
                disabled={processing}
                getFiles={async () => {
                  const work = workingCanvasRef.current;
                  if (!work || !file) return [];
                  const blob = await canvasToBlob(work, 'image/png');
                  return [new File([blob], `${getBaseName(file.name)}-clean.png`, { type: 'image/png' })];
                }}
                onHandoffToTool={onHandoffToTool}
              />
            </div>

            <div className="flex items-start gap-2 rounded-xl bg-slate-500/[0.06] px-3 py-2 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
              <Eraser className="mt-0.5 h-3.5 w-3.5 shrink-0 text-rose-500" />
              <span>
                {locale === 'zh'
                  ? '小技巧：放大 2×/3× 后电脑可按住空格键拖动画布；修补过头可用「还原笔」精准擦回原图；不满意纹理点「换纹理重试」即可重新采样。'
                  : 'Tip: Hold Space to pan when zoomed 2×/3×; use Restore Brush to paint original detail back; click Retry for fresh texture samples.'}
              </span>
            </div>
          </div>
        </div>
      </div>
      </div>
    </div>
  );
}
