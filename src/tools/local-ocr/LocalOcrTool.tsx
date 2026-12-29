import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  CheckCircle2,
  ChevronLeft,
  ChevronRight,
  Copy,
  Crop,
  Download,
  FileText,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  ScanText,
  ShieldCheck,
  Sparkles,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import { openPdfForRender, renderPdfPageToCanvas } from '../../lib/pdf';
import {
  computeCanvasSharpness,
  runPaddleOcrOnCanvas,
  runTesseractOcrOnCanvas,
  warmupPaddleOcr,
  type OcrBoxLine,
  type OcrPreprocessMode,
} from '../../lib/ocr';
import {
  extractNumericAuditItems,
  renderBoxZoomDataUrl,
  type NumericAuditItem,
} from '../../lib/ocrAudit';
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

function isPdfFile(file: File): boolean {
  return file.type === 'application/pdf' || file.name.toLowerCase().endsWith('.pdf');
}

async function copyTextSafe(text: string): Promise<boolean> {
  if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
    try {
      await navigator.clipboard.writeText(text);
      return true;
    } catch {
      // Fallback below
    }
  }
  try {
    const ta = document.createElement('textarea');
    ta.value = text;
    ta.setAttribute('readonly', 'true');
    ta.style.position = 'fixed';
    ta.style.opacity = '0';
    document.body.appendChild(ta);
    ta.select();
    const ok = document.execCommand('copy');
    document.body.removeChild(ta);
    return ok;
  } catch {
    return false;
  }
}

