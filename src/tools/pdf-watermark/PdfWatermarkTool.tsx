import { useCallback, useEffect, useRef, useState } from 'react';
import JSZip from 'jszip';
import {
  Archive,
  ChevronLeft,
  ChevronRight,
  Download,
  Image as ImageIcon,
  RefreshCw,
  ShieldAlert,
  Stamp,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import {
  drawDiagonalWatermarkOnContext,
  drawImageInVisualCoords,
  generateWatermarkOverlayPng,
  getVisualPageSize,
  loadEditablePdfDocument,
  openPdfForRender,
  renderPdfPageToCanvas,
  type DiagonalWatermarkConfig,
} from '../../lib/pdf';
import {
  downloadBlob,
  formatBytes,
  getBaseName,
  replaceTemplate,
} from '../../lib/format';
import { FileDropArea } from '../../components/FileDropArea';
import { ProgressBar } from '../../components/ProgressBar';
import { MobileSaveToVaultButton } from '../../components/MobileSaveToVaultButton';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';

type TabMode = 'watermark' | 'export-images';

const WATERMARK_PRESETS_ZH = [
  '仅供办理业务使用 · 他用无效',
  '仅供入职/实名核验使用 · 复印无效',
  'CONFIDENTIAL · DO NOT DISTRIBUTE',
  '内部审阅草稿 · 请勿外传',
  '🔒 ZeroDrop 核验副本',
];

const WATERMARK_PRESETS_EN = [
  'CONFIDENTIAL · DO NOT DISTRIBUTE',
  'FOR VERIFICATION USE ONLY',
  'DRAFT · INTERNAL REVIEW ONLY',
  'DO NOT COPY · AUTHORIZED USE ONLY',
  '🔒 ZeroDrop Verified Copy',
];

const COLOR_SWATCHES = ['#64748B', '#DC2626', '#2563EB', '#0F172A', '#059669'];

interface ExportedPageImage {
  pageNum: number;
  url: string;
  blob: Blob;
  width: number;
  height: number;
  format: 'png' | 'jpg';
}

export default function PdfWatermarkTool({
  initialFiles,
  onConsumeInitialFiles,
}: ToolComponentProps) {
  const { t, locale } = useLanguage();
  const [activeTab, setActiveTab] = useState<TabMode>('watermark');
  const [file, setFile] = useState<File | null>(null);
  const [rawBytes, setRawBytes] = useState<Uint8Array | null>(null);
  const [pageCount, setPageCount] = useState<number>(0);
  const [previewPageNum, setPreviewPageNum] = useState<number>(1);

  // Watermark config
  const [wmText, setWmText] = useState<string>(
    locale === 'zh' ? '仅供办理业务使用 · 他用无效' : 'CONFIDENTIAL · DO NOT DISTRIBUTE'
  );
  const [opacity, setOpacity] = useState<number>(0.22);
  const [fontSize, setFontSize] = useState<number>(20);
  const [angle, setAngle] = useState<number>(-32);
  const [spacing, setSpacing] = useState<number>(1.35);
  const [color, setColor] = useState<string>('#64748B');

  // Export to Images config
  const [exportFormat, setExportFormat] = useState<'image/png' | 'image/jpeg'>('image/png');
  const [exportScale, setExportScale] = useState<number>(2);
  const [jpgQuality, setJpgQuality] = useState<number>(90);
  const [exportedImages, setExportedImages] = useState<ExportedPageImage[]>([]);

  const [busy, setBusy] = useState(false);
  const [progress, setProgress] = useState(0);
  const [progressLabel, setProgressLabel] = useState('');
  const [error, setError] = useState<string | null>(null);

  const previewCanvasRef = useRef<HTMLCanvasElement>(null);
  const basePageCanvasRef = useRef<HTMLCanvasElement | null>(null);
  const baseRenderScaleRef = useRef<number>(1.35);
  const exportedUrlsRef = useRef<string[]>([]);
  const runSeqRef = useRef<number>(0);
  const unmountedRef = useRef<boolean>(false);

  const releaseBaseCanvas = () => {
    if (basePageCanvasRef.current) {
      basePageCanvasRef.current.width = 0;
      basePageCanvasRef.current.height = 0;
      basePageCanvasRef.current = null;
    }
    if (previewCanvasRef.current) {
      previewCanvasRef.current.width = 0;
      previewCanvasRef.current.height = 0;
    }
  };

  useUnmountCleanup(() => {
    unmountedRef.current = true;
    runSeqRef.current += 1;
    for (const u of exportedUrlsRef.current) URL.revokeObjectURL(u);
    exportedUrlsRef.current = [];
    releaseBaseCanvas();
  });

  const clearExported = () => {
    for (const u of exportedUrlsRef.current) URL.revokeObjectURL(u);
    exportedUrlsRef.current = [];
    setExportedImages([]);
  };

  const loadFiles = useCallback(async (incoming: File[]) => {
    const f = incoming[0];
    if (!f) return;
    setError(null);
    clearExported();

    try {
      const bytes = new Uint8Array(await f.arrayBuffer());
      const doc = await openPdfForRender(bytes);
      try {
        setFile(f);
        setRawBytes(bytes);
        setPageCount(doc.numPages);
        setPreviewPageNum(1);
      } finally {
        await doc.destroy();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useInitialFiles(initialFiles, onConsumeInitialFiles, (files) => {
    void loadFiles(files);
  });

  // Render underlying PDF preview page whenever file or previewPageNum changes
  const paintCompositePreview = useCallback(() => {
    const base = basePageCanvasRef.current;
    const out = previewCanvasRef.current;
    if (!base || !out) return;

    if (out.width !== base.width || out.height !== base.height) {
      out.width = base.width;
      out.height = base.height;
    }
    const ctx = out.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, out.width, out.height);
    ctx.drawImage(base, 0, 0);

    // Match the exact effective render scale of the base canvas (handles maxSidePx clamping on large pages)
    const config: DiagonalWatermarkConfig = {
      text: wmText,
      fontSize,
      opacity,
      angle,
      color,
      spacing,
    };
    drawDiagonalWatermarkOnContext(ctx, out.width, out.height, config, baseRenderScaleRef.current);
  }, [angle, color, fontSize, opacity, spacing, wmText]);

  const paintCompositePreviewRef = useRef(paintCompositePreview);
  paintCompositePreviewRef.current = paintCompositePreview;

  useEffect(() => {
    if (!rawBytes || activeTab !== 'watermark') return;
    let cancelled = false;

    const renderBase = async () => {
      try {
        const doc = await openPdfForRender(rawBytes);
        let canvas: HTMLCanvasElement | null = null;
        let effectiveScale = 1.35;
        try {
          const page = await doc.getPage(previewPageNum);
          let pagePtWidth = 595.28;
          try {
            pagePtWidth = Math.max(1, page.getViewport({ scale: 1 }).width);
          } finally {
            page.cleanup();
          }
          const rendered = await renderPdfPageToCanvas(doc, previewPageNum, 1.35, 2200);
          canvas = rendered.canvas;
          effectiveScale = canvas.width / pagePtWidth;
        } finally {
          await doc.destroy();
        }
        if (cancelled) {
          if (canvas) {
            canvas.width = 0;
            canvas.height = 0;
          }
          return;
        }
        releaseBaseCanvas();
        basePageCanvasRef.current = canvas;
        baseRenderScaleRef.current = effectiveScale;
        paintCompositePreviewRef.current();
      } catch (err) {
        if (!cancelled) {
          setError(err instanceof Error ? err.message : String(err));
        }
      }
    };

    void renderBase();
    return () => {
      cancelled = true;
    };
  }, [rawBytes, previewPageNum, activeTab]);

  // Real-time instant watermark overlay redraw when sliders/text change (rAF-coalesced)
  useEffect(() => {
    if (activeTab !== 'watermark') return;
    const rafId = requestAnimationFrame(() => {
      paintCompositePreview();
    });
    return () => cancelAnimationFrame(rafId);
  }, [activeTab, paintCompositePreview]);

  const buildWatermarkedPdfBlob = async (
    onProgress?: (pct: number, label: string) => void
  ): Promise<Blob | null> => {
    if (!rawBytes || !file || !wmText.trim()) return null;
    const mySeq = ++runSeqRef.current;
    const isStale = () => unmountedRef.current || runSeqRef.current !== mySeq;

    const { pdfDoc } = await loadEditablePdfDocument(rawBytes);
    if (isStale()) return null;
    const pages = pdfDoc.getPages();
    const total = pages.length;

    const config: DiagonalWatermarkConfig = {
      text: wmText,
      fontSize,
      opacity,
      angle,
      color,
      spacing,
    };

    // Cache PNG overlays per unique visual page size (most PDFs share identical page dimensions!)
    const overlayCache = new Map<string, Awaited<ReturnType<typeof pdfDoc.embedPng>>>();

    for (let i = 0; i < total; i++) {
      if (isStale()) return null;
      const label = replaceTemplate(t.tools.pdfWatermark.applyingPage, {
        current: i + 1,
        total,
      });
      onProgress?.(Math.round((i / Math.max(1, total)) * 90) + 5, label);
      const page = pages[i];
      const { width, height } = getVisualPageSize(page);
      const dimKey = `${Math.round(width)}x${Math.round(height)}`;

      let embeddedWatermark = overlayCache.get(dimKey);
      if (!embeddedWatermark) {
        const pngBytes = await generateWatermarkOverlayPng(width, height, config);
        if (isStale()) return null;
        embeddedWatermark = await pdfDoc.embedPng(pngBytes);
        overlayCache.set(dimKey, embeddedWatermark);
      }

      drawImageInVisualCoords(page, embeddedWatermark, {
        x: 0,
        y: 0,
        width,
        height,
      });

      onProgress?.(Math.round(((i + 1) / Math.max(1, total)) * 95), label);
    }

    if (isStale()) return null;
    const outBytes = await pdfDoc.save({ useObjectStreams: true });
    if (isStale()) return null;
    return new Blob([outBytes as BlobPart], { type: 'application/pdf' });
  };

  const handleApplyWatermark = async () => {
    if (!rawBytes || !file) return;
    setBusy(true);
    setProgress(5);
    setError(null);

    try {
      const blob = await buildWatermarkedPdfBlob((pct, label) => {
        setProgress(pct);
        setProgressLabel(label);
      });
      if (!blob) return;
      downloadBlob(blob, `${getBaseName(file.name)}-watermarked.pdf`);
      setProgress(100);
    } catch (err) {
      if (!unmountedRef.current) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (!unmountedRef.current) {
        setBusy(false);
      }
    }
  };

  const handleExportAllImages = async () => {
    if (!rawBytes) return;
    const mySeq = ++runSeqRef.current;
    const isStale = () => unmountedRef.current || runSeqRef.current !== mySeq;
    const snapMime = exportFormat;
    const snapExt: 'png' | 'jpg' = snapMime === 'image/png' ? 'png' : 'jpg';
    const snapQuality = jpgQuality;
    const snapScale = exportScale;

    setBusy(true);
    setProgress(2);
    setError(null);
    clearExported();

    try {
      const doc = await openPdfForRender(rawBytes);
      const results: ExportedPageImage[] = [];
      try {
        const total = doc.numPages;

        for (let p = 1; p <= total; p++) {
          if (isStale()) break;
          setProgressLabel(
            replaceTemplate(t.tools.pdfWatermark.renderingPage, {
              current: p,
              total,
            })
          );
          const { canvas, width, height } = await renderPdfPageToCanvas(
            doc,
            p,
            snapScale,
            3200
          );
          let blob: Blob;
          try {
            if (isStale()) break;
            blob = await new Promise<Blob>((resolve, reject) => {
              canvas.toBlob(
                (b) => (b ? resolve(b) : reject(new Error('Image export failed'))),
                snapMime,
                snapMime === 'image/jpeg' ? snapQuality / 100 : undefined
              );
            });
          } finally {
            canvas.width = 0;
            canvas.height = 0;
          }
          if (isStale()) break;
          const url = URL.createObjectURL(blob);
          exportedUrlsRef.current.push(url);
          results.push({ pageNum: p, url, blob, width, height, format: snapExt });
          setProgress(Math.round((p / total) * 100));
        }
      } finally {
        await doc.destroy();
      }
      if (isStale()) {
        for (const r of results) {
          URL.revokeObjectURL(r.url);
        }
        exportedUrlsRef.current = exportedUrlsRef.current.filter(
          (u) => !results.some((r) => r.url === u)
        );
        return;
      }
      setExportedImages(results);
    } catch (err) {
      if (!isStale()) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (!unmountedRef.current) {
        setBusy(false);
      }
    }
  };

  const handleDownloadImagesZip = async () => {
    if (exportedImages.length === 0 || !file) return;
    if (exportedImages.length === 1) {
      downloadBlob(
        exportedImages[0].blob,
        `${getBaseName(file.name)}-page-1.${exportedImages[0].format}`
      );
      return;
    }
    const zip = new JSZip();
    const base = getBaseName(file.name);
    for (const img of exportedImages) {
      zip.file(`${base}-page-${String(img.pageNum).padStart(3, '0')}.${img.format}`, img.blob);
    }
    const zipBlob = await zip.generateAsync({ type: 'blob' });
    downloadBlob(zipBlob, `${base}-images.zip`);
  };

  const handleReset = () => {
    runSeqRef.current += 1;
    clearExported();
    releaseBaseCanvas();
    setFile(null);
    setRawBytes(null);
    setPageCount(0);
    setError(null);
    setBusy(false);
  };

  if (!file || !rawBytes) {
    return (
      <div className="mx-auto max-w-3xl space-y-4">
        {/* Mode Switch Preview even before file drop */}
        <div className="flex justify-center">
          <div className="inline-flex rounded-xl border border-slate-900/[0.08] bg-white p-1 shadow-sm dark:border-white/[0.08] dark:bg-[#13151A]">
            <button
              type="button"
              onClick={() => setActiveTab('watermark')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-semibold transition-colors ${
                activeTab === 'watermark'
                  ? 'bg-blue-600 text-white'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
              }`}
            >
              <Stamp className="h-3.5 w-3.5" />
              <span>{t.tools.pdfWatermark.tabWatermark}</span>
            </button>
            <button
              type="button"
              onClick={() => setActiveTab('export-images')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-semibold transition-colors ${
                activeTab === 'export-images'
                  ? 'bg-blue-600 text-white'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
              }`}
            >
              <ImageIcon className="h-3.5 w-3.5" />
              <span>{t.tools.pdfWatermark.tabExportImg}</span>
            </button>
          </div>
        </div>

        <FileDropArea
          accept="application/pdf,.pdf"
          onFiles={(f) => void loadFiles(f)}
          title={t.common.dropOrClick}
          subtitle={
            locale === 'zh'
              ? '支持中英文/Emoji 高清防盗斜纹水印（Canvas 透明图层嵌入，无需下载字体）与逐页导出高清 PNG/JPG'
              : 'Add diagonal CJK/Emoji watermarks via crisp transparent canvas layers, or export every PDF page to HD PNG/JPEG'
          }
        />
      </div>
    );
  }

  return (
    <div className="space-y-5">
      {/* Mode Switch Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex rounded-xl border border-slate-900/[0.08] bg-white p-1 shadow-sm dark:border-white/[0.08] dark:bg-[#13151A]">
          <button
            type="button"
            onClick={() => setActiveTab('watermark')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-semibold transition-colors ${
              activeTab === 'watermark'
                ? 'bg-blue-600 text-white'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
            }`}
          >
            <Stamp className="h-3.5 w-3.5" />
            <span>{t.tools.pdfWatermark.tabWatermark}</span>
          </button>
          <button
            type="button"
            onClick={() => setActiveTab('export-images')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-semibold transition-colors ${
              activeTab === 'export-images'
                ? 'bg-blue-600 text-white'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-300 dark:hover:text-white'
            }`}
          >
            <ImageIcon className="h-3.5 w-3.5" />
            <span>{t.tools.pdfWatermark.tabExportImg}</span>
          </button>
        </div>

        <div className="flex items-center gap-3">
          <span className="font-mono text-xs text-slate-500 dark:text-slate-400">
            {file.name} · {formatBytes(file.size)} · {pageCount}{' '}
            {locale === 'zh' ? '页' : 'pages'}
          </span>
          <button
            type="button"
            disabled={busy}
            onClick={handleReset}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-900/[0.08] bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-300"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>{t.common.reset}</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/[0.07] p-3.5 text-xs text-rose-700 dark:text-rose-300">
          {t.common.errorPrefix}: {error}
        </div>
      )}

      {activeTab === 'watermark' ? (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* Live Watermark WYSIWYG Preview */}
          <div className="lg:col-span-7">
            <div className="zd-panel p-4 sm:p-5">
              <div className="mb-3 flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                  {t.tools.pdfWatermark.previewPage} ({previewPageNum} / {pageCount})
                </span>
                {pageCount > 1 && (
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={previewPageNum <= 1}
                      onClick={() => setPreviewPageNum((p) => Math.max(1, p - 1))}
                      className="rounded-lg border border-slate-900/10 p-1.5 text-slate-600 hover:bg-slate-100 disabled:opacity-40 dark:border-white/10 dark:text-slate-300 dark:hover:bg-white/10"
                    >
                      <ChevronLeft className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      disabled={previewPageNum >= pageCount}
                      onClick={() => setPreviewPageNum((p) => Math.min(pageCount, p + 1))}
                      className="rounded-lg border border-slate-900/10 p-1.5 text-slate-600 hover:bg-slate-100 disabled:opacity-40 dark:border-white/10 dark:text-slate-300 dark:hover:bg-white/10"
                    >
                      <ChevronRight className="h-4 w-4" />
                    </button>
                  </div>
                )}
              </div>

              <div className="flex min-h-[380px] items-center justify-center overflow-hidden rounded-xl border border-slate-900/[0.06] bg-well-light p-4 dark:border-white/[0.06] dark:bg-well-dark">
                <canvas
                  ref={previewCanvasRef}
                  className="max-h-[580px] max-w-full rounded border border-slate-900/10 bg-white shadow-md"
                />
              </div>

              {busy && (
                <div className="mt-4 rounded-xl border border-blue-500/20 bg-blue-500/[0.05] p-4">
                  <ProgressBar percent={progress} label={progressLabel} />
                </div>
              )}
            </div>
          </div>

          {/* Right Watermark Controls */}
          <div className="space-y-4 lg:col-span-5">
            <div className="zd-panel space-y-5 p-5">
              {/* CJK Canvas Badge */}
              <div className="flex items-start gap-2 rounded-xl border border-emerald-500/20 bg-emerald-500/[0.06] p-3 text-[11px] leading-relaxed text-emerald-800 dark:text-emerald-300">
                <ShieldAlert className="mt-0.5 h-4 w-4 shrink-0" />
                <span>{t.tools.pdfWatermark.cjkBadge}</span>
              </div>

              {/* Text Input */}
              <div>
                <label className="mb-1.5 block text-xs font-semibold text-slate-700 dark:text-slate-200">
                  {t.tools.pdfWatermark.watermarkText}
                </label>
                <input
                  type="text"
                  value={wmText}
                  onChange={(e) => setWmText(e.target.value)}
                  className="w-full rounded-xl border border-slate-900/10 bg-well-light px-3.5 py-2.5 text-sm text-slate-900 focus:border-blue-500 focus:outline-none dark:border-white/10 dark:bg-well-dark dark:text-white"
                />
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {(locale === 'zh' ? WATERMARK_PRESETS_ZH : WATERMARK_PRESETS_EN).map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setWmText(preset)}
                      className="rounded-lg border border-slate-900/[0.08] bg-well-light/80 px-2 py-1 text-[11px] text-slate-600 hover:border-blue-500/40 hover:text-blue-700 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300 dark:hover:text-blue-300"
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </div>

              {/* Color Swatches */}
              <div>
                <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
                  {t.tools.pdfWatermark.color}
                </p>
                <div className="flex items-center gap-2">
                  {COLOR_SWATCHES.map((hex) => (
                    <button
                      key={hex}
                      type="button"
                      onClick={() => setColor(hex)}
                      style={{ backgroundColor: hex }}
                      className={`h-7 w-7 rounded-lg border transition-transform ${
                        color === hex
                          ? 'scale-110 border-blue-500 ring-2 ring-blue-500/40'
                          : 'border-slate-900/15 dark:border-white/20'
                      }`}
                    />
                  ))}
                  <input
                    type="color"
                    value={color}
                    onChange={(e) => setColor(e.target.value)}
                    className="h-7 w-8 cursor-pointer rounded border-0 bg-transparent p-0"
                  />
                </div>
              </div>

              {/* Sliders */}
              <div className="space-y-3.5">
                <div>
                  <div className="mb-1 flex justify-between text-xs">
                    <span className="font-medium text-slate-600 dark:text-slate-300">
                      {t.tools.pdfWatermark.opacity}
                    </span>
                    <span className="font-mono tabular-nums text-slate-500">
                      {Math.round(opacity * 100)}%
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0.05}
                    max={0.75}
                    step={0.01}
                    value={opacity}
                    onChange={(e) => setOpacity(Number(e.target.value))}
                    className="zd-range"
                  />
                </div>

                <div>
                  <div className="mb-1 flex justify-between text-xs">
                    <span className="font-medium text-slate-600 dark:text-slate-300">
                      {t.tools.pdfWatermark.fontSize}
                    </span>
                    <span className="font-mono tabular-nums text-slate-500">{fontSize}pt</span>
                  </div>
                  <input
                    type="range"
                    min={10}
                    max={48}
                    value={fontSize}
                    onChange={(e) => setFontSize(Number(e.target.value))}
                    className="zd-range"
                  />
                </div>

                <div>
                  <div className="mb-1 flex justify-between text-xs">
                    <span className="font-medium text-slate-600 dark:text-slate-300">
                      {t.tools.pdfWatermark.angle}
                    </span>
                    <span className="font-mono tabular-nums text-slate-500">{angle}°</span>
                  </div>
                  <input
                    type="range"
                    min={-65}
                    max={65}
                    value={angle}
                    onChange={(e) => setAngle(Number(e.target.value))}
                    className="zd-range"
                  />
                </div>

                <div>
                  <div className="mb-1 flex justify-between text-xs">
                    <span className="font-medium text-slate-600 dark:text-slate-300">
                      {t.tools.pdfWatermark.spacing}
                    </span>
                    <span className="font-mono tabular-nums text-slate-500">
                      {spacing.toFixed(2)}×
                    </span>
                  </div>
                  <input
                    type="range"
                    min={0.8}
                    max={2.6}
                    step={0.05}
                    value={spacing}
                    onChange={(e) => setSpacing(Number(e.target.value))}
                    className="zd-range"
                  />
                </div>
              </div>

              <div className="space-y-2">
                <button
                  type="button"
                  disabled={busy || !wmText.trim()}
                  onClick={() => void handleApplyWatermark()}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-sm font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:opacity-50 dark:bg-emerald-500 dark:hover:bg-emerald-600"
                >
                  <Download className="h-4 w-4" />
                  <span>{t.tools.pdfWatermark.applyDownload}</span>
                </button>
                <MobileSaveToVaultButton
                  sourceToolId="pdf-watermark"
                  disabled={busy || !wmText.trim()}
                  resetKey={`${file.name}-${wmText}-${opacity}-${fontSize}-${angle}-${spacing}-${color}`}
                  labelZh="加水印并保存本地"
                  labelEn="Watermark & Save Local"
                  className="w-full"
                  getFiles={async () => {
                    const blob = await buildWatermarkedPdfBlob();
                    if (!blob) return [];
                    return [{ blob, filename: `${getBaseName(file.name)}-watermarked.pdf` }];
                  }}
                />
              </div>
            </div>
          </div>
        </div>
      ) : (
        /* TAB 2: PDF TO HIGH-RES IMAGES */
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <div className="space-y-4 lg:col-span-8">
            {busy && (
              <div className="zd-panel p-5">
                <ProgressBar percent={progress} label={progressLabel} />
              </div>
            )}

            {exportedImages.length > 0 ? (
              <div className="zd-panel p-5">
                <div className="mb-4 flex flex-wrap items-center justify-between gap-3">
                  <p className="text-sm font-semibold text-slate-900 dark:text-white">
                    {locale === 'zh'
                      ? `已渲染 ${exportedImages.length} 张高清图片`
                      : `${exportedImages.length} high-res images ready`}
                  </p>
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      onClick={() => void handleDownloadImagesZip()}
                      className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-semibold text-white shadow-sm hover:bg-emerald-700 dark:bg-emerald-500 dark:hover:bg-emerald-600"
                    >
                      {exportedImages.length > 1 ? (
                        <Archive className="h-4 w-4" />
                      ) : (
                        <Download className="h-4 w-4" />
                      )}
                      <span>
                        {exportedImages.length > 1
                          ? t.common.downloadAllZip
                          : t.common.download}
                      </span>
                    </button>
                    <MobileSaveToVaultButton
                      sourceToolId="pdf-watermark"
                      labelZh={exportedImages.length > 1 ? `全部存本地 (${exportedImages.length})` : '保存本地'}
                      labelEn="Save Local"
                      getFiles={async () =>
                        exportedImages.map((img) => ({
                          blob: img.blob,
                          filename: `${getBaseName(file.name)}-page-${img.pageNum}.${img.format}`,
                        }))
                      }
                    />
                  </div>
                </div>

                <div className="grid grid-cols-2 gap-4 sm:grid-cols-3">
                  {exportedImages.map((img) => {
                    return (
                      <div
                        key={img.pageNum}
                        className="overflow-hidden rounded-xl border border-slate-900/[0.08] bg-well-light p-2.5 dark:border-white/[0.08] dark:bg-well-dark"
                      >
                        <img
                          src={img.url}
                          alt={`Page ${img.pageNum}`}
                          className="aspect-[3/4] w-full rounded-lg border border-slate-900/10 bg-white object-contain"
                        />
                        <div className="mt-2 flex items-center justify-between gap-2">
                          <div className="min-w-0 font-mono text-[10px] text-slate-500 dark:text-slate-400">
                            <div className="font-semibold text-slate-800 dark:text-slate-200">
                              #{img.pageNum} · {formatBytes(img.blob.size)}
                            </div>
                            <div>
                              {img.width}×{img.height}
                            </div>
                          </div>
                          <button
                            type="button"
                            onClick={() =>
                              downloadBlob(
                                img.blob,
                                `${getBaseName(file.name)}-page-${img.pageNum}.${img.format}`
                              )
                            }
                            className="rounded-lg bg-white p-1.5 text-slate-700 shadow-sm hover:bg-blue-600 hover:text-white dark:bg-[#1A1D24] dark:text-slate-200"
                            title={t.common.download}
                          >
                            <Download className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            ) : (
              <div className="zd-panel flex min-h-[260px] flex-col items-center justify-center p-8 text-center">
                <ImageIcon className="mb-3 h-8 w-8 text-blue-500 opacity-80" />
                <p className="text-sm font-semibold text-slate-900 dark:text-white">
                  {locale === 'zh'
                    ? `准备导出 ${pageCount} 页 PDF 为高清图片`
                    : `Ready to render ${pageCount} PDF page(s) to images`}
                </p>
                <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                  {locale === 'zh'
                    ? '在右侧选择格式与清晰度倍率后点击导出按钮'
                    : 'Choose format & scale on the right, then click Render All Pages'}
                </p>
              </div>
            )}
          </div>

          <div className="lg:col-span-4">
            <div className="zd-panel space-y-5 p-5">
              <div>
                <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
                  {t.tools.pdfWatermark.exportFormat}
                </p>
                <div className="grid grid-cols-2 gap-2">
                  {(
                    [
                      { id: 'image/png', label: 'PNG (Lossless)' },
                      { id: 'image/jpeg', label: 'JPEG' },
                    ] as const
                  ).map((fmt) => (
                    <button
                      key={fmt.id}
                      type="button"
                      disabled={busy}
                      onClick={() => setExportFormat(fmt.id)}
                      className={`rounded-xl border px-3 py-2 text-xs font-semibold transition-colors ${
                        exportFormat === fmt.id
                          ? 'border-blue-600 bg-blue-600 text-white'
                          : 'border-slate-900/[0.08] bg-well-light text-slate-700 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                      }`}
                    >
                      {fmt.label}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
                  {t.tools.pdfWatermark.exportScale}
                </p>
                <div className="grid grid-cols-3 gap-1.5">
                  {[
                    { scale: 1.5, label: '1.5× (SD)' },
                    { scale: 2, label: '2× (HD)' },
                    { scale: 3, label: '3× (Ultra)' },
                  ].map((s) => (
                    <button
                      key={s.scale}
                      type="button"
                      disabled={busy}
                      onClick={() => setExportScale(s.scale)}
                      className={`rounded-lg border px-2 py-2 font-mono text-[11px] font-medium transition-colors ${
                        exportScale === s.scale
                          ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:border-blue-400 dark:bg-blue-500/20 dark:text-blue-300'
                          : 'border-slate-900/[0.08] bg-well-light text-slate-600 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-400'
                      }`}
                    >
                      {s.label}
                    </button>
                  ))}
                </div>
              </div>

              {exportFormat === 'image/jpeg' && (
                <div>
                  <div className="mb-1 flex justify-between text-xs">
                    <span className="font-medium text-slate-600 dark:text-slate-300">
                      {t.tools.pdfWatermark.jpgQuality}
                    </span>
                    <span className="font-mono tabular-nums text-slate-500">
                      {jpgQuality}%
                    </span>
                  </div>
                  <input
                    type="range"
                    min={60}
                    max={100}
                    value={jpgQuality}
                    onChange={(e) => setJpgQuality(Number(e.target.value))}
                    className="zd-range"
                  />
                </div>
              )}

              <button
                type="button"
                disabled={busy}
                onClick={() => void handleExportAllImages()}
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-3 text-sm font-semibold text-white shadow-sm hover:bg-blue-700 disabled:opacity-50 dark:bg-blue-500 dark:hover:bg-blue-600"
              >
                <ImageIcon className="h-4 w-4" />
                <span>{t.tools.pdfWatermark.exportAllBtn}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
