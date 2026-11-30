import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  RefreshCw,
  Sparkles,
  SplitSquareHorizontal,
  Image as ImageIcon,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import {
  copyImageBlobToClipboard,
  downloadBlob,
  formatBytes,
  getBaseName,
} from '../../lib/format';
import { FileDropArea } from '../../components/FileDropArea';
import { ProgressBar } from '../../components/ProgressBar';
import { BeforeAfterSlider } from '../../components/BeforeAfterSlider';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';

type BgMode = 'transparent' | 'solid' | 'gradient';

const SOLID_SWATCHES = [
  '#FFFFFF',
  '#0F1115',
  '#2563EB',
  '#DC2626',
  '#10B981',
  '#F59E0B',
  '#E2E8F0',
  '#8B5CF6',
];

const GRADIENT_PRESETS = [
  { id: 'cobalt', label: 'Cobalt', stops: ['#1D4ED8', '#06B6D4'] },
  { id: 'dawn', label: 'Dawn', stops: ['#F43F5E', '#FB923C'] },
  { id: 'emerald', label: 'Emerald', stops: ['#059669', '#34D399'] },
  { id: 'obsidian', label: 'Obsidian', stops: ['#0F172A', '#334155'] },
  { id: 'violet', label: 'Iris', stops: ['#6366F1', '#EC4899'] },
  { id: 'pearl', label: 'Pearl', stops: ['#F8FAFC', '#CBD5E1'] },
] as const;