async function decodeImageFileToCanvas(file: File, locale: 'zh' | 'en'): Promise<HTMLCanvasElement> {
  const typedBlob = ensureImageTypedBlob(file);
  const maxSide =
    typeof window !== 'undefined' && window.innerWidth <= 768 ? 2400 : 3800;

  const paintToCanvas = (source: CanvasImageSource, w: number, h: number) => {
    // Preserve readable text width on very tall stitched screenshots while capping total pixel budget
    const maxPixels = typeof window !== 'undefined' && window.innerWidth <= 768 ? 9_000_000 : 18_000_000;
    const aspect = Math.max(w, h) / Math.max(1, Math.min(w, h));
    let scale = 1;
    if (aspect > 2.2) {
      const pixelScale = w * h > maxPixels ? Math.sqrt(maxPixels / (w * h)) : 1;
      const longCap = typeof window !== 'undefined' && window.innerWidth <= 768 ? 6400 : 10000;
      scale = Math.min(1, pixelScale, longCap / Math.max(w, h));
    } else if (Math.max(w, h) > maxSide) {
      scale = maxSide / Math.max(w, h);
    }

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

function makeThumbDataUrl(canvas: HTMLCanvasElement, maxSide = 128): string {
  const scale = Math.min(1, maxSide / Math.max(1, canvas.width, canvas.height));
  const w = Math.max(1, Math.round(canvas.width * scale));
  const h = Math.max(1, Math.round(canvas.height * scale));
  const c = document.createElement('canvas');
  c.width = w;
  c.height = h;
  try {
    const ctx = c.getContext('2d');
    if (!ctx) return '';
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, w, h);
    ctx.drawImage(canvas, 0, 0, w, h);
    return c.toDataURL('image/jpeg', 0.72);
  } finally {
    c.width = 0;
    c.height = 0;
  }
}

type OcrEngineMode = 'ppocr-v4' | 'tesseract-jpn';

interface CropRect {
  x: number;
  y: number;
  w: number;
  h: number;
}

interface BatchOcrItem {
  id: string;
  file: File;
  thumbUrl: string;
  width: number;
  height: number;
  sharpness: number;
  isBlurry: boolean;
  status: 'idle' | 'running' | 'done' | 'error';
  lines: OcrBoxLine[];
  text: string;
  error?: string;
  tiled?: boolean;
  tileCount?: number;
  preprocessed?: boolean;
  verifiedAuditIds: string[];
}

function confidenceBadgeClass(conf: number): string {
  if (conf >= 0.85) {
    return 'text-emerald-600 dark:text-emerald-400';
  }
  if (conf >= 0.65) {
    return 'text-amber-600 dark:text-amber-400';
  }
  return 'text-rose-600 dark:text-rose-400 font-semibold';
}

export default function LocalOcrTool({
  initialFiles,
  onConsumeInitialFiles,
}: ToolComponentProps) {
  const { locale, t } = useLanguage();
  const [file, setFile] = useState<File | null>(null);
  const [isPdf, setIsPdf] = useState(false);
  const [pdfTotalPages, setPdfTotalPages] = useState<number>(1);
  const [previewPage, setPreviewPage] = useState<number>(1);
  const [pageMode, setPageMode] = useState<'all' | 'range'>('all');
  const [rangeStart, setRangeStart] = useState<string>('1');
  const [rangeEnd, setRangeEnd] = useState<string>('1');

  // Multi-image batch queue state (for 1..N images)
  const [batchItems, setBatchItems] = useState<BatchOcrItem[]>([]);
  const [selectedBatchId, setSelectedBatchId] = useState<string | null>(null);
  const [stagingInfo, setStagingInfo] = useState<string | null>(null);

  const [engineMode, setEngineMode] = useState<OcrEngineMode>('ppocr-v4');
  const [preprocessMode, setPreprocessMode] = useState<OcrPreprocessMode>('auto');
  const [minConfidence, setMinConfidence] = useState<number>(40);
  const [cropMode, setCropMode] = useState<boolean>(false);
  const [cropRect, setCropRect] = useState<CropRect | null>(null);

  const [imageLoading, setImageLoading] = useState(false);
  const [running, setRunning] = useState(false);
  const [stopping, setStopping] = useState(false);
  const [wasStopped, setWasStopped] = useState(false);
  const [completedPages, setCompletedPages] = useState<number>(0);
  const [targetPages, setTargetPages] = useState<number>(0);
  const [progress, setProgress] = useState(0);
  const [statusLabel, setStatusLabel] = useState('');
  const [detectedLines, setDetectedLines] = useState<OcrBoxLine[]>([]);
  const [extractedText, setExtractedText] = useState('');
  const [usedCompatEngine, setUsedCompatEngine] = useState(false);
  const [copied, setCopied] = useState(false);
  const [copiedLineIdx, setCopiedLineIdx] = useState<number | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Numeric & Amount Proofread Panel state
  const [activeAuditId, setActiveAuditId] = useState<string | null>(null);
  const [auditDraftValue, setAuditDraftValue] = useState<string>('');
  const [auditZoomUrl, setAuditZoomUrl] = useState<string | null>(null);
  const [pdfVerifiedAuditIds, setPdfVerifiedAuditIds] = useState<string[]>([]);
  const [showAllNumericFields, setShowAllNumericFields] = useState(false);

  const addMoreInputRef = useRef<HTMLInputElement>(null);
  const baseCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const previewCanvasRef = useRef<HTMLCanvasElement>(null);
  const resultPanelRef = useRef<HTMLDivElement>(null);
  const loadSeqRef = useRef(0);
  const cancelRequestedRef = useRef(false);
  const abortCtrlRef = useRef<AbortController | null>(null);
  const unmountedRef = useRef(false);
  const pdfBytesRef = useRef<Uint8Array | null>(null);
  const previewPageRef = useRef<number>(1);
  previewPageRef.current = previewPage;
  const batchItemsRef = useRef<BatchOcrItem[]>([]);
  batchItemsRef.current = batchItems;
  const selectedBatchIdRef = useRef<string | null>(null);
  selectedBatchIdRef.current = selectedBatchId;
  const isDraggingCropRef = useRef(false);
  const cropStartRef = useRef<{ x: number; y: number } | null>(null);

  const selectedBatchItem = useMemo(
    () => batchItems.find((it) => it.id === selectedBatchId) || batchItems[0] || null,
    [batchItems, selectedBatchId]
  );

  // Identify the blurriest image in a multi-image batch so the user can trial it first
  const blurriestBatchId = useMemo(() => {
    if (batchItems.length < 2) return null;
    let worst = batchItems[0];
    for (const it of batchItems) {
      if (it.sharpness < worst.sharpness) worst = it;
    }
    return worst.id;
  }, [batchItems]);

  const batchStats = useMemo(() => {
    const total = batchItems.length;
    const done = batchItems.filter((it) => it.status === 'done').length;
    const failed = batchItems.filter((it) => it.status === 'error').length;
    const pending = batchItems.filter((it) => it.status === 'idle' || it.status === 'error').length;
    return { total, done, failed, pending };
  }, [batchItems]);

  const auditItems = useMemo(() => {
    const raw = extractNumericAuditItems(detectedLines);
    const verifiedSet = new Set(
      isPdf ? pdfVerifiedAuditIds : selectedBatchItem?.verifiedAuditIds ?? []
    );
    return raw.map((item) => ({ ...item, verified: verifiedSet.has(item.id) }));
  }, [detectedLines, isPdf, pdfVerifiedAuditIds, selectedBatchItem?.verifiedAuditIds]);

  const riskyAuditCount = useMemo(
    () => auditItems.filter((it) => (it.risk === 'high' || it.risk === 'medium') && !it.verified).length,
    [auditItems]
  );

  const highlightedBox = useMemo(() => {
    if (!activeAuditId) return null;
    return auditItems.find((it) => it.id === activeAuditId)?.box ?? null;
  }, [activeAuditId, auditItems]);

  const releaseBaseCanvas = useCallback(() => {
    if (baseCanvasRef.current) {
      baseCanvasRef.current.width = 0;
      baseCanvasRef.current.height = 0;
      baseCanvasRef.current = null;
    }
    if (previewCanvasRef.current) {
      previewCanvasRef.current.width = 0;
      previewCanvasRef.current.height = 0;
    }
  }, []);

  useUnmountCleanup(() => {
    unmountedRef.current = true;
    cancelRequestedRef.current = true;
    abortCtrlRef.current?.abort();
    pdfBytesRef.current = null;
    releaseBaseCanvas();
  });

  const paintPreview = useCallback(
    (
      lines: OcrBoxLine[],
      activeCrop: CropRect | null,
      focusBox: OcrBoxLine['box'] | null = null
    ) => {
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

      // Draw detected PP-OCRv4 text bounding boxes (color-coded by confidence!)
      for (const line of lines) {
        if (!line.box || line.box.length < 4) continue;
        const conf = line.minCharConfidence ?? line.confidence;
        const isLow = conf < 0.65;
        const isMid = conf >= 0.65 && conf < 0.85;
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(line.box[0][0], line.box[0][1]);
        ctx.lineTo(line.box[1][0], line.box[1][1]);
        ctx.lineTo(line.box[2][0], line.box[2][1]);
        ctx.lineTo(line.box[3][0], line.box[3][1]);
        ctx.closePath();
        ctx.fillStyle = isLow
          ? 'rgba(244, 63, 94, 0.18)'
          : isMid
            ? 'rgba(245, 158, 11, 0.16)'
            : 'rgba(16, 185, 129, 0.14)';
        ctx.fill();
        ctx.strokeStyle = isLow ? '#F43F5E' : isMid ? '#F59E0B' : '#10B981';
        ctx.lineWidth = strokeBase;
        ctx.stroke();
        ctx.restore();
      }

      // Emphasize the currently audited numeric/amount box
      if (focusBox && focusBox.length >= 4) {
        ctx.save();
        ctx.beginPath();
        ctx.moveTo(focusBox[0][0], focusBox[0][1]);
        ctx.lineTo(focusBox[1][0], focusBox[1][1]);
        ctx.lineTo(focusBox[2][0], focusBox[2][1]);
        ctx.lineTo(focusBox[3][0], focusBox[3][1]);
        ctx.closePath();
        ctx.fillStyle = 'rgba(245, 158, 11, 0.28)';
        ctx.fill();
        ctx.strokeStyle = '#EA580C';
        ctx.lineWidth = strokeBase * 1.8;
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
    paintPreview(detectedLines, cropRect, highlightedBox);
  }, [detectedLines, cropRect, highlightedBox, paintPreview]);

  const decodeAndDisplayBatchItem = useCallback(
    async (item: BatchOcrItem, expectedSeq: number) => {
      setImageLoading(true);
      setActiveAuditId(null);
      setAuditZoomUrl(null);
      setCropRect(null);
      try {
        const canvas = await decodeImageFileToCanvas(item.file, locale);
        if (expectedSeq !== loadSeqRef.current) {
          canvas.width = 0;
          canvas.height = 0;
          return;
        }
        releaseBaseCanvas();
        baseCanvasRef.current = canvas;
        setFile(item.file);
        setDetectedLines(item.lines);
        setExtractedText(item.text);
        requestAnimationFrame(() => paintPreview(item.lines, null, null));
      } catch (err) {
        if (expectedSeq === loadSeqRef.current) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (expectedSeq === loadSeqRef.current) {
          setImageLoading(false);
        }
      }
    },
    [locale, paintPreview, releaseBaseCanvas]
  );

  const renderPdfPreviewPage = useCallback(
    async (bytes: Uint8Array, pageNum: number, expectedSeq: number) => {
      setImageLoading(true);
      try {
        const doc = await openPdfForRender(bytes);
        try {
          const safePage = Math.max(1, Math.min(doc.numPages, pageNum));
          const rendered = await renderPdfPageToCanvas(doc, safePage, 1.8, 2200);
          if (expectedSeq !== loadSeqRef.current) {
            rendered.canvas.width = 0;
            rendered.canvas.height = 0;
            return;
          }
          releaseBaseCanvas();
          baseCanvasRef.current = rendered.canvas;
          setPreviewPage(safePage);
          requestAnimationFrame(() => paintPreview([], null, null));
        } finally {
          await doc.destroy();
        }
      } catch (err) {
        if (expectedSeq === loadSeqRef.current) {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        if (expectedSeq === loadSeqRef.current) {
          setImageLoading(false);
        }
      }
    },
    [paintPreview, releaseBaseCanvas]
  );

  const stageImageFiles = useCallback(
    async (imageFiles: File[], append: boolean) => {
      if (imageFiles.length === 0) return;
      const seq = ++loadSeqRef.current;
      if (!append) {
        cancelRequestedRef.current = true;
        abortCtrlRef.current?.abort();
        releaseBaseCanvas();
        pdfBytesRef.current = null;
        setIsPdf(false);
        setPdfTotalPages(1);
        setPreviewPage(1);
        setExtractedText('');
        setDetectedLines([]);
        setBatchItems([]);
        setSelectedBatchId(null);
      }
      setError(null);
      setWasStopped(false);
      setStopping(false);
      setActiveAuditId(null);
      setAuditZoomUrl(null);
      setCropRect(null);
      setCropMode(false);
      setImageLoading(true);
      warmupPaddleOcr();

      const staged: BatchOcrItem[] = [];
      let cachedDisplayCanvas: HTMLCanvasElement | null = null;
      let cachedDisplayId: string | null = null;

      try {
        for (let i = 0; i < imageFiles.length; i++) {
          if (seq !== loadSeqRef.current || unmountedRef.current) {
            if (cachedDisplayCanvas) {
              cachedDisplayCanvas.width = 0;
              cachedDisplayCanvas.height = 0;
            }
            return;
          }
          if (imageFiles.length > 1) {
            setStagingInfo(
              locale === 'zh'
                ? `正在评估清晰度 (${i + 1}/${imageFiles.length})，自动找出最模糊的一张...`
                : `Scoring image sharpness (${i + 1}/${imageFiles.length})...`
            );
          }
          const f = imageFiles[i];
          const canvas = await decodeImageFileToCanvas(f, locale);
          if (seq !== loadSeqRef.current || unmountedRef.current) {
            canvas.width = 0;
            canvas.height = 0;
            if (cachedDisplayCanvas) {
              cachedDisplayCanvas.width = 0;
              cachedDisplayCanvas.height = 0;
            }
            return;
          }
          const sharp = computeCanvasSharpness(canvas);
          const thumbUrl = makeThumbDataUrl(canvas, 128);
          const item: BatchOcrItem = {
            id: `ocr-${Date.now()}-${i}-${Math.random().toString(36).slice(2, 7)}`,
            file: f,
            thumbUrl,
            width: canvas.width,
            height: canvas.height,
            sharpness: sharp.score,
            isBlurry: sharp.isBlurry,
            status: 'idle',
            lines: [],
            text: '',
            verifiedAuditIds: [],
          };
          staged.push(item);

          // Keep only the current blurriest canvas alive so we don't have to decode it twice!
          const shouldKeep =
            !append &&
            (!cachedDisplayCanvas ||
              item.sharpness < (staged.find((x) => x.id === cachedDisplayId)?.sharpness ?? Infinity));
          if (shouldKeep) {
            if (cachedDisplayCanvas) {
              cachedDisplayCanvas.width = 0;
              cachedDisplayCanvas.height = 0;
            }
            cachedDisplayCanvas = canvas;
            cachedDisplayId = item.id;
          } else {
            canvas.width = 0;
            canvas.height = 0;
          }

          if (i + 1 < imageFiles.length) {
            await new Promise<void>((r) => setTimeout(r, 0));
          }
        }

        if (seq !== loadSeqRef.current || unmountedRef.current) {
          if (cachedDisplayCanvas) {
            cachedDisplayCanvas.width = 0;
            cachedDisplayCanvas.height = 0;
          }
          return;
        }

        if (append) {
          setBatchItems((prev) => [...prev, ...staged]);
          setImageLoading(false);
        } else {
          setBatchItems(staged);
          const targetItem =
            staged.find((it) => it.id === cachedDisplayId) || staged[0];
          setSelectedBatchId(targetItem.id);
          setFile(targetItem.file);
          if (cachedDisplayCanvas && cachedDisplayId === targetItem.id) {
            releaseBaseCanvas();
            baseCanvasRef.current = cachedDisplayCanvas;
            requestAnimationFrame(() => paintPreview([], null, null));
            setImageLoading(false);
          } else {
            if (cachedDisplayCanvas) {
              cachedDisplayCanvas.width = 0;
              cachedDisplayCanvas.height = 0;
            }
            await decodeAndDisplayBatchItem(targetItem, seq);
          }
        }
      } catch (err) {
        if (cachedDisplayCanvas) {
          cachedDisplayCanvas.width = 0;
          cachedDisplayCanvas.height = 0;
        }
        if (seq === loadSeqRef.current && !unmountedRef.current) {
          setError(err instanceof Error ? err.message : String(err));
          setImageLoading(false);
        }
      } finally {
        if (seq === loadSeqRef.current && !unmountedRef.current) {
          setStagingInfo(null);
        }
      }
    },
    [decodeAndDisplayBatchItem, locale, paintPreview, releaseBaseCanvas]
  );

  const loadFiles = useCallback(
    async (incoming: File[]) => {
      if (incoming.length === 0) return;
      const firstPdf = incoming.find(isPdfFile);
      const images = incoming.filter((f) => !isPdfFile(f));

      // If images are dropped (1 or many), open the multi-image batch workflow
      if (images.length > 0) {
        await stageImageFiles(images, false);
        return;
      }

      const f = firstPdf;
      if (!f) return;
      cancelRequestedRef.current = true;
      abortCtrlRef.current?.abort();
      const seq = ++loadSeqRef.current;
      releaseBaseCanvas();
      pdfBytesRef.current = null;
      setBatchItems([]);
      setSelectedBatchId(null);
      setPdfVerifiedAuditIds([]);
      setActiveAuditId(null);
      setAuditZoomUrl(null);
      setError(null);
      setExtractedText('');
      setDetectedLines([]);
      setUsedCompatEngine(false);
      setWasStopped(false);
      setStopping(false);
      setCompletedPages(0);
      setTargetPages(0);
      setCropRect(null);
      setCropMode(false);
      setProgress(0);
      setImageLoading(true);
      warmupPaddleOcr();

      setFile(f);
      setIsPdf(true);
      setPdfTotalPages(1);
      setPreviewPage(1);
      setPageMode('all');
      setRangeStart('1');
      setRangeEnd('1');

      try {
        const bytes = new Uint8Array(await f.arrayBuffer());
        const doc = await openPdfForRender(bytes);
        try {
          if (seq === loadSeqRef.current) {
            pdfBytesRef.current = bytes;
            setPdfTotalPages(doc.numPages);
            setRangeStart('1');
            setRangeEnd(String(doc.numPages));
          }
          const rendered = await renderPdfPageToCanvas(doc, 1, 1.8, 2200);
          if (seq !== loadSeqRef.current) {
            rendered.canvas.width = 0;
            rendered.canvas.height = 0;
            return;
          }
          baseCanvasRef.current = rendered.canvas;
          requestAnimationFrame(() => paintPreview([], null, null));
        } finally {
          await doc.destroy();
        }
      } catch (err) {
        if (seq !== loadSeqRef.current) return;
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        if (seq === loadSeqRef.current) {
          setImageLoading(false);
        }
      }
    },
    [paintPreview, releaseBaseCanvas, stageImageFiles]
  );

  const handleSelectBatchItem = (item: BatchOcrItem) => {
    if (running) return;
    if (item.id === selectedBatchId) return;
    const seq = ++loadSeqRef.current;
    setSelectedBatchId(item.id);
    setFile(item.file);
    setDetectedLines(item.lines);
    setExtractedText(item.text);
    setActiveAuditId(null);
    setAuditZoomUrl(null);
    setCropRect(null);
    setError(item.error ?? null);
    void decodeAndDisplayBatchItem(item, seq);
  };

  const handleRemoveBatchItem = (id: string) => {
    if (running) return;
    const next = batchItems.filter((it) => it.id !== id);
    if (next.length === 0) {
      handleReset();
      return;
    }
    setBatchItems(next);
    if (selectedBatchId === id) {
      const fallback = next[0];
      const seq = ++loadSeqRef.current;
      setSelectedBatchId(fallback.id);
      setFile(fallback.file);
      setDetectedLines(fallback.lines);
      setExtractedText(fallback.text);
      void decodeAndDisplayBatchItem(fallback, seq);
    }
  };

  const handleSwitchPreviewPage = (nextPage: number) => {
    if (!isPdf || running || imageLoading || !pdfBytesRef.current) return;
    const clamped = Math.max(1, Math.min(pdfTotalPages, nextPage));
    if (clamped === previewPage) return;
    setDetectedLines([]);
    setActiveAuditId(null);
    setAuditZoomUrl(null);
    void renderPdfPreviewPage(pdfBytesRef.current, clamped, loadSeqRef.current);
  };

  const resolvedRange = useMemo(() => {
    if (!isPdf) return { start: 1, end: 1, count: 1 };
    if (pageMode === 'all') {
      return { start: 1, end: pdfTotalPages, count: pdfTotalPages };
    }
    const rawS = parseInt(rangeStart, 10);
    const rawE = parseInt(rangeEnd, 10);
    const start = Number.isFinite(rawS) ? Math.max(1, Math.min(pdfTotalPages, rawS)) : 1;
    const end = Number.isFinite(rawE) ? Math.max(start, Math.min(pdfTotalPages, rawE)) : pdfTotalPages;
    return { start, end, count: end - start + 1 };
  }, [isPdf, pageMode, pdfTotalPages, rangeStart, rangeEnd]);

  const handleStopOcr = () => {
    if (!running) return;
    cancelRequestedRef.current = true;
    abortCtrlRef.current?.abort();
    setStopping(true);
    setStatusLabel(
      locale === 'zh'
        ? '正在中止当前识别并保留已完成结果...'
        : 'Stopping OCR — keeping any completed results...'
    );
  };

  useInitialFiles(initialFiles, onConsumeInitialFiles, (files) => {
    void loadFiles(files);
  });

  // Ctrl+V / ⌘V instant screenshot paste
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (running) return;
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT')) return;
      const pastedImages: File[] = [];
      for (const item of Array.from(e.clipboardData?.items || [])) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) pastedImages.push(f);
        }
      }
      if (pastedImages.length > 0) {
        if (!isPdf && batchItemsRef.current.length > 0) {
          void stageImageFiles(pastedImages, true);
        } else {
          void loadFiles(pastedImages);
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [isPdf, loadFiles, running, stageImageFiles]);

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

  const stageText = useCallback(
    (stage: string, detail?: string) => {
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
    },
    [locale]
  );

  const runOcrOnSingleCanvas = useCallback(
    async (
      canvas: HTMLCanvasElement,
      controller: AbortController,
      onTick: (pct: number, stage: string, detail?: string) => void
    ) => {
      if (engineMode === 'ppocr-v4') {
        return runPaddleOcrOnCanvas(
          canvas,
          minConfidence / 100,
          onTick,
          {
            preprocessMode,
            signal: controller.signal,
          }
        );
      }
      return runTesseractOcrOnCanvas(
        canvas,
        'jpn+eng',
        0.25,
        onTick,
        {
          preprocessMode,
          signal: controller.signal,
        }
      );
    },
    [engineMode, minConfidence, preprocessMode]
  );

  // Run OCR on either the currently selected image, remaining pending images, or all images in batch
  const runBatchImagesOcr = async (scope: 'current' | 'remaining' | 'all') => {
    if (running || imageLoading || batchItems.length === 0) return;

    const currentItem = selectedBatchItem || batchItems[0];
    const targets: BatchOcrItem[] =
      scope === 'current'
        ? [currentItem]
        : scope === 'remaining'
          ? batchItems.filter((it) => it.status === 'idle' || it.status === 'error')
          : [...batchItems];

    if (targets.length === 0) return;

    cancelRequestedRef.current = false;
    const controller = new AbortController();
    abortCtrlRef.current = controller;
    setRunning(true);
    setStopping(false);
    setWasStopped(false);
    setError(null);
    setActiveAuditId(null);
    setAuditZoomUrl(null);
    setCompletedPages(0);
    setTargetPages(targets.length);
    setProgress(4);
    setStatusLabel(
      locale === 'zh' ? '正在启动本地离线识别引擎...' : 'Starting local OCR engine...'
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 40));

    let stoppedEarly = false;
    try {
      for (let idx = 0; idx < targets.length; idx++) {
        if (cancelRequestedRef.current || controller.signal.aborted || unmountedRef.current) {
          stoppedEarly = true;
          break;
        }
        const item = targets[idx];
        const isCurrentlyDisplayed = item.id === selectedBatchIdRef.current;

        setBatchItems((prev) =>
          prev.map((it) =>
            it.id === item.id ? { ...it, status: 'running', error: undefined } : it
          )
        );

        let canvasToRun: HTMLCanvasElement;
        let offsetX = 0;
        let offsetY = 0;
        let ownsCanvas = false;

        try {
          if (isCurrentlyDisplayed && baseCanvasRef.current) {
            const active = getActiveImageCanvas();
            canvasToRun = active.canvas;
            offsetX = active.offsetX;
            offsetY = active.offsetY;
            ownsCanvas = canvasToRun !== baseCanvasRef.current;
          } else {
            canvasToRun = await decodeImageFileToCanvas(item.file, locale);
            ownsCanvas = true;
          }

          if (cancelRequestedRef.current || controller.signal.aborted) {
            stoppedEarly = true;
            break;
          }

          const res = await runOcrOnSingleCanvas(canvasToRun, controller, (pct, st, detail) => {
            if (cancelRequestedRef.current || controller.signal.aborted || unmountedRef.current) {
              return;
            }
            const overall = Math.round(((idx + pct / 100) / targets.length) * 100);
            setProgress(Math.max(5, Math.min(99, overall)));
            const baseMsg =
              engineMode === 'ppocr-v4'
                ? stageText(st, detail)
                : st === 'recognizing'
                  ? locale === 'zh'
                    ? '正在识别日语 / 英文文字...'
                    : 'Recognizing JP/EN...'
                  : locale === 'zh'
                    ? '正在加载日语 OCR 模型...'
                    : 'Loading JP model...';
            setStatusLabel(
              targets.length > 1
                ? `${baseMsg} · ${item.file.name} (${idx + 1}/${targets.length})`
                : baseMsg
            );
          });

          if (cancelRequestedRef.current || controller.signal.aborted || unmountedRef.current) {
            stoppedEarly = true;
            break;
          }

          if (res.engine === 'tesseract' && engineMode === 'ppocr-v4') {
            setUsedCompatEngine(true);
          }

          const shiftedLines: OcrBoxLine[] =
            offsetX !== 0 || offsetY !== 0
              ? res.lines.map((line) => ({
                  ...line,
                  box: line.box.map(([x, y]) => [x + offsetX, y + offsetY]) as OcrBoxLine['box'],
                }))
              : res.lines;

          setBatchItems((prev) =>
            prev.map((it) =>
              it.id === item.id
                ? {
                    ...it,
                    status: 'done',
                    lines: shiftedLines,
                    text: res.text,
                    tiled: res.tiled,
                    tileCount: res.tileCount,
                    preprocessed: res.preprocessed,
                    verifiedAuditIds: [],
                    error: undefined,
                  }
                : it
            )
          );

          if (item.id === selectedBatchIdRef.current) {
            setDetectedLines(shiftedLines);
            setExtractedText(res.text);
            if (!res.text && targets.length === 1) {
              setError(
                locale === 'zh'
                  ? '未检测到清晰文字，可尝试开启「票据强增强」或调低置信度阈值后重试。'
                  : 'No readable text detected. Try enabling "Receipt Boost" or lowering the confidence threshold.'
              );
            }
          }

          setCompletedPages(idx + 1);
          setProgress(Math.min(99, Math.round(((idx + 1) / targets.length) * 100)));
          await new Promise<void>((r) => setTimeout(r, 0));
        } catch (err) {
          if (err instanceof DOMException && err.name === 'AbortError') {
            stoppedEarly = true;
            setBatchItems((prev) =>
              prev.map((it) =>
                it.id === item.id && it.status === 'running' ? { ...it, status: 'idle' } : it
              )
            );
            break;
          }
          const msg = err instanceof Error ? err.message : String(err);
          setBatchItems((prev) =>
            prev.map((it) =>
              it.id === item.id ? { ...it, status: 'error', error: msg } : it
            )
          );
          if (targets.length === 1) {
            setError(msg);
          }
        } finally {
          if (ownsCanvas) {
            canvasToRun!.width = 0;
            canvasToRun!.height = 0;
          }
        }
      }

      setWasStopped(stoppedEarly);
      if (!stoppedEarly) setProgress(100);

      if (typeof window !== 'undefined' && window.innerWidth < 1024) {
        setTimeout(() => {
          resultPanelRef.current?.scrollIntoView({ behavior: 'smooth', block: 'start' });
        }, 120);
      }
    } finally {
      if (abortCtrlRef.current === controller) abortCtrlRef.current = null;
      if (!unmountedRef.current) {
        setRunning(false);
        setStopping(false);
      }
    }
  };

  const runPdfOcr = async () => {
    if (!file || running || imageLoading || !isPdf) return;
    if (!baseCanvasRef.current) {
      setError(
        locale === 'zh'
          ? 'PDF 尚未解析完成，请重置后重试。'
          : 'PDF could not be decoded. Please reset and try again.'
      );
      return;
    }

    cancelRequestedRef.current = false;
    const controller = new AbortController();
    abortCtrlRef.current = controller;
    setRunning(true);
    setStopping(false);
    setWasStopped(false);
    setError(null);
    setDetectedLines([]);
    setExtractedText('');
    setPdfVerifiedAuditIds([]);
    setActiveAuditId(null);
    setAuditZoomUrl(null);
    setUsedCompatEngine(false);
    setCompletedPages(0);
    setTargetPages(resolvedRange.count);
    setProgress(4);
    setStatusLabel(
      locale === 'zh' ? '正在启动本地离线识别引擎...' : 'Starting local OCR engine...'
    );
    await new Promise<void>((resolve) => setTimeout(resolve, 60));

    try {
      const bytes = pdfBytesRef.current ?? new Uint8Array(await file.arrayBuffer());
      const doc = await openPdfForRender(bytes);
      try {
        const startPage = Math.max(1, Math.min(doc.numPages, resolvedRange.start));
        const endPage = Math.max(startPage, Math.min(doc.numPages, resolvedRange.end));
        const totalToRun = endPage - startPage + 1;
        setTargetPages(totalToRun);
        if (pageMode === 'range') {
          setRangeStart(String(startPage));
          setRangeEnd(String(endPage));
        }

        const allTextChunks: string[] = [];
        let stoppedEarly = false;

        for (let idx = 0; idx < totalToRun; idx++) {
          if (cancelRequestedRef.current) {
            stoppedEarly = true;
            break;
          }
          const p = startPage + idx;
          setStatusLabel(
            locale === 'zh'
              ? `正在渲染并识别第 ${p} 页（进度 ${idx + 1}/${totalToRun}）...`
              : `Rendering & scanning page ${p} (${idx + 1}/${totalToRun})...`
          );

          const { canvas } = await renderPdfPageToCanvas(doc, p, 1.8, 1800);
          try {
            if (cancelRequestedRef.current) {
              stoppedEarly = true;
              break;
            }
            const res = await runOcrOnSingleCanvas(canvas, controller, (pct, st, detail) => {
              if (cancelRequestedRef.current || controller.signal.aborted) return;
              const overall = Math.round(((idx + pct / 100) / totalToRun) * 100);
              setProgress(Math.max(5, Math.min(99, overall)));
              setStatusLabel(
                locale === 'zh'
                  ? `${stageText(st, detail)} · 第 ${p} 页 (${idx + 1}/${totalToRun})`
                  : `${stageText(st, detail)} · Page ${p} (${idx + 1}/${totalToRun})`
              );
            });

            if (res.engine === 'tesseract' && engineMode === 'ppocr-v4') {
              setUsedCompatEngine(true);
            }

            if (p === previewPageRef.current) {
              const baseC = baseCanvasRef.current;
              const sx = baseC && canvas.width > 0 ? baseC.width / canvas.width : 1;
              const sy = baseC && canvas.height > 0 ? baseC.height / canvas.height : 1;
              const scaledLines =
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
              setDetectedLines(scaledLines);
            }

            if (res.text) {
              allTextChunks.push(
                totalToRun > 1 || doc.numPages > 1 ? `--- Page ${p} ---\n${res.text}` : res.text
              );
            } else if (totalToRun > 1) {
              allTextChunks.push(
                locale === 'zh'
                  ? `--- Page ${p} ---\n（本页未检测到清晰文字）`
                  : `--- Page ${p} ---\n(No readable text detected on this page)`
              );
            }
            setCompletedPages(idx + 1);
            setExtractedText(allTextChunks.join('\n\n'));
            setProgress(Math.min(99, Math.round(((idx + 1) / totalToRun) * 100)));
            await new Promise<void>((resolve) => setTimeout(resolve, 0));

            if (cancelRequestedRef.current) {
              stoppedEarly = true;
              break;
            }
          } finally {
            canvas.width = 0;
            canvas.height = 0;
          }
        }

        setWasStopped(stoppedEarly);
        if (!stoppedEarly) setProgress(100);
        if (!stoppedEarly && allTextChunks.length === 0) {
          setError(
            locale === 'zh'
              ? '所选 PDF 页码范围内未检测到清晰文字，可尝试开启「票据强增强」或调低置信度阈值后重试。'
              : 'No readable text detected in the selected PDF page range.'
          );
        }
      } finally {
        await doc.destroy();
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        if (!unmountedRef.current) setWasStopped(true);
      } else if (!unmountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (abortCtrlRef.current === controller) abortCtrlRef.current = null;
      if (!unmountedRef.current) {
        setRunning(false);
        setStopping(false);
      }
    }
  };

  // Update active text when user manually edits the textarea (stays synced with selected batch item!)
  const handleTextEdit = (nextText: string) => {
    setExtractedText(nextText);
    if (!isPdf && selectedBatchId) {
      setBatchItems((prev) =>
        prev.map((it) => (it.id === selectedBatchId ? { ...it, text: nextText } : it))
      );
    }
  };

  // Numeric Proofread Panel handlers
  const handleOpenAuditItem = (item: NumericAuditItem) => {
    if (activeAuditId === item.id) {
      setActiveAuditId(null);
      setAuditZoomUrl(null);
      return;
    }
    setActiveAuditId(item.id);
    setAuditDraftValue(item.value);
    setAuditZoomUrl(renderBoxZoomDataUrl(baseCanvasRef.current, item.box, 380));
  };

  const handleConfirmAuditItem = (item: NumericAuditItem, newValue: string) => {
    const trimmed = newValue.trim();
    const changed = trimmed.length > 0 && trimmed !== item.value;

    if (changed) {
      const nextLines = detectedLines.map((ln, idx) => {
        if (idx !== item.lineIndex) return ln;
        const updatedLineText =
          ln.text.slice(0, item.start) + trimmed + ln.text.slice(item.end);
        return { ...ln, text: updatedLineText, confidence: Math.max(ln.confidence, 0.99) };
      });
      setDetectedLines(nextLines);

      const nextText = isPdf
        ? extractedText.replace(item.value, trimmed)
        : nextLines.map((l) => l.text).join('\n');
      setExtractedText(nextText);

      if (!isPdf && selectedBatchId) {
        setBatchItems((prev) =>
          prev.map((it) =>
            it.id === selectedBatchId
              ? {
                  ...it,
                  lines: nextLines,
                  text: nextText,
                  verifiedAuditIds: Array.from(new Set([...it.verifiedAuditIds, item.id])),
                }
              : it
          )
        );
      } else if (isPdf) {
        setPdfVerifiedAuditIds((prev) => Array.from(new Set([...prev, item.id])));
      }
    } else {
      if (!isPdf && selectedBatchId) {
        setBatchItems((prev) =>
          prev.map((it) =>
            it.id === selectedBatchId
              ? {
                  ...it,
                  verifiedAuditIds: Array.from(new Set([...it.verifiedAuditIds, item.id])),
                }
              : it
          )
        );
      } else if (isPdf) {
        setPdfVerifiedAuditIds((prev) => Array.from(new Set([...prev, item.id])));
      }
    }

    setActiveAuditId(null);
    setAuditZoomUrl(null);
  };

  const handleCopyText = async () => {
    if (!extractedText) return;
    const ok = await copyTextSafe(extractedText);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  };

  const handleCopyLine = async (text: string, idx: number) => {
    const ok = await copyTextSafe(text);
    if (ok) {
      setCopiedLineIdx(idx);
      setTimeout(() => setCopiedLineIdx((cur) => (cur === idx ? null : cur)), 1400);
    }
  };

  const combinedBatchText = useMemo(() => {
    if (isPdf || batchItems.length <= 1) return '';
    const done = batchItems.filter((it) => it.status === 'done' && it.text.trim().length > 0);
    if (done.length === 0) return '';
    return done.map((it) => `=== ${it.file.name} ===\n${it.text}`).join('\n\n');
  }, [batchItems, isPdf]);

  const handleDownloadTxt = () => {
    if (!extractedText || !file) return;
    downloadBlob(
      new Blob([extractedText], { type: 'text/plain;charset=utf-8' }),
      `${getBaseName(file.name)}-ocr.txt`
    );
  };

  const handleDownloadAllBatchTxt = () => {
    if (!combinedBatchText) return;
    downloadBlob(
      new Blob([combinedBatchText], { type: 'text/plain;charset=utf-8' }),
      `zerodrop-ocr-batch-${batchStats.done}imgs.txt`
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
    cancelRequestedRef.current = true;
    abortCtrlRef.current?.abort();
    loadSeqRef.current++;
    releaseBaseCanvas();
    pdfBytesRef.current = null;
    setFile(null);
    setIsPdf(false);
    setBatchItems([]);
    setSelectedBatchId(null);
    setStagingInfo(null);
    setPdfTotalPages(1);
    setPreviewPage(1);
    setPageMode('all');
    setRangeStart('1');
    setRangeEnd('1');
    setImageLoading(false);
    setStopping(false);
    setWasStopped(false);
    setCompletedPages(0);
    setTargetPages(0);
    setDetectedLines([]);
    setExtractedText('');
    setPdfVerifiedAuditIds([]);
    setActiveAuditId(null);
    setAuditZoomUrl(null);
    setUsedCompatEngine(false);
    setCropRect(null);
    setCropMode(false);
    setError(null);
    setProgress(0);
  };

  if (!file && batchItems.length === 0) {
    return (
      <div className="mx-auto max-w-3xl space-y-3">
        <FileDropArea
          accept="image/*,application/pdf,.pdf,.avif,.webp,.bmp"
          multiple
          onFiles={(f) => void loadFiles(f)}
          title={
            locale === 'zh'
              ? '拖入单张或多张票据/截图/扫描 PDF，或直接按 Ctrl+V / ⌘V 粘贴'
              : 'Drop single or multiple images / receipts / scanned PDFs — or press Ctrl+V / ⌘V'
          }
          subtitle={
            locale === 'zh'
              ? '支持多图批量识别（自动标出最模糊一张先试跑再整批跑）、超长图自动切片不掉字、倾斜票据自动纠偏与数字/金额放大核对，100% 本地离线'
              : 'Supports multi-image batch OCR (auto-flags the blurriest image to trial first), tall-image tiling, tilted-receipt deskewing & zoomed numeric/amount proofreading — 100% local'
          }
        />
        <p className="flex items-center justify-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
          <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
          <span>
            {locale === 'zh'
              ? '所有票据与证件照均在本地离线识别，绝不上传服务器，原文件只读不覆盖。'
              : 'Receipts & IDs are processed 100% offline. Originals are strictly read-only.'}
          </span>
        </p>
      </div>
    );
  }

  const isMultiImage = !isPdf && batchItems.length > 1;
  const visibleAuditItems = showAllNumericFields
    ? auditItems
    : auditItems.slice(0, 8);

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      <input
        ref={addMoreInputRef}
        type="file"
        accept="image/*,.avif,.webp,.bmp"
        multiple
        className="hidden"
        onChange={(e) => {
          const picked = Array.from(e.target.files || []).filter((f) => !isPdfFile(f));
          if (picked.length > 0) void stageImageFiles(picked, true);
          e.target.value = '';
        }}
      />

      {/* Left Preview Canvas, Multi-Image Queue & Controls */}
      <div className="space-y-4 lg:col-span-6">
        <div className="zd-panel space-y-4 p-4 sm:p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0 flex-1">
              <p className="truncate text-sm font-semibold text-slate-900 dark:text-white">
                {file?.name}
              </p>
              <p className="font-mono text-xs text-slate-500">
                {file ? formatBytes(file.size) : ''}
                {isPdf
                  ? locale === 'zh'
                    ? ` · 共 ${pdfTotalPages} 页 PDF`
                    : ` · ${pdfTotalPages} pages`
                  : isMultiImage
                    ? locale === 'zh'
                      ? ` · 队列 ${batchStats.done}/${batchStats.total} 张已完成`
                      : ` · ${batchStats.done}/${batchStats.total} images done`
                    : ''}
                {detectedLines.length > 0
                  ? locale === 'zh'
                    ? ` · ${detectedLines.length} 处文字框`
                    : ` · ${detectedLines.length} regions`
                  : ''}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-1.5">
              {!isPdf && (
                <button
                  type="button"
                  disabled={running || imageLoading}
                  onClick={() => addMoreInputRef.current?.click()}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-200/70 disabled:opacity-50 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>{locale === 'zh' ? '加图' : 'Add'}</span>
                </button>
              )}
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
                  <span>{locale === 'zh' ? '框选' : 'Crop'}</span>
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

          {/* Multi-Image Staged Queue with Automatic "Blurriest First" Badge */}
          {isMultiImage && (
            <div className="space-y-2 rounded-xl border border-slate-900/[0.08] bg-well-light/70 p-2.5 dark:border-white/[0.08] dark:bg-well-dark/70">
              <div className="flex flex-wrap items-center justify-between gap-1.5 text-[11px]">
                <span className="inline-flex items-center gap-1 font-semibold text-slate-700 dark:text-slate-200">
                  <Layers className="h-3.5 w-3.5 text-blue-500" />
                  <span>
                    {locale === 'zh'
                      ? `批量队列（共 ${batchItems.length} 张 · 已自动选中最模糊一张供试跑）`
                      : `Batch Queue (${batchItems.length} images · blurriest auto-selected)`}
                  </span>
                </span>
              </div>
              <div className="flex gap-2 overflow-x-auto pb-1">
                {batchItems.map((item, idx) => {
                  const active = item.id === selectedBatchItem?.id;
                  const isBlurriest = item.id === blurriestBatchId;
                  return (
                    <div
                      key={item.id}
                      onClick={() => handleSelectBatchItem(item)}
                      className={`group relative flex w-28 shrink-0 cursor-pointer flex-col rounded-xl border p-1.5 transition-all ${
                        active
                          ? 'border-blue-600 bg-blue-500/10 ring-1 ring-blue-500/30'
                          : 'border-slate-900/[0.08] bg-white hover:border-slate-300 dark:border-white/[0.08] dark:bg-[#171A22]'
                      }`}
                    >
                      <div className="relative h-16 w-full overflow-hidden rounded-lg bg-slate-100 dark:bg-black/30">
                        {item.thumbUrl && (
                          <img
                            src={item.thumbUrl}
                            alt={item.file.name}
                            className="h-full w-full object-contain"
                          />
                        )}
                        <span className="absolute left-1 top-1 rounded bg-black/65 px-1 py-0.5 font-mono text-[9px] font-bold text-white">
                          #{idx + 1}
                        </span>
                        {item.status === 'done' && (
                          <span className="absolute right-1 top-1 rounded-full bg-emerald-500 p-0.5 text-white">
                            <Check className="h-2.5 w-2.5" />
                          </span>
                        )}
                        {item.status === 'running' && (
                          <span className="absolute right-1 top-1 rounded-full bg-blue-600 p-0.5 text-white">
                            <Loader2 className="h-2.5 w-2.5 animate-spin" />
                          </span>
                        )}
                        {item.status === 'error' && (
                          <span className="absolute right-1 top-1 rounded-full bg-rose-500 p-0.5 text-white">
                            <AlertTriangle className="h-2.5 w-2.5" />
                          </span>
                        )}
                        {!running && (
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              handleRemoveBatchItem(item.id);
                            }}
                            aria-label="Remove image"
                            className="absolute bottom-1 right-1 rounded bg-black/60 p-0.5 text-white opacity-0 transition-opacity hover:bg-rose-600 group-hover:opacity-100"
                          >
                            <Trash2 className="h-2.5 w-2.5" />
                          </button>
                        )}
                      </div>
                      <p className="mt-1 truncate text-[10px] font-medium text-slate-700 dark:text-slate-200">
                        {item.file.name}
                      </p>
                      <div className="mt-0.5 flex items-center justify-between gap-1 text-[9px]">
                        {isBlurriest ? (
                          <span className="truncate rounded bg-amber-500/15 px-1 py-0.5 font-semibold text-amber-800 dark:text-amber-300">
                            {locale === 'zh' ? '最模糊·先试' : 'Blurriest'}
                          </span>
                        ) : item.isBlurry ? (
                          <span className="truncate text-amber-600 dark:text-amber-400">
                            {locale === 'zh' ? '较模糊' : 'Blurry'}
                          </span>
                        ) : (
                          <span className="truncate text-slate-400">
                            {locale === 'zh' ? `清晰 ${item.sharpness}` : `Sharp ${item.sharpness}`}
                          </span>
                        )}
                      </div>
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {cropMode && (
            <p className="rounded-lg bg-blue-500/10 px-3 py-1.5 text-[11px] font-medium text-blue-700 dark:text-blue-300">
              {locale === 'zh'
                ? '直接在下方图片上按住左键拖出想要识别的局部区域（再点识别即可只识别框内文字）。'
                : 'Drag directly on the image below to select a specific region to OCR.'}
            </p>
          )}

          <div className="relative flex min-h-[260px] items-center justify-center overflow-hidden rounded-xl border border-slate-900/[0.07] bg-well-light p-2 dark:border-white/[0.07] dark:bg-well-dark">
            {(imageLoading || stagingInfo) && (
              <div className="absolute inset-0 z-10 flex flex-col items-center justify-center gap-2 bg-well-light/85 px-4 text-center text-xs font-medium text-slate-600 dark:bg-well-dark/85 dark:text-slate-300">
                <Loader2 className="h-5 w-5 animate-spin text-blue-500" />
                <span>{stagingInfo || (locale === 'zh' ? '正在解析图片...' : 'Decoding image...')}</span>
              </div>
            )}
            <canvas
              ref={previewCanvasRef}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={handlePointerUp}
              onPointerCancel={handlePointerUp}
              className={`max-h-[440px] max-w-full rounded object-contain shadow-sm ${
                cropMode ? 'cursor-crosshair touch-none' : ''
              }`}
            />
          </div>

          {/* Active Image Smart Engine Metadata Pills (Tiling / Receipt Enhancement) */}
          {!isPdf && selectedBatchItem && (selectedBatchItem.tiled || selectedBatchItem.preprocessed) && (
            <div className="flex flex-wrap items-center gap-1.5 text-[11px]">
              {selectedBatchItem.tiled && (
                <span className="rounded-md bg-blue-500/12 px-2 py-0.5 font-medium text-blue-700 dark:text-blue-300">
                  {locale === 'zh'
                    ? `长图滑窗切片（${selectedBatchItem.tileCount} 块无损防压缩）`
                    : `Tall-image tiled (${selectedBatchItem.tileCount} tiles)`}
                </span>
              )}
              {selectedBatchItem.preprocessed && (
                <span className="rounded-md bg-emerald-500/12 px-2 py-0.5 font-medium text-emerald-700 dark:text-emerald-300">
                  {locale === 'zh' ? '已启用模糊/票据对比度增强' : 'Blurry/Receipt enhanced'}
                </span>
              )}
            </div>
          )}

          {isPdf && pdfTotalPages > 1 && (
            <div className="flex items-center justify-between gap-2 rounded-xl border border-slate-900/[0.07] bg-well-light/70 px-3 py-2 text-xs dark:border-white/[0.07] dark:bg-well-dark">
              <span className="font-medium text-slate-600 dark:text-slate-300">
                {locale === 'zh' ? 'PDF 预览页码' : 'Preview Page'}
              </span>
              <div className="flex items-center gap-1.5">
                <button
                  type="button"
                  disabled={running || imageLoading || previewPage <= 1}
                  onClick={() => handleSwitchPreviewPage(previewPage - 1)}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-slate-900/10 bg-white text-slate-700 disabled:opacity-40 dark:border-white/10 dark:bg-[#171A21] dark:text-slate-200"
                  aria-label={locale === 'zh' ? '上一页' : 'Previous page'}
                >
                  <ChevronLeft className="h-3.5 w-3.5" />
                </button>
                <span className="min-w-[60px] text-center font-mono text-xs font-semibold text-slate-800 dark:text-slate-100">
                  {previewPage} / {pdfTotalPages}
                </span>
                <button
                  type="button"
                  disabled={running || imageLoading || previewPage >= pdfTotalPages}
                  onClick={() => handleSwitchPreviewPage(previewPage + 1)}
                  className="inline-flex h-7 w-7 items-center justify-center rounded-lg border border-slate-900/10 bg-white text-slate-700 disabled:opacity-40 dark:border-white/10 dark:bg-[#171A21] dark:text-slate-200"
                  aria-label={locale === 'zh' ? '下一页' : 'Next page'}
                >
                  <ChevronRight className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          )}

          {/* PDF Page Range Selector */}
          {isPdf && pdfTotalPages > 1 && (
            <div className="space-y-2.5 rounded-xl border border-slate-900/[0.08] bg-well-light/60 p-3 dark:border-white/[0.08] dark:bg-well-dark/70">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                  {locale === 'zh' ? 'PDF 识别范围' : 'PDF Page Range'}
                </span>
                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={running}
                    onClick={() => setPageMode('all')}
                    className={`rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                      pageMode === 'all'
                        ? 'bg-blue-600 text-white'
                        : 'border border-slate-900/10 bg-white text-slate-600 dark:border-white/10 dark:bg-[#171A21] dark:text-slate-300'
                    }`}
                  >
                    {locale === 'zh' ? `识别全部 (${pdfTotalPages} 页)` : `All (${pdfTotalPages}p)`}
                  </button>
                  <button
                    type="button"
                    disabled={running}
                    onClick={() => setPageMode('range')}
                    className={`rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                      pageMode === 'range'
                        ? 'bg-blue-600 text-white'
                        : 'border border-slate-900/10 bg-white text-slate-600 dark:border-white/10 dark:bg-[#171A21] dark:text-slate-300'
                    }`}
                  >
                    {locale === 'zh' ? '自定义页码' : 'Custom Range'}
                  </button>
                </div>
              </div>

              {pageMode === 'range' && (
                <div className="flex flex-wrap items-center justify-between gap-2 pt-0.5 text-xs">
                  <div className="flex items-center gap-1.5">
                    <span className="text-slate-500">{locale === 'zh' ? '第' : 'From'}</span>
                    <input
                      type="number"
                      min={1}
                      max={pdfTotalPages}
                      disabled={running}
                      value={rangeStart}
                      onChange={(e) => setRangeStart(e.target.value)}
                      onBlur={() => setRangeStart(String(resolvedRange.start))}
                      className="w-16 rounded-lg border border-slate-900/12 bg-white px-2 py-1 text-center font-mono text-xs text-slate-900 focus:border-blue-500 focus:outline-none dark:border-white/15 dark:bg-[#13151A] dark:text-white"
                    />
                    <span className="text-slate-500">{locale === 'zh' ? '页 至 第' : 'to'}</span>
                    <input
                      type="number"
                      min={1}
                      max={pdfTotalPages}
                      disabled={running}
                      value={rangeEnd}
                      onChange={(e) => setRangeEnd(e.target.value)}
                      onBlur={() => setRangeEnd(String(resolvedRange.end))}
                      className="w-16 rounded-lg border border-slate-900/12 bg-white px-2 py-1 text-center font-mono text-xs text-slate-900 focus:border-blue-500 focus:outline-none dark:border-white/15 dark:bg-[#13151A] dark:text-white"
                    />
                    <span className="text-slate-500">
                      {locale === 'zh' ? `页 · 共 ${resolvedRange.count} 页` : `(${resolvedRange.count}p)`}
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={running}
                    onClick={() => {
                      setRangeStart(String(previewPage));
                      setRangeEnd(String(previewPage));
                    }}
                    className="rounded-lg border border-slate-900/10 bg-white px-2 py-1 text-[11px] font-medium text-blue-600 hover:bg-blue-50 dark:border-white/10 dark:bg-[#171A21] dark:text-blue-400"
                  >
                    {locale === 'zh' ? `仅当前第 ${previewPage} 页` : `Only p.${previewPage}`}
                  </button>
                </div>
              )}

              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                {locale === 'zh'
                  ? '识别过程实时逐页输出到右侧，长文档可随时点击「停止识别」保留已完成页。'
                  : 'Results stream page-by-page in real time. Stop anytime to keep completed pages.'}
              </p>
            </div>
          )}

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
                {locale === 'zh' ? '中英混排 · 票据/长图高准度' : 'CN + EN · Receipts & Docs'}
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

          {/* Blurry / Receipt Pre-Enhancement Selector */}
          <div className="space-y-1.5">
            <div className="flex items-center justify-between text-xs">
              <span className="font-medium text-slate-600 dark:text-slate-300">
                {locale === 'zh' ? '模糊票据 / 暗光预处理' : 'Blurry / Receipt Pre-Enhance'}
              </span>
              <span className="text-[10px] text-slate-400">
                {locale === 'zh' ? '去阴影 + 锐化数字笔画' : 'Shadow flatten + digit sharpen'}
              </span>
            </div>
            <div className="grid grid-cols-3 gap-1.5">
              {(
                [
                  { id: 'auto', zh: '智能自动', en: 'Auto' },
                  { id: 'receipt', zh: '票据强增强', en: 'Receipt Boost' },
                  { id: 'none', zh: '原图关闭', en: 'Off' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  disabled={running}
                  onClick={() => setPreprocessMode(opt.id)}
                  className={`rounded-lg border px-2 py-1.5 text-[11px] font-semibold transition-colors ${
                    preprocessMode === opt.id
                      ? 'border-blue-600 bg-blue-600 text-white'
                      : 'border-slate-900/[0.08] bg-well-light text-slate-600 hover:bg-slate-200/70 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                  }`}
                >
                  {locale === 'zh' ? opt.zh : opt.en}
                </button>
              ))}
            </div>
          </div>

          {/* Confidence Filter Slider */}
          {engineMode === 'ppocr-v4' && (
            <div>
              <div className="mb-1 flex justify-between text-xs">
                <span className="font-medium text-slate-600 dark:text-slate-300">
                  {locale === 'zh' ? '过滤杂讯置信度阈值（数字行自动保护）' : 'Confidence Filter (Digits Protected)'}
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

          {/* Primary Action Buttons: Smart Trial-First Batch Workflow vs Single Image / PDF */}
          {isMultiImage ? (
            <div className="space-y-2">
              <div className="flex flex-wrap items-center gap-2">
                {batchStats.done === 0 ? (
                  <>
                    <button
                      type="button"
                      disabled={running || imageLoading}
                      onClick={() => void runBatchImagesOcr('current')}
                      className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl bg-blue-600 px-3.5 py-3 text-sm font-semibold text-white shadow-sm transition-opacity hover:bg-blue-700 disabled:opacity-65"
                    >
                      {running || imageLoading ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <ScanText className="h-4 w-4" />
                      )}
                      <span>
                        {running
                          ? locale === 'zh'
                            ? `识字中 ${progress}%...`
                            : `Extracting ${progress}%...`
                          : selectedBatchItem?.id === blurriestBatchId
                            ? locale === 'zh'
                              ? '先试跑最模糊一张'
                              : 'Trial Blurriest First'
                            : locale === 'zh'
                              ? '先试跑当前单张'
                              : 'Trial Current Image'}
                      </span>
                    </button>
                    {!running && (
                      <button
                        type="button"
                        disabled={imageLoading}
                        onClick={() => void runBatchImagesOcr('all')}
                        className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl border border-blue-600/35 bg-blue-600/10 px-3.5 py-3 text-xs font-semibold text-blue-700 hover:bg-blue-600/20 disabled:opacity-50 dark:text-blue-300"
                      >
                        <Layers className="h-3.5 w-3.5" />
                        <span>
                          {locale === 'zh'
                            ? `直接整批跑 (${batchStats.total})`
                            : `Run All (${batchStats.total})`}
                        </span>
                      </button>
                    )}
                  </>
                ) : batchStats.pending > 0 ? (
                  <>
                    <button
                      type="button"
                      disabled={running || imageLoading}
                      onClick={() => void runBatchImagesOcr('remaining')}
                      className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl bg-emerald-600 px-3.5 py-3 text-sm font-semibold text-white shadow-sm transition-opacity hover:bg-emerald-700 disabled:opacity-65"
                    >
                      {running ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <Layers className="h-4 w-4" />
                      )}
                      <span>
                        {running
                          ? locale === 'zh'
                            ? `整批识字中 ${progress}%...`
                            : `Batch OCR ${progress}%...`
                          : locale === 'zh'
                            ? `确认无误，整批识别剩余 ${batchStats.pending} 张`
                            : `Run Remaining ${batchStats.pending} Images`}
                      </span>
                    </button>
                    {!running && (
                      <button
                        type="button"
                        disabled={imageLoading}
                        onClick={() => void runBatchImagesOcr('current')}
                        className="inline-flex shrink-0 items-center justify-center gap-1 rounded-xl border border-slate-900/10 bg-well-light px-3 py-3 text-xs font-semibold text-slate-700 hover:bg-slate-200/70 disabled:opacity-50 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                      >
                        <RefreshCw className="h-3.5 w-3.5" />
                        <span>{locale === 'zh' ? '重跑当前' : 'Re-run'}</span>
                      </button>
                    )}
                  </>
                ) : (
                  <button
                    type="button"
                    disabled={running || imageLoading}
                    onClick={() => void runBatchImagesOcr('current')}
                    className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-3 text-sm font-semibold text-white shadow-sm hover:bg-blue-700 disabled:opacity-65"
                  >
                    {running ? <Loader2 className="h-4 w-4 animate-spin" /> : <RefreshCw className="h-4 w-4" />}
                    <span>
                      {running
                        ? locale === 'zh'
                          ? `整批识字中 ${progress}%...`
                          : `Batch OCR ${progress}%...`
                        : locale === 'zh'
                          ? '全部已完成 · 重新识别当前张'
                          : 'All Done · Re-run Current'}
                    </span>
                  </button>
                )}

                {running && (
                  <button
                    type="button"
                    disabled={stopping}
                    onClick={handleStopOcr}
                    className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-3 text-xs font-semibold text-rose-700 transition-colors hover:bg-rose-500/20 disabled:opacity-50 dark:text-rose-300"
                  >
                    <Square className="h-3.5 w-3.5 fill-current" />
                    <span>{locale === 'zh' ? (stopping ? '停止中...' : '停止') : stopping ? 'Stopping...' : 'Stop'}</span>
                  </button>
                )}
              </div>
            </div>
          ) : (
            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={running || imageLoading}
                onClick={() => void (isPdf ? runPdfOcr() : runBatchImagesOcr('current'))}
                className="inline-flex flex-1 items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-3 text-sm font-semibold text-white shadow-sm transition-opacity hover:bg-blue-700 disabled:opacity-65"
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
                      : isPdf && pdfTotalPages > 1
                        ? locale === 'zh'
                          ? `开始识别 (${resolvedRange.count} 页)`
                          : `Extract (${resolvedRange.count} Pages)`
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
                <button
                  type="button"
                  disabled={stopping}
                  onClick={handleStopOcr}
                  className="inline-flex shrink-0 items-center justify-center gap-1.5 rounded-xl border border-rose-500/40 bg-rose-500/10 px-3.5 py-3 text-xs font-semibold text-rose-700 transition-colors hover:bg-rose-500/20 disabled:opacity-50 dark:text-rose-300"
                >
                  <Square className="h-3.5 w-3.5 fill-current" />
                  <span>{locale === 'zh' ? (stopping ? '停止中...' : '停止识别') : stopping ? 'Stopping...' : 'Stop'}</span>
                </button>
              )}
            </div>
          )}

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

      {/* Right Extracted Text, Numeric/Amount Proofread Panel & Confidence Lines */}
      <div ref={resultPanelRef} className="space-y-4 lg:col-span-6">
        <div className="zd-panel flex h-full flex-col p-4 sm:p-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex flex-wrap items-center gap-2">
              <FileText className="h-4 w-4 text-blue-500" />
              <span className="text-xs font-semibold text-slate-900 dark:text-white">
                {locale === 'zh' ? '识别结果（可直接编辑）' : 'Extracted Text (Editable)'}
              </span>
              {running && targetPages > 1 && (
                <span className="inline-flex items-center gap-1 rounded-md bg-blue-500/12 px-2 py-0.5 font-mono text-[11px] font-semibold text-blue-700 dark:text-blue-300">
                  <Loader2 className="h-3 w-3 animate-spin" />
                  <span>
                    {locale === 'zh'
                      ? `实时输出 ${completedPages}/${targetPages}`
                      : `Live ${completedPages}/${targetPages}`}
                  </span>
                </span>
              )}
              {!running && wasStopped && targetPages > 1 && (
                <span className="rounded-md bg-amber-500/15 px-2 py-0.5 font-mono text-[11px] font-semibold text-amber-800 dark:text-amber-300">
                  {locale === 'zh'
                    ? `已停止 · 保留 ${completedPages}/${targetPages}`
                    : `Stopped · ${completedPages}/${targetPages} kept`}
                </span>
              )}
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

            <div className="flex flex-wrap items-center gap-1.5">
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
                    <span>{locale === 'zh' ? '复制' : 'Copy'}</span>
                  </>
                )}
              </button>
              <button
                type="button"
                disabled={!extractedText}
                onClick={handleDownloadTxt}
                className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-40"
              >
                <Download className="h-3.5 w-3.5" />
                <span>.TXT</span>
              </button>
              {isMultiImage && batchStats.done > 1 && (
                <button
                  type="button"
                  onClick={handleDownloadAllBatchTxt}
                  className="inline-flex items-center gap-1 rounded-xl border border-emerald-600/35 bg-emerald-600/10 px-2.5 py-1.5 text-xs font-semibold text-emerald-700 hover:bg-emerald-600/20 dark:text-emerald-300"
                >
                  <Download className="h-3.5 w-3.5" />
                  <span>
                    {locale === 'zh' ? `合并全部 (${batchStats.done})` : `All (${batchStats.done})`}
                  </span>
                </button>
              )}
              {isMultiImage && batchStats.done > 1 ? (
                <MobileSaveToVaultButton
                  sourceToolId="local-ocr"
                  resetKey={`batch-${batchStats.done}-${batchItems.map((i) => i.text.length).join(',')}`}
                  labelZh={`全部存本地 (${batchStats.done})`}
                  labelEn={`Save All (${batchStats.done})`}
                  compact
                  getFiles={async () => {
                    const done = batchItems.filter((it) => it.status === 'done' && it.text.trim());
                    return done.map((it) => ({
                      blob: new Blob([it.text], { type: 'text/plain;charset=utf-8' }),
                      filename: `${getBaseName(it.file.name)}-ocr.txt`,
                    }));
                  }}
                />
              ) : (
                txtBlob &&
                file && (
                  <MobileSaveToVaultButton
                    sourceToolId="local-ocr"
                    blob={txtBlob}
                    filename={`${getBaseName(file.name)}-ocr.txt`}
                    compact
                  />
                )
              )}
            </div>
          </div>

          {/* Numeric / Amount / ID Proofread Panel */}
          {auditItems.length > 0 && (
            <div className="mb-3 space-y-2 rounded-xl border border-amber-500/25 bg-amber-500/[0.05] p-3 dark:border-amber-400/25 dark:bg-amber-500/[0.07]">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-900 dark:text-white">
                  {riskyAuditCount > 0 ? (
                    <AlertTriangle className="h-3.5 w-3.5 shrink-0 text-amber-600 dark:text-amber-400" />
                  ) : (
                    <CheckCircle2 className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                  )}
                  <span>
                    {locale === 'zh'
                      ? `数字 / 金额快速核对（共 ${auditItems.length} 处${riskyAuditCount > 0 ? ` · ${riskyAuditCount} 处建议重点核对` : ' · 全部高置信'}）`
                      : `Numeric & Amount Check (${auditItems.length} found${riskyAuditCount > 0 ? ` · ${riskyAuditCount} to review` : ''})`}
                  </span>
                </div>
                {auditItems.length > 8 && (
                  <button
                    type="button"
                    onClick={() => setShowAllNumericFields((v) => !v)}
                    className="text-[11px] font-medium text-blue-600 hover:underline dark:text-blue-400"
                  >
                    {showAllNumericFields
                      ? locale === 'zh'
                        ? '收起'
                        : 'Show less'
                      : locale === 'zh'
                        ? `展开全部 ${auditItems.length} 处`
                        : `Show all ${auditItems.length}`}
                  </button>
                )}
              </div>

              <div className="max-h-56 space-y-1.5 overflow-y-auto pr-0.5">
                {visibleAuditItems.map((item) => {
                  const isOpen = activeAuditId === item.id;
                  const kindLabel =
                    item.kind === 'amount'
                      ? locale === 'zh'
                        ? '金额'
                        : 'Amount'
                      : item.kind === 'id-card'
                        ? locale === 'zh'
                          ? '身份证'
                          : 'ID'
                        : item.kind === 'date'
                          ? locale === 'zh'
                            ? '日期'
                            : 'Date'
                          : locale === 'zh'
                            ? '编号'
                            : 'Code';
                  const riskStyle = item.verified
                    ? 'border-emerald-500/30 bg-emerald-500/[0.06]'
                    : item.risk === 'high'
                      ? 'border-rose-500/40 bg-rose-500/[0.07]'
                      : item.risk === 'medium'
                        ? 'border-amber-500/35 bg-white dark:bg-[#171A22]'
                        : 'border-slate-900/[0.08] bg-white/80 dark:border-white/[0.08] dark:bg-[#171A22]';
                  return (
                    <div key={item.id} className={`rounded-lg border p-2 text-xs transition-colors ${riskStyle}`}>
                      <button
                        type="button"
                        onClick={() => handleOpenAuditItem(item)}
                        className="flex w-full items-center justify-between gap-2 text-left"
                      >
                        <div className="flex min-w-0 items-center gap-1.5">
                          <span className="shrink-0 rounded bg-slate-900/[0.07] px-1.5 py-0.5 text-[10px] font-semibold text-slate-700 dark:bg-white/10 dark:text-slate-200">
                            {kindLabel}
                          </span>
                          <span className="truncate font-mono font-bold text-slate-900 dark:text-white">
                            {item.value}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-1.5">
                          {item.verified ? (
                            <span className="inline-flex items-center gap-0.5 rounded bg-emerald-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                              <Check className="h-2.5 w-2.5" />
                              {locale === 'zh' ? '已核对' : 'OK'}
                            </span>
                          ) : item.risk === 'high' ? (
                            <span className="rounded bg-rose-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-rose-700 dark:text-rose-300">
                              {locale === 'zh' ? '高风险' : 'Check'}
                            </span>
                          ) : item.risk === 'medium' ? (
                            <span className="rounded bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-300">
                              {locale === 'zh' ? '建议复核' : 'Review'}
                            </span>
                          ) : (
                            <span className="font-mono text-[10px] text-emerald-600 dark:text-emerald-400">
                              {Math.round(item.confidence * 100)}%
                            </span>
                          )}
                        </div>
                      </button>

                      {!isOpen && !item.verified && item.reasonsZh.length > 0 && (
                        <p className="mt-1 truncate text-[10px] text-amber-800 dark:text-amber-300">
                          {locale === 'zh' ? item.reasonsZh[0] : item.reasonsEn[0]}
                        </p>
                      )}

                      {isOpen && (
                        <div className="mt-2 space-y-2 border-t border-slate-900/[0.08] pt-2 dark:border-white/[0.08]">
                          {auditZoomUrl && (
                            <div className="overflow-hidden rounded-lg border border-slate-900/10 bg-white p-1 dark:border-white/10">
                              <img
                                src={auditZoomUrl}
                                alt="Zoomed source crop"
                                className="mx-auto max-h-20 max-w-full object-contain"
                              />
                            </div>
                          )}
                          {item.reasonsZh.length > 0 && (
                            <p className="text-[11px] text-amber-800 dark:text-amber-300">
                              {locale === 'zh' ? item.reasonsZh.join('；') : item.reasonsEn.join('; ')}
                            </p>
                          )}
                          <div className="flex items-center gap-1.5">
                            <input
                              type="text"
                              value={auditDraftValue}
                              onChange={(e) => setAuditDraftValue(e.target.value)}
                              onKeyDown={(e) => {
                                if (e.key === 'Enter') {
                                  e.preventDefault();
                                  handleConfirmAuditItem(item, auditDraftValue);
                                }
                              }}
                              className="min-w-0 flex-1 rounded-lg border border-slate-900/15 bg-white px-2.5 py-1.5 font-mono text-xs font-semibold text-slate-900 focus:border-blue-500 focus:outline-none dark:border-white/15 dark:bg-[#111318] dark:text-white"
                            />
                            <button
                              type="button"
                              onClick={() => handleConfirmAuditItem(item, auditDraftValue)}
                              className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-emerald-700"
                            >
                              <Check className="h-3 w-3" />
                              <span>
                                {auditDraftValue.trim() !== item.value
                                  ? locale === 'zh'
                                    ? '修正并确认'
                                    : 'Apply'
                                  : locale === 'zh'
                                    ? '确认无误'
                                    : 'Confirm'}
                              </span>
                            </button>
                          </div>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            </div>
          )}

          {extractedText ? (
            <div className="flex flex-1 flex-col space-y-3">
              <textarea
                value={extractedText}
                onChange={(e) => handleTextEdit(e.target.value)}
                rows={10}
                className="min-h-[210px] w-full flex-1 resize-y rounded-xl border border-slate-900/10 bg-well-light p-4 font-sans text-sm leading-relaxed text-slate-900 focus:border-blue-500 focus:outline-none dark:border-white/10 dark:bg-well-dark dark:text-slate-100"
              />

              {/* Per-line clickable confidence chips (color-coded by min-char confidence!) */}
              {detectedLines.length > 0 && (
                <div>
                  <p className="mb-1.5 text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                    {locale === 'zh'
                      ? '逐行结果（点击单行复制 · 橙/红标示建议重点核对）'
                      : 'Detected Lines (click to copy · amber/red = verify)'}
                  </p>
                  <div className="max-h-44 space-y-1.5 overflow-y-auto pr-1">
                    {detectedLines.map((line, idx) => {
                      const dispConf = line.minCharConfidence ?? line.confidence;
                      return (
                        <button
                          key={idx}
                          type="button"
                          onClick={() => void handleCopyLine(line.text, idx)}
                          className="flex w-full items-center justify-between gap-2 rounded-lg border border-slate-900/[0.06] bg-well-light/70 px-3 py-1.5 text-left text-xs hover:border-blue-500/40 dark:border-white/[0.06] dark:bg-well-dark"
                        >
                          <span className="truncate font-medium text-slate-800 dark:text-slate-100">
                            {line.text}
                          </span>
                          <span
                            className={`shrink-0 font-mono text-[10px] ${confidenceBadgeClass(dispConf)}`}
                          >
                            {copiedLineIdx === idx
                              ? '✓'
                              : `${Math.round(line.confidence * 100)}%`}
                          </span>
                        </button>
                      );
                    })}
                  </div>
                </div>
              )}
            </div>
          ) : (
            <div className="flex min-h-[320px] flex-1 flex-col items-center justify-center rounded-xl border border-dashed border-slate-900/10 bg-well-light/50 p-8 text-center dark:border-white/10 dark:bg-well-dark/50">
              <Sparkles className="mb-2.5 h-7 w-7 text-slate-400" />
              <p className="text-xs font-medium text-slate-600 dark:text-slate-300">
                {isMultiImage
                  ? locale === 'zh'
                    ? '已自动选中最模糊的一张，建议先点「先试跑最模糊一张」确认识别率，再整批识别剩余图片'
                    : 'Blurriest image is auto-selected — trial it first, then batch-run the rest'
                  : locale === 'zh'
                    ? '点击「开始本地高精度识字」，自动框出文字区域并提取数字/金额供核对'
                    : 'Click "Extract Text Locally" to detect text and audit numeric/amount fields'}
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
