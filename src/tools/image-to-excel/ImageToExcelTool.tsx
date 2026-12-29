import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  ArrowLeftRight,
  Check,
  ChevronLeft,
  ChevronRight,
  Copy,
  Crop,
  Download,
  Eye,
  EyeOff,
  FileSpreadsheet,
  Grid2x2Check,
  Loader2,
  Plus,
  RefreshCw,
  RotateCcw,
  Sparkles,
  Table2,
  Trash2,
  X,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import { openPdfForRender, renderPdfPageToCanvas } from '../../lib/pdf';
import { runPaddleOcrOnCanvas, supportsWasmSimd, warmupPaddleOcr, type OcrBoxLine } from '../../lib/ocr';
import { auditSpreadsheetCell, renderBoxZoomDataUrl } from '../../lib/ocrAudit';
import {
  autoRectifyTableCanvas,
  buildCsvBlob,
  buildTsvText,
  buildXlsxBlob,
  colIndexToLetters,
  createBorderErasedCanvas,
  detectTableGridLines,
  enhancePaperContrastForOcr,
  reconstructTableFromOcr,
  type TableGridLines,
} from '../../lib/imageToExcel';
import { downloadBlob, formatBytes, getBaseName } from '../../lib/format';
import { FileDropArea } from '../../components/FileDropArea';
import { ProgressBar } from '../../components/ProgressBar';
import { MobileSaveToVaultButton } from '../../components/MobileSaveToVaultButton';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';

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

async function decodeImageFileToCanvas(file: File, locale: 'zh' | 'en'): Promise<HTMLCanvasElement> {
  const typedBlob = ensureImageTypedBlob(file);
  const maxSide =
    typeof window !== 'undefined' && window.innerWidth <= 768 ? 2200 : 3400;

  const paintToCanvas = (source: CanvasImageSource, w: number, h: number) => {
    const scale = Math.max(w, h) > maxSide ? maxSide / Math.max(w, h) : 1;
    const canvas = document.createElement('canvas');
    canvas.width = Math.max(1, Math.round(w * scale));
    canvas.height = Math.max(1, Math.round(h * scale));
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) {
      canvas.width = 0;
      canvas.height = 0;
      throw new Error('Canvas 2D context unavailable');
    }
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
      // Fallback to HTMLImageElement below
    } finally {
      bitmap?.close();
    }
  }

  return new Promise<HTMLCanvasElement>((resolve, reject) => {
    const url = URL.createObjectURL(typedBlob);
    const img = new Image();
    const timer = setTimeout(() => {
      URL.revokeObjectURL(url);
      reject(
        new Error(
          locale === 'zh'
            ? '图片解码超时，请换一张 JPG/PNG/WebP 图片重试'
            : 'Image decode timed out. Please try a JPG/PNG/WebP image.'
        )
      );
    }, 12000);
    img.onload = () => {
      clearTimeout(timer);
      URL.revokeObjectURL(url);
      const w = img.naturalWidth || img.width;
      const h = img.naturalHeight || img.height;
      if (!w || !h) {
        reject(
          new Error(
            locale === 'zh'
              ? '无法读取该图片尺寸，请检查图片是否损坏'
              : 'Unable to read image dimensions. The file may be corrupted.'
          )
        );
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
      reject(
        new Error(
          locale === 'zh'
            ? '当前浏览器/系统不支持解码该图片格式，建议先转换为 PNG/JPG 后识别'
            : 'This browser cannot decode this image format. Convert to PNG/JPG and try again.'
        )
      );
    };
    img.src = url;
  });
}

interface CropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface RecognitionSnapshot {
  lines: OcrBoxLine[];
  gridLines: TableGridLines;
  imgW: number;
  imgH: number;
  offsetX: number;
  offsetY: number;
}

