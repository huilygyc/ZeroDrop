import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  Check,
  Copy,
  Download,
  Hand,
  Loader2,
  Paintbrush,
  Redo2,
  RefreshCw,
  Square,
  Trash2,
  Undo2,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import {
  copyImageBlobToClipboard,
  downloadBlob,
  getBaseName,
  replaceTemplate,
} from '../../lib/format';
import { FileDropArea } from '../../components/FileDropArea';
import { NextToolHandoff } from '../../components/NextToolHandoff';
import { MobileSaveToVaultButton } from '../../components/MobileSaveToVaultButton';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';

type DrawMode = 'rect' | 'brush' | 'pan';
type RedactEffect = 'mosaic' | 'blur' | 'solid';

interface Point {
  /** Normalized X coordinate in [0, 1] relative to image width */
  x: number;
  /** Normalized Y coordinate in [0, 1] relative to image height */
  y: number;
}

type RedactAction =
  | {
      kind: 'rect';
      effect: RedactEffect;
      strength: number;
      /** Normalized rect origin & signed delta in [0, 1] */
      x: number;
      y: number;
      w: number;
      h: number;
    }
  | {
      kind: 'brush';
      effect: RedactEffect;
      strength: number;
      /** Normalized radius relative to min(width, height) */
      radiusNorm: number;
      points: Point[];
    };

interface HistoryState {
  past: RedactAction[];
  future: RedactAction[];
}

interface LoadedImageState {
  file: File;
  previewCanvas: HTMLCanvasElement;
  originalWidth: number;
  originalHeight: number;
  previewWidth: number;
  previewHeight: number;
}

const SOLID_COLOR = '#0F1115';
const MAX_FILTER_CACHE = 4;

function isMobileViewport(): boolean {
  if (typeof navigator === 'undefined') return false;
  return /Android|iPhone|iPad|iPod|Mobile/i.test(navigator.userAgent);
}

function getSafe2dContext(canvas: HTMLCanvasElement): CanvasRenderingContext2D | null {
  try {
    return (
      canvas.getContext('2d', { willReadFrequently: true }) || canvas.getContext('2d')
    );
  } catch {
    return canvas.getContext('2d');
  }
}

function releaseCanvas(canvas: HTMLCanvasElement | null | undefined): void {
  if (!canvas) return;
  try {
    canvas.width = 0;
    canvas.height = 0;
  } catch {
    // ignore cleanup errors
  }
}

function computeBoundedSize(
  srcW: number,
  srcH: number,
  maxSide: number,
  maxPixels: number
): { width: number; height: number } {
  const safeW = Math.max(1, Math.round(srcW));
  const safeH = Math.max(1, Math.round(srcH));
  const bySide = Math.min(1, maxSide / Math.max(safeW, safeH));
  const byPixels = Math.min(1, Math.sqrt(maxPixels / (safeW * safeH)));
  const scale = Math.min(bySide, byPixels);
  return {
    width: Math.max(1, Math.round(safeW * scale)),
    height: Math.max(1, Math.round(safeH * scale)),
  };
}

/**
 * Decodes an uploaded image File onto a software-backed bounded canvas.
 * Uses createImageBitmap (EXIF-orientation aware) with an HTMLImageElement fallback
 * for older Android WebViews.
 */
async function decodeFileToBoundedCanvas(
  file: File,
  maxSide: number,
  maxPixels: number
): Promise<{ canvas: HTMLCanvasElement; originalWidth: number; originalHeight: number }> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      try {
        const origW = bitmap.width;
        const origH = bitmap.height;
        if (origW <= 0 || origH <= 0) {
          throw new Error('Invalid image dimensions');
        }
        const { width, height } = computeBoundedSize(origW, origH, maxSide, maxPixels);
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = getSafe2dContext(canvas);
        if (!ctx) {
          releaseCanvas(canvas);
          throw new Error('Canvas 2D context unavailable');
        }
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(bitmap, 0, 0, width, height);
        return { canvas, originalWidth: origW, originalHeight: origH };
      } finally {
        bitmap.close();
      }
    } catch {
      // Fall back to HTMLImageElement below
    }
  }

  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(file);
    const img = new Image();
    img.onload = () => {
      try {
        const origW = img.naturalWidth || img.width;
        const origH = img.naturalHeight || img.height;
        if (origW <= 0 || origH <= 0) {
          reject(new Error('Image has zero dimensions'));
          return;
        }
        const { width, height } = computeBoundedSize(origW, origH, maxSide, maxPixels);
        const canvas = document.createElement('canvas');
        canvas.width = width;
        canvas.height = height;
        const ctx = getSafe2dContext(canvas);
        if (!ctx) {
          releaseCanvas(canvas);
          reject(new Error('Canvas 2D context unavailable'));
          return;
        }
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, width, height);
        resolve({ canvas, originalWidth: origW, originalHeight: origH });
      } catch (err) {
        reject(err instanceof Error ? err : new Error(String(err)));
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Failed to decode image file'));
    };
    img.src = url;
  });
}

/**
 * Pure-JS 3-pass separable clamped box blur (converges closely to true Gaussian blur).
 * Completely avoids GPU `ctx.filter = blur(...)`, which causes black canvases and GPU
 * process hangs/crashes on Electron / Chromium Skia and older Android WebViews.
 */
