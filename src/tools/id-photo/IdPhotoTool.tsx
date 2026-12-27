import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Download,
  Eye,
  EyeOff,
  Grid2x2,
  Loader2,
  Move,
  Palette,
  Printer,
  RefreshCw,
  RotateCcw,
  Scissors,
  Sparkles,
  UserSquare2,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import { downloadBlob, formatBytes, getBaseName } from '../../lib/format';
import { patchJpegDpi300 } from '../../lib/imageConverter';
import { FileDropArea } from '../../components/FileDropArea';
import { ProgressBar } from '../../components/ProgressBar';
import { NextToolHandoff } from '../../components/NextToolHandoff';
import { MobileSaveToVaultButton } from '../../components/MobileSaveToVaultButton';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';

// Minimal valid WebAssembly SIMD probe (Android 7-9 / Chrome < 91 WebViews return false)
const WASM_SIMD_PROBE = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0,
  1, 5, 1, 96, 0, 1, 123,
  3, 2, 1, 0,
  10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
]);

let cachedSimdSupport: boolean | null = null;
function supportsWasmSimd(): boolean {
  if (cachedSimdSupport !== null) return cachedSimdSupport;
  try {
    cachedSimdSupport =
      typeof WebAssembly !== 'undefined' &&
      typeof WebAssembly.validate === 'function' &&
      WebAssembly.validate(WASM_SIMD_PROBE);
  } catch {
    cachedSimdSupport = false;
  }
  return cachedSimdSupport;
}

interface IdPreset {
  id: string;
  zh: string;
  en: string;
  mm: string;
  width: number;
  height: number;
}

const ID_PRESETS: IdPreset[] = [
  { id: '1inch', zh: '标准一寸', en: '1-Inch (CN)', mm: '25×35mm', width: 295, height: 413 },
  { id: 'small1inch', zh: '小一寸', en: 'Small 1-Inch', mm: '22×32mm', width: 260, height: 378 },
  { id: '2inch', zh: '标准二寸', en: '2-Inch (CN)', mm: '35×49mm', width: 413, height: 579 },
  { id: 'passport', zh: '小二寸 / 护照', en: 'Passport', mm: '33×48mm', width: 390, height: 567 },
  { id: 'exam', zh: '考公 / 教资', en: 'Civil Exam', mm: '35×45mm', width: 413, height: 531 },
  { id: 'visa', zh: '签证 2×2寸', en: 'US / Visa 2×2"', mm: '51×51mm', width: 600, height: 600 },
];

interface BgPreset {
  id: string;
  zh: string;
  en: string;
  color: string;
  gradient?: [string, string];
}

const BG_PRESETS: BgPreset[] = [
  { id: 'blue', zh: '证件蓝', en: 'ID Blue', color: '#438EDB' },
  { id: 'grad-blue', zh: '渐变蓝', en: 'Grad Blue', color: '#2563EB', gradient: ['#1D6CE0', '#7DD3FC'] },
  { id: 'red', zh: '证件红', en: 'ID Red', color: '#D9001B' },
  { id: 'white', zh: '纯白底', en: 'White', color: '#FFFFFF' },
  { id: 'gray', zh: '商务灰', en: 'Gray', color: '#6B7280' },
  { id: 'navy', zh: '深海蓝', en: 'Navy', color: '#1E3A8A' },
];

type ExportCapId = 'png' | '200kb' | '100kb' | '50kb';

const PRINT_6INCH_W = 1800; // 6 inch @ 300 DPI
const PRINT_6INCH_H = 1200; // 4 inch @ 300 DPI

async function decodeImageElement(source: Blob): Promise<HTMLImageElement> {
  const url = URL.createObjectURL(source);
  return new Promise((resolve, reject) => {
    const img = new Image();
    img.onload = () => {
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Image decode failed'));
    };
    img.src = url;
  });
}

function drawBackground(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  bgId: string,
  customColor: string
) {
  if (bgId === 'custom') {
    ctx.fillStyle = customColor;
    ctx.fillRect(0, 0, w, h);
    return;
  }
  const preset = BG_PRESETS.find((b) => b.id === bgId) || BG_PRESETS[0];
  if (preset.gradient) {
    const g = ctx.createLinearGradient(0, 0, 0, h);
    g.addColorStop(0, preset.gradient[0]);
    g.addColorStop(1, preset.gradient[1]);
    ctx.fillStyle = g;
  } else {
    ctx.fillStyle = preset.color;
  }
  ctx.fillRect(0, 0, w, h);
}

