import { useCallback, useRef, useState } from 'react';
import { PDFDocument } from 'pdf-lib';
import {
  CheckCircle2,
  Download,
  FileDown,
  FileText,
  Info,
  RefreshCw,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import { openPdfForRender, renderPdfPageToCanvas } from '../../lib/pdf';
import {
  calcSavingsPercent,
  downloadBlob,
  formatBytes,
  formatSavingsLabel,
  getBaseName,
  replaceTemplate,
} from '../../lib/format';
import { FileDropArea } from '../../components/FileDropArea';
import { ProgressBar } from '../../components/ProgressBar';
import { MobileSaveToVaultButton } from '../../components/MobileSaveToVaultButton';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';

type CompressionLevel = 'light' | 'balanced' | 'extreme';

const LEVEL_CONFIG: Record<
  CompressionLevel,
  { scale: number; jpegQuality: number }
> = {
  light: { scale: 2.08, jpegQuality: 0.82 }, // ~150 DPI
  balanced: { scale: 1.66, jpegQuality: 0.68 }, // ~120 DPI
  extreme: { scale: 1.33, jpegQuality: 0.5 }, // ~96 DPI
};

export default function PdfCompressorTool({
  initialFiles,
  onConsumeInitialFiles,
}: ToolComponentProps) {
  const { t, locale } = useLanguage();
  const [file, setFile] = useState<File | null>(null);
  const [pageCount, setPageCount] = useState<number>(0);
  const [previewThumb, setPreviewThumb] = useState<string | null>(null);

  const [level, setLevel] = useState<CompressionLevel>('balanced');
  const [compressing, setCompressing] = useState(false);
  const [progress, setProgress] = useState(0);
  const [progressLabel, setProgressLabel] = useState('');
  const [outputBlob, setOutputBlob] = useState<Blob | null>(null);
  const [keptLossless, setKeptLossless] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const sessionRef = useRef(0);
  const unmountedRef = useRef(false);

  useUnmountCleanup(() => {
    unmountedRef.current = true;
    sessionRef.current += 1;
  });

  const loadFiles = useCallback(async (incoming: File[]) => {
    const f = incoming[0];
    if (!f) return;
    const mySession = ++sessionRef.current;
    const isStale = () => unmountedRef.current || sessionRef.current !== mySession;

    setFile(f);
    setOutputBlob(null);
    setKeptLossless(false);
    setError(null);
    setPreviewThumb(null);

    try {
      const bytes = new Uint8Array(await f.arrayBuffer());
      if (isStale()) return;
      const doc = await openPdfForRender(bytes);
      try {
        if (isStale()) return;
        setPageCount(doc.numPages);
        const { canvas } = await renderPdfPageToCanvas(doc, 1, 0.75, 1000);
        try {
          if (!isStale()) {
            setPreviewThumb(canvas.toDataURL('image/jpeg', 0.82));
          }
        } finally {
          canvas.width = 0;
          canvas.height = 0;
        }
      } finally {
        await doc.destroy();
      }
    } catch (err) {
      if (!isStale()) {
        setError(err instanceof Error ? err.message : String(err));
      }
    }
  }, []);

  useInitialFiles(initialFiles, onConsumeInitialFiles, (files) => {
    void loadFiles(files);
  });

  const handleCompress = async () => {
    if (!file) return;
    const mySession = ++sessionRef.current;
    const isStale = () => unmountedRef.current || sessionRef.current !== mySession;

    setCompressing(true);
    setProgress(2);
    setError(null);
    setOutputBlob(null);
    setKeptLossless(false);

    try {
      const rawBytes = new Uint8Array(await file.arrayBuffer());
      if (isStale()) return;

      // Candidate 1: Lossless object-stream optimization + metadata strip (skip if encrypted so we never corrupt!)
      let losslessBytes: Uint8Array | null = null;
      try {
        const losslessDoc = await PDFDocument.load(rawBytes, {
          ignoreEncryption: false,
          throwOnInvalidObject: false,
        });
        if (!losslessDoc.isEncrypted && !isStale()) {
          losslessDoc.setTitle('');
          losslessDoc.setAuthor('');
          losslessDoc.setSubject('');
          losslessDoc.setKeywords([]);
          losslessDoc.setProducer('ZeroDrop');
          losslessDoc.setCreator('ZeroDrop');
          losslessBytes = await losslessDoc.save({ useObjectStreams: true });
        }
      } catch {
        // Encrypted or non-standard PDF: rely on pdf.js raster compression below
        losslessBytes = null;
      }
      if (isStale()) return;

      // Candidate 2: DPI & JPEG image re-encoding pass via pdfjs + pdf-lib (dimension-capped & leak-free)
      const { scale, jpegQuality } = LEVEL_CONFIG[level];
      const maxSidePx = level === 'light' ? 2200 : level === 'balanced' ? 1800 : 1400;
      const renderDoc = await openPdfForRender(rawBytes);
      const rebuiltDoc = await PDFDocument.create();

      try {
        const total = renderDoc.numPages;

        for (let p = 1; p <= total; p++) {
          if (isStale()) return;
          setProgressLabel(
            replaceTemplate(t.tools.pdfCompressor.compressingPage, {
              current: p,
              total,
            })
          );
          const page = await renderDoc.getPage(p);
          let baseW = 595.28;
          let baseH = 841.89;
          try {
            const baseViewport = page.getViewport({ scale: 1 });
            baseW = baseViewport.width;
            baseH = baseViewport.height;
          } finally {
            page.cleanup();
          }
          if (isStale()) return;

          const { canvas } = await renderPdfPageToCanvas(renderDoc, p, scale, maxSidePx);
          let jpegBytes: Uint8Array;
          try {
            if (isStale()) return;
            const jpegBlob = await new Promise<Blob>((resolve, reject) => {
              canvas.toBlob(
                (b) => (b ? resolve(b) : reject(new Error('JPEG encode failed'))),
                'image/jpeg',
                jpegQuality
              );
            });
            jpegBytes = new Uint8Array(await jpegBlob.arrayBuffer());
          } finally {
            canvas.width = 0;
            canvas.height = 0;
          }
          if (isStale()) return;

          const embeddedImg = await rebuiltDoc.embedJpg(jpegBytes);
          const outPage = rebuiltDoc.addPage([baseW, baseH]);
          outPage.drawImage(embeddedImg, {
            x: 0,
            y: 0,
            width: baseW,
            height: baseH,
          });

          setProgress(Math.round((p / total) * 95));
          if (p % 3 === 0) await new Promise((r) => setTimeout(r, 0));
        }
      } finally {
        await renderDoc.destroy();
      }
      if (isStale()) return;

      const rebuiltBytes = await rebuiltDoc.save({ useObjectStreams: true });
      if (isStale()) return;

      // Choose the genuinely smallest valid output among rebuilt, lossless (if unencrypted), and original
      const bestLosslessBytes =
        losslessBytes && losslessBytes.byteLength < rawBytes.byteLength ? losslessBytes : rawBytes;

      if (rebuiltBytes.byteLength < bestLosslessBytes.byteLength) {
        setOutputBlob(new Blob([rebuiltBytes as BlobPart], { type: 'application/pdf' }));
        setKeptLossless(false);
      } else {
        setOutputBlob(new Blob([bestLosslessBytes as BlobPart], { type: 'application/pdf' }));
        setKeptLossless(true);
      }
      setProgress(100);
    } catch (err) {
      if (!isStale()) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      if (!unmountedRef.current) {
        setCompressing(false);
      }
    }
  };

  const handleReset = () => {
    sessionRef.current += 1;
    setCompressing(false);
    setFile(null);
    setPageCount(0);
    setPreviewThumb(null);
    setOutputBlob(null);
    setKeptLossless(false);
    setError(null);
    setProgress(0);
  };

  if (!file) {
    return (
      <div className="mx-auto max-w-3xl">
        <FileDropArea
          accept="application/pdf,.pdf"
          onFiles={(f) => void loadFiles(f)}
          title={t.common.dropOrClick}
          subtitle={t.tools.pdfCompressor.textPdfNote}
        />
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      {/* Left Preview & Result Summary */}
      <div className="space-y-4 lg:col-span-7">
        <div className="zd-panel p-5">
          <div className="mb-4 flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-3">
              <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl bg-rose-500/10 text-rose-600 dark:text-rose-400">
                <FileText className="h-5 w-5" />
              </div>
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-slate-900 dark:text-white">
                  {file.name}
                </p>
                <p className="font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400">
                  {formatBytes(file.size)} · {pageCount}{' '}
                  {locale === 'zh' ? '页' : pageCount === 1 ? 'page' : 'pages'}
                </p>
              </div>
            </div>

            <button
              type="button"
              disabled={compressing}
              onClick={handleReset}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-900/[0.08] bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-300"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>{t.common.reset}</span>
            </button>
          </div>

          {previewThumb && (
            <div className="flex items-center justify-center rounded-xl border border-slate-900/[0.06] bg-well-light p-4 dark:border-white/[0.06] dark:bg-well-dark">
              <img
                src={previewThumb}
                alt="PDF First Page Preview"
                className="max-h-[360px] rounded-lg border border-slate-900/10 shadow-md"
              />
            </div>
          )}

          {compressing && (
            <div className="mt-4 rounded-xl border border-blue-500/20 bg-blue-500/[0.05] p-4">
              <ProgressBar percent={progress} label={progressLabel || t.common.processing} />
            </div>
          )}

          {error && (
            <div className="mt-4 rounded-xl border border-rose-500/30 bg-rose-500/[0.07] p-3.5 text-xs text-rose-700 dark:text-rose-300">
              {t.common.errorPrefix}: {error}
            </div>
          )}

          {outputBlob && (
            <div className="mt-4 space-y-3 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.07] p-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <div className="flex items-center gap-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                    <CheckCircle2 className="h-4 w-4" />
                    <span>{locale === 'zh' ? 'PDF 压缩完成' : 'PDF Compression Complete'}</span>
                  </div>
                  <div className="mt-1.5 flex flex-wrap items-center gap-2 font-mono text-sm tabular-nums">
                    <span className="text-slate-500 dark:text-slate-400">
                      {formatBytes(file.size)}
                    </span>
                    <span className="text-slate-400">→</span>
                    <span className="font-bold text-slate-900 dark:text-white">
                      {formatBytes(outputBlob.size)}
                    </span>
                    <span
                      className={`rounded-md px-2 py-0.5 text-xs font-bold ${
                        calcSavingsPercent(file.size, outputBlob.size) > 0
                          ? 'bg-emerald-600 text-white'
                          : 'bg-slate-600 text-white'
                      }`}
                    >
                      {formatSavingsLabel(file.size, outputBlob.size)}
                    </span>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      downloadBlob(outputBlob, `${getBaseName(file.name)}-compressed.pdf`)
                    }
                    className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-emerald-700 dark:bg-emerald-500 dark:hover:bg-emerald-600"
                  >
                    <Download className="h-4 w-4" />
                    <span>{t.common.download} PDF</span>
                  </button>
                  <MobileSaveToVaultButton
                    sourceToolId="pdf-compressor"
                    blob={outputBlob}
                    filename={`${getBaseName(file.name)}-compressed.pdf`}
                  />
                </div>
              </div>

              {keptLossless && (
                <p className="flex items-center gap-1.5 text-xs text-slate-600 dark:text-slate-300">
                  <Info className="h-3.5 w-3.5 shrink-0 text-blue-500" />
                  <span>{t.tools.pdfCompressor.keptLosslessNote}</span>
                </p>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Right Compression Levels */}
      <div className="space-y-4 lg:col-span-5">
        <div className="zd-panel space-y-5 p-5">
          <div>
            <p className="mb-2.5 text-xs font-semibold text-slate-700 dark:text-slate-200">
              {t.tools.pdfCompressor.levelLabel}
            </p>
            <div className="space-y-2.5">
              {(
                [
                  {
                    id: 'light',
                    title: t.tools.pdfCompressor.levelLight,
                    desc: t.tools.pdfCompressor.levelLightDesc,
                  },
                  {
                    id: 'balanced',
                    title: t.tools.pdfCompressor.levelBalanced,
                    desc: t.tools.pdfCompressor.levelBalancedDesc,
                  },
                  {
                    id: 'extreme',
                    title: t.tools.pdfCompressor.levelExtreme,
                    desc: t.tools.pdfCompressor.levelExtremeDesc,
                  },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  disabled={compressing}
                  onClick={() => setLevel(opt.id)}
                  className={`flex w-full items-center justify-between rounded-xl border px-4 py-3 text-left transition-all ${
                    level === opt.id
                      ? 'border-blue-600 bg-blue-600/[0.08] dark:border-blue-400 dark:bg-blue-500/15'
                      : 'border-slate-900/[0.08] bg-well-light/60 hover:border-slate-900/20 dark:border-white/[0.08] dark:bg-well-dark'
                  }`}
                >
                  <div>
                    <div className="text-xs font-semibold text-slate-900 dark:text-white">
                      {opt.title}
                    </div>
                    <div className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                      {opt.desc}
                    </div>
                  </div>
                  <div
                    className={`h-3.5 w-3.5 rounded-full border-2 ${
                      level === opt.id
                        ? 'border-blue-600 bg-blue-600 dark:border-blue-400 dark:bg-blue-400'
                        : 'border-slate-300 dark:border-slate-600'
                    }`}
                  />
                </button>
              ))}
            </div>
          </div>

          <p className="rounded-xl bg-well-light p-3 text-[11px] leading-relaxed text-slate-500 dark:bg-well-dark dark:text-slate-400">
            {t.tools.pdfCompressor.textPdfNote}
          </p>

          <button
            type="button"
            disabled={compressing}
            onClick={() => void handleCompress()}
            className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-3 text-sm font-semibold text-white shadow-sm hover:bg-blue-700 disabled:opacity-50 dark:bg-blue-500 dark:hover:bg-blue-600"
          >
            <FileDown className="h-4 w-4" />
            <span>{t.tools.pdfCompressor.compressBtn}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