export default function AiBgRemoverTool({
  initialFiles,
  onConsumeInitialFiles,
}: ToolComponentProps) {
  const { t, locale } = useLanguage();
  const [sourceFile, setSourceFile] = useState<File | null>(null);
  const [sourceUrl, setSourceUrl] = useState<string | null>(null);
  const [cutoutBlob, setCutoutBlob] = useState<Blob | null>(null);
  const [composedUrl, setComposedUrl] = useState<string | null>(null);
  const [composedBlob, setComposedBlob] = useState<Blob | null>(null);

  const [processing, setProcessing] = useState(false);
  const [progress, setProgress] = useState(0);
  const [stageText, setStageText] = useState('');
  const [error, setError] = useState<string | null>(null);

  const [bgMode, setBgMode] = useState<BgMode>('transparent');
  const [solidColor, setSolidColor] = useState('#FFFFFF');
  const [gradientId, setGradientId] = useState<string>(GRADIENT_PRESETS[0].id);
  const [viewMode, setViewMode] = useState<'split' | 'result'>('result');
  const [copied, setCopied] = useState(false);
  const [modelVariant, setModelVariant] = useState<'isnet_quint8' | 'isnet_fp16'>('isnet_quint8');

  const urlsRef = useRef<{ source: string | null; composed: string | null }>({
    source: null,
    composed: null,
  });

  useUnmountCleanup(() => {
    if (urlsRef.current.source) URL.revokeObjectURL(urlsRef.current.source);
    if (urlsRef.current.composed) URL.revokeObjectURL(urlsRef.current.composed);
  });

  const runRemoval = useCallback(
    async (file: File, model: 'isnet_quint8' | 'isnet_fp16') => {
      setProcessing(true);
      setError(null);
      setProgress(4);
      setStageText(t.common.aiModelLoading);

      try {
        const { removeBackground } = await import('@imgly/background-removal');
        const resultBlob = await removeBackground(file, {
          model,
          output: {
            format: 'image/png',
            quality: 1,
          },
          progress: (key: string, current: number, total: number) => {
            if (total > 0) {
              const pct = Math.min(99, Math.round((current / total) * 100));
              setProgress(Math.max(5, pct));
            }
            if (key.includes('fetch')) {
              setStageText(t.common.aiModelLoading);
            } else if (key.includes('compute') || key.includes('inference')) {
              setStageText(t.tools.aiBgRemover.rerunning);
            }
          },
        });
        setCutoutBlob(resultBlob);
        setProgress(100);
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      } finally {
        setProcessing(false);
      }
    },
    [t.common.aiModelLoading, t.tools.aiBgRemover.rerunning]
  );

  const loadFile = useCallback(
    (files: File[]) => {
      const file = files[0];
      if (!file) return;
      if (urlsRef.current.source) URL.revokeObjectURL(urlsRef.current.source);
      if (urlsRef.current.composed) URL.revokeObjectURL(urlsRef.current.composed);

      const url = URL.createObjectURL(file);
      urlsRef.current.source = url;
      urlsRef.current.composed = null;

      setSourceFile(file);
      setSourceUrl(url);
      setCutoutBlob(null);
      setComposedUrl(null);
      setComposedBlob(null);
      setError(null);

      void runRemoval(file, modelVariant);
    },
    [modelVariant, runRemoval]
  );

  useInitialFiles(initialFiles, onConsumeInitialFiles, loadFile);

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      for (const item of Array.from(e.clipboardData?.items || [])) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) {
            loadFile([f]);
            break;
          }
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [loadFile]);

  // Composite cutout with chosen background (transparent / solid / gradient)
  useEffect(() => {
    if (!cutoutBlob) return;
    let cancelled = false;

    const compose = async () => {
      if (bgMode === 'transparent') {
        const nextUrl = URL.createObjectURL(cutoutBlob);
        if (cancelled) {
          URL.revokeObjectURL(nextUrl);
          return;
        }
        if (urlsRef.current.composed) URL.revokeObjectURL(urlsRef.current.composed);
        urlsRef.current.composed = nextUrl;
        setComposedBlob(cutoutBlob);
        setComposedUrl(nextUrl);
        return;
      }

      const bitmap = await createImageBitmap(cutoutBlob);
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        bitmap.close();
        return;
      }

      if (bgMode === 'solid') {
        ctx.fillStyle = solidColor;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      } else {
        const preset =
          GRADIENT_PRESETS.find((g) => g.id === gradientId) ?? GRADIENT_PRESETS[0];
        const grad = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
        grad.addColorStop(0, preset.stops[0]);
        grad.addColorStop(1, preset.stops[1]);
        ctx.fillStyle = grad;
        ctx.fillRect(0, 0, canvas.width, canvas.height);
      }

      ctx.drawImage(bitmap, 0, 0);
      bitmap.close();

      const blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (b) => (b ? resolve(b) : reject(new Error('Composition failed'))),
          'image/png'
        );
      });

      if (cancelled) return;
      const nextUrl = URL.createObjectURL(blob);
      if (urlsRef.current.composed) URL.revokeObjectURL(urlsRef.current.composed);
      urlsRef.current.composed = nextUrl;
      setComposedBlob(blob);
      setComposedUrl(nextUrl);
    };

    void compose();
    return () => {
      cancelled = true;
    };
  }, [cutoutBlob, bgMode, solidColor, gradientId]);

  const handleReset = () => {
    if (urlsRef.current.source) URL.revokeObjectURL(urlsRef.current.source);
    if (urlsRef.current.composed) URL.revokeObjectURL(urlsRef.current.composed);
    urlsRef.current = { source: null, composed: null };
    setSourceFile(null);
    setSourceUrl(null);
    setCutoutBlob(null);
    setComposedUrl(null);
    setComposedBlob(null);
    setError(null);
    setProgress(0);
  };

  const handleDownload = () => {
    if (!composedBlob || !sourceFile) return;
    const suffix = bgMode === 'transparent' ? 'cutout' : `bg-${bgMode}`;
    downloadBlob(composedBlob, `${getBaseName(sourceFile.name)}-${suffix}.png`);
  };

  const handleCopy = async () => {
    if (!composedBlob) return;
    const ok = await copyImageBlobToClipboard(composedBlob);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  };

  if (!sourceFile || !sourceUrl) {
    return (
      <div className="mx-auto max-w-3xl space-y-4">
        <FileDropArea
          accept="image/png,image/jpeg,image/webp"
          onFiles={loadFile}
          title={t.common.dropOrClick}
          subtitle={t.tools.aiBgRemover.modelNote}
        />
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      {/* Preview Area */}
      <div className="space-y-4 lg:col-span-8">
        <div className="zd-panel p-4 sm:p-5">
          <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold text-slate-900 dark:text-white">
                {sourceFile.name}
              </p>
              <p className="font-mono text-xs text-slate-500 dark:text-slate-400">
                {formatBytes(sourceFile.size)}
                {composedBlob ? ` → ${formatBytes(composedBlob.size)} (PNG)` : ''}
              </p>
            </div>

            {composedUrl && (
              <div className="inline-flex rounded-xl border border-slate-900/[0.08] bg-well-light p-0.5 dark:border-white/[0.08] dark:bg-well-dark">
                <button
                  type="button"
                  onClick={() => setViewMode('result')}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                    viewMode === 'result'
                      ? 'bg-white text-slate-900 shadow-sm dark:bg-[#1A1D24] dark:text-white'
                      : 'text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                  }`}
                >
                  <ImageIcon className="h-3.5 w-3.5" />
                  <span>{t.tools.aiBgRemover.viewResult}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('split')}
                  className={`inline-flex items-center gap-1.5 rounded-lg px-2.5 py-1 text-xs font-medium transition-colors ${
                    viewMode === 'split'
                      ? 'bg-white text-slate-900 shadow-sm dark:bg-[#1A1D24] dark:text-white'
                      : 'text-slate-500 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                  }`}
                >
                  <SplitSquareHorizontal className="h-3.5 w-3.5" />
                  <span>{t.tools.aiBgRemover.viewSplit}</span>
                </button>
              </div>
            )}
          </div>

          {processing ? (
            <div className="checkerboard relative flex aspect-[16/10] w-full flex-col items-center justify-center overflow-hidden rounded-xl border border-slate-900/[0.08] p-6 dark:border-white/[0.08]">
              <img
                src={sourceUrl}
                alt=""
                className="absolute inset-0 h-full w-full object-contain opacity-25 blur-sm"
              />
              <div className="relative z-10 w-full max-w-md rounded-2xl border border-slate-900/10 bg-white/95 p-5 shadow-xl backdrop-blur-md dark:border-white/10 dark:bg-[#13151A]/95">
                <div className="mb-3 flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-white">
                  <Sparkles className="h-4 w-4 animate-pulse text-blue-600 dark:text-blue-400" />
                  <span>
                    {locale === 'zh' ? '正在本地运行 AI 抠图模型' : 'Running Local AI Segmentation'}
                  </span>
                </div>
                <ProgressBar
                  percent={progress}
                  label={stageText}
                  sublabel={t.tools.aiBgRemover.modelNote}
                  accent="blue"
                />
              </div>
            </div>
          ) : error ? (
            <div className="flex aspect-[16/10] flex-col items-center justify-center rounded-xl border border-rose-500/30 bg-rose-500/[0.06] p-6 text-center">
              <p className="text-sm font-semibold text-rose-700 dark:text-rose-300">
                {t.common.errorPrefix}: {error}
              </p>
              <button
                type="button"
                onClick={() => void runRemoval(sourceFile, modelVariant)}
                className="mt-4 inline-flex items-center gap-1.5 rounded-xl bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-700"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>{t.tools.aiBgRemover.runCutout}</span>
              </button>
            </div>
          ) : composedUrl ? (
            viewMode === 'split' ? (
              <BeforeAfterSlider
                beforeSrc={sourceUrl}
                afterSrc={composedUrl}
                beforeLabel={t.common.original}
                afterLabel={locale === 'zh' ? 'AI 抠图' : 'AI Cutout'}
                checkerboard
              />
            ) : (
              <div className="checkerboard flex aspect-[16/10] w-full items-center justify-center overflow-hidden rounded-xl border border-slate-900/[0.08] dark:border-white/[0.08]">
                <img
                  src={composedUrl}
                  alt="AI Background Removed"
                  className="h-full w-full object-contain"
                />
              </div>
            )
          ) : null}
        </div>
      </div>

      {/* Right Inspector */}
      <div className="space-y-4 lg:col-span-4">
        <div className="zd-panel space-y-5 p-5">
          {/* AI Model Precision */}
          <div>
            <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
              {locale === 'zh' ? '推理模型精度' : 'Local AI Model'}
            </p>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={processing}
                onClick={() => {
                  setModelVariant('isnet_quint8');
                  if (sourceFile) void runRemoval(sourceFile, 'isnet_quint8');
                }}
                className={`rounded-xl border px-3 py-2 text-left text-xs transition-colors ${
                  modelVariant === 'isnet_quint8'
                    ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:border-blue-400 dark:bg-blue-500/20 dark:text-blue-300'
                    : 'border-slate-900/[0.08] bg-well-light/70 text-slate-600 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                }`}
              >
                <div className="font-semibold">
                  {locale === 'zh' ? '极速轻量' : 'Fast (Quint8)'}
                </div>
                <div className="text-[10px] opacity-75">~40 MB</div>
              </button>
              <button
                type="button"
                disabled={processing}
                onClick={() => {
                  setModelVariant('isnet_fp16');
                  if (sourceFile) void runRemoval(sourceFile, 'isnet_fp16');
                }}
                className={`rounded-xl border px-3 py-2 text-left text-xs transition-colors ${
                  modelVariant === 'isnet_fp16'
                    ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:border-blue-400 dark:bg-blue-500/20 dark:text-blue-300'
                    : 'border-slate-900/[0.08] bg-well-light/70 text-slate-600 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                }`}
              >
                <div className="font-semibold">
                  {locale === 'zh' ? '精细发丝' : 'Fine (FP16)'}
                </div>
                <div className="text-[10px] opacity-75">~80 MB</div>
              </button>
            </div>
          </div>

          {/* Background Selector */}
          <div>
            <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
              {t.tools.aiBgRemover.bgType}
            </p>
            <div className="grid grid-cols-3 gap-1.5">
              {(
                [
                  { id: 'transparent', label: t.tools.aiBgRemover.transparent },
                  { id: 'solid', label: t.tools.aiBgRemover.solid },
                  { id: 'gradient', label: t.tools.aiBgRemover.gradient },
                ] as const
              ).map((mode) => (
                <button
                  key={mode.id}
                  type="button"
                  onClick={() => setBgMode(mode.id)}
                  className={`rounded-lg border px-2 py-2 text-xs font-medium transition-colors ${
                    bgMode === mode.id
                      ? 'border-blue-600 bg-blue-600 text-white dark:border-blue-500 dark:bg-blue-500'
                      : 'border-slate-900/[0.08] bg-well-light/70 text-slate-700 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                  }`}
                >
                  {mode.label}
                </button>
              ))}
            </div>

            {bgMode === 'solid' && (
              <div className="mt-3 flex flex-wrap items-center gap-2">
                {SOLID_SWATCHES.map((hex) => (
                  <button
                    key={hex}
                    type="button"
                    aria-label={hex}
                    onClick={() => setSolidColor(hex)}
                    style={{ backgroundColor: hex }}
                    className={`h-7 w-7 rounded-lg border transition-transform ${
                      solidColor === hex
                        ? 'scale-110 border-blue-600 ring-2 ring-blue-500/40'
                        : 'border-slate-900/15 dark:border-white/20'
                    }`}
                  />
                ))}
                <label className="relative flex h-7 cursor-pointer items-center gap-1 rounded-lg border border-slate-900/10 bg-well-light px-2 text-[11px] font-medium text-slate-600 dark:border-white/10 dark:bg-well-dark dark:text-slate-300">
                  <input
                    type="color"
                    value={solidColor}
                    onChange={(e) => setSolidColor(e.target.value)}
                    className="h-4 w-4 cursor-pointer border-0 bg-transparent p-0"
                  />
                  <span>{t.tools.aiBgRemover.customColor}</span>
                </label>
              </div>
            )}

            {bgMode === 'gradient' && (
              <div className="mt-3 grid grid-cols-3 gap-2">
                {GRADIENT_PRESETS.map((g) => (
                  <button
                    key={g.id}
                    type="button"
                    onClick={() => setGradientId(g.id)}
                    style={{
                      backgroundImage: `linear-gradient(135deg, ${g.stops[0]}, ${g.stops[1]})`,
                    }}
                    className={`h-9 rounded-lg border transition-transform ${
                      gradientId === g.id
                        ? 'scale-[1.03] border-white ring-2 ring-blue-500'
                        : 'border-slate-900/10 dark:border-white/10'
                    }`}
                    title={g.label}
                  />
                ))}
              </div>
            )}
          </div>

          {/* Export Actions */}
          <div className="space-y-2 border-t border-slate-900/[0.07] pt-4 dark:border-white/[0.07]">
            <button
              type="button"
              disabled={!composedBlob || processing}
              onClick={handleDownload}
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-emerald-700 disabled:opacity-50 dark:bg-emerald-500 dark:hover:bg-emerald-600"
            >
              <Download className="h-4 w-4" />
              <span>{t.common.exportPng}</span>
            </button>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={!composedBlob || processing}
                onClick={() => void handleCopy()}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-900/[0.08] bg-well-light px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-200/70 disabled:opacity-50 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200 dark:hover:bg-[#232732]"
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
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-900/[0.08] bg-well-light px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200 dark:hover:bg-[#232732]"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>{t.common.reset}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