function applySeparableBoxBlur(
  data: Uint8ClampedArray,
  width: number,
  height: number,
  radius: number,
  passes = 3
): void {
  const r = Math.max(1, Math.floor(radius));
  const pixelCount = width * height;
  if (pixelCount <= 1) return;

  // Detect whether image has transparency so opaque images skip premultiplication
  let hasAlpha = false;
  for (let i = 3; i < data.length; i += 4) {
    if (data[i] < 255) {
      hasAlpha = true;
      break;
    }
  }

  const len4 = pixelCount * 4;
  const bufA = new Float32Array(len4);
  const bufB = new Float32Array(len4);

  if (hasAlpha) {
    for (let i = 0; i < len4; i += 4) {
      const a = data[i + 3];
      const f = a / 255;
      bufA[i] = data[i] * f;
      bufA[i + 1] = data[i + 1] * f;
      bufA[i + 2] = data[i + 2] * f;
      bufA[i + 3] = a;
    }
  } else {
    for (let i = 0; i < len4; i++) {
      bufA[i] = data[i];
    }
  }

  const invWin = 1 / (2 * r + 1);
  const wMax = width - 1;
  const hMax = height - 1;

  for (let pass = 0; pass < passes; pass++) {
    // Horizontal pass: bufA -> bufB
    for (let y = 0; y < height; y++) {
      const rowStart = y * width;
      const firstIdx = rowStart * 4;
      let sr = bufA[firstIdx] * (r + 1);
      let sg = bufA[firstIdx + 1] * (r + 1);
      let sb = bufA[firstIdx + 2] * (r + 1);
      let sa = bufA[firstIdx + 3] * (r + 1);

      for (let k = 1; k <= r; k++) {
        const idx = (rowStart + (k < wMax ? k : wMax)) * 4;
        sr += bufA[idx];
        sg += bufA[idx + 1];
        sb += bufA[idx + 2];
        sa += bufA[idx + 3];
      }

      for (let x = 0; x < width; x++) {
        const dstIdx = (rowStart + x) * 4;
        bufB[dstIdx] = sr * invWin;
        bufB[dstIdx + 1] = sg * invWin;
        bufB[dstIdx + 2] = sb * invWin;
        bufB[dstIdx + 3] = sa * invWin;

        const addX = x + r + 1;
        const subX = x - r;
        const addIdx = (rowStart + (addX < wMax ? addX : wMax)) * 4;
        const subIdx = (rowStart + (subX > 0 ? subX : 0)) * 4;
        sr += bufA[addIdx] - bufA[subIdx];
        sg += bufA[addIdx + 1] - bufA[subIdx + 1];
        sb += bufA[addIdx + 2] - bufA[subIdx + 2];
        sa += bufA[addIdx + 3] - bufA[subIdx + 3];
      }
    }

    // Vertical pass: bufB -> bufA
    for (let x = 0; x < width; x++) {
      const topIdx = x * 4;
      let sr = bufB[topIdx] * (r + 1);
      let sg = bufB[topIdx + 1] * (r + 1);
      let sb = bufB[topIdx + 2] * (r + 1);
      let sa = bufB[topIdx + 3] * (r + 1);

      for (let k = 1; k <= r; k++) {
        const idx = ((k < hMax ? k : hMax) * width + x) * 4;
        sr += bufB[idx];
        sg += bufB[idx + 1];
        sb += bufB[idx + 2];
        sa += bufB[idx + 3];
      }

      for (let y = 0; y < height; y++) {
        const dstIdx = (y * width + x) * 4;
        bufA[dstIdx] = sr * invWin;
        bufA[dstIdx + 1] = sg * invWin;
        bufA[dstIdx + 2] = sb * invWin;
        bufA[dstIdx + 3] = sa * invWin;

        const addY = y + r + 1;
        const subY = y - r;
        const addIdx = ((addY < hMax ? addY : hMax) * width + x) * 4;
        const subIdx = ((subY > 0 ? subY : 0) * width + x) * 4;
        sr += bufB[addIdx] - bufB[subIdx];
        sg += bufB[addIdx + 1] - bufB[subIdx + 1];
        sb += bufB[addIdx + 2] - bufB[subIdx + 2];
        sa += bufB[addIdx + 3] - bufB[subIdx + 3];
      }
    }
  }

  if (hasAlpha) {
    for (let i = 0; i < len4; i += 4) {
      const a = Math.max(0, Math.min(255, Math.round(bufA[i + 3])));
      data[i + 3] = a;
      if (a > 0) {
        const inv = 255 / a;
        data[i] = Math.min(255, Math.round(bufA[i] * inv));
        data[i + 1] = Math.min(255, Math.round(bufA[i + 1] * inv));
        data[i + 2] = Math.min(255, Math.round(bufA[i + 2] * inv));
      } else {
        data[i] = 0;
        data[i + 1] = 0;
        data[i + 2] = 0;
      }
    }
  } else {
    for (let i = 0; i < len4; i++) {
      data[i] = Math.max(0, Math.min(255, Math.round(bufA[i])));
    }
  }
}

