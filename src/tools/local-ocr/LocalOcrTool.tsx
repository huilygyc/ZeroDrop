import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Crop,
  Download,
  FileText,
  Loader2,
  RefreshCw,
  ScanText,
  Sparkles,
  X,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import { openPdfForRender, renderPdfPageToCanvas } from '../../lib/pdf';
import {
  runPaddleOcrOnCanvas,
  runTesseractOcrOnCanvas,
  warmupPaddleOcr,
  type OcrBoxLine,
} from '../../lib/ocr';
import { downloadBlob, formatBytes, getBaseName } from '../../lib/format';
import { FileDropArea } from '../../components/FileDropArea';
import { ProgressBar } from '../../components/ProgressBar';
import { MobileSaveToVaultButton } from '../../components/MobileSaveToVaultButton';
import { useInitialFiles } from '../../hooks/useInitialFiles';

const IMAGE_MIME_BY_EXT: Record<string, string> = {
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  png: 'image/png',
  webp: 'image/webp',
  avif: 'image/avif',
  gif: 'image/gif',
  bmp: 'image/bmp',
  svg: 'image/svg+xml',
};

function ensureImageTypedBlob(file: File): Blob {
  if (file.type && file.type.startsWith('image/')) return file;
  const ext = file.name.split('.').pop()?.toLowerCase() || '';
  const guessed = IMAGE_MIME_BY_EXT[ext];
  return guessed ? file.slice(0, file.size, guessed) : file;
}

async function decodeImageFileToCanvas(file: File): Promise<HTMLCanvasElement> {
  const typedBlob = ensureImageTypedBlob(file);
  const maxSide =
    typeof window !== 'undefined' && window.innerWidth <= 768 ? 2200 : 3600;

  const paintToCanvas = (source: CanvasImageSource, w: number, h: number) => {
    const scale = Math.max(w, h) > maxSide ? maxSide / Math.max(w, h) : 1;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Canvas 2D context unavailable');
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(source, 0, 0, canvas.width, canvas.height);
    return canvas;
  };

  if (typeof createImageBitmap === 'function') {
    let bitmap: ImageBitmap | null = null;
    try {
      bitmap = await Promise.race([
        createImageBitmap(typedBlob),
        new Promise<never>((_, reject) =>
          setTimeout(() => reject(new Error('Image decode timeout')), 10000)
        ),
      ]);
      if (bitmap.width > 0 && bitmap.height > 0) {
        return paintToCanvas(bitmap, bitmap.width, bitmap.height);
      }
    } catch {
      // Fallback to HTMLImageElement below (handles Android WebView edge formats)
    } finally {
      bitmap?.close();
    }
  }

  return new Promise<HTMLCanvasElement>((resolve, reject) => {
    const url = URL.createObjectURL(typedBlob);
    const img = new Image();
    const timer = setTimeout(() => {
      URL.revokeObjectURL(url);
      reject(new Error('图片解码超时，请换一张 JPG/PNG/WebP 图片重试'));
    }, 12000);
    img.onload = () => {
      clearTimeout(timer);
      URL.revokeObjectURL(url);
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      if (!w || !h) {
        reject(new Error('无法读取该图片尺寸，请检查图片是否损坏'));
        return;
      }
      try {
        resolve(paintToCanvas(img, w, h));
      } catch (err) {
        reject(err);
      }
    };
    img.onerror = () => {
      clearTimeout(timer);
      URL.revokeObjectURL(url);
      reject(new Error('当前浏览器/系统不支持解码该图片格式，建议先转换为 PNG/JPG 后识别'));
    };
    img.src = url;
  });
}

type OcrEngineMode = 'ppocr-v4' | 'tesseract-jpn';

interface CropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