function renderSingleIdCanvas(
  portrait: HTMLImageElement,
  preset: IdPreset,
  bgId: string,
  customColor: string,
  zoom: number,
  offsetX: number,
  offsetY: number,
  brightness: number,
  scaleMultiplier = 1
): HTMLCanvasElement {
  const w = Math.round(preset.width * scaleMultiplier);
  const h = Math.round(preset.height * scaleMultiplier);
  const canvas = document.createElement('canvas');
  canvas.width = w;
  canvas.height = h;
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) return canvas;

  drawBackground(ctx, w, h, bgId, customColor);

  const imgW = portrait.naturalWidth || portrait.width;
  const imgH = portrait.naturalHeight || portrait.height;
  // Cover-fit baseline so portrait fills frame cleanly
  const baseScale = Math.max(w / Math.max(1, imgW), h / Math.max(1, imgH));
  const drawW = imgW * baseScale * zoom;
  const drawH = imgH * baseScale * zoom;
  const drawX = (w - drawW) * 0.5 + offsetX * w;
  const drawY = (h - drawH) * 0.5 + offsetY * h;

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  // Subtle brightness/skin-lift adjustment applied ONLY to portrait foreground pixels
  // so official background RGB (#FFFFFF / #D9001B / #438EDB) stays 100% pure.
  if (brightness !== 0) {
    const fgCanvas = document.createElement('canvas');
    fgCanvas.width = w;
    fgCanvas.height = h;
    try {
      const fgCtx = fgCanvas.getContext('2d', { willReadFrequently: true });
      if (fgCtx) {
        fgCtx.imageSmoothingEnabled = true;
        fgCtx.imageSmoothingQuality = 'high';
        fgCtx.drawImage(portrait, drawX, drawY, drawW, drawH);
        const imgData = fgCtx.getImageData(0, 0, w, h);
        const d = imgData.data;
        const delta = Math.round(brightness * 1.4);
        for (let i = 0; i < d.length; i += 4) {
          if (d[i + 3] === 0) continue;
          d[i] = Math.max(0, Math.min(255, d[i] + delta));
          d[i + 1] = Math.max(0, Math.min(255, d[i + 1] + delta));
          d[i + 2] = Math.max(0, Math.min(255, d[i + 2] + delta));
        }
        fgCtx.putImageData(imgData, 0, 0);
        ctx.drawImage(fgCanvas, 0, 0);
      } else {
        ctx.drawImage(portrait, drawX, drawY, drawW, drawH);
      }
    } finally {
      fgCanvas.width = 0;
      fgCanvas.height = 0;
    }
  } else {
    ctx.drawImage(portrait, drawX, drawY, drawW, drawH);
  }

  return canvas;
}

function renderSixInchPrintSheet(
  singlePhoto: HTMLCanvasElement,
  preset: IdPreset,
  showCutGuides: boolean
): { canvas: HTMLCanvasElement; count: number; cols: number; rows: number } {
  const sheet = document.createElement('canvas');
  sheet.width = PRINT_6INCH_W;
  sheet.height = PRINT_6INCH_H;
  const ctx = sheet.getContext('2d', { willReadFrequently: true });
  if (!ctx) return { canvas: sheet, count: 0, cols: 0, rows: 0 };

  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, PRINT_6INCH_W, PRINT_6INCH_H);

  const margin = 48;
  const gap = 36;
  const usableW = PRINT_6INCH_W - margin * 2;
  const usableH = PRINT_6INCH_H - margin * 2;

  const pw = preset.width;
  const ph = preset.height;

  // Test both upright and 90°-rotated tiling to maximize copies on standard 6-inch paper
  const colsNormal = Math.floor((usableW + gap) / (pw + gap));
  const rowsNormal = Math.floor((usableH + gap) / (ph + gap));
  const countNormal = colsNormal * rowsNormal;

  const colsRot = Math.floor((usableW + gap) / (ph + gap));
  const rowsRot = Math.floor((usableH + gap) / (pw + gap));
  const countRot = colsRot * rowsRot;

  const useRotated = countRot > countNormal;
  const cols = Math.max(1, useRotated ? colsRot : colsNormal);
  const rows = Math.max(1, useRotated ? rowsRot : rowsNormal);
  const cellW = useRotated ? ph : pw;
  const cellH = useRotated ? pw : ph;

  const totalW = cols * cellW + (cols - 1) * gap;
  const totalH = rows * cellH + (rows - 1) * gap;
  const startX = Math.round((PRINT_6INCH_W - totalW) / 2);
  const startY = Math.round((PRINT_6INCH_H - totalH) / 2);

  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';

  for (let r = 0; r < rows; r++) {
    for (let c = 0; c < cols; c++) {
      const x = startX + c * (cellW + gap);
      const y = startY + r * (cellH + gap);

      if (useRotated) {
        ctx.save();
        ctx.translate(x + cellW / 2, y + cellH / 2);
        ctx.rotate(Math.PI / 2);
        ctx.drawImage(singlePhoto, -pw / 2, -ph / 2, pw, ph);
        ctx.restore();
      } else {
        ctx.drawImage(singlePhoto, x, y, cellW, cellH);
      }

      // Thin subtle photo border
      ctx.strokeStyle = 'rgba(148, 163, 184, 0.55)';
      ctx.lineWidth = 1.5;
      ctx.strokeRect(x, y, cellW, cellH);
    }
  }

  // Optional dashed scissors cut lines between tiles
  if (showCutGuides) {
    ctx.save();
    ctx.strokeStyle = '#94A3B8';
    ctx.lineWidth = 1.5;
    ctx.setLineDash([10, 8]);
    for (let c = 1; c < cols; c++) {
      const gx = startX + c * cellW + (c - 0.5) * gap;
      ctx.beginPath();
      ctx.moveTo(gx, 20);
      ctx.lineTo(gx, PRINT_6INCH_H - 20);
      ctx.stroke();
    }
    for (let r = 1; r < rows; r++) {
      const gy = startY + r * cellH + (r - 0.5) * gap;
      ctx.beginPath();
      ctx.moveTo(20, gy);
      ctx.lineTo(PRINT_6INCH_W - 20, gy);
      ctx.stroke();
    }
    ctx.restore();
  }

  return { canvas: sheet, count: cols * rows, cols, rows };
}