function buildFilteredCanvas(
  sourceCanvas: HTMLCanvasElement,
  effect: Exclude<RedactEffect, 'solid'>,
  strength: number
): HTMLCanvasElement {
  const w = sourceCanvas.width;
  const h = sourceCanvas.height;
  const out = document.createElement('canvas');
  out.width = w;
  out.height = h;
  const ctx = getSafe2dContext(out);
  if (!ctx || w <= 0 || h <= 0) return out;

  if (effect === 'mosaic') {
    const scaleNorm = Math.max(0.5, Math.min(w, h) / 700);
    const blockSize = Math.max(4, Math.round(strength * scaleNorm));
    const smallW = Math.max(1, Math.ceil(w / blockSize));
    const smallH = Math.max(1, Math.ceil(h / blockSize));

    const temp = document.createElement('canvas');
    try {
      temp.width = smallW;
      temp.height = smallH;
      const tCtx = getSafe2dContext(temp);
      if (tCtx) {
        tCtx.imageSmoothingEnabled = true;
        tCtx.drawImage(sourceCanvas, 0, 0, smallW, smallH);
        ctx.imageSmoothingEnabled = false;
        ctx.drawImage(temp, 0, 0, smallW, smallH, 0, 0, w, h);
      } else {
        ctx.drawImage(sourceCanvas, 0, 0, w, h);
      }
    } finally {
      releaseCanvas(temp);
    }
    return out;
  }

  // GPU-free smooth Gaussian blur via downscaled 3-pass separable box blur
  const blurWorkMax = 360;
  const downScale = Math.min(1, blurWorkMax / Math.max(w, h));
  const sw = Math.max(2, Math.round(w * downScale));
  const sh = Math.max(2, Math.round(h * downScale));

  const temp = document.createElement('canvas');
  try {
    temp.width = sw;
    temp.height = sh;
    const tCtx = getSafe2dContext(temp);
    if (tCtx) {
      tCtx.imageSmoothingEnabled = true;
      tCtx.imageSmoothingQuality = 'medium';
      tCtx.drawImage(sourceCanvas, 0, 0, sw, sh);

      const imgData = tCtx.getImageData(0, 0, sw, sh);
      const radius = Math.max(
        1,
        Math.min(48, Math.round((strength / 700) * Math.min(sw, sh) * 1.15))
      );
      applySeparableBoxBlur(imgData.data, sw, sh, radius, 3);
      tCtx.putImageData(imgData, 0, 0);

      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(temp, 0, 0, sw, sh, 0, 0, w, h);
    } else {
      ctx.drawImage(sourceCanvas, 0, 0, w, h);
    }
  } finally {
    releaseCanvas(temp);
  }
  return out;
}

function drawSingleAction(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  act: RedactAction,
  getFiltered: (effect: Exclude<RedactEffect, 'solid'>, strength: number) => HTMLCanvasElement,
  getMaskCanvas: (w: number, h: number) => HTMLCanvasElement,
  isDraft: boolean
): void {
  if (act.kind === 'rect') {
    const rawX = act.x * w;
    const rawY = act.y * h;
    const rawW = act.w * w;
    const rawH = act.h * h;
    const rx = rawW < 0 ? rawX + rawW : rawX;
    const ry = rawH < 0 ? rawY + rawH : rawY;
    const rw = Math.abs(rawW);
    const rh = Math.abs(rawH);
    if (rw < 2 || rh < 2) return;

    if (act.effect === 'solid') {
      ctx.save();
      ctx.fillStyle = SOLID_COLOR;
      ctx.fillRect(rx, ry, rw, rh);
      ctx.restore();
    } else {
      const filtered = getFiltered(act.effect, act.strength);
      ctx.save();
      ctx.beginPath();
      ctx.rect(rx, ry, rw, rh);
      ctx.clip();
      ctx.drawImage(filtered, 0, 0, w, h);
      ctx.restore();
    }

    if (isDraft) {
      ctx.save();
      ctx.strokeStyle = '#3B82F6';
      ctx.lineWidth = Math.max(2, Math.round(Math.max(w, h) / 450));
      ctx.setLineDash([8, 6]);
      ctx.strokeRect(rx, ry, rw, rh);
      ctx.restore();
    }
    return;
  }

  // Brush stroke
  if (act.points.length === 0) return;
  const radius = Math.max(2, act.radiusNorm * Math.min(w, h));

  // Solid brush needs zero offscreen mask compositing
  if (act.effect === 'solid') {
    ctx.save();
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.lineWidth = radius * 2;
    ctx.strokeStyle = SOLID_COLOR;
    ctx.fillStyle = SOLID_COLOR;
    if (act.points.length === 1) {
      ctx.beginPath();
      ctx.arc(act.points[0].x * w, act.points[0].y * h, radius, 0, Math.PI * 2);
      ctx.fill();
    } else {
      ctx.beginPath();
      ctx.moveTo(act.points[0].x * w, act.points[0].y * h);
      for (let i = 1; i < act.points.length; i++) {
        ctx.lineTo(act.points[i].x * w, act.points[i].y * h);
      }
      ctx.stroke();
    }
    ctx.restore();
    return;
  }

  // Reusable software mask canvas for mosaic/blur brush strokes (0 per-frame allocation)
  const maskCanvas = getMaskCanvas(w, h);
  const mCtx = getSafe2dContext(maskCanvas);
  if (!mCtx) return;

  const filtered = getFiltered(act.effect, act.strength);
  mCtx.save();
  mCtx.globalCompositeOperation = 'source-over';
  mCtx.clearRect(0, 0, w, h);
  mCtx.lineCap = 'round';
  mCtx.lineJoin = 'round';
  mCtx.lineWidth = radius * 2;
  mCtx.strokeStyle = '#000';
  mCtx.fillStyle = '#000';

  if (act.points.length === 1) {
    mCtx.beginPath();
    mCtx.arc(act.points[0].x * w, act.points[0].y * h, radius, 0, Math.PI * 2);
    mCtx.fill();
  } else {
    mCtx.beginPath();
    mCtx.moveTo(act.points[0].x * w, act.points[0].y * h);
    for (let i = 1; i < act.points.length; i++) {
      mCtx.lineTo(act.points[i].x * w, act.points[i].y * h);
    }
    mCtx.stroke();
  }

  mCtx.globalCompositeOperation = 'source-in';
  mCtx.drawImage(filtered, 0, 0, w, h);
  mCtx.restore();

  ctx.drawImage(maskCanvas, 0, 0);
}

