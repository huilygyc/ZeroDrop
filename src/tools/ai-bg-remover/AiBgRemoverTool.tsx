import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import {
  Archive,
  Check,
  CloudDownload,
  Copy,
  Download,
  Image as ImageIcon,
  Loader2,
  Plus,
  RefreshCw,
  ShieldCheck,
  Sparkles,
  SplitSquareHorizontal,
  Trash2,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import {
  copyImageBlobToClipboard,
  downloadBlob,
  formatBytes,
  getBaseName,
} from '../../lib/format';
import { createDownscaledThumbsChunked, revokeThumbUrl } from '../../lib/thumbnail';
import { FileDropArea } from '../../components/FileDropArea';
import { ProgressBar } from '../../components/ProgressBar';
import { BeforeAfterSlider } from '../../components/BeforeAfterSlider';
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

function getNoSimdMessage(locale: 'zh' | 'en'): string {
  return locale === 'zh'
    ? '当前浏览器或旧版 Android WebView（Android 7–9 / Chrome < 91）不支持 WebAssembly SIMD，无法在本地运行 AI 抠图模型。请升级系统 Android System WebView，或在 Chrome 91+ / 桌面端中使用。'
    : 'This browser or older Android WebView (Android 7–9 / Chrome < 91) lacks WebAssembly SIMD support required by the local AI cutout model. Please update Android System WebView or use Chrome 91+ / Desktop.';
}

type BgMode = 'transparent' | 'solid' | 'gradient';

interface CutoutItem {
  id: string;
  file: File;
  thumbUrl: string;
  cutoutBlob: Blob | null;
  status: 'queued' | 'processing' | 'done' | 'error';
  progress: number;
  stageText: string;
  error?: string;
}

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

async function decodeCutoutBlob(
  blob: Blob
): Promise<{ source: CanvasImageSource; width: number; height: number; close: () => void }> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(blob);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        close: () => bitmap.close(),
      };
    } catch {
      // Fallback for older Android 7-9 WebViews
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to decode cutout image'));
      el.src = url;
    });
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      close: () => {},
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

async function compositeCutout(
  cutoutBlob: Blob,
  bgMode: BgMode,
  solidColor: string,
  gradientId: string
): Promise<Blob> {
  if (bgMode === 'transparent') return cutoutBlob;
  const { source, width, height, close } = await decodeCutoutBlob(cutoutBlob);
  const canvas = document.createElement('canvas');
  canvas.width = width;
  canvas.height = height;
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) {
      return cutoutBlob;
    }

    if (bgMode === 'solid') {
      ctx.fillStyle = solidColor;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    } else {
      const preset = GRADIENT_PRESETS.find((g) => g.id === gradientId) ?? GRADIENT_PRESETS[0];
      const grad = ctx.createLinearGradient(0, 0, canvas.width, canvas.height);
      grad.addColorStop(0, preset.stops[0]);
      grad.addColorStop(1, preset.stops[1]);
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, canvas.width, canvas.height);
    }

    ctx.drawImage(source, 0, 0);

    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error('Composition failed'))),
        'image/png'
      );
    });
  } finally {
    close();
    canvas.width = 0;
    canvas.height = 0;
  }
}