export default function ImageToExcelTool({
  initialFiles,
  onConsumeInitialFiles,
}: ToolComponentProps) {
  const { locale, t } = useLanguage();
  const [fileQueue, setFileQueue] = useState<File[]>([]);
  const [activeFileIdx, setActiveFileIdx] = useState(0);
  const [file, setFile] = useState<File | null>(null);
  const [isPdf, setIsPdf] = useState(false);
  const [pdfPage, setPdfPage] = useState(1);
  const [pdfTotalPages, setPdfTotalPages] = useState(1);

  const [imageLoading, setImageLoading] = useState(false);
  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState(0);
  const [statusLabel, setStatusLabel] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [usedCompatEngine, setUsedCompatEngine] = useState(false);
  const [elapsedMs, setElapsedMs] = useState<number | null>(null);

  // Crop & Preview Overlay State
  const [cropMode, setCropMode] = useState(false);
  const [cropRect, setCropRect] = useState<CropRect | null>(null);
  const [showOverlay, setShowOverlay] = useState(true);

  // Recognition & Layout Tuning
  const [minConfidence, setMinConfidence] = useState(30);
  const [colGapSensitivity, setColGapSensitivity] = useState(1.0);
  const [useDetectedBorders, setUseDetectedBorders] = useState(true);
  const [autoDeskew, setAutoDeskew] = useState(true);
  const [wasAutoRectified, setWasAutoRectified] = useState(false);

  // Table Data & Export Options
  const [snapshot, setSnapshot] = useState<RecognitionSnapshot | null>(null);
  const [rows, setRows] = useState<string[][]>([]);
  const [cellConfidences, setCellConfidences] = useState<Array<Array<number | undefined>>>([]);
  const [cellBoxes, setCellBoxes] = useState<Array<Array<OcrBoxLine['box'] | undefined>>>([]);
  const [focusedCell, setFocusedCell] = useState<{ r: number; c: number } | null>(null);
  const [focusedCellZoomUrl, setFocusedCellZoomUrl] = useState<string | null>(null);
  const [colDividers, setColDividers] = useState<number[]>([]);
  const [rowDividers, setRowDividers] = useState<number[]>([]);
  const [hasDetectedBorders, setHasDetectedBorders] = useState(false);
  const [isManuallyEdited, setIsManuallyEdited] = useState(false);
  const [editSeq, setEditSeq] = useState(0);

  const [styleHeader, setStyleHeader] = useState(true);
  const [parseNumbers, setParseNumbers] = useState(true);
  const [zebraRows, setZebraRows] = useState(true);
  const [exportingXlsx, setExportingXlsx] = useState(false);
  const [copiedTsv, setCopiedTsv] = useState(false);

  const baseCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const rectifiedCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement>(null);
  const resultPanelRef = useRef<HTMLDivElement>(null);
  const loadSeqRef = useRef(0);
  const pdfBytesRef = useRef<Uint8Array | null>(null);
  const abortCtrlRef = useRef<AbortController | null>(null);
  const unmountedRef = useRef(false);
  const isDraggingCropRef = useRef(false);
  const cropStartRef = useRef<{ x: number; y: number } | null>(null);

  const releaseRectifiedCanvas = useCallback(() => {
    if (rectifiedCanvasRef.current) {
      rectifiedCanvasRef.current.width = 0;
      rectifiedCanvasRef.current.height = 0;
      rectifiedCanvasRef.current = null;
    }
  }, []);

  const releaseBaseCanvas = useCallback(() => {
    releaseRectifiedCanvas();
    if (baseCanvasRef.current) {
      baseCanvasRef.current.width = 0;
      baseCanvasRef.current.height = 0;
      baseCanvasRef.current = null;
    }
    if (previewCanvasRef.current) {
      previewCanvasRef.current.width = 0;
      previewCanvasRef.current.height = 0;
    }
  }, [releaseRectifiedCanvas]);

  useUnmountCleanup(() => {
    unmountedRef.current = true;
    loadSeqRef.current++;
    abortCtrlRef.current?.abort();
    pdfBytesRef.current = null;
    releaseBaseCanvas();
  });

  const paintPreview = useCallback(
    (
      snap: RecognitionSnapshot | null,
      cDivs: number[],
      rDivs: number[],
      activeCrop: CropRect | null,
      drawOverlay: boolean,
      inCropMode: boolean
    ) => {
      const displaySource =
        !inCropMode && rectifiedCanvasRef.current
          ? rectifiedCanvasRef.current
          : baseCanvasRef.current;
      const out = previewCanvasRef.current;
      if (!displaySource || !out) return;

      out.width = displaySource.width;
      out.height = displaySource.height;
      const ctx = out.getContext('2d');
      if (!ctx) return;

      ctx.clearRect(0, 0, out.width, out.height);
      ctx.drawImage(displaySource, 0, 0);

      const strokeBase = Math.max(2, Math.round(Math.max(out.width, out.height) / 400));
      const showingRectified = !inCropMode && Boolean(rectifiedCanvasRef.current);

      if (drawOverlay && snap && (!inCropMode || !rectifiedCanvasRef.current)) {
        const ox = showingRectified ? 0 : snap.offsetX;
        const oy = showingRectified ? 0 : snap.offsetY;

        // Draw reconstructed table column/row dividers
        ctx.save();
        ctx.strokeStyle = 'rgba(59, 130, 246, 0.75)';
        ctx.lineWidth = Math.max(1.5, strokeBase * 0.85);
        ctx.setLineDash([6, 4]);
        for (const cx of cDivs) {
          ctx.beginPath();
          ctx.moveTo(ox + cx, oy);
          ctx.lineTo(ox + cx, oy + snap.imgH);
          ctx.stroke();
        }
        ctx.strokeStyle = 'rgba(99, 102, 241, 0.5)';
        for (const ry of rDivs) {
          ctx.beginPath();
          ctx.moveTo(ox, oy + ry);
          ctx.lineTo(ox + snap.imgW, oy + ry);
          ctx.stroke();
        }
        ctx.restore();

        // Draw detected OCR boxes
        for (const line of snap.lines) {
          if (!line.box || line.box.length < 4) continue;
          ctx.save();
          ctx.beginPath();
          ctx.moveTo(ox + line.box[0][0], oy + line.box[0][1]);
          ctx.lineTo(ox + line.box[1][0], oy + line.box[1][1]);
          ctx.lineTo(ox + line.box[2][0], oy + line.box[2][1]);
          ctx.lineTo(ox + line.box[3][0], oy + line.box[3][1]);
          ctx.closePath();
          ctx.fillStyle = 'rgba(16, 185, 129, 0.14)';
          ctx.fill();
          ctx.strokeStyle = '#10B981';
          ctx.lineWidth = Math.max(1.5, strokeBase * 0.8);
          ctx.stroke();
          ctx.restore();
        }
      }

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
    paintPreview(snapshot, colDividers, rowDividers, cropRect, showOverlay, cropMode);
  }, [snapshot, colDividers, rowDividers, cropRect, showOverlay, cropMode, paintPreview]);

  // Real-time re-clustering when user adjusts Column Gap Sensitivity or Border Alignment
  const applyReconstruction = useCallback(
    (snap: RecognitionSnapshot, sensitivity: number, useBorders: boolean) => {
      const result = reconstructTableFromOcr(
        snap.lines,
        snap.imgW,
        snap.imgH,
        snap.gridLines,
        sensitivity,
        useBorders
      );
      setRows(result.rows);
      setCellConfidences(result.cellConfidences ?? []);
      setCellBoxes(result.cellBoxes ?? []);
      setFocusedCell(null);
      setFocusedCellZoomUrl(null);
      setColDividers(result.colDividers);
      setRowDividers(result.rowDividers);
      setHasDetectedBorders(result.hasDetectedBorders);
      setIsManuallyEdited(false);
      setEditSeq((s) => s + 1);
    },
    []
  );

  useEffect(() => {
    if (!snapshot || isManuallyEdited) return;
    applyReconstruction(snapshot, colGapSensitivity, useDetectedBorders);
  }, [snapshot, colGapSensitivity, useDetectedBorders, isManuallyEdited, applyReconstruction]);

  const loadSourceCanvas = useCallback(
    async (f: File, targetPage = 1, reuseCachedPdfBytes = false) => {
      const seq = ++loadSeqRef.current;
      abortCtrlRef.current?.abort();
      releaseBaseCanvas();
      if (!reuseCachedPdfBytes) {
        pdfBytesRef.current = null;
      }
      setError(null);
      setSnapshot(null);
      setRows([]);
      setCellConfidences([]);
      setCellBoxes([]);
      setFocusedCell(null);
      setFocusedCellZoomUrl(null);
      setColDividers([]);
      setRowDividers([]);
      setHasDetectedBorders(false);
      setWasAutoRectified(false);
      setIsManuallyEdited(false);
      setUsedCompatEngine(false);
      setElapsedMs(null);
      setCropRect(null);
      setCropMode(false);
      setProgress(0);
      setImageLoading(true);
      // Silently warm up local OCR models while user inspects preview so clicking Recognize is near-instant
      warmupPaddleOcr();

      const pdf = f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf');
      setFile(f);
      setIsPdf(pdf);

      try {
        let canvas: HTMLCanvasElement;
        if (pdf) {
          const bytes =
            reuseCachedPdfBytes && pdfBytesRef.current
              ? pdfBytesRef.current
              : new Uint8Array(await f.arrayBuffer());
          if (seq !== loadSeqRef.current) return;
          pdfBytesRef.current = bytes;
          const doc = await openPdfForRender(bytes);
          try {
            const safePage = Math.max(1, Math.min(doc.numPages, targetPage));
            setPdfTotalPages(doc.numPages);
            setPdfPage(safePage);
            const rendered = await renderPdfPageToCanvas(doc, safePage, 2.0, 2200);
            canvas = rendered.canvas;
          } finally {
            await doc.destroy();
          }
        } else {
          setPdfTotalPages(1);
          setPdfPage(1);
          canvas = await decodeImageFileToCanvas(f, locale);
        }

        if (seq !== loadSeqRef.current) {
          canvas.width = 0;
          canvas.height = 0;
          return;
        }
        baseCanvasRef.current = canvas;
        requestAnimationFrame(() => paintPreview(null, [], [], null, showOverlay, false));
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === loadSeqRef.current) {
          setImageLoading(false);
        }
      }
    },
    [locale, paintPreview, releaseBaseCanvas, showOverlay]
  );

  const loadFiles = useCallback(
    (incoming: File[]) => {
      if (incoming.length === 0) return;
      setFileQueue(incoming);
      setActiveFileIdx(0);
      void loadSourceCanvas(incoming[0], 1);
    },
    [loadSourceCanvas]
  );

  const handleSelectQueueFile = (idx: number) => {
    if (running || imageLoading || idx < 0 || idx >= fileQueue.length || idx === activeFileIdx) {
      return;
    }
    setActiveFileIdx(idx);
    void loadSourceCanvas(fileQueue[idx], 1);
  };

  useInitialFiles(initialFiles, onConsumeInitialFiles, loadFiles);

  // Instant Ctrl+V / ⌘V screenshot paste (ignored while OCR is running or typing in spreadsheet cells)
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (running) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT')) return;
      for (const item of Array.from(e.clipboardData?.items || [])) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) {
            void loadSourceCanvas(f, 1);
            break;
          }
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [loadSourceCanvas, running]);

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
      if (!prev || Math.abs(prev.w) < 16 || Math.abs(prev.h) < 16) return null;
      return prev;
    });
  };

  const getActiveImageCanvas = (): {
    canvas: HTMLCanvasElement;
    offsetX: number;
    offsetY: number;
  } => {
    const base = baseCanvasRef.current!;
    if (!cropRect || Math.abs(cropRect.w) < 16 || Math.abs(cropRect.h) < 16) {
      return { canvas: base, offsetX: 0, offsetY: 0 };
    }
    const x0 = Math.max(0, Math.min(base.width, Math.round(Math.min(cropRect.x, cropRect.x + cropRect.w))));
    const x1 = Math.max(0, Math.min(base.width, Math.round(Math.max(cropRect.x, cropRect.x + cropRect.w))));
    const y0 = Math.max(0, Math.min(base.height, Math.round(Math.min(cropRect.y, cropRect.y + cropRect.h))));
    const y1 = Math.max(0, Math.min(base.height, Math.round(Math.max(cropRect.y, cropRect.y + cropRect.h))));
    const rw = x1 - x0;
    const rh = y1 - y0;
    if (rw < 8 || rh < 8) {
      return { canvas: base, offsetX: 0, offsetY: 0 };
    }

    const sub = document.createElement('canvas');
    sub.width = rw;
    sub.height = rh;
    const ctx = sub.getContext('2d')!;
    ctx.drawImage(base, x0, y0, rw, rh, 0, 0, rw, rh);
    return { canvas: sub, offsetX: x0, offsetY: y0 };
  };

  const runTableRecognition = async () => {
    if (!file || running || imageLoading) return;
    if (!baseCanvasRef.current) {
      setError(
        locale === 'zh'
          ? '图片尚未解析完成或格式不受支持，请重置后重新上传 JPG/PNG/WebP/PDF。'
          : 'Image could not be decoded. Please reset and upload a JPG/PNG/WebP/PDF.'
      );
      return;
    }

    const controller = new AbortController();
    abortCtrlRef.current = controller;
    setRunning(true);
    setError(null);
    setUsedCompatEngine(false);
    setWasAutoRectified(false);
    setElapsedMs(null);
    setProgress(4);
    const t0 = performance.now();
    setStatusLabel(
      locale === 'zh' ? '正在检测表格倾斜角度与边框线条...' : 'Checking table perspective & grid lines...'
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 40));
    if (controller.signal.aborted || unmountedRef.current || !baseCanvasRef.current) {
      if (!unmountedRef.current) setRunning(false);
      return;
    }

    const { canvas: activeCanvas, offsetX, offsetY } = getActiveImageCanvas();
    const isTempCrop = activeCanvas !== baseCanvasRef.current;
    releaseRectifiedCanvas();

    try {
      // 1. Auto-rectify skewed/trapezoidal photographed paper tables (0° digital screenshots are untouched!)
      let workCanvas: HTMLCanvasElement = activeCanvas;
      let rectifiedFlag = false;
      if (autoDeskew) {
        const rectRes = autoRectifyTableCanvas(activeCanvas);
        if (rectRes.rectified) {
          workCanvas = rectRes.canvas;
          rectifiedCanvasRef.current = rectRes.canvas;
          rectifiedFlag = true;
          setWasAutoRectified(true);
          setCropMode(false);
        }
      }

      // 2. Fast pure-TS adaptive visual grid line detection on upright table
      const gridLines = detectTableGridLines(workCanvas);
      setProgress(12);

      const stageText = (stage: string, detail?: string) => {
        if (stage === 'compat-fallback') {
          return locale === 'zh'
            ? '当前系统不支持 WASM SIMD，已自动切换为兼容识表引擎...'
            : 'WASM SIMD unavailable — switching to compatibility OCR engine...';
        }
        if (stage === 'downloading') {
          return locale === 'zh'
            ? '正在加载本地离线 OCR 识别模型...'
            : 'Loading local OCR models...';
        }
        if (stage === 'initializing') {
          return locale === 'zh' ? '正在初始化本地推理引擎...' : 'Initializing OCR engine...';
        }
        if (stage === 'detecting') {
          return locale === 'zh' ? '正在检测表格单元格区域...' : 'Detecting table text cells...';
        }
        return locale === 'zh'
          ? `正在识别单元格内容${detail ? ` (${detail})` : ''}...`
          : `Recognizing cell text${detail ? ` (${detail})` : ''}...`;
      };

      // 3. Prepare OCR-optimized canvas:
      // - Enhance dim photographed paper contrast (auto-skips bright digital screenshots & dark UIs)
      // - On Android 7-9 non-SIMD fallback (Tesseract), erase solid grid lines so borders aren't read as "|" / "["
      const isNonSimd = !supportsWasmSimd();
      const contrastRes = enhancePaperContrastForOcr(workCanvas);
      let ocrCanvas: HTMLCanvasElement = contrastRes.canvas;
      let tempBorderErased: HTMLCanvasElement | null = null;

      if (isNonSimd && (gridLines.horizontal.length > 0 || gridLines.vertical.length > 0)) {
        tempBorderErased = createBorderErasedCanvas(ocrCanvas, gridLines);
        ocrCanvas = tempBorderErased;
      }

      const isMobile = typeof window !== 'undefined' && window.innerWidth <= 768;
      const isDenseTable = gridLines.horizontal.length >= 12 || gridLines.vertical.length >= 7;

      let res: Awaited<ReturnType<typeof runPaddleOcrOnCanvas>>;
      try {
        res = await runPaddleOcrOnCanvas(
          ocrCanvas,
          minConfidence / 100,
          (pct, st, detail) => {
            if (controller.signal.aborted || unmountedRef.current) return;
            setProgress(Math.max(12, Math.min(96, Math.round(12 + pct * 0.84))));
            setStatusLabel(stageText(st, detail));
          },
          {
            tesseractPsm: '6',
            maxDetSide: isMobile ? 1280 : isDenseTable ? 1664 : 1408,
            targetMinDetSide: isDenseTable ? (isMobile ? 1152 : 1408) : undefined,
            splitGridLines: useDetectedBorders ? gridLines : undefined,
            preprocessMode: 'auto',
            signal: controller.signal,
          }
        );
      } finally {
        if (tempBorderErased) {
          tempBorderErased.width = 0;
          tempBorderErased.height = 0;
        }
        if (contrastRes.enhanced && contrastRes.canvas !== workCanvas) {
          contrastRes.canvas.width = 0;
          contrastRes.canvas.height = 0;
        }
      }

      if (controller.signal.aborted || unmountedRef.current) return;
      if (res.engine === 'tesseract') setUsedCompatEngine(true);

      setStatusLabel(
        locale === 'zh' ? '正在聚类行列结构并生成电子表格...' : 'Reconstructing rows & columns...'
      );

      const nextSnap: RecognitionSnapshot = {
        lines: res.lines,
        gridLines,
        imgW: workCanvas.width,
        imgH: workCanvas.height,
        offsetX: rectifiedFlag ? 0 : offsetX,
        offsetY: rectifiedFlag ? 0 : offsetY,
      };
      setSnapshot(nextSnap);
      applyReconstruction(nextSnap, colGapSensitivity, useDetectedBorders);
      setElapsedMs(Math.max(1, Math.round(performance.now() - t0)));
      setProgress(100);

      if (res.lines.length === 0) {
        setError(
          locale === 'zh'
            ? '未在图片中检测到清晰表格文字，请尝试调低“识别置信度阈值”或框选清晰表格区域。'
            : 'No readable table text detected. Try lowering the confidence threshold or cropping tightly around the table.'
        );
      } else if (typeof window !== 'undefined' && window.innerWidth < 1024) {
        setTimeout(() => {
          resultPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 120);
      }
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError') && !unmountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (isTempCrop) {
        activeCanvas.width = 0;
        activeCanvas.height = 0;
      }
      if (abortCtrlRef.current === controller) abortCtrlRef.current = null;
      if (!unmountedRef.current) setRunning(false);
    }
  };

  // ── Spreadsheet Editing Operations ─────────────────────────────────────
  const colCount = rows.length > 0 ? Math.max(...rows.map((r) => r.length)) : 0;

  const riskyCells = useMemo(() => {
    const out: Array<{ r: number; c: number; risk: 'high' | 'medium'; hint: string }> = [];
    rows.forEach((row, rIdx) => {
      row.forEach((val, cIdx) => {
        const conf = cellConfidences[rIdx]?.[cIdx];
        const audited = auditSpreadsheetCell(val, conf);
        if (audited.risk === 'high' || audited.risk === 'medium') {
          out.push({
            r: rIdx,
            c: cIdx,
            risk: audited.risk,
            hint: locale === 'zh' ? audited.hintZh || '' : audited.hintEn || '',
          });
        }
      });
    });
    return out;
  }, [cellConfidences, locale, rows]);

  const handleFocusCell = (rIdx: number, cIdx: number) => {
    setFocusedCell({ r: rIdx, c: cIdx });
    const box = cellBoxes[rIdx]?.[cIdx];
    const srcCanvas = rectifiedCanvasRef.current ?? baseCanvasRef.current;
    if (box && srcCanvas && snapshot) {
      const shiftedBox: OcrBoxLine['box'] = [
        [box[0][0] + snapshot.offsetX, box[0][1] + snapshot.offsetY],
        [box[1][0] + snapshot.offsetX, box[1][1] + snapshot.offsetY],
        [box[2][0] + snapshot.offsetX, box[2][1] + snapshot.offsetY],
        [box[3][0] + snapshot.offsetX, box[3][1] + snapshot.offsetY],
      ];
      setFocusedCellZoomUrl(renderBoxZoomDataUrl(srcCanvas, shiftedBox, 320));
    } else {
      setFocusedCellZoomUrl(null);
    }
  };

  const handleJumpNextRiskyCell = () => {
    if (riskyCells.length === 0) return;
    const curIdx = focusedCell
      ? riskyCells.findIndex((x) => x.r === focusedCell.r && x.c === focusedCell.c)
      : -1;
    const next = riskyCells[(curIdx + 1) % riskyCells.length];
    const el = document.querySelector<HTMLInputElement>(
      `input[data-cell-r="${next.r}"][data-cell-c="${next.c}"]`
    );
    if (el) {
      el.focus();
      el.select();
      el.scrollIntoView({ behavior: 'smooth', block: 'nearest', inline: 'nearest' });
    }
    handleFocusCell(next.r, next.c);
  };

  const updateCell = (rIdx: number, cIdx: number, value: string) => {
    setRows((prev) =>
      prev.map((row, r) => {
        if (r !== rIdx) return row;
        const next = [...row];
        while (next.length <= cIdx) next.push('');
        next[cIdx] = value;
        return next;
      })
    );
    // Once user edits a flagged cell manually, mark its confidence verified
    setCellConfidences((prev) =>
      prev.map((row, r) => {
        if (r !== rIdx) return row;
        const next = [...row];
        if (cIdx < next.length) next[cIdx] = 1;
        return next;
      })
    );
    setIsManuallyEdited(true);
    setEditSeq((s) => s + 1);
  };

  const addRow = () => {
    const cols = Math.max(1, colCount);
    setRows((prev) => [...prev, Array(cols).fill('')]);
    setIsManuallyEdited(true);
    setEditSeq((s) => s + 1);
  };

  const addColumn = () => {
    setRows((prev) =>
      prev.length === 0 ? [['']] : prev.map((row) => [...row, ''])
    );
    setIsManuallyEdited(true);
    setEditSeq((s) => s + 1);
  };

  const deleteRow = (rIdx: number) => {
    setRows((prev) => (prev.length <= 1 ? prev : prev.filter((_, i) => i !== rIdx)));
    setIsManuallyEdited(true);
    setEditSeq((s) => s + 1);
  };

  const deleteColumn = (cIdx: number) => {
    if (colCount <= 1) return;
    setRows((prev) => prev.map((row) => row.filter((_, i) => i !== cIdx)));
    setIsManuallyEdited(true);
    setEditSeq((s) => s + 1);
  };

  const transposeTable = () => {
    if (rows.length === 0 || colCount === 0) return;
    const transposed: string[][] = Array.from({ length: colCount }, (_, c) =>
      rows.map((r) => r[c] ?? '')
    );
    setRows(transposed);
    setIsManuallyEdited(true);
    setEditSeq((s) => s + 1);
  };

  const cleanEmptyRowsAndCols = () => {
    if (rows.length === 0) return;
    const nonEmptyRows = rows.filter((r) => r.some((c) => c.trim().length > 0));
    if (nonEmptyRows.length === 0) return;
    const maxC = Math.max(...nonEmptyRows.map((r) => r.length));
    const keepCols: number[] = [];
    for (let c = 0; c < maxC; c++) {
      if (nonEmptyRows.some((r) => (r[c] ?? '').trim().length > 0)) {
        keepCols.push(c);
      }
    }
    setRows(nonEmptyRows.map((r) => keepCols.map((c) => r[c] ?? '')));
    setIsManuallyEdited(true);
    setEditSeq((s) => s + 1);
  };

  // ── Export Actions (.XLSX / .CSV / TSV Clipboard) ──────────────────────
  const buildCurrentXlsx = async () => {
    const baseName = file ? getBaseName(file.name) : 'table';
    const blob = await buildXlsxBlob(rows, {
      sheetName: locale === 'zh' ? '识别表格' : 'Extracted Table',
      styleHeader,
      freezeHeader: styleHeader,
      parseNumbers,
      zebraRows,
    });
    const suffix = isPdf && pdfTotalPages > 1 ? `-p${pdfPage}` : '';
    return { blob, filename: `${baseName}${suffix}.xlsx` };
  };

  const handleDownloadXlsx = async () => {
    if (rows.length === 0 || exportingXlsx) return;
    setExportingXlsx(true);
    try {
      const { blob, filename } = await buildCurrentXlsx();
      downloadBlob(blob, filename);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setExportingXlsx(false);
    }
  };

  const handleDownloadCsv = () => {
    if (rows.length === 0) return;
    const baseName = file ? getBaseName(file.name) : 'table';
    const suffix = isPdf && pdfTotalPages > 1 ? `-p${pdfPage}` : '';
    downloadBlob(buildCsvBlob(rows), `${baseName}${suffix}.csv`);
  };

  const handleCopyTsv = async () => {
    if (rows.length === 0) return;
    const tsv = buildTsvText(rows);
    let ok = false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(tsv);
        ok = true;
      } catch {
        // Fallback below
      }
    }
    if (!ok) {
      try {
        const ta = document.createElement('textarea');
        ta.value = tsv;
        ta.setAttribute('readonly', 'true');
        ta.style.position = 'fixed';
        ta.style.opacity = '0';
        document.body.appendChild(ta);
        ta.select();
        ok = document.execCommand('copy');
        document.body.removeChild(ta);
      } catch {
        ok = false;
      }
    }
    if (ok) {
      setCopiedTsv(true);
      setTimeout(() => setCopiedTsv(false), 1800);
    }
  };

  const handleReset = () => {
    loadSeqRef.current++;
    abortCtrlRef.current?.abort();
    pdfBytesRef.current = null;
    releaseBaseCanvas();
    setFileQueue([]);
    setActiveFileIdx(0);
    setFile(null);
    setIsPdf(false);
    setPdfPage(1);
    setPdfTotalPages(1);
    setImageLoading(false);
    setSnapshot(null);
    setRows([]);
    setCellConfidences([]);
    setCellBoxes([]);
    setFocusedCell(null);
    setFocusedCellZoomUrl(null);
    setColDividers([]);
    setRowDividers([]);
    setHasDetectedBorders(false);
    setWasAutoRectified(false);
    setIsManuallyEdited(false);
    setUsedCompatEngine(false);
    setElapsedMs(null);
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
          multiple
          onFiles={loadFiles}
          title={
            locale === 'zh'
              ? '拖入单张或多张表格截图、拍照报表或 PDF，或直接按 Ctrl+V / ⌘V 粘贴'
              : 'Drop one or more table screenshots, photos, or PDFs — or press Ctrl+V / ⌘V'
          }
          subtitle={
            locale === 'zh'
              ? '100% 本地识表转 Excel（.xlsx）：自动识别有框表/无框表/三线表，自动标出低置信数字/金额单元格供点击放大原图核对'
              : '100% local Image-to-Excel (.xlsx): detects bordered & borderless tables, flags risky numeric/amount cells with zoomed source crop preview'
          }
        />
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      {/* Left Panel: Image Preview + Overlay + Recognition Controls */}
      <div className="space-y-4 lg:col-span-5">
        <div className="zd-panel space-y-4 p-4 sm:p-5">
          {/* File Header + Actions */}
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold text-slate-900 dark:text-white">
                {file.name}
              </p>
              <p className="font-mono text-xs text-slate-500">
                {formatBytes(file.size)}
                {snapshot
                  ? locale === 'zh'
                    ? ` · ${snapshot.lines.length} 个单元格文本`
                    : ` · ${snapshot.lines.length} text boxes`
                  : ''}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {snapshot && (
                <button
                  type="button"
                  onClick={() => setShowOverlay((v) => !v)}
                  className={`inline-flex items-center gap-1 rounded-lg border px-2 py-1.5 text-xs font-medium transition-colors ${
                    showOverlay
                      ? 'border-emerald-500/40 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                      : 'border-slate-900/10 bg-well-light text-slate-600 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-300'
                  }`}
                  title={locale === 'zh' ? '显示/隐藏行列识别参考线' : 'Toggle table grid overlay'}
                >
                  {showOverlay ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
                </button>
              )}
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
                <span>{locale === 'zh' ? '框选表格' : 'Crop Table'}</span>
              </button>
              {cropRect && (
                <button
                  type="button"
                  onClick={() => setCropRect(null)}
                  className="inline-flex items-center rounded-lg border border-slate-900/10 bg-well-light px-2 py-1.5 text-xs text-slate-600 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-300"
                  title={locale === 'zh' ? '清除框选' : 'Clear crop'}
                >
                  <X className="h-3.5 w-3.5" />
                </button>
              )}
              <button
                type="button"
                disabled={running}
                onClick={handleReset}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-900/[0.08] bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-600 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-300"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>{t.common.reset}</span>
              </button>
            </div>
          </div>

          {/* Multi-Image Table Queue Switcher (no longer silently drops images 2..N!) */}
          {fileQueue.length > 1 && (
            <div className="flex items-center gap-1.5 overflow-x-auto rounded-xl border border-slate-900/[0.08] bg-well-light/70 p-1.5 dark:border-white/[0.08] dark:bg-well-dark/70">
              {fileQueue.map((qf, qIdx) => (
                <button
                  key={`${qf.name}-${qIdx}`}
                  type="button"
                  disabled={running || imageLoading}
                  onClick={() => handleSelectQueueFile(qIdx)}
                  className={`shrink-0 rounded-lg px-2.5 py-1 text-[11px] font-medium transition-colors ${
                    qIdx === activeFileIdx
                      ? 'bg-emerald-600 text-white shadow-sm'
                      : 'bg-white text-slate-600 hover:bg-slate-100 dark:bg-[#171A22] dark:text-slate-300'
                  }`}
                >
                  #{qIdx + 1} {qf.name.length > 14 ? `${qf.name.slice(0, 12)}…` : qf.name}
                </button>
              ))}
            </div>
          )}

          {/* Multi-Page PDF Switcher */}
          {isPdf && pdfTotalPages > 1 && (
            <div className="flex items-center justify-between rounded-xl border border-slate-900/[0.08] bg-well-light px-3 py-1.5 text-xs dark:border-white/10 dark:bg-well-dark">
              <button
                type="button"
                disabled={running || imageLoading || pdfPage <= 1}
                onClick={() => file && void loadSourceCanvas(file, pdfPage - 1, true)}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 font-medium text-slate-700 hover:bg-slate-200/60 disabled:opacity-40 dark:text-slate-200 dark:hover:bg-white/10"
              >
                <ChevronLeft className="h-3.5 w-3.5" />
                <span>{locale === 'zh' ? '上一页' : 'Prev'}</span>
              </button>
              <span className="font-mono text-xs text-slate-600 dark:text-slate-300">
                {locale === 'zh'
                  ? `第 ${pdfPage} / ${pdfTotalPages} 页`
                  : `Page ${pdfPage} / ${pdfTotalPages}`}
              </span>
              <button
                type="button"
                disabled={running || imageLoading || pdfPage >= pdfTotalPages}
                onClick={() => file && void loadSourceCanvas(file, pdfPage + 1, true)}
                className="inline-flex items-center gap-1 rounded-lg px-2 py-1 font-medium text-slate-700 hover:bg-slate-200/60 disabled:opacity-40 dark:text-slate-200 dark:hover:bg-white/10"
              >
                <span>{locale === 'zh' ? '下一页' : 'Next'}</span>
                <ChevronRight className="h-3.5 w-3.5" />
              </button>
            </div>
          )}

          {cropMode && (
            <p className="rounded-lg bg-blue-500/10 px-3 py-1.5 text-[11px] font-medium text-blue-700 dark:text-blue-300">
              {locale === 'zh'
                ? '按住拖动框出图片中的表格主体区域，避开多余标题或页眉页脚，识别分列更精准。'
                : 'Drag on the image to frame only the table region for cleaner row & column detection.'}
            </p>
          )}

          {/* Canvas Preview */}
          <div className="relative flex min-h-[240px] items-center justify-center overflow-hidden rounded-xl border border-slate-900/[0.07] bg-well-light p-2 dark:border-white/[0.07] dark:bg-well-dark">
            {imageLoading && (
              <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-well-light/85 text-xs font-medium text-slate-600 dark:bg-well-dark/85 dark:text-slate-300">
                <Loader2 className="h-5 w-5 animate-spin text-emerald-500" />
                <span>{locale === 'zh' ? '正在解析图片...' : 'Decoding image...'}</span>
              </div>
            )}
            <canvas
              ref={previewCanvasRef}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              className={`max-h-[380px] max-w-full rounded object-contain shadow-sm ${
                cropMode ? 'cursor-crosshair touch-none' : ''
              }`}
            />
          </div>

          {/* Primary Recognition Button */}
          <button
            type="button"
            disabled={running || imageLoading}
            onClick={() => void runTableRecognition()}
            className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-emerald-700 disabled:opacity-60"
          >
            {running || imageLoading ? (
              <Loader2 className="h-4 w-4 animate-spin" />
            ) : (
              <Table2 className="h-4 w-4" />
            )}
            <span>
              {imageLoading
                ? locale === 'zh'
                  ? '正在解析图片...'
                  : 'Decoding image...'
                : running
                  ? locale === 'zh'
                    ? `正在识别表格 ${progress}%...`
                    : `Recognizing table ${progress}%...`
                  : snapshot
                    ? locale === 'zh'
                      ? '重新识别表格'
                      : 'Re-Recognize Table'
                    : locale === 'zh'
                      ? '开始识别表格并生成 Excel'
                      : 'Recognize Table → Excel'}
            </span>
          </button>

          {running && (
            <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/[0.05] p-3.5">
              <ProgressBar percent={progress} label={statusLabel} />
            </div>
          )}

          {error && (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/[0.07] p-3 text-xs text-rose-700 dark:text-rose-300">
              {error}
            </div>
          )}

          {/* Recognition & Column-Split Tuning */}
          <div className="space-y-3 rounded-xl border border-slate-900/[0.07] bg-well-light/70 p-3.5 dark:border-white/[0.07] dark:bg-well-dark/70">
            <div>
              <div className="mb-1 flex items-center justify-between text-xs">
                <span className="font-medium text-slate-700 dark:text-slate-200">
                  {locale === 'zh' ? '列拆分灵敏度（拖动实时重排）' : 'Column Split Sensitivity (Live)'}
                </span>
                <span className="font-mono text-slate-500">{colGapSensitivity.toFixed(1)}×</span>
              </div>
              <input
                type="range"
                min={0.5}
                max={2.0}
                step={0.1}
                value={colGapSensitivity}
                disabled={running}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  setColGapSensitivity(val);
                  if (snapshot && isManuallyEdited) {
                    applyReconstruction(snapshot, val, useDetectedBorders);
                  }
                }}
                className="zd-range"
              />
              <div className="mt-0.5 flex justify-between text-[10px] text-slate-400">
                <span>{locale === 'zh' ? '更少分列（合并）' : 'Fewer cols'}</span>
                <span>{locale === 'zh' ? '标准' : 'Balanced'}</span>
                <span>{locale === 'zh' ? '更细拆分' : 'Finer split'}</span>
              </div>
            </div>

            <div className="flex flex-wrap items-center justify-between gap-2 pt-1">
              <div className="flex flex-col gap-1.5">
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-700 dark:text-slate-200">
                  <input
                    type="checkbox"
                    checked={autoDeskew}
                    disabled={running}
                    onChange={(e) => setAutoDeskew(e.target.checked)}
                    className="h-3.5 w-3.5 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                  />
                  <span>{locale === 'zh' ? '自动透视拉正歪斜拍照表格' : 'Auto-deskew photographed tables'}</span>
                </label>
                <label className="inline-flex cursor-pointer items-center gap-2 text-xs text-slate-700 dark:text-slate-200">
                  <input
                    type="checkbox"
                    checked={useDetectedBorders}
                    disabled={running}
                    onChange={(e) => {
                      const checked = e.target.checked;
                      setUseDetectedBorders(checked);
                      if (snapshot && isManuallyEdited) {
                        applyReconstruction(snapshot, colGapSensitivity, checked);
                      }
                    }}
                    className="h-3.5 w-3.5 rounded border-slate-300 text-emerald-600 focus:ring-emerald-500"
                  />
                  <span>{locale === 'zh' ? '优先对齐检测到的表格框线' : 'Snap to visual borders'}</span>
                </label>
              </div>
              <div className="flex flex-wrap items-center gap-1">
                {wasAutoRectified && (
                  <span className="inline-flex items-center gap-1 rounded-md bg-emerald-500/12 px-2 py-0.5 text-[10px] font-medium text-emerald-700 dark:text-emerald-300">
                    {locale === 'zh' ? '已自动拉正' : 'Deskewed'}
                  </span>
                )}
                {hasDetectedBorders && (
                  <span className="inline-flex items-center gap-1 rounded-md bg-blue-500/12 px-2 py-0.5 text-[10px] font-medium text-blue-700 dark:text-blue-300">
                    <Grid2x2Check className="h-3 w-3" />
                    {locale === 'zh' ? '已识别框线' : 'Grid detected'}
                  </span>
                )}
              </div>
            </div>

            <div>
              <div className="mb-1 flex items-center justify-between text-xs">
                <span className="font-medium text-slate-600 dark:text-slate-300">
                  {locale === 'zh' ? '杂讯过滤置信度阈值' : 'Confidence Filter'}
                </span>
                <span className="font-mono text-slate-500">{minConfidence}%</span>
              </div>
              <input
                type="range"
                min={20}
                max={85}
                step={5}
                value={minConfidence}
                disabled={running}
                onChange={(e) => setMinConfidence(Number(e.target.value))}
                className="zd-range"
              />
            </div>
          </div>
        </div>
      </div>

      {/* Right Panel: Live Editable Spreadsheet & .XLSX Export */}
      <div ref={resultPanelRef} className="space-y-4 lg:col-span-7">
        <div className="zd-panel flex h-full flex-col p-4 sm:p-5">
          {/* Header + Export Buttons */}
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2.5">
            <div className="flex flex-wrap items-center gap-2">
              <FileSpreadsheet className="h-4 w-4 text-emerald-500" />
              <span className="text-xs font-semibold text-slate-900 dark:text-white">
                {locale === 'zh'
                  ? '表格预览（点击任意单元格可直接校对）'
                  : 'Editable Spreadsheet Preview'}
              </span>
              {rows.length > 0 && (
                <span className="rounded-md bg-emerald-500/12 px-2 py-0.5 font-mono text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                  {rows.length} {locale === 'zh' ? '行' : 'R'} × {colCount}{' '}
                  {locale === 'zh' ? '列' : 'C'}
                </span>
              )}
              {elapsedMs !== null && rows.length > 0 && (
                <span className="rounded-md bg-slate-500/10 px-2 py-0.5 font-mono text-[11px] text-slate-600 dark:text-slate-300">
                  {(elapsedMs / 1000).toFixed(2)}s
                </span>
              )}
              {usedCompatEngine && (
                <span className="rounded-md bg-amber-500/12 px-2 py-0.5 text-[11px] font-medium text-amber-700 dark:text-amber-300">
                  {locale === 'zh' ? '旧机型兼容引擎' : 'Compat Engine'}
                </span>
              )}
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                disabled={rows.length === 0}
                onClick={() => void handleCopyTsv()}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-900/[0.08] bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-200/70 disabled:opacity-40 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
              >
                {copiedTsv ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-500" />
                    <span>{locale === 'zh' ? '已复制（可直贴）' : 'Copied TSV'}</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    <span>{locale === 'zh' ? '复制表格' : 'Copy Table'}</span>
                  </>
                )}
              </button>
              <button
                type="button"
                disabled={rows.length === 0}
                onClick={handleDownloadCsv}
                className="inline-flex items-center gap-1 rounded-xl border border-slate-900/[0.08] bg-well-light px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-200/70 disabled:opacity-40 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
              >
                <Download className="h-3.5 w-3.5" />
                <span>.CSV</span>
              </button>
              <button
                type="button"
                disabled={rows.length === 0 || exportingXlsx}
                onClick={() => void handleDownloadXlsx()}
                className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:opacity-40"
              >
                {exportingXlsx ? (
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                ) : (
                  <Download className="h-3.5 w-3.5" />
                )}
                <span>{locale === 'zh' ? '下载 .XLSX' : 'Download .XLSX'}</span>
              </button>
              {rows.length > 0 && (
                <MobileSaveToVaultButton
                  sourceToolId="image-to-excel"
                  getFiles={async () => [await buildCurrentXlsx()]}
                  resetKey={editSeq}
                  compact
                />
              )}
            </div>
          </div>

          {rows.length > 0 ? (
            <div className="flex flex-1 flex-col space-y-3">
              {/* Export Style Pills & Table Structure Toolbar */}
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-slate-900/[0.06] bg-well-light/70 px-3 py-2 text-[11px] dark:border-white/[0.06] dark:bg-well-dark/70">
                <div className="flex flex-wrap items-center gap-3">
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-slate-700 dark:text-slate-200">
                    <input
                      type="checkbox"
                      checked={styleHeader}
                      onChange={(e) => {
                        setStyleHeader(e.target.checked);
                        setEditSeq((s) => s + 1);
                      }}
                      className="h-3.5 w-3.5 rounded border-slate-300 text-emerald-600"
                    />
                    <span>{locale === 'zh' ? '首行表头高亮冻结' : 'Style & Freeze Header'}</span>
                  </label>
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-slate-700 dark:text-slate-200">
                    <input
                      type="checkbox"
                      checked={parseNumbers}
                      onChange={(e) => {
                        setParseNumbers(e.target.checked);
                        setEditSeq((s) => s + 1);
                      }}
                      className="h-3.5 w-3.5 rounded border-slate-300 text-emerald-600"
                    />
                    <span>{locale === 'zh' ? '数字转数值格式' : 'Numeric Cells'}</span>
                  </label>
                  <label className="inline-flex cursor-pointer items-center gap-1.5 text-slate-700 dark:text-slate-200">
                    <input
                      type="checkbox"
                      checked={zebraRows}
                      onChange={(e) => {
                        setZebraRows(e.target.checked);
                        setEditSeq((s) => s + 1);
                      }}
                      className="h-3.5 w-3.5 rounded border-slate-300 text-emerald-600"
                    />
                    <span>{locale === 'zh' ? '隔行底纹' : 'Zebra Tint'}</span>
                  </label>
                </div>

                <div className="flex flex-wrap items-center gap-1">
                  <button
                    type="button"
                    onClick={addRow}
                    className="inline-flex items-center gap-0.5 rounded-lg border border-slate-900/10 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                  >
                    <Plus className="h-3 w-3" />
                    <span>{locale === 'zh' ? '加行' : 'Row'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={addColumn}
                    className="inline-flex items-center gap-0.5 rounded-lg border border-slate-900/10 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                  >
                    <Plus className="h-3 w-3" />
                    <span>{locale === 'zh' ? '加列' : 'Col'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={transposeTable}
                    className="inline-flex items-center gap-0.5 rounded-lg border border-slate-900/10 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                    title={locale === 'zh' ? '行列互换转置' : 'Transpose rows & columns'}
                  >
                    <ArrowLeftRight className="h-3 w-3" />
                    <span>{locale === 'zh' ? '转置' : 'Transpose'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={cleanEmptyRowsAndCols}
                    className="inline-flex items-center gap-0.5 rounded-lg border border-slate-900/10 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                    title={locale === 'zh' ? '移除所有空白行和空白列' : 'Trim empty rows/cols'}
                  >
                    <Trash2 className="h-3 w-3" />
                    <span>{locale === 'zh' ? '清空白' : 'Trim'}</span>
                  </button>
                  {isManuallyEdited && snapshot && (
                    <button
                      type="button"
                      onClick={() =>
                        applyReconstruction(snapshot, colGapSensitivity, useDetectedBorders)
                      }
                      className="inline-flex items-center gap-0.5 rounded-lg border border-amber-500/30 bg-amber-500/10 px-2 py-1 text-[11px] font-medium text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
                      title={locale === 'zh' ? '恢复为原始识别表格' : 'Reset edits to OCR table'}
                    >
                      <RotateCcw className="h-3 w-3" />
                      <span>{locale === 'zh' ? '还原' : 'Revert'}</span>
                    </button>
                  )}
                </div>
              </div>

              {/* Risky Numeric/Amount Cell Quick Audit Bar + Zoomed Cell Crop Preview */}
              {(riskyCells.length > 0 || focusedCellZoomUrl) && (
                <div className="space-y-2 rounded-xl border border-amber-500/25 bg-amber-500/[0.06] px-3 py-2 text-xs dark:border-amber-400/25">
                  <div className="flex flex-wrap items-center justify-between gap-2">
                    <span className="inline-flex items-center gap-1.5 font-semibold text-amber-800 dark:text-amber-300">
                      <AlertTriangle className="h-3.5 w-3.5 shrink-0" />
                      <span>
                        {riskyCells.length > 0
                          ? locale === 'zh'
                            ? `检测到 ${riskyCells.length} 个低置信数字/金额单元格，建议核对`
                            : `${riskyCells.length} numeric/amount cell(s) flagged for review`
                          : locale === 'zh'
                            ? '当前单元格原图放大对照'
                            : 'Zoomed source crop for selected cell'}
                      </span>
                    </span>
                    {riskyCells.length > 0 && (
                      <button
                        type="button"
                        onClick={handleJumpNextRiskyCell}
                        className="rounded-lg bg-amber-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-amber-700"
                      >
                        {locale === 'zh' ? '定位下一个待核对' : 'Next Flagged Cell'}
                      </button>
                    )}
                  </div>
                  {focusedCellZoomUrl && focusedCell && (
                    <div className="flex flex-wrap items-center gap-2 rounded-lg border border-slate-900/10 bg-white p-1.5 dark:border-white/10 dark:bg-[#13151A]">
                      <span className="shrink-0 rounded bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] font-bold text-slate-600 dark:bg-white/10 dark:text-slate-300">
                        {colIndexToLetters(focusedCell.c)}
                        {focusedCell.r + 1}
                      </span>
                      <img
                        src={focusedCellZoomUrl}
                        alt="Cell source crop"
                        className="max-h-12 max-w-full rounded object-contain"
                      />
                    </div>
                  )}
                </div>
              )}

              {/* Interactive Excel-like Spreadsheet Grid */}
              <div className="max-h-[520px] flex-1 overflow-auto rounded-xl border border-slate-900/10 bg-white dark:border-white/10 dark:bg-[#12141A]">
                <table className="w-full border-collapse text-left text-xs">
                  <thead className="sticky top-0 z-10 bg-slate-100 dark:bg-[#1B1F27]">
                    <tr>
                      <th className="w-10 border-b border-r border-slate-900/10 px-2 py-1.5 text-center font-mono text-[10px] font-semibold text-slate-400 dark:border-white/10">
                        #
                      </th>
                      {Array.from({ length: colCount }, (_, cIdx) => (
                        <th
                          key={cIdx}
                          className="group min-w-[100px] border-b border-r border-slate-900/10 px-2 py-1.5 font-mono text-[11px] font-semibold text-slate-500 last:border-r-0 dark:border-white/10 dark:text-slate-400"
                        >
                          <div className="flex items-center justify-between gap-1">
                            <span>{colIndexToLetters(cIdx)}</span>
                            {colCount > 1 && (
                              <button
                                type="button"
                                onClick={() => deleteColumn(cIdx)}
                                className="rounded p-0.5 text-slate-400 opacity-60 transition-opacity hover:bg-rose-500/15 hover:text-rose-600 group-hover:opacity-100"
                                title={
                                  locale === 'zh'
                                    ? `删除 ${colIndexToLetters(cIdx)} 列`
                                    : `Delete column ${colIndexToLetters(cIdx)}`
                                }
                              >
                                <X className="h-3 w-3" />
                              </button>
                            )}
                          </div>
                        </th>
                      ))}
                    </tr>
                  </thead>
                  <tbody>
                    {rows.map((row, rIdx) => {
                      const isHeaderRow = styleHeader && rIdx === 0;
                      const isZebraRow = !isHeaderRow && zebraRows && rIdx % 2 === 0;
                      return (
                        <tr
                          key={rIdx}
                          className={
                            isHeaderRow
                              ? 'bg-blue-50/80 dark:bg-blue-500/15'
                              : isZebraRow
                                ? 'bg-slate-50/70 dark:bg-white/[0.02]'
                                : 'bg-white dark:bg-transparent'
                          }
                        >
                          <td className="group border-b border-r border-slate-900/[0.08] bg-slate-50 px-1.5 py-1 text-center font-mono text-[10px] text-slate-400 dark:border-white/[0.08] dark:bg-[#171A21]">
                            <div className="flex items-center justify-center gap-0.5">
                              <span>{rIdx + 1}</span>
                              {rows.length > 1 && (
                                <button
                                  type="button"
                                  onClick={() => deleteRow(rIdx)}
                                  className="rounded p-0.5 text-slate-400 opacity-70 transition-opacity hover:bg-rose-500/15 hover:text-rose-600 sm:opacity-0 sm:group-hover:opacity-100"
                                  title={
                                    locale === 'zh'
                                      ? `删除第 ${rIdx + 1} 行`
                                      : `Delete row ${rIdx + 1}`
                                  }
                                >
                                  <X className="h-2.5 w-2.5" />
                                </button>
                              )}
                            </div>
                          </td>
                          {Array.from({ length: colCount }, (_, cIdx) => {
                            const cellAudit = auditSpreadsheetCell(
                              row[cIdx] ?? '',
                              cellConfidences[rIdx]?.[cIdx]
                            );
                            const riskCellClass =
                              cellAudit.risk === 'high'
                                ? 'bg-rose-500/12 ring-1 ring-inset ring-rose-500/40'
                                : cellAudit.risk === 'medium'
                                  ? 'bg-amber-500/12 ring-1 ring-inset ring-amber-500/35'
                                  : '';
                            return (
                              <td
                                key={cIdx}
                                className={`border-b border-r border-slate-900/[0.08] p-0 last:border-r-0 dark:border-white/[0.08] ${riskCellClass}`}
                                title={
                                  cellAudit.risk
                                    ? locale === 'zh'
                                      ? cellAudit.hintZh
                                      : cellAudit.hintEn
                                    : undefined
                                }
                              >
                                <input
                                  type="text"
                                  value={row[cIdx] ?? ''}
                                  data-cell-r={rIdx}
                                  data-cell-c={cIdx}
                                  onFocus={() => handleFocusCell(rIdx, cIdx)}
                                  onChange={(e) => updateCell(rIdx, cIdx, e.target.value)}
                                  onKeyDown={(e) => {
                                    if (e.key === 'Enter') {
                                      e.preventDefault();
                                      const next = document.querySelector<HTMLInputElement>(
                                        `input[data-cell-r="${rIdx + 1}"][data-cell-c="${cIdx}"]`
                                      );
                                      next?.focus();
                                      next?.select();
                                    }
                                  }}
                                  className={`w-full bg-transparent px-2.5 py-2 text-xs focus:bg-emerald-500/10 focus:outline-none focus:ring-1 focus:ring-inset focus:ring-emerald-500 ${
                                    isHeaderRow
                                      ? 'font-semibold text-slate-900 dark:text-white'
                                      : 'text-slate-800 dark:text-slate-100'
                                  }`}
                                />
                              </td>
                            );
                          })}
                        </tr>
                      );
                    })}
                  </tbody>
                </table>
              </div>
            </div>
          ) : (
            <div className="flex min-h-[340px] flex-1 flex-col items-center justify-center rounded-xl border border-dashed border-slate-900/10 bg-well-light/50 p-8 text-center dark:border-white/10 dark:bg-well-dark/50">
              <Sparkles className="mb-2.5 h-7 w-7 text-emerald-500/70" />
              <p className="text-xs font-medium text-slate-700 dark:text-slate-200">
                {locale === 'zh'
                  ? '点击「开始识别表格并生成 Excel」，自动定位行列并生成可编辑电子表格'
                  : 'Click "Recognize Table → Excel" to detect rows & columns into an editable spreadsheet'}
              </p>
              <p className="mt-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                {locale === 'zh'
                  ? '支持 Excel 截图、微信/钉钉报表、财务对账单、三线表与扫描 PDF 表格'
                  : 'Works with Excel screenshots, financial tables, invoices, three-line tables, and scanned PDFs'}
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