export default function LocalOcrTool({
  initialFiles,
  onConsumeInitialFiles,
}: ToolComponentProps) {
  const { locale, t } = useLanguage();
  const [file, setFile] = useState<File | null>(null);
  const [isPdf, setIsPdf] = useState(false);
  const [engineMode, setEngineMode] = useState<OcrEngineMode>('ppocr-v4');
  const [minConfidence, setMinConfidence] = useState<number>(50);
  const [cropMode, setCropMode] = useState<boolean>(false);
  const [cropRect, setCropRect] = useState<CropRect | null>(null);

  const [imageLoading, setImageLoading] = useState(false);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState(0);
  const [statusLabel, setStatusLabel] = useState('');
  const [detectedLines, setDetectedLines] = useState<OcrBoxLine[]>([]);
  const [extractedText, setExtractedText] = useState('');
  const [usedCompatEngine, setUsedCompatEngine] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copiedLineIdx, setCopiedLineIdx] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  const baseCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement>(null);
  const resultPanelRef = useRef<HTMLDivElement>(null);
  const loadSeqRef = useRef(0);
  const isDraggingCropRef = useRef(false);
  const cropStartRef = useRef<{ x: number; y: number } | null>(null);

  const releaseBaseCanvas = useCallback(() => {
    if (baseCanvasRef.current) {
      baseCanvasRef.current.width = 0;
      baseCanvasRef.current.height = 0;
      baseCanvasRef.current = null;
    }
  }, []);

  useEffect(() => () => releaseBaseCanvas(), [releaseBaseCanvas]);

  const paintPreview = useCallback(
    (lines: OcrBoxLine[], activeCrop: CropRect | null) => {
      const base = baseCanvasRef.current;
      const out = previewCanvasRef.current;
      if (!base || !out) return;

      out.width = base.width;
      out.height = base.height;
      const ctx = out.getContext('2d');
      if (!ctx) return;

      ctx.clearRect(0, 0, out.width, out.height);
      ctx.drawImage(base, 0, 0);

      const strokeBase = Math.max(2, Math.round(Math.max(out.width, out.height) / 380));

      // Draw detected PP-OCRv4 text bounding boxes
      for (const line of lines) {
        if (!line.box || line.box.length < 4) continue;
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(line.box[0][0], line.box[0][1]);
        ctx.lineTo(line.box[1][0], line.box[1][1]);
        ctx.lineTo(line.box[2][0], line.box[2][1]);
        ctx.lineTo(line.box[3][0], line.box[3][1]);
        ctx.closePath();
        ctx.fillStyle = 'rgba(16, 185, 129, 0.16)';
        ctx.fill();
        ctx.strokeStyle = '#10B981';
        ctx.lineWidth = strokeBase;
        ctx.stroke();
        ctx.restore();
      }

      // Draw optional user region crop rectangle
      if (activeCrop && Math.abs(activeCrop.w) > 4 && Math.abs(activeCrop.h) > 4) {
        const rx = activeCrop.w < 0 ? activeCrop.x + activeCrop.w : activeCrop.x;
        const ry = activeCrop.h < 0 ? activeCrop.y + activeCrop.h : activeCrop.y;
        const rw = Math.abs(activeCrop.w);
        const rh = Math.abs(activeCrop.h);

        ctx.save();
        ctx.fillStyle = 'rgba(15, 23, 42, 0.35)';
        ctx.fillRect(0, 0, out.width, ry);
        ctx.fillRect(0, ry + rh, out.width, out.height - ry - rh);
        ctx.fillRect(0, ry, rx, rh);
        ctx.fillRect(rx + rw, ry, out.width - rx - rw, rh);

        ctx.strokeStyle = '#3B82F6';
        ctx.lineWidth = strokeBase * 1.25;
        ctx.setLineDash([8, 6]);
        ctx.strokeRect(rx, ry, rw, rh);
        ctx.restore();
      }
    },
    []
  );

  useEffect(() => {
    paintPreview(detectedLines, cropRect);
  }, [detectedLines, cropRect, paintPreview]);

  const loadFiles = useCallback(
    async (incoming: File[]) => {
      const f = incoming[0];
      if (!f) return;
      const seq = ++loadSeqRef.current;
      releaseBaseCanvas();
      setError(null);
      setExtractedText('');
      setDetectedLines([]);
      setUsedCompatEngine(false);
      setCropRect(null);
      setCropMode(false);
      setProgress(0);
      setImageLoading(true);
      warmupPaddleOcr();

      const pdf = f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf');
      setFile(f);
      setIsPdf(pdf);

      try {
        let canvas: HTMLCanvasElement;
        if (pdf) {
          const bytes = new Uint8Array(await f.arrayBuffer());
          const doc = await openPdfForRender(bytes);
          try {
            const rendered = await renderPdfPageToCanvas(doc, 1, 1.8, 2200);
            canvas = rendered.canvas;
          } finally {
            await doc.destroy();
          }
        } else {
          canvas = await decodeImageFileToCanvas(f);
        }
        if (seq !== loadSeqRef.current) {
          canvas.width = 0;
          canvas.height = 0;
          return;
        }
        baseCanvasRef.current = canvas;
        requestAnimationFrame(() => paintPreview([], null));
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === loadSeqRef.current) {
          setImageLoading(false);
        }
      }
    },
    [paintPreview, releaseBaseCanvas]
  );

  useInitialFiles(initialFiles, onConsumeInitialFiles, (files) => {
    void loadFiles(files);
  });

  // Ctrl+V / ⌘V instant screenshot paste (ignored while OCR is actively running to prevent canvas clobber)
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (running) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT')) return;
      for (const item of Array.from(e.clipboardData?.items || [])) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) {
            void loadFiles([f]);
            break;
          }
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [loadFiles, running]);

  const toCanvasCoords = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const c = previewCanvasRef.current!;
    const rect = c.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * c.width,
      y: ((e.clientY - rect.top) / rect.height) * c.height,
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!cropMode || !previewCanvasRef.current) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const pt = toCanvasCoords(e);
    isDraggingCropRef.current = true;
    cropStartRef.current = pt;
    setCropRect({ x: pt.x, y: pt.y, w: 0, h: 0 });
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isDraggingCropRef.current || !cropStartRef.current) return;
    const pt = toCanvasCoords(e);
    setCropRect({
      x: cropStartRef.current.x,
      y: cropStartRef.current.y,
      w: pt.x - cropStartRef.current.x,
      h: pt.y - cropStartRef.current.y,
    });
  };

  const handlePointerUp = () => {
    if (!isDraggingCropRef.current) return;
    isDraggingCropRef.current = false;
    cropStartRef.current = null;
    setCropRect((prev) => {
      if (!prev || Math.abs(prev.w) < 12 || Math.abs(prev.h) < 12) return null;
      return prev;
    });
  };

  const getActiveImageCanvas = (): { canvas: HTMLCanvasElement; offsetX: number; offsetY: number } => {
    const base = baseCanvasRef.current!;
    if (!cropRect || Math.abs(cropRect.w) < 12 || Math.abs(cropRect.h) < 12) {
      return { canvas: base, offsetX: 0, offsetY: 0 };
    }
    const rx = Math.max(0, Math.round(cropRect.w < 0 ? cropRect.x + cropRect.w : cropRect.x));
    const ry = Math.max(0, Math.round(cropRect.h < 0 ? cropRect.y + cropRect.h : cropRect.y));
    const rw = Math.min(base.width - rx, Math.round(Math.abs(cropRect.w)));
    const rh = Math.min(base.height - ry, Math.round(Math.abs(cropRect.h)));

    const sub = document.createElement('canvas');
    sub.width = Math.max(1, rw);
    sub.height = Math.max(1, rh);
    const ctx = sub.getContext('2d')!;
    ctx.drawImage(base, rx, ry, rw, rh, 0, 0, rw, rh);
    return { canvas: sub, offsetX: rx, offsetY: ry };
  };

  const runOcr = async () => {
    if (!file || running || imageLoading) return;
    if (!baseCanvasRef.current) {
      setError(
        locale === 'zh'
          ? '图片尚未解析完成或格式不受支持，请点击右上角重置并重新上传 JPG/PNG/WebP 图片。'
          : 'Image could not be decoded. Please reset and upload a JPG/PNG/WebP image.'
      );
      return;
    }

    setRunning(true);
    setError(null);
    setDetectedLines([]);
    setUsedCompatEngine(false);
    setProgress(4);
    setStatusLabel(
      locale === 'zh' ? '正在启动本地离线识别引擎...' : 'Starting local OCR engine...'
    );
    // Guarantee the browser paints the active spinner & progress bar before ONNX/WASM runs (prevents perceived freeze on Android)
    await new Promise<void>((resolve) => setTimeout(resolve, 60));

    try {
      if (engineMode === 'ppocr-v4') {
        const stageText = (stage: string, detail?: string) => {
          if (stage === 'compat-fallback') {
            return locale === 'zh'
              ? '当前系统不支持 WASM SIMD，已自动切换为兼容识字引擎（中英双语）...'
              : 'WASM SIMD unavailable on this device — switching to compatibility OCR engine...';
          }
          if (stage === 'downloading') {
            return locale === 'zh'
              ? '加载本地 OCR 识字模型（首次需数秒，离线可用）...'
              : 'Loading local OCR models (cached for offline use)...';
          }
          if (stage === 'initializing') {
            return locale === 'zh' ? '正在初始化本地推理引擎...' : 'Initializing local OCR engine...';
          }
          if (stage === 'detecting') {
            return locale === 'zh' ? '正在检测图片中的文字区域 (DBNet)...' : 'Detecting text regions (DBNet)...';
          }
          return locale === 'zh'
            ? `正在高精度识别中英文文字${detail ? ` (${detail} 行)` : ''}...`
            : `Recognizing text lines${detail ? ` (${detail})` : ''}...`;
        };

        if (isPdf) {
          const bytes = new Uint8Array(await file.arrayBuffer());
          const doc = await openPdfForRender(bytes);
          try {
            const maxPages = Math.min(doc.numPages, 15);
            const allTextChunks: string[] = [];
            let page1Lines: OcrBoxLine[] = [];

            for (let p = 1; p <= maxPages; p++) {
              const { canvas } = await renderPdfPageToCanvas(doc, p, 1.8, 1800);
              try {
                const res = await runPaddleOcrOnCanvas(
                  canvas,
                  minConfidence / 100,
                  (pct, st, detail) => {
                    const overall = Math.round(((p - 1 + pct / 100) / maxPages) * 100);
                    setProgress(Math.max(5, Math.min(99, overall)));
                    setStatusLabel(`${stageText(st, detail)} · 第 ${p}/${maxPages} 页`);
                  }
                );
                if (res.engine === 'tesseract') setUsedCompatEngine(true);
                if (p === 1) {
                  // Scale OCR boxes from OCR canvas dimensions to preview baseCanvas dimensions so green overlays align exactly!
                  const baseC = baseCanvasRef.current;
                  const sx = baseC && canvas.width > 0 ? baseC.width / canvas.width : 1;
                  const sy = baseC && canvas.height > 0 ? baseC.height / canvas.height : 1;
                  page1Lines =
                    Math.abs(sx - 1) > 0.001 || Math.abs(sy - 1) > 0.001
                      ? res.lines.map((ln) => ({
                          ...ln,
                          box: [
                            [ln.box[0][0] * sx, ln.box[0][1] * sy],
                            [ln.box[1][0] * sx, ln.box[1][1] * sy],
                            [ln.box[2][0] * sx, ln.box[2][1] * sy],
                            [ln.box[3][0] * sx, ln.box[3][1] * sy],
                          ] as OcrBoxLine['box'],
                        }))
                      : res.lines;
                }
                if (res.text) {
                  allTextChunks.push(maxPages > 1 ? `--- Page ${p} ---\n${res.text}` : res.text);
                }
              } finally {
                canvas.width = 0;
                canvas.height = 0;
              }
            }
            setDetectedLines(page1Lines);
            setExtractedText(allTextChunks.join('\n\n'));
          } finally {
            await doc.destroy();
          }
        } else {
          const { canvas, offsetX, offsetY } = getActiveImageCanvas();
          const isTempCrop = canvas !== baseCanvasRef.current;
          try {
            const res = await runPaddleOcrOnCanvas(
              canvas,
              minConfidence / 100,
              (pct, st, detail) => {
                setProgress(pct);
                setStatusLabel(stageText(st, detail));
              }
            );
            if (res.engine === 'tesseract') setUsedCompatEngine(true);
            // Shift detected boxes back into full-image coordinates when cropped
            const shiftedLines: OcrBoxLine[] = res.lines.map((line) => ({
              ...line,
              box: line.box.map(([x, y]) => [x + offsetX, y + offsetY]) as OcrBoxLine['box'],
            }));
            setDetectedLines(shiftedLines);
            setExtractedText(res.text);
            if (!res.text) {
              setError(
                locale === 'zh'
                  ? '未检测到清晰文字，可尝试调低“过滤杂讯置信度阈值”或先框选文字区域重试。'
                  : 'No readable text detected. Try lowering the confidence threshold or selecting the text region.'
              );
            }
          } finally {
            if (isTempCrop) {
              canvas.width = 0;
              canvas.height = 0;
            }
          }
        }
        setProgress(100);
      } else {
        // Dedicated Japanese + English mode via Tesseract.js (also Android 7-9 non-SIMD compatible)
        const { canvas, offsetX, offsetY } = getActiveImageCanvas();
        const isTempCrop = canvas !== baseCanvasRef.current;
        try {
          const res = await runTesseractOcrOnCanvas(
            canvas,
            'jpn+eng',
            0.25,
            (pct, st) => {
              setProgress(pct);
              setStatusLabel(
                st === 'recognizing'
                  ? locale === 'zh'
                    ? '正在识别日语 / 英文文字...'
                    : 'Recognizing Japanese / English text...'
                  : locale === 'zh'
                    ? '正在加载日语 OCR 模型...'
                    : 'Loading Japanese OCR model...'
              );
            }
          );
          const shiftedLines: OcrBoxLine[] = res.lines.map((line) => ({
            ...line,
            box: line.box.map(([x, y]) => [x + offsetX, y + offsetY]) as OcrBoxLine['box'],
          }));
          setDetectedLines(shiftedLines);
          setExtractedText(res.text);
          setProgress(100);
        } finally {
          if (isTempCrop) {
            canvas.width = 0;
            canvas.height = 0;
          }
        }
      }

      if (typeof window !== 'undefined' && window.innerWidth < 1024) {
        setTimeout(() => {
          resultPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 120);
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setRunning(false);
    }
  };

  const handleCopyText = async () => {
    if (!extractedText) return;
    try {
      await navigator.clipboard.writeText(extractedText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore
    }
  };

  const handleCopyLine = async (text: string, idx: number) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedLineIdx(idx);
      setTimeout(() => setCopiedLineIdx((cur) => (cur === idx ? null : cur)), 1400);
    } catch {
      // ignore
    }
  };

  const handleDownloadTxt = () => {
    if (!extractedText || !file) return;
    downloadBlob(
      new Blob([extractedText], { type: 'text/plain;charset=utf-8' }),
      `${getBaseName(file.name)}-ocr.txt`
    );
  };

  const txtBlob = useMemo(
    () =>
      extractedText
        ? new Blob([extractedText], { type: 'text/plain;charset=utf-8' })
        : null,
    [extractedText]
  );

  const handleReset = () => {
    loadSeqRef.current++;
    releaseBaseCanvas();
    setFile(null);
    setImageLoading(false);
    setDetectedLines([]);
    setExtractedText('');
    setUsedCompatEngine(false);
    setCropRect(null);
    setCropMode(false);
    setError(null);
    setProgress(0);
  };

  if (!file) {
    return (
      <div className="mx-auto max-w-3xl">
        <FileDropArea
          accept="image/*,application/pdf,.pdf,.avif,.webp,.bmp"
          onFiles={(f) => void loadFiles(f)}
          title={
            locale === 'zh'
              ? '拖入截图/游戏界面/文档/扫描 PDF，或直接按 Ctrl+V / ⌘V 粘贴'
              : 'Drop any screenshot, game UI, photo, or scanned PDF — or press Ctrl+V / ⌘V'
          }
          subtitle={
            locale === 'zh'
              ? '升级内置 PaddleOCR v4（DBNet 检测 + SVTR 识别）神经网络：无惧深色背景、复杂插画、艺术字与中英混排，100% 本地离线运行'
              : 'Powered by local PaddleOCR v4 (DBNet + SVTR neural ONNX models) — accurately reads complex dark UIs, game screenshots, posters, and Chinese/English text'
          }
        />
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      {/* Left Preview Canvas with Bounding Boxes & Region Crop */}
      <div className="space-y-4 lg:col-span-6">
        <div className="zd-panel space-y-4 p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold text-slate-900 dark:text-white">
                {file.name}
              </p>
              <p className="font-mono text-xs text-slate-500">
                {formatBytes(file.size)}
                {detectedLines.length > 0
                  ? locale === 'zh'
                    ? ` · 检测到 ${detectedLines.length} 处文字框`
                    : ` · ${detectedLines.length} text regions`
                  : ''}
              </p>
            </div>
            <div className="flex items-center gap-1.5">
              {!isPdf && (
                <button
                  type="button"
                  disabled={running}
                  onClick={() => {
                    setCropMode((v) => !v);
                    if (cropMode) setCropRect(null);
                  }}
                  className={`inline-flex items-center gap-1 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                    cropMode
                      ? 'border-blue-600 bg-blue-600 text-white'
                      : 'border-slate-900/10 bg-well-light text-slate-700 hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200'
                  }`}
                >
                  <Crop className="h-3.5 w-3.5" />
                  <span>{locale === 'zh' ? '框选区域' : 'Select Area'}</span>
                </button>
              )}
              {cropRect && (
                <button
                  type="button"
                  onClick={() => setCropRect(null)}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-well-light px-2 py-1.5 text-xs text-slate-600 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-300"
                  title={locale === 'zh' ? '取消框选' : 'Clear area'}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
              <button
                type="button"
                disabled={running}
                onClick={handleReset}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-900/[0.08] bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-600 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-300"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>{t.common.reset}</span>
              </button>
            </div>
          </div>

          {cropMode && (
            <p className="rounded-lg bg-blue-500/10 px-3 py-1.5 text-[11px] font-medium text-blue-700 dark:text-blue-300">
              {locale === 'zh'
                ? '直接在下方图片上按住左键拖出想要识别的局部区域（再点识别即可只识别框内文字）。'
                : 'Drag directly on the image below to select a specific region to OCR.'}
            </p>
          )}

          <div className="relative flex min-h-[260px] items-center justify-center overflow-hidden rounded-xl border border-slate-900/[0.07] bg-well-light p-2 dark:border-white/[0.07] dark:bg-well-dark">
            {imageLoading && (
              <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-well-light/85 text-xs font-medium text-slate-600 dark:bg-well-dark/85 dark:text-slate-300">
                <Loader2 className="h-5 w-5 animate-spin text-blue-500" />
                <span>{locale === 'zh' ? '正在解析图片...' : 'Decoding image...'}</span>
              </div>
            )}
            <canvas
              ref={previewCanvasRef}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              className={`max-h-[460px] max-w-full rounded object-contain shadow-sm ${
                cropMode ? 'cursor-crosshair touch-none' : ''
              }`}
            />
          </div>

          {/* Engine / Language Selector */}
          <div className="grid grid-cols-2 gap-2">
            <button
              type="button"
              disabled={running}
              onClick={() => setEngineMode('ppocr-v4')}
              className={`rounded-xl border px-3 py-2 text-left text-xs transition-colors ${
                engineMode === 'ppocr-v4'
                  ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:border-blue-400 dark:bg-blue-500/20 dark:text-blue-300'
                  : 'border-slate-900/[0.08] bg-well-light text-slate-600 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
              }`}
            >
              <div className="font-semibold">
                {locale === 'zh' ? 'PaddleOCR v4（推荐）' : 'PaddleOCR v4 (Best)'}
              </div>
              <div className="text-[10px] opacity-75">
                {locale === 'zh' ? '中英混排 · 复杂图/游戏图高准度' : 'CN + EN · Complex UIs & Photos'}
              </div>
            </button>
            <button
              type="button"
              disabled={running}
              onClick={() => setEngineMode('tesseract-jpn')}
              className={`rounded-xl border px-3 py-2 text-left text-xs transition-colors ${
                engineMode === 'tesseract-jpn'
                  ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:border-blue-400 dark:bg-blue-500/20 dark:text-blue-300'
                  : 'border-slate-900/[0.08] bg-well-light text-slate-600 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
              }`}
            >
              <div className="font-semibold">日本語 / EN (Tesseract)</div>
              <div className="text-[10px] opacity-75">
                {locale === 'zh' ? '日语文档专用模式' : 'Japanese & Latin docs'}
              </div>
            </button>
          </div>

          {/* Confidence Filter Slider */}
          {engineMode === 'ppocr-v4' && (
            <div>
              <div className="mb-1 flex justify-between text-xs">
                <span className="font-medium text-slate-600 dark:text-slate-300">
                  {locale === 'zh' ? '过滤杂讯置信度阈值' : 'Confidence Filter'}
                </span>
                <span className="font-mono text-slate-500">{minConfidence}%</span>
              </div>
              <input
                type="range"
                min={20}
                max={90}
                step={5}
                value={minConfidence}
                disabled={running}
                onChange={(e) => setMinConfidence(Number(e.target.value))}
                className="zd-range"
              />
            </div>
          )}

          <button
            type="button"
            disabled={running || imageLoading}
            onClick={() => void runOcr()}
            className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-3 text-sm font-semibold text-white shadow-sm transition-opacity hover:bg-blue-700 disabled:opacity-65"
          >
            {running || imageLoading ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <ScanText className="h-4 w-4" />
            )}
            <span>
              {imageLoading
                ? locale === 'zh'
                  ? '正在解析图片...'
                  : 'Decoding image...'
                : running
                  ? locale === 'zh'
                    ? `本地识字中 ${progress}%...`
                    : `Extracting ${progress}%...`
                  : cropRect
                    ? locale === 'zh'
                      ? '识别框选区域文字'
                      : 'Extract Selected Area'
                    : locale === 'zh'
                      ? '开始本地高精度识字'
                      : 'Extract Text Locally'}
            </span>
          </button>

          {running && (
            <div className="rounded-xl border border-blue-500/20 bg-blue-500/[0.05] p-3.5">
              <ProgressBar percent={progress} label={statusLabel} />
            </div>
          )}

          {error && (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/[0.07] p-3 text-xs text-rose-700 dark:text-rose-300">
              {error}
            </div>
          )}
        </div>
      </div>

      {/* Right Extracted Text & Confidence Lines */}
      <div ref={resultPanelRef} className="space-y-4 lg:col-span-6">
        <div className="zd-panel flex h-full flex-col p-4 sm:p-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <FileText className="h-4 w-4 text-blue-500" />
              <span className="text-xs font-semibold text-slate-900 dark:text-white">
                {locale === 'zh' ? '识别结果（可直接编辑）' : 'Extracted Text (Editable)'}
              </span>
              {extractedText && (
                <span className="rounded-md bg-emerald-500/12 px-2 py-0.5 font-mono text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                  {extractedText.length} {locale === 'zh' ? '字' : 'chars'}
                </span>
              )}
              {usedCompatEngine && (
                <span className="rounded-md bg-amber-500/12 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                  {locale === 'zh' ? '旧机型兼容引擎' : 'Compat Engine'}
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={!extractedText}
                onClick={() => void handleCopyText()}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-900/[0.08] bg-well-light px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-200/70 disabled:opacity-40 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
              >
                {copied ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-500" />
                    <span>{t.common.copied}</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    <span>{locale === 'zh' ? '复制全文' : 'Copy All'}</span>
                  </>
                )}
              </button>
              <button
                type="button"
                disabled={!extractedText}
                onClick={handleDownloadTxt}
                className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-40"
              >
                <Download className="h-3.5 w-3.5" />
                <span>.TXT</span>
              </button>
              {txtBlob && file && (
                <MobileSaveToVaultButton
                  sourceToolId="local-ocr"
                  blob={txtBlob}
                  filename={`${getBaseName(file.name)}-ocr.txt`}
                  compact
                />
              )}
            </div>
          </div>

          {extractedText ? (
            <div className="flex flex-1 flex-col space-y-3">
              <textarea
                value={extractedText}
                onChange={(e) => setExtractedText(e.target.value)}
                rows={12}
                className="min-h-[240px] w-full flex-1 resize-y rounded-xl border border-slate-900/10 bg-well-light p-4 font-sans text-sm leading-relaxed text-slate-900 focus:border-blue-500 focus:outline-none dark:border-white/10 dark:bg-well-dark dark:text-slate-100"
              />

              {/* Per-line clickable confidence chips */}
              {detectedLines.length > 0 && (
                <div>
                  <p className="mb-1.5 text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                    {locale === 'zh'
                      ? '逐行结果（点击单行一键复制）'
                      : 'Detected Lines (click any line to copy)'}
                  </p>
                  <div className="max-h-48 space-y-1.5 overflow-y-auto pr-1">
                    {detectedLines.map((line, idx) => (
                      <button
                        key={idx}
                        type="button"
                        onClick={() => void handleCopyLine(line.text, idx)}
                        className="flex w-full items-center justify-between gap-2 rounded-lg border border-slate-900/[0.06] bg-well-light/70 px-3 py-1.5 text-left text-xs hover:border-blue-500/40 dark:border-white/[0.06] dark:bg-well-dark"
                      >
                        <span className="truncate font-medium text-slate-800 dark:text-slate-100">
                          {line.text}
                        </span>
                        <span className="shrink-0 font-mono text-[10px] text-emerald-600 dark:text-emerald-400">
                          {copiedLineIdx === idx
                            ? '✓'
                            : `${Math.round(line.confidence * 100)}%`}
                        </span>
                      </button>
                    ))}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="flex min-h-[340px] flex-1 flex-col items-center justify-center rounded-xl border border-dashed border-slate-900/10 bg-well-light/50 p-8 text-center dark:border-white/10 dark:bg-well-dark/50">
              <Sparkles className="mb-2.5 h-7 w-7 text-slate-400" />
              <p className="text-xs font-medium text-slate-600 dark:text-slate-300">
                {locale === 'zh'
                  ? '点击「开始本地高精度识字」，自动框出文字区域并精准提取'
                  : 'Click "Extract Text Locally" to detect bounding boxes and extract text'}
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