export default function AiBgRemoverTool({
  initialFiles,
  onConsumeInitialFiles,
  onHandoffToTool,
}: ToolComponentProps) {
  const { t, locale } = useLanguage();
  const [items, setItems] = useState<CutoutItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [composedUrl, setComposedUrl] = useState<string | null>(null);
  const [composedBlob, setComposedBlob] = useState<Blob | null>(null);

  const [bgMode, setBgMode] = useState<BgMode>('transparent');
  const [solidColor, setSolidColor] = useState('#FFFFFF');
  const [gradientId, setGradientId] = useState<string>(GRADIENT_PRESETS[0].id);
  const [viewMode, setViewMode] = useState<'split' | 'result'>('result');
  const [copied, setCopied] = useState(false);
  const [zipping, setZipping] = useState(false);
  const [modelVariant, setModelVariant] = useState<'isnet_quint8' | 'isnet_fp16'>('isnet_quint8');

  // Proactive offline model preloading
  const [preloading, setPreloading] = useState(false);
  const [preloadPct, setPreloadPct] = useState(0);
  const [preloadedReady, setPreloadedReady] = useState(false);
  const [preloadError, setPreloadError] = useState<string | null>(null);

  const wasmSimdSupported = useMemo(() => supportsWasmSimd(), []);
  const [selectedSourceUrl, setSelectedSourceUrl] = useState<string | null>(null);
  const selectedSourceUrlRef = useRef<string | null>(null);

  const itemsRef = useRef<CutoutItem[]>([]);
  itemsRef.current = items;
  const unmountedRef = useRef(false);
  const sessionEpochRef = useRef(0);
  const removedIdsRef = useRef<Set<string>>(new Set());
  const composedUrlRef = useRef<string | null>(null);
  const processingLockRef = useRef(false);
  const addInputRef = useRef<HTMLInputElement>(null);

  useUnmountCleanup(() => {
    unmountedRef.current = true;
    sessionEpochRef.current += 1;
    for (const item of itemsRef.current) {
      revokeThumbUrl(item.thumbUrl);
    }
    if (selectedSourceUrlRef.current) URL.revokeObjectURL(selectedSourceUrlRef.current);
    if (composedUrlRef.current) URL.revokeObjectURL(composedUrlRef.current);
  });

  const processQueue = useCallback(
    async (model: 'isnet_quint8' | 'isnet_fp16') => {
      if (processingLockRef.current) return;
      processingLockRef.current = true;

      const updateItemsSync = (updater: (prev: CutoutItem[]) => CutoutItem[]) => {
        const nextList = updater(itemsRef.current);
        itemsRef.current = nextList;
        if (!unmountedRef.current) setItems(nextList);
      };

      try {
        if (!supportsWasmSimd()) {
          const msg = getNoSimdMessage(locale);
          updateItemsSync((prev) =>
            prev.map((i) => (i.status === 'queued' ? { ...i, status: 'error', error: msg } : i))
          );
          return;
        }

        const { removeBackground } = await import('@imgly/background-removal');

        while (!unmountedRef.current) {
          const next = itemsRef.current.find((i) => i.status === 'queued');
          if (!next) break;

          // Update itemsRef synchronously before dispatching async inference so fast rejections never re-pick the same item
          updateItemsSync((prev) =>
            prev.map((i) =>
              i.id === next.id
                ? { ...i, status: 'processing', progress: 5, stageText: t.common.aiModelLoading, error: undefined }
                : i
            )
          );

          try {
            const resultBlob = await removeBackground(next.file, {
              model,
              output: { format: 'image/png', quality: 1 },
              progress: (key: string, current: number, total: number) => {
                if (unmountedRef.current) return;
                const pct = total > 0 ? Math.max(6, Math.min(99, Math.round((current / total) * 100))) : 50;
                const stage = key.includes('fetch')
                  ? t.common.aiModelLoading
                  : t.tools.aiBgRemover.rerunning;
                updateItemsSync((prev) =>
                  prev.map((i) => (i.id === next.id ? { ...i, progress: pct, stageText: stage } : i))
                );
              },
            });

            if (unmountedRef.current) break;
            setPreloadedReady(true);
            setPreloadError(null);
            updateItemsSync((prev) =>
              prev.map((i) =>
                i.id === next.id
                  ? { ...i, status: 'done', progress: 100, cutoutBlob: resultBlob }
                  : i
              )
            );
          } catch (err) {
            if (unmountedRef.current) break;
            updateItemsSync((prev) =>
              prev.map((i) =>
                i.id === next.id
                  ? {
                      ...i,
                      status: 'error',
                      error: err instanceof Error ? err.message : String(err),
                    }
                  : i
              )
            );
          }
        }
      } finally {
        processingLockRef.current = false;
      }
    },
    [locale, t.common.aiModelLoading, t.tools.aiBgRemover.rerunning]
  );

  const addFiles = useCallback(
    (incoming: File[]) => {
      const valid = incoming.filter(
        (f) => f.type.startsWith('image/') || /\.(png|jpe?g|webp)$/i.test(f.name)
      );
      if (valid.length === 0) return;

      const epoch = sessionEpochRef.current;
      const created: CutoutItem[] = valid.map((file) => ({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        file,
        thumbUrl: '',
        cutoutBlob: null,
        status: 'queued',
        progress: 0,
        stageText: t.common.aiModelLoading,
      }));

      setItems((prev) => {
        const next = [...prev, ...created];
        itemsRef.current = next;
        return next;
      });
      setSelectedId((prev) => prev ?? created[0].id);

      void createDownscaledThumbsChunked(
        created.map((c) => ({ id: c.id, file: c.file })),
        (chunk) => {
          if (unmountedRef.current || epoch !== sessionEpochRef.current) {
            for (const r of chunk) revokeThumbUrl(r.thumbUrl);
            return;
          }
          const byId = new Map<string, string>();
          for (const r of chunk) {
            if (removedIdsRef.current.has(r.id)) {
              revokeThumbUrl(r.thumbUrl);
            } else {
              byId.set(r.id, r.thumbUrl);
            }
          }
          if (byId.size === 0) return;
          setItems((prev) => {
            const next = prev.map((item) => {
              const url = byId.get(item.id);
              return url !== undefined ? { ...item, thumbUrl: url } : item;
            });
            itemsRef.current = next;
            return next;
          });
        },
        {
          maxSide: 192,
          chunkSize: 4,
          isCancelled: () => unmountedRef.current || epoch !== sessionEpochRef.current,
        }
      );

      setTimeout(() => {
        void processQueue(modelVariant);
      }, 20);
    },
    [modelVariant, processQueue, t.common.aiModelLoading]
  );

  useInitialFiles(initialFiles, onConsumeInitialFiles, addFiles);

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const pasted: File[] = [];
      for (const item of Array.from(e.clipboardData?.items || [])) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) pasted.push(f);
        }
      }
      if (pasted.length > 0) addFiles(pasted);
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [addFiles]);

  const selectedItem = useMemo(
    () => items.find((i) => i.id === selectedId) ?? items[0] ?? null,
    [items, selectedId]
  );

  // Lazily keep full-res object URL ONLY for the single selected item (BeforeAfterSlider / main preview)
  useEffect(() => {
    const file = selectedItem?.file;
    if (!file) {
      if (selectedSourceUrlRef.current) {
        const old = selectedSourceUrlRef.current;
        selectedSourceUrlRef.current = null;
        setTimeout(() => URL.revokeObjectURL(old), 200);
      }
      setSelectedSourceUrl(null);
      return;
    }
    const nextUrl = URL.createObjectURL(file);
    const old = selectedSourceUrlRef.current;
    selectedSourceUrlRef.current = nextUrl;
    setSelectedSourceUrl(nextUrl);
    if (old) setTimeout(() => URL.revokeObjectURL(old), 200);
  }, [selectedItem?.id, selectedItem?.file]);

  // Composite currently selected cutout with chosen background
  useEffect(() => {
    const blob = selectedItem?.cutoutBlob;
    if (!blob) {
      if (composedUrlRef.current) {
        const stale = composedUrlRef.current;
        composedUrlRef.current = null;
        setTimeout(() => URL.revokeObjectURL(stale), 200);
      }
      setComposedBlob(null);
      setComposedUrl(null);
      return;
    }
    let cancelled = false;

    const run = async () => {
      let nextBlob: Blob;
      try {
        nextBlob = await compositeCutout(blob, bgMode, solidColor, gradientId);
      } catch {
        nextBlob = blob;
      }
      if (cancelled) return;
      const nextUrl = URL.createObjectURL(nextBlob);
      const old = composedUrlRef.current;
      composedUrlRef.current = nextUrl;
      setComposedBlob(nextBlob);
      setComposedUrl(nextUrl);
      if (old) setTimeout(() => URL.revokeObjectURL(old), 200);
    };

    void run();
    return () => {
      cancelled = true;
    };
  }, [selectedItem?.cutoutBlob, bgMode, solidColor, gradientId]);

  const handlePreloadModel = async () => {
    if (!supportsWasmSimd()) {
      setPreloadError(getNoSimdMessage(locale));
      return;
    }
    setPreloading(true);
    setPreloadPct(5);
    setPreloadError(null);
    try {
      const { preload } = await import('@imgly/background-removal');
      await preload({
        model: modelVariant,
        progress: (_key: string, current: number, total: number) => {
          if (total > 0 && !unmountedRef.current) {
            setPreloadPct(Math.max(5, Math.min(99, Math.round((current / total) * 100))));
          }
        },
      });
      if (!unmountedRef.current) {
        setPreloadPct(100);
        setPreloadedReady(true);
      }
    } catch (err) {
      if (!unmountedRef.current) {
        const detail = err instanceof Error && err.message ? ` (${err.message})` : '';
        setPreloadError(
          locale === 'zh'
            ? `模型缓存失败，请检查网络连接后重试${detail}`
            : `Failed to cache AI model. Please check your connection and retry${detail}`
        );
      }
    } finally {
      if (!unmountedRef.current) setPreloading(false);
    }
  };

  const rerunAllWithModel = (nextModel: 'isnet_quint8' | 'isnet_fp16') => {
    if (nextModel === modelVariant) return;
    setModelVariant(nextModel);
    if (itemsRef.current.length === 0) return;
    setItems((prev) => {
      const next = prev.map((i) => ({ ...i, status: 'queued' as const, cutoutBlob: null, progress: 0 }));
      itemsRef.current = next;
      return next;
    });
    setTimeout(() => {
      void processQueue(nextModel);
    }, 20);
  };

  const removeItem = (id: string) => {
    removedIdsRef.current.add(id);
    const target = itemsRef.current.find((i) => i.id === id);
    const next = itemsRef.current.filter((i) => i.id !== id);
    itemsRef.current = next;
    setItems(next);
    if (selectedId === id) setSelectedId(next[0]?.id ?? null);
    if (target) setTimeout(() => revokeThumbUrl(target.thumbUrl), 200);
  };

  const handleReset = () => {
    sessionEpochRef.current += 1;
    removedIdsRef.current.clear();
    for (const item of itemsRef.current) revokeThumbUrl(item.thumbUrl);
    if (selectedSourceUrlRef.current) {
      URL.revokeObjectURL(selectedSourceUrlRef.current);
      selectedSourceUrlRef.current = null;
    }
    if (composedUrlRef.current) {
      URL.revokeObjectURL(composedUrlRef.current);
      composedUrlRef.current = null;
    }
    itemsRef.current = [];
    setItems([]);
    setSelectedId(null);
    setSelectedSourceUrl(null);
    setComposedUrl(null);
    setComposedBlob(null);
  };

  const handleDownloadSelected = () => {
    if (!composedBlob || !selectedItem) return;
    const suffix = bgMode === 'transparent' ? 'cutout' : `bg-${bgMode}`;
    downloadBlob(composedBlob, `${getBaseName(selectedItem.file.name)}-${suffix}.png`);
  };

  const handleDownloadAllZip = async () => {
    const doneItems = items.filter((i) => i.status === 'done' && i.cutoutBlob);
    if (doneItems.length === 0) return;
    if (doneItems.length === 1 && doneItems[0].cutoutBlob) {
      const out = await compositeCutout(doneItems[0].cutoutBlob, bgMode, solidColor, gradientId);
      const suffix = bgMode === 'transparent' ? 'cutout' : `bg-${bgMode}`;
      downloadBlob(out, `${getBaseName(doneItems[0].file.name)}-${suffix}.png`);
      return;
    }
    setZipping(true);
    try {
      const zip = new JSZip();
      const suffix = bgMode === 'transparent' ? 'cutout' : `bg-${bgMode}`;
      for (let i = 0; i < doneItems.length; i++) {
        const it = doneItems[i];
        if (!it.cutoutBlob) continue;
        const out = await compositeCutout(it.cutoutBlob, bgMode, solidColor, gradientId);
        zip.file(`${getBaseName(it.file.name)}-${suffix}-${i + 1}.png`, out);
      }
      const zipBlob = await zip.generateAsync({ type: 'blob' });
      downloadBlob(zipBlob, `zerodrop-ai-cutouts-${doneItems.length}.zip`);
    } finally {
      setZipping(false);
    }
  };

  const handleCopy = async () => {
    if (!composedBlob) return;
    const ok = await copyImageBlobToClipboard(composedBlob);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  };

  const doneCount = items.filter((i) => i.status === 'done').length;
  const anyProcessing = items.some((i) => i.status === 'processing' || i.status === 'queued');

  if (items.length === 0) {
    return (
      <div className="mx-auto max-w-3xl space-y-4">
        {!wasmSimdSupported && (
          <div className="rounded-2xl border border-amber-500/30 bg-amber-500/10 px-4 py-3 text-xs leading-relaxed text-amber-800 dark:text-amber-200">
            {getNoSimdMessage(locale)}
          </div>
        )}
        <FileDropArea
          accept="image/png,image/jpeg,image/webp"
          multiple
          onFiles={addFiles}
          title={t.common.dropOrClick}
          subtitle={
            locale === 'zh'
              ? '支持批量拖入多张图片排队抠图并打包 ZIP · 模型仅首次下载缓存一次，之后断网可用'
              : 'Drop single or multiple images for batch local AI cutout + ZIP export · Model caches once for offline use'
          }
        />

        {/* Proactive Offline Model Cache Banner */}
        <div className="zd-panel flex flex-wrap items-center justify-between gap-3 p-4">
          <div className="min-w-0 flex-1">
            <p className="text-xs font-semibold text-slate-900 dark:text-white">
              {locale === 'zh' ? '离线预缓存本地 AI 模型' : 'Preload AI Model for Offline Use'}
            </p>
            <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
              {preloadedReady
                ? locale === 'zh'
                  ? '模型已缓存至浏览器本地，随时可彻底断网抠图！'
                  : 'Model cached locally — ready to run 100% offline!'
                : t.tools.aiBgRemover.modelNote}
            </p>
            {preloading && (
              <div className="mt-2.5">
                <ProgressBar percent={preloadPct} label={t.common.aiModelLoading} />
              </div>
            )}
            {preloadError && !preloading && (
              <p className="mt-2 text-[11px] font-medium text-rose-600 dark:text-rose-400">
                {preloadError}
              </p>
            )}
          </div>
          <button
            type="button"
            disabled={preloading || preloadedReady}
            onClick={() => void handlePreloadModel()}
            className="inline-flex shrink-0 items-center gap-1.5 rounded-xl border border-slate-900/10 bg-well-light px-3.5 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-200/70 disabled:opacity-60 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-100"
          >
            {preloadedReady ? (
              <>
                <Check className="h-3.5 w-3.5 text-emerald-500" />
                <span>{locale === 'zh' ? '已缓存' : 'Cached'}</span>
              </>
            ) : preloading ? (
              <>
                <Loader2 className="h-3.5 w-3.5 animate-spin text-blue-500" />
                <span>{preloadPct}%</span>
              </>
            ) : (
              <>
                <CloudDownload className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
                <span>{locale === 'zh' ? '一键缓存模型' : 'Cache Model Now'}</span>
              </>
            )}
          </button>
        </div>
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      {/* Preview + Batch Queue */}
      <div className="space-y-4 lg:col-span-8">
        {selectedItem && (
          <div className="zd-panel p-4 sm:p-5">
            <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2">
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-slate-900 dark:text-white">
                  {selectedItem.file.name}
                </p>
                <p className="font-mono text-xs text-slate-500 dark:text-slate-400">
                  {formatBytes(selectedItem.file.size)}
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

            {selectedItem.status === 'processing' || selectedItem.status === 'queued' ? (
              <div className="checkerboard relative flex aspect-[16/10] w-full flex-col items-center justify-center overflow-hidden rounded-xl border border-slate-900/[0.08] p-6 dark:border-white/[0.08]">
                {(selectedSourceUrl || selectedItem.thumbUrl) && (
                  <img
                    src={selectedSourceUrl || selectedItem.thumbUrl}
                    alt=""
                    className="absolute inset-0 h-full w-full object-contain opacity-25 blur-sm"
                  />
                )}
                <div className="relative z-10 w-full max-w-md rounded-2xl border border-slate-900/10 bg-white/95 p-5 shadow-xl backdrop-blur-md dark:border-white/10 dark:bg-[#13151A]/95">
                  <div className="mb-3 flex items-center gap-2 text-sm font-semibold text-slate-900 dark:text-white">
                    <Sparkles className="h-4 w-4 animate-pulse text-blue-600 dark:text-blue-400" />
                    <span>
                      {selectedItem.status === 'queued'
                        ? locale === 'zh'
                          ? '排队等待本地 AI 抠图...'
                          : 'Queued for local AI segmentation...'
                        : locale === 'zh'
                          ? '正在本地运行 AI 抠图模型'
                          : 'Running Local AI Segmentation'}
                    </span>
                  </div>
                  <ProgressBar
                    percent={selectedItem.progress}
                    label={selectedItem.stageText}
                    sublabel={t.tools.aiBgRemover.modelNote}
                    accent="blue"
                  />
                </div>
              </div>
            ) : selectedItem.status === 'error' ? (
              <div className="flex aspect-[16/10] flex-col items-center justify-center rounded-xl border border-rose-500/30 bg-rose-500/[0.06] p-6 text-center">
                <p className="text-sm font-semibold text-rose-700 dark:text-rose-300">
                  {t.common.errorPrefix}: {selectedItem.error}
                </p>
              </div>
            ) : composedUrl ? (
              viewMode === 'split' && selectedSourceUrl ? (
                <BeforeAfterSlider
                  beforeSrc={selectedSourceUrl}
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
        )}

        {/* Batch Queue Panel */}
        <div className="zd-panel p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <p className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              {locale === 'zh'
                ? `批量抠图队列 (${doneCount}/${items.length})`
                : `Batch Cutout Queue (${doneCount}/${items.length})`}
            </p>
            <div className="flex items-center gap-2">
              <input
                ref={addInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp"
                multiple
                onChange={(e) => {
                  const files = Array.from(e.target.files || []);
                  if (files.length > 0) addFiles(files);
                  e.target.value = '';
                }}
                className="hidden"
              />
              <button
                type="button"
                onClick={() => addInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-900/[0.08] bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{t.common.addMore}</span>
              </button>
              <button
                type="button"
                onClick={handleReset}
                className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium text-slate-500 hover:bg-rose-500/10 hover:text-rose-600 dark:text-slate-400"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>{t.common.clear}</span>
              </button>
            </div>
          </div>

          <div className="max-h-56 space-y-2 overflow-y-auto pr-1">
            {items.map((item) => (
              <div
                key={item.id}
                onClick={() => setSelectedId(item.id)}
                className={`flex cursor-pointer items-center gap-3 rounded-xl border p-2 transition-all ${
                  selectedItem?.id === item.id
                    ? 'border-blue-500/50 bg-blue-500/[0.06] dark:border-blue-400/50'
                    : 'border-slate-900/[0.06] bg-well-light/50 dark:border-white/[0.06] dark:bg-well-dark/60'
                }`}
              >
                {item.thumbUrl ? (
                  <img
                    src={item.thumbUrl}
                    alt=""
                    className="h-10 w-10 shrink-0 rounded-lg object-cover"
                  />
                ) : (
                  <div className="h-10 w-10 shrink-0 rounded-lg bg-slate-200/70 dark:bg-white/10" />
                )}
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-semibold text-slate-900 dark:text-white">
                    {item.file.name}
                  </p>
                  <p className="font-mono text-[11px] text-slate-500 dark:text-slate-400">
                    {item.status === 'done'
                      ? locale === 'zh'
                        ? '抠图完成'
                        : 'Cutout ready'
                      : item.status === 'processing'
                        ? `${item.progress}%`
                        : item.status === 'queued'
                          ? locale === 'zh'
                            ? '排队中...'
                            : 'Queued...'
                          : item.error}
                  </p>
                </div>
                {item.status === 'processing' && (
                  <Loader2 className="h-4 w-4 animate-spin text-blue-500" />
                )}
                {item.status === 'done' && <Check className="h-4 w-4 text-emerald-500" />}
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    removeItem(item.id);
                  }}
                  className="rounded-lg p-1 text-slate-400 hover:bg-rose-500/10 hover:text-rose-500"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>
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
                disabled={anyProcessing}
                onClick={() => rerunAllWithModel('isnet_quint8')}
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
                disabled={anyProcessing}
                onClick={() => rerunAllWithModel('isnet_fp16')}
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
            {items.length > 1 ? (
              <button
                type="button"
                disabled={doneCount === 0 || zipping}
                onClick={() => void handleDownloadAllZip()}
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-emerald-700 disabled:opacity-50 dark:bg-emerald-500 dark:hover:bg-emerald-600"
              >
                {zipping ? <Loader2 className="h-4 w-4 animate-spin" /> : <Archive className="h-4 w-4" />}
                <span>
                  {t.common.downloadAllZip} ({doneCount})
                </span>
              </button>
            ) : (
              <button
                type="button"
                disabled={!composedBlob}
                onClick={handleDownloadSelected}
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-emerald-700 disabled:opacity-50 dark:bg-emerald-500 dark:hover:bg-emerald-600"
              >
                <Download className="h-4 w-4" />
                <span>{t.common.exportPng}</span>
              </button>
            )}

            <MobileSaveToVaultButton
              sourceToolId="ai-bg-remover"
              resetKey={`${selectedItem?.id ?? ''}-${bgMode}-${solidColor}-${gradientId}-${doneCount}-${modelVariant}`}
              disabled={items.length > 1 ? doneCount === 0 : !composedBlob}
              labelZh={items.length > 1 ? `全部保存本地 (${doneCount})` : '保存本地'}
              labelEn={items.length > 1 ? `Save All Local (${doneCount})` : 'Save Local'}
              className="w-full"
              getFiles={async () => {
                const suffix = bgMode === 'transparent' ? 'cutout' : `bg-${bgMode}`;
                if (items.length <= 1) {
                  if (!composedBlob || !selectedItem) return [];
                  return [{ blob: composedBlob, filename: `${getBaseName(selectedItem.file.name)}-${suffix}.png` }];
                }
                const doneItems = items.filter((i) => i.status === 'done' && i.cutoutBlob);
                const out: Array<{ blob: Blob; filename: string }> = [];
                const seen = new Map<string, number>();
                for (let i = 0; i < doneItems.length; i++) {
                  const it = doneItems[i];
                  if (!it.cutoutBlob) continue;
                  const blob = await compositeCutout(it.cutoutBlob, bgMode, solidColor, gradientId);
                  const base = `${getBaseName(it.file.name)}-${suffix}`;
                  const key = `${base}.png`.toLowerCase();
                  const count = (seen.get(key) ?? 0) + 1;
                  seen.set(key, count);
                  const filename = count > 1 ? `${base}-${count}.png` : `${base}.png`;
                  out.push({ blob, filename });
                }
                return out;
              }}
            />

            <p className="flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
              <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
              <span>
                {locale === 'zh'
                  ? '非破坏性抠图：原文件只读绝不覆盖，结果以独立副本导出。'
                  : 'Non-destructive: originals are read-only and never overwritten.'}
              </span>
            </p>

            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                disabled={!composedBlob}
                onClick={() => void handleCopy()}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-900/[0.08] bg-well-light px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-200/70 disabled:opacity-50 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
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
                disabled={items.length > 1 ? !composedBlob : false}
                onClick={items.length > 1 ? handleDownloadSelected : handleReset}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-900/[0.08] bg-well-light px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-200/70 disabled:opacity-50 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
              >
                {items.length > 1 ? (
                  <>
                    <Download className="h-3.5 w-3.5" />
                    <span>{locale === 'zh' ? '下载当前' : 'Save Current'}</span>
                  </>
                ) : (
                  <>
                    <RefreshCw className="h-3.5 w-3.5" />
                    <span>{t.common.reset}</span>
                  </>
                )}
              </button>
            </div>

            {composedBlob && selectedItem && (
              <div className="pt-2">
                <NextToolHandoff
                  targetToolIds={['id-photo', 'image-compressor', 'image-studio', 'privacy-blur']}
                  getFiles={async () => [
                    new File([composedBlob], `${getBaseName(selectedItem.file.name)}-cutout.png`, {
                      type: 'image/png',
                    }),
                  ]}
                  onHandoffToTool={onHandoffToTool}
                />
              </div>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
