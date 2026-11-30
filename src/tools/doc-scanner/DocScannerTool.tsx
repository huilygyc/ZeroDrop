import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { PDFDocument } from 'pdf-lib';
import JSZip from 'jszip';
import {
  Archive,
  Camera,
  Check,
  Copy,
  Crop,
  Download,
  FileDown,
  Loader2,
  Maximize2,
  Plus,
  RotateCw,
  ScanLine,
  ScanText,
  Sparkles,
  Trash2,
  Upload,
  Video,
  X,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import {
  applyScanFilter,
  detectDocumentCorners,
  FULL_FRAME_CORNERS,
  rotateCanvas90,
  rotateCorners90CW,
  warpPerspectiveDocument,
  type QuadCorners,
  type ScanFilterId,
} from '../../lib/documentScanner';
import { runPaddleOcrOnCanvas } from '../../lib/ocr';
import { downloadBlob } from '../../lib/format';
import { ProgressBar } from '../../components/ProgressBar';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';

interface ScannedPage {
  id: string;
  name: string;
  rawCanvas: HTMLCanvasElement;
  corners: QuadCorners;
  flatCanvas: HTMLCanvasElement;
  filter: ScanFilterId;
  strength: number;
  enhancedCanvas: HTMLCanvasElement;
  previewUrl: string;
}

const FILTER_LIST: Array<{ id: ScanFilterId; en: string; zh: string }> = [
  { id: 'magic', en: 'Magic Color', zh: '增亮锐化' },
  { id: 'bw', en: 'Crisp B&W', zh: '黑白文档' },
  { id: 'gray', en: 'Grayscale', zh: '灰度扫描' },
  { id: 'lighten', en: 'Lighten', zh: '柔和提亮' },
  { id: 'original', en: 'Original', zh: '原图矫正' },
];

async function fileToCanvas(file: File, maxDim = 2400): Promise<HTMLCanvasElement> {
  const bitmap = await createImageBitmap(file);
  const scale = Math.min(1, maxDim / Math.max(bitmap.width, bitmap.height));
  const canvas = document.createElement('canvas');
  canvas.width = Math.max(1, Math.round(bitmap.width * scale));
  canvas.height = Math.max(1, Math.round(bitmap.height * scale));
  const ctx = canvas.getContext('2d')!;
  ctx.imageSmoothingEnabled = true;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
  bitmap.close();
  return canvas;
}

function canvasToJpegUrl(canvas: HTMLCanvasElement, quality = 0.88): string {
  return canvas.toDataURL('image/jpeg', quality);
}

export default function DocScannerTool({
  initialFiles,
  onConsumeInitialFiles,
}: ToolComponentProps) {
  const { locale, t } = useLanguage();
  const [pages, setPages] = useState<ScannedPage[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mode, setMode] = useState<'view' | 'crop'>('view');

  // Active 4-corner editing state
  const [draftCorners, setDraftCorners] = useState<QuadCorners>(FULL_FRAME_CORNERS);
  const [draggingCorner, setDraggingCorner] = useState<number | null>(null);

  // Built-in live camera modal state
  const [cameraOpen, setCameraOpen] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);

  // Export & OCR states
  const [exportingPdf, setExportingPdf] = useState(false);
  const [exportingZip, setExportingZip] = useState(false);
  const [ocrRunning, setOcrRunning] = useState(false);
  const [ocrProgress, setOcrProgress] = useState(0);
  const [ocrText, setOcrText] = useState<string | null>(null);
  const [copiedOcr, setCopiedOcr] = useState(false);

  const cameraInputRef = useRef<HTMLInputElement>(null);
  const albumInputRef = useRef<HTMLInputElement>(null);
  const cropCanvasRef = useRef<HTMLCanvasElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);

  const stopLiveCamera = useCallback(() => {
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }
    setCameraOpen(false);
  }, []);

  useUnmountCleanup(() => {
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }
  });

  const ingestCanvas = useCallback((rawCanvas: HTMLCanvasElement, name: string, openCrop: boolean) => {
    const detected = detectDocumentCorners(rawCanvas);
    const flatCanvas = warpPerspectiveDocument(rawCanvas, detected);
    const defaultFilter: ScanFilterId = 'magic';
    const defaultStrength = 55;
    const enhancedCanvas = applyScanFilter(flatCanvas, defaultFilter, defaultStrength);

    const newPage: ScannedPage = {
      id: `scan-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
      name,
      rawCanvas,
      corners: detected,
      flatCanvas,
      filter: defaultFilter,
      strength: defaultStrength,
      enhancedCanvas,
      previewUrl: canvasToJpegUrl(enhancedCanvas),
    };

    setPages((prev) => [...prev, newPage]);
    setSelectedId(newPage.id);
    setOcrText(null);
    if (openCrop) {
      setDraftCorners(detected);
      setMode('crop');
    }
  }, []);

  const addFiles = useCallback(
    async (incoming: File[]) => {
      const valid = incoming.filter(
        (f) => f.type.startsWith('image/') || /\.(png|jpe?g|webp|bmp)$/i.test(f.name)
      );
      if (valid.length === 0) return;

      for (let i = 0; i < valid.length; i++) {
        const f = valid[i];
        const rawCanvas = await fileToCanvas(f);
        // Open interactive 4-corner crop immediately for single capture/upload
        ingestCanvas(rawCanvas, f.name, valid.length === 1);
      }
    },
    [ingestCanvas]
  );

  useInitialFiles(initialFiles, onConsumeInitialFiles, (files) => {
    void addFiles(files);
  });

  // Ctrl+V paste support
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

  const selectedPage = useMemo(
    () => pages.find((p) => p.id === selectedId) ?? pages[0] ?? null,
    [pages, selectedId]
  );

  // Paint 4-corner interactive crop editor + precision magnifier loupe
  useEffect(() => {
    if (mode !== 'crop' || !selectedPage || !cropCanvasRef.current) return;
    const canvas = cropCanvasRef.current;
    const raw = selectedPage.rawCanvas;
    canvas.width = raw.width;
    canvas.height = raw.height;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    ctx.drawImage(raw, 0, 0);

    // Dim outside quadrilateral
    const pts = draftCorners.map((c) => ({ x: c.x * w, y: c.y * h }));
    ctx.save();
    ctx.fillStyle = 'rgba(11, 12, 15, 0.48)';
    ctx.beginPath();
    ctx.rect(0, 0, w, h);
    ctx.moveTo(pts[0].x, pts[0].y);
    ctx.lineTo(pts[3].x, pts[3].y);
    ctx.lineTo(pts[2].x, pts[2].y);
    ctx.lineTo(pts[1].x, pts[1].y);
    ctx.closePath();
    ctx.fill('evenodd');
    ctx.restore();

    // Quadrilateral crisp border + subtle 3x3 grid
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

    // Corner handles
    const handleR = Math.max(12, Math.round(Math.max(w, h) / 48));
    pts.forEach((pt, idx) => {
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, handleR, 0, Math.PI * 2);
      ctx.fillStyle = draggingCorner === idx ? '#10B981' : '#2563EB';
      ctx.fill();
      ctx.lineWidth = unit * 1.3;
      ctx.strokeStyle = '#FFFFFF';
      ctx.stroke();
    });

    // Precision 2.4x Magnifier Loupe while dragging a corner
    if (draggingCorner !== null) {
      const pt = pts[draggingCorner];
      const loupeR = Math.max(48, Math.round(Math.min(w, h) * 0.12));
      const loupeX = Math.max(loupeR + 12, Math.min(w - loupeR - 12, pt.x));
      const loupeY = pt.y > loupeR * 2.5 ? pt.y - loupeR * 1.7 : pt.y + loupeR * 1.7;

      ctx.save();
      ctx.beginPath();
      ctx.arc(loupeX, loupeY, loupeR, 0, Math.PI * 2);
      ctx.clip();
      const zoom = 2.4;
      const srcR = loupeR / zoom;
      ctx.drawImage(
        raw,
        pt.x - srcR,
        pt.y - srcR,
        srcR * 2,
        srcR * 2,
        loupeX - loupeR,
        loupeY - loupeR,
        loupeR * 2,
        loupeR * 2
      );
      // Crosshair inside loupe
      ctx.strokeStyle = '#10B981';
      ctx.lineWidth = Math.max(1.5, unit * 0.7);
      ctx.beginPath();
      ctx.moveTo(loupeX - 16, loupeY);
      ctx.lineTo(loupeX + 16, loupeY);
      ctx.moveTo(loupeX, loupeY - 16);
      ctx.lineTo(loupeX, loupeY + 16);
      ctx.stroke();
      ctx.restore();

      ctx.beginPath();
      ctx.arc(loupeX, loupeY, loupeR, 0, Math.PI * 2);
      ctx.lineWidth = unit * 1.5;
      ctx.strokeStyle = '#FFFFFF';
      ctx.stroke();
    }

    ctx.restore();
  }, [mode, selectedPage, draftCorners, draggingCorner]);

  const toNormCoords = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const c = cropCanvasRef.current!;
    const rect = c.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (e.clientX - rect.left) / rect.width)),
      y: Math.max(0, Math.min(1, (e.clientY - rect.top) / rect.height)),
    };
  };

  const handleCropPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!cropCanvasRef.current) return;
    const pt = toNormCoords(e);
    let bestIdx = 0;
    let bestDist = Infinity;
    draftCorners.forEach((c, idx) => {
      const d = Math.hypot(c.x - pt.x, c.y - pt.y);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = idx;
      }
    });
    if (bestDist < 0.16) {
      e.currentTarget.setPointerCapture(e.pointerId);
      setDraggingCorner(bestIdx);
    }
  };

  const handleCropPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (draggingCorner === null) return;
    const pt = toNormCoords(e);
    setDraftCorners((prev) => {
      const next = [...prev] as QuadCorners;
      next[draggingCorner] = pt;
      return next;
    });
  };

  const handleCropPointerUp = () => {
    setDraggingCorner(null);
  };

  const applyDraftCrop = () => {
    if (!selectedPage) return;
    const flatCanvas = warpPerspectiveDocument(selectedPage.rawCanvas, draftCorners);
    const enhancedCanvas = applyScanFilter(flatCanvas, selectedPage.filter, selectedPage.strength);
    const previewUrl = canvasToJpegUrl(enhancedCanvas);

    setPages((prev) =>
      prev.map((p) =>
        p.id === selectedPage.id
          ? { ...p, corners: draftCorners, flatCanvas, enhancedCanvas, previewUrl }
          : p
      )
    );
    setMode('view');
    setOcrText(null);
  };

  const rotateSelectedPage = () => {
    if (!selectedPage) return;
    const rotatedRaw = rotateCanvas90(selectedPage.rawCanvas, true);
    const activeCorners = mode === 'crop' ? draftCorners : selectedPage.corners;
    const rotatedCorners = rotateCorners90CW(activeCorners);
    const flatCanvas = warpPerspectiveDocument(rotatedRaw, rotatedCorners);
    const enhancedCanvas = applyScanFilter(flatCanvas, selectedPage.filter, selectedPage.strength);
    const previewUrl = canvasToJpegUrl(enhancedCanvas);

    setPages((prev) =>
      prev.map((p) =>
        p.id === selectedPage.id
          ? {
              ...p,
              rawCanvas: rotatedRaw,
              corners: rotatedCorners,
              flatCanvas,
              enhancedCanvas,
              previewUrl,
            }
          : p
      )
    );
    if (mode === 'crop') setDraftCorners(rotatedCorners);
    setOcrText(null);
  };

  const updateFilterOrStrength = (
    nextFilter: ScanFilterId,
    nextStrength: number,
    commitCrop = false
  ) => {
    if (!selectedPage) return;
    const activeCorners = commitCrop ? draftCorners : selectedPage.corners;
    const flatCanvas = commitCrop
      ? warpPerspectiveDocument(selectedPage.rawCanvas, activeCorners)
      : selectedPage.flatCanvas;
    const enhancedCanvas = applyScanFilter(flatCanvas, nextFilter, nextStrength);
    const previewUrl = canvasToJpegUrl(enhancedCanvas);
    setPages((prev) =>
      prev.map((p) =>
        p.id === selectedPage.id
          ? {
              ...p,
              corners: activeCorners,
              flatCanvas,
              filter: nextFilter,
              strength: nextStrength,
              enhancedCanvas,
              previewUrl,
            }
          : p
      )
    );
    if (commitCrop) {
      setMode('view');
      setOcrText(null);
    }
  };

  const removePage = (id: string) => {
    setPages((prev) => {
      const next = prev.filter((p) => p.id !== id);
      if (selectedId === id) setSelectedId(next[0]?.id ?? null);
      if (next.length === 0) setMode('view');
      return next;
    });
  };

  // Live Camera Viewfinder (getUserMedia)
  const openLiveCamera = async () => {
    setCameraError(null);
    setCameraOpen(true);
    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
        audio: false,
      });
      streamRef.current = stream;
      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play();
      }
    } catch (err) {
      setCameraError(
        err instanceof Error
          ? err.message
          : locale === 'zh'
            ? '无法访问摄像头，请改用「系统拍照」按钮'
            : 'Camera unavailable — try the native Take Photo button instead.'
      );
    }
  };

  const captureFromLiveCamera = () => {
    const vid = videoRef.current;
    if (!vid || vid.videoWidth === 0) return;
    const c = document.createElement('canvas');
    c.width = vid.videoWidth;
    c.height = vid.videoHeight;
    const ctx = c.getContext('2d')!;
    ctx.drawImage(vid, 0, 0);
    stopLiveCamera();
    ingestCanvas(c, `scan-${pages.length + 1}.jpg`, true);
  };

  // Multi-Page A4 PDF Export (zero watermark!)
  const handleExportPdf = async () => {
    if (pages.length === 0) return;
    setExportingPdf(true);
    try {
      const pdfDoc = await PDFDocument.create();
      const A4_W = 595.28;
      const A4_H = 841.89;

      for (const page of pages) {
        const blob = await new Promise<Blob>((resolve, reject) => {
          page.enhancedCanvas.toBlob(
            (b) => (b ? resolve(b) : reject(new Error('Encode failed'))),
            'image/jpeg',
            0.9
          );
        });
        const jpgBytes = new Uint8Array(await blob.arrayBuffer());
        const img = await pdfDoc.embedJpg(jpgBytes);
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
      }

      const bytes = await pdfDoc.save({ useObjectStreams: true });
      downloadBlob(
        new Blob([bytes as BlobPart], { type: 'application/pdf' }),
        `ZeroDrop-Scan-${pages.length}p.pdf`
      );
    } finally {
      setExportingPdf(false);
    }
  };

  const handleDownloadImages = async () => {
    if (pages.length === 0) return;
    if (pages.length === 1) {
      const blob = await new Promise<Blob | null>((r) =>
        pages[0].enhancedCanvas.toBlob((b) => r(b), 'image/png')
      );
      if (blob) downloadBlob(blob, 'ZeroDrop-Scan-1.png');
      return;
    }
    setExportingZip(true);
    try {
      const zip = new JSZip();
      for (let i = 0; i < pages.length; i++) {
        const blob = await new Promise<Blob | null>((r) =>
          pages[i].enhancedCanvas.toBlob((b) => r(b), 'image/png')
        );
        if (blob) zip.file(`scan-page-${String(i + 1).padStart(2, '0')}.png`, blob);
      }
      const zipBlob = await zip.generateAsync({ type: 'blob' });
      downloadBlob(zipBlob, `ZeroDrop-Scans-${pages.length}p.zip`);
    } finally {
      setExportingZip(false);
    }
  };

  // Run PaddleOCR v4 directly on the flattened enhanced scan!
  const handleExtractOcr = async () => {
    if (!selectedPage) return;
    setOcrRunning(true);
    setOcrProgress(8);
    setOcrText(null);
    try {
      const res = await runPaddleOcrOnCanvas(selectedPage.enhancedCanvas, 0.45, (pct) => {
        setOcrProgress(pct);
      });
      setOcrText(
        res.text ||
          (locale === 'zh' ? '未检测到清晰文字，可尝试切换滤镜后重试。' : 'No clear text detected.')
      );
    } catch (err) {
      setOcrText(`Error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setOcrRunning(false);
    }
  };

  return (
    <div className="space-y-5">
      {/* Hidden native rear-camera capture input + album picker */}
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

      {/* Built-in Live Camera Viewfinder Modal */}
      {cameraOpen && (
        <div className="fixed inset-0 z-50 flex flex-col items-center justify-center bg-black/90 p-4 backdrop-blur-sm">
          <div className="relative w-full max-w-2xl overflow-hidden rounded-3xl border border-white/15 bg-black shadow-2xl">
            <div className="flex items-center justify-between border-b border-white/10 px-4 py-3 text-white">
              <span className="flex items-center gap-2 text-xs font-semibold">
                <ScanLine className="h-4 w-4 text-emerald-400" />
                <span>{locale === 'zh' ? '将文档对准取景框拍摄' : 'Align document inside frame'}</span>
              </span>
              <button
                type="button"
                onClick={stopLiveCamera}
                className="rounded-lg p-1.5 text-slate-300 hover:bg-white/10 hover:text-white"
              >
                <X className="h-4 w-4" />
              </button>
            </div>

            {cameraError ? (
              <div className="p-10 text-center text-xs text-rose-300">
                <p>{cameraError}</p>
                <button
                  type="button"
                  onClick={() => {
                    stopLiveCamera();
                    cameraInputRef.current?.click();
                  }}
                  className="mt-4 rounded-xl bg-blue-600 px-4 py-2 font-semibold text-white"
                >
                  {locale === 'zh' ? '调用系统相机拍照' : 'Use System Camera'}
                </button>
              </div>
            ) : (
              <div className="relative aspect-[3/4] max-h-[68vh] w-full bg-black sm:aspect-[4/3]">
                <video
                  ref={videoRef}
                  playsInline
                  muted
                  autoPlay
                  className="h-full w-full object-cover"
                />
                {/* Optical viewfinder frame guide */}
                <div className="pointer-events-none absolute inset-6 rounded-2xl border-2 border-dashed border-emerald-400/70" />
              </div>
            )}

            {!cameraError && (
              <div className="flex items-center justify-center gap-4 bg-[#0B0C0F] py-4">
                <button
                  type="button"
                  onClick={captureFromLiveCamera}
                  className="flex h-14 w-14 items-center justify-center rounded-full border-4 border-white bg-blue-600 text-white shadow-lg transition-transform active:scale-95"
                  aria-label="Capture"
                >
                  <Camera className="h-6 w-6" />
                </button>
              </div>
            )}
          </div>
        </div>
      )}

      {pages.length === 0 ? (
        /* Empty Capture Hero — Camera-First Mobile & Desktop Ready */
        <div className="mx-auto max-w-3xl">
          <div className="zd-panel p-6 text-center sm:p-10">
            <div className="mx-auto mb-4 flex h-14 w-14 items-center justify-center rounded-2xl border border-blue-500/20 bg-blue-500/10 text-blue-600 dark:text-blue-400">
              <ScanLine className="h-7 w-7" />
            </div>
            <h2 className="font-display text-lg font-bold text-slate-900 dark:text-white sm:text-xl">
              {locale === 'zh'
                ? '拍照扫描文档 · 自动拉平去阴影 · 零水印导 PDF'
                : 'Scan Documents Like CamScanner — 100% Local, Zero Watermark'}
            </h2>
            <p className="mx-auto mt-2 max-w-lg text-xs leading-relaxed text-slate-500 dark:text-slate-400">
              {locale === 'zh'
                ? '手机端点击「直接拍照」调用高清后置摄像头，自动检测文档四角、透视拉平、一键去阴影增白，支持连续多页合成 A4 PDF 或直接 OCR 提字。'
                : 'Snap with your phone rear camera or drop document photos. Automatically detects corners, flattens skewed perspective, erases shadows, and exports clean A4 PDFs or OCR text.'}
            </p>

            <div className="mt-7 grid grid-cols-1 gap-3 sm:grid-cols-3">
              <button
                type="button"
                onClick={() => cameraInputRef.current?.click()}
                className="inline-flex items-center justify-center gap-2 rounded-2xl bg-blue-600 px-5 py-3.5 text-sm font-semibold text-white shadow-md shadow-blue-600/20 transition-colors hover:bg-blue-700"
              >
                <Camera className="h-4 w-4" />
                <span>{locale === 'zh' ? '手机直接拍照' : 'Take Photo'}</span>
              </button>

              <button
                type="button"
                onClick={() => void openLiveCamera()}
                className="inline-flex items-center justify-center gap-2 rounded-2xl border border-slate-900/10 bg-well-light px-5 py-3.5 text-sm font-semibold text-slate-800 transition-colors hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-100 dark:hover:bg-[#232732]"
              >
                <Video className="h-4 w-4 text-emerald-500" />
                <span>{locale === 'zh' ? '实时取景框' : 'Live Camera'}</span>
              </button>

              <button
                type="button"
                onClick={() => albumInputRef.current?.click()}
                className="inline-flex items-center justify-center gap-2 rounded-2xl border border-slate-900/10 bg-well-light px-5 py-3.5 text-sm font-semibold text-slate-800 transition-colors hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-100 dark:hover:bg-[#232732]"
              >
                <Upload className="h-4 w-4 text-blue-500" />
                <span>{locale === 'zh' ? '从相册 / 文件选择' : 'Choose Photos'}</span>
              </button>
            </div>
          </div>
        </div>
      ) : (
        /* Active Multi-Page Scanner Workbench */
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* Left Main Stage: 4-Corner Perspective Crop OR Enhanced Scan Preview */}
          <div className="space-y-4 lg:col-span-8">
            {selectedPage && (
              <div className="zd-panel p-4 sm:p-5">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-2">
                    <span className="rounded-lg bg-blue-500/10 px-2.5 py-1 font-mono text-xs font-bold text-blue-700 dark:text-blue-300">
                      {mode === 'crop'
                        ? locale === 'zh'
                          ? '拖动 4 个角点对准文档边缘'
                          : 'Drag 4 corners to align paper'
                        : `${locale === 'zh' ? '第' : 'Page'} ${pages.findIndex((p) => p.id === selectedPage.id) + 1} / ${pages.length}`}
                    </span>
                  </div>

                  <div className="flex flex-wrap items-center gap-1.5">
                    {mode === 'crop' ? (
                      <>
                        <button
                          type="button"
                          onClick={() => setDraftCorners(detectDocumentCorners(selectedPage.rawCanvas))}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                        >
                          <Sparkles className="h-3.5 w-3.5 text-blue-500" />
                          <span>{locale === 'zh' ? '自动寻边' : 'Auto Detect'}</span>
                        </button>
                        <button
                          type="button"
                          onClick={() => setDraftCorners(FULL_FRAME_CORNERS)}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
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
                          onClick={applyDraftCrop}
                          className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white shadow-sm hover:bg-emerald-700"
                        >
                          <Check className="h-3.5 w-3.5" />
                          <span>{locale === 'zh' ? '确认透视矫正' : 'Flatten Scan'}</span>
                        </button>
                      </>
                    ) : (
                      <>
                        <button
                          type="button"
                          onClick={() => {
                            setDraftCorners(selectedPage.corners);
                            setMode('crop');
                          }}
                          className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                        >
                          <Crop className="h-3.5 w-3.5 text-blue-500" />
                          <span>{locale === 'zh' ? '调整四角' : 'Re-crop'}</span>
                        </button>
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

                {/* Main Canvas Preview */}
                <div className="flex min-h-[360px] items-center justify-center overflow-hidden rounded-xl border border-slate-900/[0.07] bg-well-light p-3 dark:border-white/[0.07] dark:bg-well-dark">
                  {mode === 'crop' ? (
                    <canvas
                      ref={cropCanvasRef}
                      onPointerDown={handleCropPointerDown}
                      onPointerMove={handleCropPointerMove}
                      onPointerUp={handleCropPointerUp}
                      onPointerCancel={handleCropPointerUp}
                      className="max-h-[540px] max-w-full cursor-crosshair touch-none rounded shadow-md"
                    />
                  ) : (
                    <img
                      src={selectedPage.previewUrl}
                      alt={selectedPage.name}
                      className="max-h-[540px] max-w-full rounded border border-slate-900/10 bg-white object-contain shadow-md"
                    />
                  )}
                </div>

                {/* Inline OCR Extraction Result */}
                {ocrRunning && (
                  <div className="mt-4 rounded-xl border border-blue-500/20 bg-blue-500/[0.05] p-3.5">
                    <ProgressBar
                      percent={ocrProgress}
                      label={
                        locale === 'zh'
                          ? '正在调用本地 PaddleOCR v4 提取扫描件文字...'
                          : 'Extracting text locally with PaddleOCR v4...'
                      }
                    />
                  </div>
                )}

                {ocrText !== null && !ocrRunning && (
                  <div className="mt-4 space-y-2 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.06] p-4">
                    <div className="flex items-center justify-between">
                      <span className="text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                        {locale === 'zh' ? '扫描件文字识别结果' : 'Extracted Scan Text'}
                      </span>
                      <button
                        type="button"
                        onClick={async () => {
                          await navigator.clipboard.writeText(ocrText);
                          setCopiedOcr(true);
                          setTimeout(() => setCopiedOcr(false), 1600);
                        }}
                        className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-700"
                      >
                        {copiedOcr ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                        <span>{copiedOcr ? t.common.copied : locale === 'zh' ? '复制文字' : 'Copy'}</span>
                      </button>
                    </div>
                    <textarea
                      value={ocrText}
                      onChange={(e) => setOcrText(e.target.value)}
                      rows={5}
                      className="w-full rounded-lg border border-slate-900/10 bg-white p-2.5 text-xs text-slate-900 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-100"
                    />
                  </div>
                )}
              </div>
            )}

            {/* Multi-Page Scan Filmstrip */}
            <div className="zd-panel p-4">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <span className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                  {locale === 'zh'
                    ? `已扫描页面 (${pages.length} 页)`
                    : `Scanned Pages (${pages.length})`}
                </span>
                <div className="flex flex-wrap items-center gap-1.5">
                  <button
                    type="button"
                    onClick={() => cameraInputRef.current?.click()}
                    className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-700"
                  >
                    <Camera className="h-3.5 w-3.5" />
                    <span>{locale === 'zh' ? '拍下一页' : 'Snap Next'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => albumInputRef.current?.click()}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>{locale === 'zh' ? '添加图片' : 'Add Photo'}</span>
                  </button>
                </div>
              </div>

              <div className="flex gap-3 overflow-x-auto pb-1">
                {pages.map((p, idx) => (
                  <div
                    key={p.id}
                    onClick={() => {
                      setSelectedId(p.id);
                      setMode('view');
                      setOcrText(null);
                    }}
                    className={`group relative w-24 shrink-0 cursor-pointer rounded-xl border p-1.5 transition-all ${
                      selectedPage?.id === p.id
                        ? 'border-blue-600 bg-blue-500/10 ring-1 ring-blue-500/30'
                        : 'border-slate-900/[0.08] bg-well-light/60 dark:border-white/[0.08] dark:bg-well-dark'
                    }`}
                  >
                    <img
                      src={p.previewUrl}
                      alt={`Scan ${idx + 1}`}
                      className="aspect-[3/4] w-full rounded-lg bg-white object-cover"
                    />
                    <div className="mt-1 flex items-center justify-between px-0.5 font-mono text-[10px] text-slate-500">
                      <span>#{idx + 1}</span>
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
                ))}
              </div>
            </div>
          </div>

          {/* Right Filter & Export Inspector */}
          <div className="space-y-4 lg:col-span-4">
            {selectedPage && (
              <div className="zd-panel space-y-5 p-5">
                {/* 5 CamScanner Enhancement Filters */}
                <div>
                  <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
                    {locale === 'zh' ? '扫描件增强滤镜（自动去阴影增白）' : 'Scan Enhancement Filter'}
                  </p>
                  <div className="grid grid-cols-2 gap-1.5">
                    {FILTER_LIST.map((f) => (
                      <button
                        key={f.id}
                        type="button"
                        onClick={() => {
                          updateFilterOrStrength(f.id, selectedPage.strength, mode === 'crop');
                        }}
                        className={`rounded-xl border px-3 py-2 text-xs font-semibold transition-colors ${
                          selectedPage.filter === f.id
                            ? 'border-blue-600 bg-blue-600 text-white'
                            : 'border-slate-900/[0.08] bg-well-light text-slate-700 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                        }`}
                      >
                        {locale === 'zh' ? f.zh : f.en}
                      </button>
                    ))}
                  </div>
                </div>

                {/* Strength Slider */}
                {selectedPage.filter !== 'original' && (
                  <div>
                    <div className="mb-1 flex justify-between text-xs">
                      <span className="font-medium text-slate-600 dark:text-slate-300">
                        {locale === 'zh' ? '增白 / 对比强度' : 'Enhancement Strength'}
                      </span>
                      <span className="font-mono text-slate-500">{selectedPage.strength}%</span>
                    </div>
                    <input
                      type="range"
                      min={15}
                      max={95}
                      step={5}
                      value={selectedPage.strength}
                      onChange={(e) =>
                        updateFilterOrStrength(selectedPage.filter, Number(e.target.value))
                      }
                      className="zd-range"
                    />
                  </div>
                )}

                {/* Export & OCR Actions */}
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
                        ? `导出无水印扫描 PDF（${pages.length} 页）`
                        : `Export Clean A4 PDF (${pages.length}p)`}
                    </span>
                  </button>

                  <button
                    type="button"
                    disabled={exportingZip}
                    onClick={() => void handleDownloadImages()}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-slate-900/10 bg-well-light px-4 py-2.5 text-xs font-semibold text-slate-800 hover:bg-slate-200/70 disabled:opacity-50 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-100"
                  >
                    {exportingZip ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : pages.length > 1 ? (
                      <Archive className="h-3.5 w-3.5" />
                    ) : (
                      <Download className="h-3.5 w-3.5" />
                    )}
                    <span>
                      {pages.length > 1
                        ? locale === 'zh'
                          ? '打包下载全部高清图 (.zip)'
                          : 'Download All PNGs (.zip)'
                        : locale === 'zh'
                          ? '下载高清扫描图 (.png)'
                          : 'Download Scan (.png)'}
                    </span>
                  </button>

                  <button
                    type="button"
                    disabled={ocrRunning}
                    onClick={() => void handleExtractOcr()}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-blue-500/30 bg-blue-500/[0.08] px-4 py-2.5 text-xs font-semibold text-blue-700 hover:bg-blue-500/15 disabled:opacity-50 dark:text-blue-300"
                  >
                    <ScanText className="h-3.5 w-3.5" />
                    <span>
                      {locale === 'zh'
                        ? '一键提取当前页文字 (OCR)'
                        : 'Extract Text from Scan (OCR)'}
                    </span>
                  </button>
                </div>
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