export default function PrivacyBlurTool({
  initialFiles,
  onConsumeInitialFiles,
  onHandoffToTool,
}: ToolComponentProps) {
  const { t, locale } = useLanguage();
  const [loaded, setLoaded] = useState<LoadedImageState | null>(null);
  const [loadingImage, setLoadingImage] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);
  const [exporting, setExporting] = useState(false);

  const [mode, setMode] = useState<DrawMode>('rect');
  const [effect, setEffect] = useState<RedactEffect>('mosaic');
  const [strength, setStrength] = useState<number>(18);
  const [brushSize, setBrushSize] = useState<number>(36);

  const [history, setHistory] = useState<HistoryState>({ past: [], future: [] });
  const [copied, setCopied] = useState(false);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const committedCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const maskCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const filteredCacheRef = useRef<Map<string, HTMLCanvasElement>>(new Map());
  const previewCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const isDrawingRef = useRef(false);
  const startPtRef = useRef<Point | null>(null);
  const draftActionRef = useRef<RedactAction | null>(null);
  const rafIdRef = useRef<number | null>(null);
  const loadSeqRef = useRef(0);

  const clearOffscreenCaches = useCallback(() => {
    for (const cached of filteredCacheRef.current.values()) {
      releaseCanvas(cached);
    }
    filteredCacheRef.current.clear();
    releaseCanvas(committedCanvasRef.current);
    committedCanvasRef.current = null;
    releaseCanvas(maskCanvasRef.current);
    maskCanvasRef.current = null;
  }, []);

  useUnmountCleanup(() => {
    loadSeqRef.current += 1;
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    clearOffscreenCaches();
    releaseCanvas(previewCanvasRef.current);
    previewCanvasRef.current = null;
  });

  const getMaskCanvas = useCallback((w: number, h: number): HTMLCanvasElement => {
    let mc = maskCanvasRef.current;
    if (!mc) {
      mc = document.createElement('canvas');
      maskCanvasRef.current = mc;
    }
    if (mc.width !== w || mc.height !== h) {
      mc.width = w;
      mc.height = h;
    }
    return mc;
  }, []);

  const getFilteredSource = useCallback(
    (
      srcCanvas: HTMLCanvasElement,
      eff: Exclude<RedactEffect, 'solid'>,
      str: number
    ): HTMLCanvasElement => {
      const key = `${eff}-${str}`;
      const existing = filteredCacheRef.current.get(key);
      if (existing) {
        // Refresh LRU order
        filteredCacheRef.current.delete(key);
        filteredCacheRef.current.set(key, existing);
        return existing;
      }
      const built = buildFilteredCanvas(srcCanvas, eff, str);
      if (filteredCacheRef.current.size >= MAX_FILTER_CACHE) {
        const oldestKey = filteredCacheRef.current.keys().next().value;
        if (oldestKey) {
          const evicted = filteredCacheRef.current.get(oldestKey);
          releaseCanvas(evicted);
          filteredCacheRef.current.delete(oldestKey);
        }
      }
      filteredCacheRef.current.set(key, built);
      return built;
    },
    []
  );

  const paintDisplayCanvas = useCallback(() => {
    const canvas = canvasRef.current;
    const committed = committedCanvasRef.current;
    const src = previewCanvasRef.current;
    if (!canvas || !committed || !src) return;

    const w = src.width;
    const h = src.height;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }
    const ctx = getSafe2dContext(canvas);
    if (!ctx) return;

    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(committed, 0, 0);

    const draft = draftActionRef.current;
    if (draft) {
      drawSingleAction(
        ctx,
        w,
        h,
        draft,
        (eff, str) => getFilteredSource(src, eff, str),
        getMaskCanvas,
        true
      );
    }
  }, [getFilteredSource, getMaskCanvas]);

  const scheduleRepaint = useCallback(() => {
    if (rafIdRef.current !== null) return;
    rafIdRef.current = requestAnimationFrame(() => {
      rafIdRef.current = null;
      paintDisplayCanvas();
    });
  }, [paintDisplayCanvas]);

  const loadFiles = useCallback(
    (incoming: File[]) => {
      const f = incoming[0];
      if (!f) return;
      const seq = ++loadSeqRef.current;
      setLoadingImage(true);
      setLoadError(null);

      const mobile = isMobileViewport();
      const maxPreviewSide = mobile ? 2048 : 3072;
      const maxPreviewPixels = mobile ? 2_200_000 : 3_200_000;

      void decodeFileToBoundedCanvas(f, maxPreviewSide, maxPreviewPixels)
        .then(({ canvas, originalWidth, originalHeight }) => {
          if (seq !== loadSeqRef.current) {
            releaseCanvas(canvas);
            return;
          }
          clearOffscreenCaches();
          releaseCanvas(previewCanvasRef.current);
          previewCanvasRef.current = canvas;
          draftActionRef.current = null;
          isDrawingRef.current = false;
          startPtRef.current = null;

          setHistory({ past: [], future: [] });
          setLoaded({
            file: f,
            previewCanvas: canvas,
            originalWidth,
            originalHeight,
            previewWidth: canvas.width,
            previewHeight: canvas.height,
          });
        })
        .catch(() => {
          if (seq !== loadSeqRef.current) return;
          setLoadError(
            locale === 'zh'
              ? '无法读取该图片，请确认文件未损坏且为 PNG / JPG / WebP 等常见图片格式。'
              : 'Could not decode this image. Please try a valid PNG, JPG, or WebP image.'
          );
        })
        .finally(() => {
          if (seq === loadSeqRef.current) {
            setLoadingImage(false);
          }
        });
    },
    [clearOffscreenCaches, locale]
  );

  useInitialFiles(initialFiles, onConsumeInitialFiles, loadFiles);

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      for (const item of Array.from(e.clipboardData?.items || [])) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) {
            loadFiles([f]);
            break;
          }
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [loadFiles]);

  const undo = useCallback(() => {
    setHistory((prev) => {
      if (prev.past.length === 0) return prev;
      const last = prev.past[prev.past.length - 1];
      return {
        past: prev.past.slice(0, -1),
        future: [...prev.future, last],
      };
    });
  }, []);

  const redo = useCallback(() => {
    setHistory((prev) => {
      if (prev.future.length === 0) return prev;
      const nextAction = prev.future[prev.future.length - 1];
      return {
        past: [...prev.past, nextAction],
        future: prev.future.slice(0, -1),
      };
    });
  }, []);

  useEffect(() => {
    if (!loaded) return;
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
        if (e.shiftKey) redo();
        else undo();
      } else if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'y') {
        e.preventDefault();
        redo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [loaded, redo, undo]);

  // Rebuild committed offscreen layer ONLY when committed actions or loaded image change
  useEffect(() => {
    if (!loaded) return;
    const src = loaded.previewCanvas;
    const w = src.width;
    const h = src.height;
    if (w <= 0 || h <= 0) return;

    let committed = committedCanvasRef.current;
    if (!committed) {
      committed = document.createElement('canvas');
      committedCanvasRef.current = committed;
    }
    if (committed.width !== w || committed.height !== h) {
      committed.width = w;
      committed.height = h;
    }

    const cCtx = getSafe2dContext(committed);
    if (!cCtx) return;

    cCtx.clearRect(0, 0, w, h);
    cCtx.drawImage(src, 0, 0, w, h);

    for (const act of history.past) {
      drawSingleAction(
        cCtx,
        w,
        h,
        act,
        (eff, str) => getFilteredSource(src, eff, str),
        getMaskCanvas,
        false
      );
    }

    paintDisplayCanvas();
  }, [loaded, history.past, getFilteredSource, getMaskCanvas, paintDisplayCanvas]);

  const clientToNormalizedPoint = (e: React.PointerEvent<HTMLCanvasElement>): Point | null => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    const rect = canvas.getBoundingClientRect();
    if (rect.width <= 0 || rect.height <= 0) return null;
    return {
      x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)),
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!loaded || !canvasRef.current || mode === 'pan') return;
    const pt = clientToNormalizedPoint(e);
    if (!pt) return;

    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // Ignore synthetic/unsupported pointer capture errors
    }

    isDrawingRef.current = true;
    startPtRef.current = pt;

    if (mode === 'rect') {
      draftActionRef.current = {
        kind: 'rect',
        effect,
        strength,
        x: pt.x,
        y: pt.y,
        w: 0,
        h: 0,
      };
    } else {
      const canvas = canvasRef.current;
      const rect = canvas.getBoundingClientRect();
      const pixelRadius =
        brushSize * (canvas.width / Math.max(1, rect.width)) * 0.5;
      const radiusNorm = Math.max(
        0.004,
        pixelRadius / Math.max(1, Math.min(canvas.width, canvas.height))
      );
      draftActionRef.current = {
        kind: 'brush',
        effect,
        strength,
        radiusNorm,
        points: [pt],
      };
    }

    scheduleRepaint();
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isDrawingRef.current || !startPtRef.current || !draftActionRef.current) return;
    const pt = clientToNormalizedPoint(e);
    if (!pt) return;

    const current = draftActionRef.current;
    if (current.kind === 'rect') {
      current.w = pt.x - startPtRef.current.x;
      current.h = pt.y - startPtRef.current.y;
      scheduleRepaint();
    } else {
      const last = current.points[current.points.length - 1];
      const canvas = canvasRef.current;
      const dxPx = (pt.x - last.x) * (canvas?.width || 1000);
      const dyPx = (pt.y - last.y) * (canvas?.height || 1000);
      // Skip sub-2px micro jitter to keep point arrays compact on 120Hz+ screens
      if (dxPx * dxPx + dyPx * dyPx < 4) return;
      current.points.push(pt);
      scheduleRepaint();
    }
  };

  const finishStroke = () => {
    if (!isDrawingRef.current) return;
    isDrawingRef.current = false;
    startPtRef.current = null;

    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }

    const finished = draftActionRef.current;
    draftActionRef.current = null;

    if (!finished) {
      paintDisplayCanvas();
      return;
    }

    const canvas = canvasRef.current;
    const cw = canvas?.width || 1;
    const ch = canvas?.height || 1;
    const isValid =
      finished.kind === 'brush'
        ? finished.points.length > 0
        : Math.abs(finished.w * cw) >= 4 && Math.abs(finished.h * ch) >= 4;

    if (isValid) {
      const committedCopy: RedactAction =
        finished.kind === 'brush'
          ? { ...finished, points: finished.points.slice() }
          : { ...finished };
      setHistory((prev) => ({
        past: [...prev.past, committedCopy],
        future: [],
      }));
    } else {
      paintDisplayCanvas();
    }
  };

  const exportBlob = async (): Promise<Blob | null> => {
    if (!loaded) return null;

    // If preview is already full native resolution, export directly from committed canvas
    if (
      loaded.previewWidth === loaded.originalWidth &&
      loaded.previewHeight === loaded.originalHeight &&
      committedCanvasRef.current
    ) {
      return new Promise((resolve) =>
        committedCanvasRef.current!.toBlob((b) => resolve(b), 'image/png')
      );
    }

    // Otherwise render all normalized actions cleanly at safe HD resolution and immediately release memory
    const mobile = isMobileViewport();
    const maxExportSide = mobile ? 3840 : 8192;
    const maxExportPixels = mobile ? 6_000_000 : 12_500_000;

    let srcCanvas: HTMLCanvasElement | null = null;
    let outCanvas: HTMLCanvasElement | null = null;
    let exportMask: HTMLCanvasElement | null = null;
    const exportFilters = new Map<string, HTMLCanvasElement>();

    try {
      const decoded = await decodeFileToBoundedCanvas(
        loaded.file,
        maxExportSide,
        maxExportPixels
      );
      srcCanvas = decoded.canvas;
      const ew = srcCanvas.width;
      const eh = srcCanvas.height;

      outCanvas = document.createElement('canvas');
      outCanvas.width = ew;
      outCanvas.height = eh;
      const oCtx = getSafe2dContext(outCanvas);
      if (!oCtx) {
        return committedCanvasRef.current
          ? new Promise((resolve) =>
              committedCanvasRef.current!.toBlob((b) => resolve(b), 'image/png')
            )
          : null;
      }

      oCtx.drawImage(srcCanvas, 0, 0, ew, eh);

      const MAX_EXPORT_FILTERS = 3;
      const getExportFilter = (
        eff: Exclude<RedactEffect, 'solid'>,
        str: number
      ): HTMLCanvasElement => {
        const key = `${eff}-${str}`;
        const hit = exportFilters.get(key);
        if (hit) {
          exportFilters.delete(key);
          exportFilters.set(key, hit);
          return hit;
        }
        const built = buildFilteredCanvas(srcCanvas!, eff, str);
        if (exportFilters.size >= MAX_EXPORT_FILTERS) {
          const oldestKey = exportFilters.keys().next().value;
          if (oldestKey) {
            releaseCanvas(exportFilters.get(oldestKey));
            exportFilters.delete(oldestKey);
          }
        }
        exportFilters.set(key, built);
        return built;
      };

      const getExportMask = (w: number, h: number): HTMLCanvasElement => {
        if (!exportMask) exportMask = document.createElement('canvas');
        if (exportMask.width !== w || exportMask.height !== h) {
          exportMask.width = w;
          exportMask.height = h;
        }
        return exportMask;
      };

      for (const act of history.past) {
        drawSingleAction(oCtx, ew, eh, act, getExportFilter, getExportMask, false);
      }

      return await new Promise<Blob | null>((resolve) =>
        outCanvas!.toBlob((b) => resolve(b), 'image/png')
      );
    } catch {
      return committedCanvasRef.current
        ? new Promise((resolve) =>
            committedCanvasRef.current!.toBlob((b) => resolve(b), 'image/png')
          )
        : null;
    } finally {
      for (const c of exportFilters.values()) releaseCanvas(c);
      exportFilters.clear();
      releaseCanvas(exportMask);
      releaseCanvas(srcCanvas);
      releaseCanvas(outCanvas);
    }
  };

  const handleDownload = async () => {
    if (!loaded || exporting) return;
    const seq = loadSeqRef.current;
    const fileName = loaded.file.name;
    setExporting(true);
    try {
      const blob = await exportBlob();
      if (!blob || seq !== loadSeqRef.current) return;
      downloadBlob(blob, `${getBaseName(fileName)}-redacted.png`);
    } finally {
      setExporting(false);
    }
  };

  const handleCopy = async () => {
    if (!loaded || exporting) return;
    const seq = loadSeqRef.current;
    setExporting(true);
    try {
      const blob = await exportBlob();
      if (!blob || seq !== loadSeqRef.current) return;
      const ok = await copyImageBlobToClipboard(blob);
      if (ok && seq === loadSeqRef.current) {
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
      }
    } finally {
      setExporting(false);
    }
  };

  const handleReset = () => {
    loadSeqRef.current++;
    if (rafIdRef.current !== null) {
      cancelAnimationFrame(rafIdRef.current);
      rafIdRef.current = null;
    }
    draftActionRef.current = null;
    isDrawingRef.current = false;
    startPtRef.current = null;
    clearOffscreenCaches();
    releaseCanvas(previewCanvasRef.current);
    previewCanvasRef.current = null;
    setLoaded(null);
    setLoadError(null);
    setHistory({ past: [], future: [] });
  };

  if (!loaded) {
    return (
      <div className="mx-auto max-w-3xl space-y-3">
        {loadError && (
          <div className="flex items-start gap-2.5 rounded-xl border border-rose-500/25 bg-rose-500/10 px-4 py-3 text-xs text-rose-700 dark:text-rose-300">
            <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>{loadError}</span>
          </div>
        )}
        {loadingImage ? (
          <div className="zd-panel flex min-h-[260px] items-center justify-center">
            <div className="flex items-center gap-2.5 text-sm font-medium text-slate-600 dark:text-slate-300">
              <Loader2 className="h-4 w-4 animate-spin text-blue-600 dark:text-blue-400" />
              <span>{locale === 'zh' ? '正在安全解码图片…' : 'Decoding image safely…'}</span>
            </div>
          </div>
        ) : (
          <FileDropArea
            accept="image/png,image/jpeg,image/webp,image/*"
            onFiles={loadFiles}
            title={t.common.dropOrClick}
            subtitle={
              locale === 'zh'
                ? '适合身份证、聊天记录、订单截图脱敏 · 支持矩形框选与自由涂抹 · 无损导出 PNG'
                : 'Perfect for redacting IDs, chat logs, and receipts · Box select or brush paint · Lossless PNG export'
            }
          />
        )}
      </div>
    );
  }

  const isTallImage = loaded.previewHeight / Math.max(1, loaded.previewWidth) > 2.2;
  const actions = history.past;
  const redoStack = history.future;

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      {/* Interactive Redaction Canvas */}
      <div className="lg:col-span-8">
        <div className="zd-panel p-4 sm:p-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <p className="text-xs font-medium text-slate-600 dark:text-slate-300">
                {t.tools.privacyBlur.dragHint}
              </p>
              <span className="rounded-md bg-slate-500/10 px-2 py-0.5 font-mono text-[11px] tabular-nums text-slate-600 dark:text-slate-400">
                {loaded.originalWidth}×{loaded.originalHeight}
              </span>
              {actions.length > 0 && (
                <span className="rounded-md bg-blue-500/10 px-2 py-0.5 font-mono text-[11px] font-medium text-blue-700 dark:text-blue-300">
                  {replaceTemplate(t.tools.privacyBlur.regionsCount, { count: actions.length })}
                </span>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              {isTallImage && (
                <button
                  type="button"
                  onClick={() => setMode((m) => (m === 'pan' ? 'rect' : 'pan'))}
                  className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                    mode === 'pan'
                      ? 'border-blue-600 bg-blue-600 text-white dark:border-blue-500 dark:bg-blue-500'
                      : 'border-slate-900/[0.08] bg-well-light text-slate-700 hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200'
                  }`}
                >
                  <Hand className="h-3.5 w-3.5" />
                  <span>
                    {mode === 'pan'
                      ? locale === 'zh'
                        ? '滑动中'
                        : 'Scrolling'
                      : locale === 'zh'
                        ? '滑动长图'
                        : 'Scroll'}
                  </span>
                </button>
              )}
              <button
                type="button"
                disabled={actions.length === 0}
                onClick={undo}
                title={`${t.common.undo} (Ctrl+Z)`}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-900/[0.08] bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-200/70 disabled:opacity-40 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
              >
                <Undo2 className="h-3.5 w-3.5" />
                <span>{t.common.undo}</span>
              </button>
              <button
                type="button"
                disabled={redoStack.length === 0}
                onClick={redo}
                title={`${t.common.redo} (Ctrl+Shift+Z)`}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-900/[0.08] bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-200/70 disabled:opacity-40 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
              >
                <Redo2 className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                disabled={actions.length === 0}
                onClick={() => setHistory({ past: [], future: [] })}
                title={t.common.clear}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-900/[0.08] bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-rose-500/10 hover:text-rose-600 disabled:opacity-40 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-300 dark:hover:text-rose-400"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <div
            className={`checkerboard flex min-h-[340px] justify-center rounded-xl border border-slate-900/[0.08] p-2 dark:border-white/[0.08] ${
              isTallImage
                ? 'max-h-[620px] items-start overflow-y-auto px-4 py-3'
                : 'items-center overflow-hidden'
            }`}
          >
            <canvas
              ref={canvasRef}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={finishStroke}
              onPointerCancel={finishStroke}
              className={
                isTallImage
                  ? `h-auto w-full max-w-[460px] rounded shadow-sm ${
                      mode === 'pan' ? 'cursor-grab touch-pan-y' : 'cursor-crosshair touch-none'
                    }`
                  : `max-h-[580px] max-w-full rounded shadow-sm ${
                      mode === 'pan' ? 'cursor-grab touch-pan-y' : 'cursor-crosshair touch-none'
                    }`
              }
            />
          </div>
        </div>
      </div>

      {/* Right Redaction Controls */}
      <div className="space-y-4 lg:col-span-4">
        <div className="zd-panel space-y-5 p-5">
          {/* Mode: Box vs Brush */}
          <div>
            <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
              {t.tools.privacyBlur.toolLabel}
            </p>
            <div className="grid grid-cols-3 gap-1.5">
              <button
                type="button"
                onClick={() => setMode('rect')}
                className={`inline-flex items-center justify-center gap-1 rounded-xl border px-2 py-2.5 text-xs font-semibold transition-colors ${
                  mode === 'rect'
                    ? 'border-blue-600 bg-blue-600 text-white dark:border-blue-500 dark:bg-blue-500'
                    : 'border-slate-900/[0.08] bg-well-light/70 text-slate-700 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                }`}
              >
                <Square className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">{t.tools.privacyBlur.modeRect}</span>
              </button>
              <button
                type="button"
                onClick={() => setMode('brush')}
                className={`inline-flex items-center justify-center gap-1 rounded-xl border px-2 py-2.5 text-xs font-semibold transition-colors ${
                  mode === 'brush'
                    ? 'border-blue-600 bg-blue-600 text-white dark:border-blue-500 dark:bg-blue-500'
                    : 'border-slate-900/[0.08] bg-well-light/70 text-slate-700 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                }`}
              >
                <Paintbrush className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">{t.tools.privacyBlur.modeBrush}</span>
              </button>
              <button
                type="button"
                onClick={() => setMode('pan')}
                className={`inline-flex items-center justify-center gap-1 rounded-xl border px-2 py-2.5 text-xs font-semibold transition-colors ${
                  mode === 'pan'
                    ? 'border-blue-600 bg-blue-600 text-white dark:border-blue-500 dark:bg-blue-500'
                    : 'border-slate-900/[0.08] bg-well-light/70 text-slate-700 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                }`}
              >
                <Hand className="h-3.5 w-3.5 shrink-0" />
                <span className="truncate">{locale === 'zh' ? '滑动浏览' : 'Scroll'}</span>
              </button>
            </div>
          </div>

          {/* Effect Type */}
          <div>
            <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
              {t.tools.privacyBlur.effectLabel}
            </p>
            <div className="grid grid-cols-3 gap-1.5">
              {(
                [
                  { id: 'mosaic', label: t.tools.privacyBlur.effectMosaic },
                  { id: 'blur', label: t.tools.privacyBlur.effectBlur },
                  { id: 'solid', label: t.tools.privacyBlur.effectSolid },
                ] as const
              ).map((eff) => (
                <button
                  key={eff.id}
                  type="button"
                  onClick={() => setEffect(eff.id)}
                  className={`rounded-lg border px-2 py-2 text-xs font-medium transition-colors ${
                    effect === eff.id
                      ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:border-blue-400 dark:bg-blue-500/20 dark:text-blue-300'
                      : 'border-slate-900/[0.08] bg-well-light/70 text-slate-700 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                  }`}
                >
                  {eff.label}
                </button>
              ))}
            </div>
          </div>

          {/* Sliders */}
          {effect !== 'solid' && (
            <div>
              <div className="mb-1 flex justify-between text-xs">
                <span className="font-medium text-slate-600 dark:text-slate-300">
                  {t.tools.privacyBlur.intensity}
                </span>
                <span className="font-mono tabular-nums text-slate-500">{strength}px</span>
              </div>
              <input
                type="range"
                min={6}
                max={42}
                value={strength}
                onChange={(e) => setStrength(Number(e.target.value))}
                className="zd-range"
              />
            </div>
          )}

          {mode === 'brush' && (
            <div>
              <div className="mb-1 flex justify-between text-xs">
                <span className="font-medium text-slate-600 dark:text-slate-300">
                  {t.tools.privacyBlur.brushSize}
                </span>
                <span className="font-mono tabular-nums text-slate-500">{brushSize}px</span>
              </div>
              <input
                type="range"
                min={12}
                max={90}
                value={brushSize}
                onChange={(e) => setBrushSize(Number(e.target.value))}
                className="zd-range"
              />
            </div>
          )}

          {/* Export Actions */}
          <div className="space-y-2 border-t border-slate-900/[0.07] pt-4 dark:border-white/[0.07]">
            <button
              type="button"
              disabled={exporting}
              onClick={() => void handleDownload()}
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-emerald-700 disabled:opacity-60 dark:bg-emerald-500 dark:hover:bg-emerald-600"
            >
              {exporting ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Download className="h-4 w-4" />
              )}
              <span>{t.common.exportPng}</span>
            </button>
            <MobileSaveToVaultButton
              sourceToolId="privacy-blur"
              resetKey={`${loaded.file.name}-${loaded.file.size}-${history.past.length}`}
              disabled={exporting}
              className="w-full"
              getFiles={async () => {
                const blob = await exportBlob();
                if (!blob || !loaded) return [];
                return [{ blob, filename: `${getBaseName(loaded.file.name)}-redacted.png` }];
              }}
            />
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={exporting}
                onClick={() => void handleCopy()}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-900/[0.08] bg-well-light px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-200/70 disabled:opacity-60 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
              >
                {copied ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-500" />
                    <span>{t.common.copied}</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    <span>{t.common.copy}</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={handleReset}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-900/[0.08] bg-well-light px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>{t.common.reset}</span>
              </button>
            </div>

            <div className="pt-2">
              <NextToolHandoff
                targetToolIds={['screenshot-beautifier', 'image-compressor', 'image-studio']}
                disabled={exporting}
                getFiles={async () => {
                  const blob = await exportBlob();
                  if (!blob) return [];
                  return [
                    new File([blob], `${getBaseName(loaded.file.name)}-redacted.png`, {
                      type: 'image/png',
                    }),
                  ];
                }}
                onHandoffToTool={onHandoffToTool}
              />
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