async function encodeCanvasUnderKb(
  canvas: HTMLCanvasElement,
  maxKb: number
): Promise<{ blob: Blob; exceededCap: boolean }> {
  const maxBytes = maxKb * 1024;
  let lo = 0.06;
  let hi = 0.96;
  let bestBlob: Blob | null = null;

  for (let step = 0; step < 9; step++) {
    const mid = (lo + hi) * 0.5;
    const blob = await new Promise<Blob | null>((r) => canvas.toBlob((b) => r(b), 'image/jpeg', mid));
    if (!blob) break;
    if (blob.size <= maxBytes) {
      bestBlob = blob;
      lo = mid;
    } else {
      hi = mid;
    }
  }

  const rawBlob =
    bestBlob ||
    (await new Promise<Blob>((resolve, reject) =>
      canvas.toBlob((b) => (b ? resolve(b) : reject(new Error('Encode failed'))), 'image/jpeg', 0.06)
    ));
  const patched = await patchJpegDpi300(rawBlob, 300);
  return { blob: patched, exceededCap: patched.size > maxBytes };
}

export default function IdPhotoTool({
  initialFiles,
  onConsumeInitialFiles,
  onHandoffToTool,
}: ToolComponentProps) {
  const { locale } = useLanguage();
  const [file, setFile] = useState<File | null>(null);
  const [rawImg, setRawImg] = useState<HTMLImageElement | null>(null);
  const [cutoutImg, setCutoutImg] = useState<HTMLImageElement | null>(null);
  const [useCutout, setUseCutout] = useState(true);

  const [aiRunning, setAiRunning] = useState(false);
  const [aiProgress, setAiProgress] = useState(0);
  const [aiError, setAiError] = useState<string | null>(null);
  const [exportWarning, setExportWarning] = useState<string | null>(null);

  const [presetId, setPresetId] = useState<string>('1inch');
  const [bgId, setBgId] = useState<string>('blue');
  const [customColor, setCustomColor] = useState('#3B82F6');
  const [zoom, setZoom] = useState(1.05);
  const [offsetX, setOffsetX] = useState(0);
  const [offsetY, setOffsetY] = useState(0.03);
  const [brightness, setBrightness] = useState(0);
  const [showGuide, setShowGuide] = useState(true);
  const [viewTab, setViewTab] = useState<'single' | 'sheet'>('single');
  const [showCutGuides, setShowCutGuides] = useState(true);
  const [exportCap, setExportCap] = useState<ExportCapId>('png');
  const [exporting, setExporting] = useState(false);
  const [lastExportInfo, setLastExportInfo] = useState<string | null>(null);

  const previewCanvasRef = useRef<HTMLCanvasElement>(null);
  const sheetCanvasRef = useRef<HTMLCanvasElement>(null);
  const dragRef = useRef<{ startX: number; startY: number; origOx: number; origOy: number } | null>(
    null
  );
  const runSeqRef = useRef(0);

  const preset = useMemo(
    () => ID_PRESETS.find((p) => p.id === presetId) || ID_PRESETS[0],
    [presetId]
  );

  const activePortrait = useCutout && cutoutImg ? cutoutImg : rawImg;

  useUnmountCleanup(() => {
    runSeqRef.current++;
  });

  const runAiCutout = useCallback(async (sourceFile: File, seq: number) => {
    if (!supportsWasmSimd()) {
      setAiRunning(false);
      setUseCutout(false);
      setAiError(
        locale === 'zh'
          ? '当前浏览器或旧版 Android WebView（Android 7–9 / Chrome < 91）不支持 WebAssembly SIMD，已自动切换为原图裁剪模式。您仍可正常调整规格尺寸、导出单张照与 6 寸冲印排版（升级 Android System WebView 后即可使用本地 AI 自动抠图）。'
          : 'This browser or older Android WebView (Android 7–9 / Chrome < 91) lacks WebAssembly SIMD support. Switched automatically to raw portrait mode — you can still crop, resize, and export 4×6" print sheets (update Android System WebView to enable local AI cutout).'
      );
      return;
    }
    setAiRunning(true);
    setAiProgress(8);
    setAiError(null);
    try {
      const { removeBackground } = await import('@imgly/background-removal');
      const resultBlob = await removeBackground(sourceFile, {
        model: 'isnet_quint8',
        output: { format: 'image/png', quality: 1 },
        progress: (_key: string, current: number, total: number) => {
          if (seq !== runSeqRef.current) return;
          if (total > 0) {
            setAiProgress(Math.max(10, Math.min(98, Math.round((current / total) * 100))));
          }
        },
      });
      if (seq !== runSeqRef.current) return;
      const img = await decodeImageElement(resultBlob);
      if (seq !== runSeqRef.current) return;
      setCutoutImg(img);
      setUseCutout(true);
      setAiProgress(100);
    } catch (err) {
      if (seq !== runSeqRef.current) return;
      setAiError(
        err instanceof Error
          ? err.message
          : locale === 'zh'
            ? '本地 AI 抠图失败，已自动切换为原图裁剪模式'
            : 'AI cutout failed — switched to raw portrait mode.'
      );
      setUseCutout(false);
    } finally {
      if (seq === runSeqRef.current) {
        setAiRunning(false);
      }
    }
  }, [locale]);

  const loadFiles = useCallback(
    async (incoming: File[]) => {
      const f = incoming[0];
      if (!f) return;
      const seq = ++runSeqRef.current;
      try {
        const img = await decodeImageElement(f);
        if (seq !== runSeqRef.current) return;
        setFile(f);
        setRawImg(img);
        setCutoutImg(null);
        setZoom(1.05);
        setOffsetX(0);
        setOffsetY(0.03);
        setBrightness(0);
        setLastExportInfo(null);
        // Check if uploaded PNG already has transparency (e.g. handed off from AI BG Remover!)
        const testC = document.createElement('canvas');
        testC.width = 32;
        testC.height = 32;
        const tCtx = testC.getContext('2d', { willReadFrequently: true });
        let alreadyTransparent = false;
        if (tCtx) {
          tCtx.drawImage(img, 0, 0, 32, 32);
          const d = tCtx.getImageData(0, 0, 32, 32).data;
          let zeroA = 0;
          for (let i = 3; i < d.length; i += 4) {
            if (d[i] < 20) zeroA++;
          }
          alreadyTransparent = zeroA > 40;
        }
        testC.width = 0;
        testC.height = 0;

        if (alreadyTransparent) {
          setCutoutImg(img);
          setUseCutout(true);
          setAiRunning(false);
          setAiError(null);
        } else {
          void runAiCutout(f, seq);
        }
      } catch {
        setAiRunning(false);
        setAiError(locale === 'zh' ? '无法读取该人像图片' : 'Could not load image file');
      }
    },
    [locale, runAiCutout]
  );

  useInitialFiles(initialFiles, onConsumeInitialFiles, (files) => {
    void loadFiles(files);
  });

  // Render live single ID photo preview + optional head/shoulder guide overlay
  const sheetInfo = useMemo(() => {
    if (!activePortrait) return { count: 8, cols: 4, rows: 2 };
    const pw = preset.width;
    const ph = preset.height;
    const usableW = PRINT_6INCH_W - 96;
    const usableH = PRINT_6INCH_H - 96;
    const gap = 36;
    const n1 = Math.floor((usableW + gap) / (pw + gap)) * Math.floor((usableH + gap) / (ph + gap));
    const n2 = Math.floor((usableW + gap) / (ph + gap)) * Math.floor((usableH + gap) / (pw + gap));
    return { count: Math.max(1, Math.max(n1, n2)), cols: 0, rows: 0 };
  }, [activePortrait, preset]);

  useEffect(() => {
    if (!activePortrait) return;

    const rafId = requestAnimationFrame(() => {
      if (viewTab === 'single') {
        const canvas = previewCanvasRef.current;
        if (!canvas) return;
        const rendered = renderSingleIdCanvas(
          activePortrait,
          preset,
          bgId,
          customColor,
          zoom,
          offsetX,
          offsetY,
          brightness,
          1.25
        );
        let ctx: CanvasRenderingContext2D | null = null;
        try {
          if (canvas.width !== rendered.width || canvas.height !== rendered.height) {
            canvas.width = rendered.width;
            canvas.height = rendered.height;
          }
          ctx = canvas.getContext('2d');
          if (!ctx) return;
          ctx.drawImage(rendered, 0, 0);
        } finally {
          rendered.width = 0;
          rendered.height = 0;
        }

        // Subtle translucent head & shoulder guide (editor-only)
        if (showGuide) {
          const w = canvas.width;
          const h = canvas.height;
          ctx.save();
          ctx.strokeStyle = 'rgba(255, 255, 255, 0.72)';
          ctx.lineWidth = Math.max(2, w / 220);
          ctx.setLineDash([8, 6]);
          // Head oval
          ctx.beginPath();
          ctx.ellipse(w * 0.5, h * 0.4, w * 0.24, h * 0.21, 0, 0, Math.PI * 2);
          ctx.stroke();
          // Shoulder arc
          ctx.beginPath();
          ctx.arc(w * 0.5, h * 1.04, w * 0.46, Math.PI * 1.15, Math.PI * 1.85);
          ctx.stroke();
          // Eye level horizontal guide
          ctx.strokeStyle = 'rgba(59, 130, 246, 0.65)';
          ctx.beginPath();
          ctx.moveTo(w * 0.14, h * 0.39);
          ctx.lineTo(w * 0.86, h * 0.39);
          ctx.stroke();
          ctx.restore();
        }
      } else {
        const sCanvas = sheetCanvasRef.current;
        if (!sCanvas) return;
        const single = renderSingleIdCanvas(
          activePortrait,
          preset,
          bgId,
          customColor,
          zoom,
          offsetX,
          offsetY,
          brightness,
          0.75
        );
        let sheet: HTMLCanvasElement | null = null;
        try {
          sheet = renderSixInchPrintSheet(single, preset, showCutGuides).canvas;
          const pw = Math.round(sheet.width * 0.6);
          const ph = Math.round(sheet.height * 0.6);
          if (sCanvas.width !== pw || sCanvas.height !== ph) {
            sCanvas.width = pw;
            sCanvas.height = ph;
          }
          const ctx = sCanvas.getContext('2d');
          if (ctx) ctx.drawImage(sheet, 0, 0, pw, ph);
        } finally {
          single.width = 0;
          single.height = 0;
          if (sheet) {
            sheet.width = 0;
            sheet.height = 0;
          }
        }
      }
    });
    return () => cancelAnimationFrame(rafId);
  }, [
    activePortrait,
    preset,
    bgId,
    customColor,
    zoom,
    offsetX,
    offsetY,
    brightness,
    showGuide,
    viewTab,
    showCutGuides,
  ]);

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (viewTab !== 'single') return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    dragRef.current = {
      startX: e.clientX,
      startY: e.clientY,
      origOx: offsetX,
      origOy: offsetY,
    };
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!dragRef.current || !previewCanvasRef.current) return;
    const rect = previewCanvasRef.current.getBoundingClientRect();
    const dx = (e.clientX - dragRef.current.startX) / Math.max(1, rect.width);
    const dy = (e.clientY - dragRef.current.startY) / Math.max(1, rect.height);
    setOffsetX(Math.max(-0.5, Math.min(0.5, dragRef.current.origOx + dx)));
    setOffsetY(Math.max(-0.5, Math.min(0.5, dragRef.current.origOy + dy)));
  };

  const handlePointerUp = () => {
    dragRef.current = null;
  };

  const buildSingleExportBlob = async (): Promise<{
    blob: Blob;
    ext: string;
    exceededCap?: boolean;
    maxKb?: number;
  } | null> => {
    if (!activePortrait) return null;
    const single = renderSingleIdCanvas(
      activePortrait,
      preset,
      bgId,
      customColor,
      zoom,
      offsetX,
      offsetY,
      brightness,
      1
    );
    try {
      if (exportCap === 'png') {
        const blob = await new Promise<Blob | null>((r) => single.toBlob((b) => r(b), 'image/png'));
        return blob ? { blob, ext: 'png', exceededCap: false } : null;
      }
      const maxKb = exportCap === '50kb' ? 50 : exportCap === '100kb' ? 100 : 200;
      const { blob, exceededCap } = await encodeCanvasUnderKb(single, maxKb);
      return { blob, ext: 'jpg', exceededCap, maxKb };
    } finally {
      single.width = 0;
      single.height = 0;
    }
  };

  const handleDownloadSingle = async () => {
    if (!file || exporting) return;
    setExporting(true);
    setExportWarning(null);
    try {
      const res = await buildSingleExportBlob();
      if (!res) return;
      if (res.exceededCap && res.maxKb) {
        setExportWarning(
          locale === 'zh'
            ? `最低画质下仍为 ${formatBytes(res.blob.size)}（超出 ${res.maxKb}KB 上限），建议改选更小尺寸规格或换纯色背景。`
            : `Even at minimum JPEG quality the file is ${formatBytes(res.blob.size)} (above the ${res.maxKb}KB cap). Try a smaller size preset or solid background.`
        );
      }
      setLastExportInfo(
        `${preset.width}×${preset.height}px${res.ext === 'jpg' ? ' · 300 DPI' : ''} · ${formatBytes(res.blob.size)}`
      );
      downloadBlob(res.blob, `${getBaseName(file.name)}-${preset.id}.${res.ext}`);
    } finally {
      setExporting(false);
    }
  };

  const handleDownloadSheet = async () => {
    if (!file || !activePortrait || exporting) return;
    setExporting(true);
    setExportWarning(null);
    try {
      const single = renderSingleIdCanvas(
        activePortrait,
        preset,
        bgId,
        customColor,
        zoom,
        offsetX,
        offsetY,
        brightness,
        1
      );
      let sheet: HTMLCanvasElement | null = null;
      let count = 0;
      let blob: Blob | null = null;
      try {
        const res = renderSixInchPrintSheet(single, preset, showCutGuides);
        sheet = res.canvas;
        count = res.count;
        const raw = await new Promise<Blob | null>((r) =>
          sheet!.toBlob((b) => r(b), 'image/jpeg', 0.95)
        );
        blob = raw ? await patchJpegDpi300(raw, 300) : null;
      } finally {
        single.width = 0;
        single.height = 0;
        if (sheet) {
          sheet.width = 0;
          sheet.height = 0;
        }
      }
      if (blob) {
        setLastExportInfo(
          locale === 'zh'
            ? `6寸冲印版 (${count}张) · ${PRINT_6INCH_W}×${PRINT_6INCH_H}px · 300 DPI · ${formatBytes(blob.size)}`
            : `4×6" Print Sheet (${count} pcs) · ${PRINT_6INCH_W}×${PRINT_6INCH_H}px · 300 DPI · ${formatBytes(blob.size)}`
        );
        downloadBlob(blob, `${getBaseName(file.name)}-6inch-${count}pcs.jpg`);
      }
    } finally {
      setExporting(false);
    }
  };

  const handleReset = () => {
    runSeqRef.current++;
    setFile(null);
    setRawImg(null);
    setCutoutImg(null);
    setAiRunning(false);
    setAiError(null);
    setExportWarning(null);
    setLastExportInfo(null);
  };

  if (!file || !activePortrait) {
    return (
      <div className="mx-auto max-w-3xl space-y-3">
        {aiError && (
          <div className="rounded-xl border border-rose-500/25 bg-rose-500/10 px-4 py-3 text-xs font-medium text-rose-700 dark:text-rose-300">
            {aiError}
          </div>
        )}
        <FileDropArea
          accept="image/png,image/jpeg,image/webp"
          onFiles={(files) => void loadFiles(files)}
          title={locale === 'zh' ? '上传半身人像照片，本地 AI 自动制作标准证件照' : 'Drop a portrait photo to create standard ID photos locally'}
          subtitle={
            locale === 'zh'
              ? '自动本地 AI 抠图换红/蓝/白底 · 一寸/二寸/考公/护照精准裁剪 · 支持限体积导出与 6 寸冲印排版（完全免费无水印）'
              : 'On-device AI cutout · Red/Blue/White backgrounds · Standard passport & 1"/2" sizes · 4×6" print sheet layout'
          }
        />
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
      {/* Left Interactive Studio Preview */}
      <div className="space-y-4 lg:col-span-7">
        <div className="zd-panel p-4 sm:p-5">
          {/* View Toggle: Single Photo vs 6-inch Print Layout */}
          <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2">
            <div className="inline-flex rounded-xl border border-slate-900/[0.08] bg-well-light p-1 dark:border-white/[0.08] dark:bg-well-dark">
              <button
                type="button"
                onClick={() => setViewTab('single')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                  viewTab === 'single'
                    ? 'bg-white text-slate-900 shadow-sm dark:bg-[#1E222D] dark:text-white'
                    : 'text-slate-500 hover:text-slate-800 dark:text-slate-400'
                }`}
              >
                <UserSquare2 className="h-3.5 w-3.5" />
                <span>{locale === 'zh' ? '单张电子照' : 'Single Photo'}</span>
              </button>
              <button
                type="button"
                onClick={() => setViewTab('sheet')}
                className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold transition-colors ${
                  viewTab === 'sheet'
                    ? 'bg-white text-slate-900 shadow-sm dark:bg-[#1E222D] dark:text-white'
                    : 'text-slate-500 hover:text-slate-800 dark:text-slate-400'
                }`}
              >
                <Grid2x2 className="h-3.5 w-3.5" />
                <span>
                  {locale === 'zh'
                    ? `6寸冲印排版 (${sheetInfo.count}张)`
                    : `4×6" Print Sheet (${sheetInfo.count})`}
                </span>
              </button>
            </div>

            {viewTab === 'single' ? (
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  onClick={() => setShowGuide((v) => !v)}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-well-light px-2.5 py-1.5 text-[11px] font-medium text-slate-700 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                >
                  {showGuide ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
                  <span>{locale === 'zh' ? '头肩参考线' : 'Guide'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => {
                    setZoom(1.05);
                    setOffsetX(0);
                    setOffsetY(0.03);
                    setBrightness(0);
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-well-light px-2.5 py-1.5 text-[11px] font-medium text-slate-700 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                  <span>{locale === 'zh' ? '复位' : 'Center'}</span>
                </button>
              </div>
            ) : (
              <label className="inline-flex cursor-pointer items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300">
                <input
                  type="checkbox"
                  checked={showCutGuides}
                  onChange={(e) => setShowCutGuides(e.target.checked)}
                  className="rounded text-blue-600"
                />
                <span>{locale === 'zh' ? '显示裁剪虚线' : 'Cut lines'}</span>
              </label>
            )}
          </div>

          {/* AI Cutout Progress */}
          {aiRunning && (
            <div className="mb-3.5 rounded-xl border border-blue-500/20 bg-blue-500/[0.06] p-3">
              <ProgressBar
                percent={aiProgress}
                label={
                  locale === 'zh'
                    ? '正在运行本地 AI 精细人像抠图（首次需缓存模型）...'
                    : 'Running local AI portrait cutout...'
                }
              />
            </div>
          )}

          {aiError && (
            <div className="mb-3 rounded-xl border border-amber-500/25 bg-amber-500/10 px-3.5 py-2 text-xs text-amber-800 dark:text-amber-300">
              {aiError}
            </div>
          )}

          {/* Main Preview Stage */}
          <div className="checkerboard flex min-h-[340px] flex-col items-center justify-center rounded-xl border border-slate-900/[0.08] p-4 dark:border-white/[0.08]">
            {viewTab === 'single' ? (
              <>
                <canvas
                  ref={previewCanvasRef}
                  onPointerDown={handlePointerDown}
                  onPointerMove={handlePointerMove}
                  onPointerUp={handlePointerUp}
                  onPointerCancel={handlePointerUp}
                  className="max-h-[420px] max-w-full cursor-move touch-none rounded-md shadow-lg ring-1 ring-black/10"
                />
                <p className="mt-3 flex items-center gap-1 text-[11px] text-slate-500 dark:text-slate-400">
                  <Move className="h-3 w-3" />
                  <span>
                    {locale === 'zh'
                      ? `拖动画面微调人像位置 · ${preset.zh} (${preset.mm} / ${preset.width}×${preset.height}px)`
                      : `Drag to reposition portrait · ${preset.en} (${preset.width}×${preset.height}px)`}
                  </span>
                </p>
              </>
            ) : (
              <>
                <canvas
                  ref={sheetCanvasRef}
                  className="max-h-[420px] max-w-full rounded-md bg-white shadow-lg ring-1 ring-black/10"
                />
                <p className="mt-3 text-[11px] text-slate-500 dark:text-slate-400">
                  {locale === 'zh'
                    ? `标准 6 寸相纸排版 (1800×1200px @ 300DPI) · 共 ${sheetInfo.count} 张，直接去图文店 1 元冲印`
                    : `Standard 4×6" photo sheet (1800×1200px @ 300 DPI) · ${sheetInfo.count} copies ready to print`}
                </p>
              </>
            )}
          </div>

          {/* Framing Sliders */}
          <div className="mt-4 grid grid-cols-1 gap-3 sm:grid-cols-2">
            <div>
              <div className="mb-1 flex justify-between text-xs">
                <span className="font-medium text-slate-600 dark:text-slate-300">
                  {locale === 'zh' ? '人像缩放' : 'Portrait Zoom'}
                </span>
                <span className="font-mono text-slate-500">{Math.round(zoom * 100)}%</span>
              </div>
              <input
                type="range"
                min={0.55}
                max={2.2}
                step={0.02}
                value={zoom}
                onChange={(e) => setZoom(Number(e.target.value))}
                className="zd-range"
              />
            </div>

            <div>
              <div className="mb-1 flex justify-between text-xs">
                <span className="font-medium text-slate-600 dark:text-slate-300">
                  {locale === 'zh' ? '柔和提亮 / 美白' : 'Brightness Lift'}
                </span>
                <span className="font-mono text-slate-500">
                  {brightness > 0 ? `+${brightness}` : brightness}
                </span>
              </div>
              <input
                type="range"
                min={-15}
                max={25}
                step={1}
                value={brightness}
                onChange={(e) => setBrightness(Number(e.target.value))}
                className="zd-range"
              />
            </div>
          </div>
        </div>
      </div>

      {/* Right Control Panel */}
      <div className="space-y-4 lg:col-span-5">
        <div className="zd-panel space-y-5 p-4 sm:p-5">
          {/* Cutout Source Switch */}
          <div className="flex items-center justify-between rounded-xl border border-slate-900/[0.07] bg-well-light/70 px-3 py-2 dark:border-white/[0.07] dark:bg-well-dark">
            <span className="flex items-center gap-1.5 text-xs font-medium text-slate-700 dark:text-slate-200">
              <Scissors className="h-3.5 w-3.5 text-violet-500" />
              <span>{locale === 'zh' ? 'AI 智能换底' : 'AI Background Replace'}</span>
            </span>
            <div className="flex items-center gap-1.5">
              {cutoutImg ? (
                <button
                  type="button"
                  onClick={() => setUseCutout((v) => !v)}
                  className={`rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                    useCutout
                      ? 'bg-violet-600 text-white'
                      : 'bg-slate-200 text-slate-700 dark:bg-white/10 dark:text-slate-300'
                  }`}
                >
                  {useCutout
                    ? locale === 'zh'
                      ? '已开启抠图'
                      : 'Cutout ON'
                    : locale === 'zh'
                      ? '使用原图'
                      : 'Raw Photo'}
                </button>
              ) : (
                <button
                  type="button"
                  disabled={aiRunning}
                  onClick={() => void runAiCutout(file, ++runSeqRef.current)}
                  className="inline-flex items-center gap-1 rounded-lg bg-violet-600 px-2.5 py-1 text-[11px] font-semibold text-white disabled:opacity-50"
                >
                  <Sparkles className="h-3 w-3" />
                  <span>{locale === 'zh' ? '重新抠图' : 'Run AI Cutout'}</span>
                </button>
              )}
            </div>
          </div>

          {/* Standard ID Size Presets */}
          <div>
            <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
              {locale === 'zh' ? '证件照规格尺寸（300 DPI 标准）' : 'ID Photo Size Preset (300 DPI)'}
            </p>
            <div className="grid grid-cols-2 gap-1.5">
              {ID_PRESETS.map((p) => (
                <button
                  key={p.id}
                  type="button"
                  onClick={() => setPresetId(p.id)}
                  className={`rounded-xl border px-3 py-2 text-left transition-colors ${
                    presetId === p.id
                      ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:border-blue-400 dark:bg-blue-500/20 dark:text-blue-200'
                      : 'border-slate-900/[0.08] bg-well-light/70 text-slate-700 hover:bg-slate-200/70 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                  }`}
                >
                  <div className="text-xs font-bold">{locale === 'zh' ? p.zh : p.en}</div>
                  <div className="font-mono text-[10px] opacity-75">
                    {p.mm} · {p.width}×{p.height}
                  </div>
                </button>
              ))}
            </div>
          </div>

          {/* Background Color Selector */}
          <div>
            <p className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200">
              <Palette className="h-3.5 w-3.5 text-blue-500" />
              <span>{locale === 'zh' ? '标准底色' : 'Background Color'}</span>
            </p>
            <div className="grid grid-cols-3 gap-1.5">
              {BG_PRESETS.map((b) => (
                <button
                  key={b.id}
                  type="button"
                  onClick={() => setBgId(b.id)}
                  className={`flex items-center gap-2 rounded-xl border px-2.5 py-2 text-xs font-medium transition-colors ${
                    bgId === b.id
                      ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:border-blue-400 dark:text-blue-300'
                      : 'border-slate-900/[0.08] bg-well-light/70 text-slate-700 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                  }`}
                >
                  <span
                    className="h-4 w-4 shrink-0 rounded-full border border-black/15"
                    style={{
                      background: b.gradient
                        ? `linear-gradient(180deg, ${b.gradient[0]}, ${b.gradient[1]})`
                        : b.color,
                    }}
                  />
                  <span className="truncate">{locale === 'zh' ? b.zh : b.en}</span>
                </button>
              ))}
            </div>
            <label className="mt-2 flex items-center justify-between rounded-xl border border-slate-900/[0.08] bg-well-light/50 px-3 py-1.5 text-xs text-slate-600 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300">
              <span>{locale === 'zh' ? '自定义底色' : 'Custom Color'}</span>
              <input
                type="color"
                value={customColor}
                onChange={(e) => {
                  setCustomColor(e.target.value);
                  setBgId('custom');
                }}
                className="h-6 w-10 cursor-pointer rounded border-0 bg-transparent"
              />
            </label>
          </div>

          {/* File Size Cap for Exam/Gov Registration Portals */}
          <div>
            <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
              {locale === 'zh' ? '电子版导出格式 / 报名体积限制' : 'Export Quality / File Size Cap'}
            </p>
            <div className="grid grid-cols-4 gap-1.5">
              {(
                [
                  { id: 'png', label: locale === 'zh' ? '无损PNG' : 'PNG' },
                  { id: '200kb', label: '≤200KB' },
                  { id: '100kb', label: '≤100KB' },
                  { id: '50kb', label: '≤50KB' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setExportCap(opt.id)}
                  className={`rounded-lg border px-1.5 py-1.5 font-mono text-[11px] font-semibold transition-colors ${
                    exportCap === opt.id
                      ? 'border-blue-600 bg-blue-600 text-white'
                      : 'border-slate-900/[0.08] bg-well-light text-slate-700 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {/* Export Buttons */}
          <div className="space-y-2 border-t border-slate-900/[0.07] pt-4 dark:border-white/[0.07]">
            <button
              type="button"
              disabled={exporting || aiRunning}
              onClick={() => void handleDownloadSingle()}
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-sm font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:opacity-50"
            >
              {exporting ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
              <span>
                {locale === 'zh'
                  ? `下载单张电子证件照 (${exportCap === 'png' ? 'PNG' : `JPG ${exportCap}`})`
                  : `Download Single ID Photo`}
              </span>
            </button>

            <button
              type="button"
              disabled={exporting || aiRunning}
              onClick={() => void handleDownloadSheet()}
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-2.5 text-xs font-semibold text-white shadow-sm hover:bg-blue-700 disabled:opacity-50"
            >
              <Printer className="h-4 w-4" />
              <span>
                {locale === 'zh'
                  ? `下载 6 寸冲印排版图（含 ${sheetInfo.count} 张）`
                  : `Download 4×6" Print Sheet (${sheetInfo.count} pcs)`}
              </span>
            </button>

            <div className="grid grid-cols-2 gap-2 empty:hidden">
              <MobileSaveToVaultButton
                sourceToolId="id-photo"
                resetKey={`single-${file.name}-${presetId}-${bgId}-${customColor}-${zoom}-${offsetX}-${offsetY}-${brightness}-${exportCap}-${useCutout}`}
                disabled={exporting || aiRunning}
                labelZh="保存单张本地"
                labelEn="Save Photo"
                className="w-full"
                getFiles={async () => {
                  setExportWarning(null);
                  const res = await buildSingleExportBlob();
                  if (!res) return [];
                  if (res.exceededCap && res.maxKb) {
                    setExportWarning(
                      locale === 'zh'
                        ? `最低画质下仍为 ${formatBytes(res.blob.size)}（超出 ${res.maxKb}KB 上限），建议改选更小尺寸规格或换纯色背景。`
                        : `Even at minimum JPEG quality the file is ${formatBytes(res.blob.size)} (above the ${res.maxKb}KB cap). Try a smaller size preset or solid background.`
                    );
                  }
                  return [{ blob: res.blob, filename: `${getBaseName(file.name)}-${preset.id}.${res.ext}` }];
                }}
              />
              <MobileSaveToVaultButton
                sourceToolId="id-photo"
                resetKey={`sheet-${file.name}-${presetId}-${bgId}-${customColor}-${zoom}-${offsetX}-${offsetY}-${brightness}-${useCutout}-${showCutGuides}`}
                disabled={exporting || aiRunning || !activePortrait}
                labelZh="保存6寸本地"
                labelEn="Save Sheet"
                className="w-full"
                getFiles={async () => {
                  if (!activePortrait) return [];
                  const single = renderSingleIdCanvas(
                    activePortrait,
                    preset,
                    bgId,
                    customColor,
                    zoom,
                    offsetX,
                    offsetY,
                    brightness,
                    1
                  );
                  let sheet: HTMLCanvasElement | null = null;
                  let count = 0;
                  let blob: Blob | null = null;
                  try {
                    const res = renderSixInchPrintSheet(single, preset, showCutGuides);
                    sheet = res.canvas;
                    count = res.count;
                    const raw = await new Promise<Blob | null>((r) =>
                      sheet!.toBlob((b) => r(b), 'image/jpeg', 0.95)
                    );
                    blob = raw ? await patchJpegDpi300(raw, 300) : null;
                  } finally {
                    single.width = 0;
                    single.height = 0;
                    if (sheet) {
                      sheet.width = 0;
                      sheet.height = 0;
                    }
                  }
                  if (!blob) return [];
                  return [{ blob, filename: `${getBaseName(file.name)}-6inch-${count}pcs.jpg` }];
                }}
              />
            </div>

            {exportWarning && (
              <div className="rounded-xl border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-[11px] font-medium text-amber-800 dark:text-amber-300">
                {exportWarning}
              </div>
            )}

            {lastExportInfo && (
              <p className="flex items-center justify-center gap-1 text-[11px] font-medium text-emerald-600 dark:text-emerald-400">
                <Check className="h-3.5 w-3.5" />
                <span>{lastExportInfo}</span>
              </p>
            )}

            <button
              type="button"
              onClick={handleReset}
              className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-slate-900/[0.08] bg-well-light px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>{locale === 'zh' ? '换一张照片' : 'Choose Another Photo'}</span>
            </button>

            <div className="pt-1">
              <NextToolHandoff
                targetToolIds={['image-compressor', 'image-studio', 'images-to-pdf']}
                disabled={exporting || aiRunning}
                getFiles={async () => {
                  const res = await buildSingleExportBlob();
                  if (!res) return [];
                  return [
                    new File([res.blob], `${getBaseName(file.name)}-${preset.id}.${res.ext}`, {
                      type: res.ext === 'png' ? 'image/png' : 'image/jpeg',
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
