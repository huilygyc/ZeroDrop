import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import {
  AlertTriangle,
  Archive,
  Check,
  Copy,
  Download,
  Loader2,
  Plus,
  RefreshCw,
  ShieldCheck,
  Trash2,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import {
  compressImageFile,
  type CompressedImageResult,
  type OutputImageFormat,
} from '../../lib/imageCompression';
import {
  calcSavingsPercent,
  copyImageBlobToClipboard,
  downloadBlob,
  formatBytes,
  formatSavingsLabel,
  getBaseName,
  replaceTemplate,
} from '../../lib/format';
import { FileDropArea } from '../../components/FileDropArea';
import { MobileSaveToVaultButton } from '../../components/MobileSaveToVaultButton';
import { BeforeAfterSlider } from '../../components/BeforeAfterSlider';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';
import { createDownscaledThumbsChunked, revokeThumbUrl } from '../../lib/thumbnail';
import { getBatchConcurrency, runBoundedPool } from '../../lib/concurrency';

interface ImageItem {
  id: string;
  file: File;
  thumbUrl: string;
  status: 'idle' | 'compressing' | 'done' | 'error';
  result?: CompressedImageResult;
  error?: string;
}

const MAX_DIM_PRESETS = [
  { labelKey: 'noLimit', value: 0 },
  { label: '3840px', value: 3840 },
  { label: '1920px', value: 1920 },
  { label: '1280px', value: 1280 },
  { label: '800px', value: 800 },
] as const;

export default function ImageCompressorTool({
  initialFiles,
  onConsumeInitialFiles,
}: ToolComponentProps) {
  const { t, locale } = useLanguage();
  const [items, setItems] = useState<ImageItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [quality, setQuality] = useState<number>(80);
  const [format, setFormat] = useState<OutputImageFormat>('keep');
  const [maxDimension, setMaxDimension] = useState<number>(0);
  const [copiedId, setCopiedId] = useState<string | null>(null);
  const [zipping, setZipping] = useState(false);
  const [selectedOriginalUrl, setSelectedOriginalUrl] = useState<string | null>(null);
  const [selectedCompressedUrl, setSelectedCompressedUrl] = useState<string | null>(null);

  const itemsRef = useRef<ImageItem[]>([]);
  itemsRef.current = items;
  const settingsRef = useRef({ quality, format, maxDimension });
  settingsRef.current = { quality, format, maxDimension };
  const sessionEpochRef = useRef(0);
  const settingsEpochRef = useRef(0);
  const removedIdsRef = useRef<Set<string>>(new Set());
  const pendingQueueRef = useRef<string[]>([]);
  const drainingRef = useRef(false);
  const batchAbortRef = useRef<AbortController | null>(null);
  const unmountedRef = useRef(false);
  const selectedOriginalUrlRef = useRef<string | null>(null);
  const selectedCompressedUrlRef = useRef<string | null>(null);
  const fileInputRef = useRef<HTMLInputElement>(null);

  // StrictMode-safe cleanup of object URLs on genuine unmount
  useUnmountCleanup(() => {
    unmountedRef.current = true;
    sessionEpochRef.current += 1;
    pendingQueueRef.current = [];
    batchAbortRef.current?.abort();
    for (const item of itemsRef.current) {
      revokeThumbUrl(item.thumbUrl);
    }
    if (selectedOriginalUrlRef.current) URL.revokeObjectURL(selectedOriginalUrlRef.current);
    if (selectedCompressedUrlRef.current) URL.revokeObjectURL(selectedCompressedUrlRef.current);
  });

  const drainQueue = useCallback(async () => {
    if (drainingRef.current) return;
    drainingRef.current = true;
    try {
      while (pendingQueueRef.current.length > 0 && !unmountedRef.current) {
        const batchIds = pendingQueueRef.current.splice(0);
        const sess = sessionEpochRef.current;
        const sett = settingsEpochRef.current;
        const { quality: q, format: fmt, maxDimension: maxDim } = settingsRef.current;
        const controller = new AbortController();
        batchAbortRef.current = controller;

        try {
          await runBoundedPool(
            batchIds,
            getBatchConcurrency(false),
            async (id) => {
              if (
                unmountedRef.current ||
                sessionEpochRef.current !== sess ||
                settingsEpochRef.current !== sett
              ) {
                return;
              }
              const current = itemsRef.current.find((i) => i.id === id);
              if (!current) return;

              try {
                const result = await compressImageFile(current.file, {
                  quality: q,
                  format: fmt,
                  maxDimension: maxDim || undefined,
                });
                if (
                  unmountedRef.current ||
                  sessionEpochRef.current !== sess ||
                  settingsEpochRef.current !== sett
                ) {
                  return;
                }
                if (!itemsRef.current.some((i) => i.id === id)) {
                  return;
                }
                setItems((prev) =>
                  prev.map((item) =>
                    item.id === id
                      ? {
                          ...item,
                          status: 'done',
                          result,
                          error: undefined,
                        }
                      : item
                  )
                );
              } catch (err) {
                if (
                  unmountedRef.current ||
                  sessionEpochRef.current !== sess ||
                  settingsEpochRef.current !== sett
                ) {
                  return;
                }
                setItems((prev) =>
                  prev.map((item) =>
                    item.id === id
                      ? {
                          ...item,
                          status: 'error',
                          error: err instanceof Error ? err.message : String(err),
                        }
                      : item
                  )
                );
              }
            },
            controller.signal
          );
        } catch (err) {
          if (!(err instanceof DOMException && err.name === 'AbortError')) {
            throw err;
          }
        } finally {
          if (batchAbortRef.current === controller) {
            batchAbortRef.current = null;
          }
        }
      }
    } finally {
      drainingRef.current = false;
      if (!unmountedRef.current && pendingQueueRef.current.length > 0) {
        void drainQueue();
      }
    }
  }, []);

  const enqueueCompression = useCallback(
    (targetIds: string[], resetForNewSettings = false) => {
      if (targetIds.length === 0) return;
      if (resetForNewSettings) {
        settingsEpochRef.current += 1;
        batchAbortRef.current?.abort();
        pendingQueueRef.current = [...targetIds];
      } else {
        const queued = new Set(pendingQueueRef.current);
        for (const id of targetIds) {
          if (!queued.has(id)) {
            pendingQueueRef.current.push(id);
            queued.add(id);
          }
        }
      }
      const targetSet = new Set(targetIds);
      setItems((prev) =>
        prev.map((item) =>
          targetSet.has(item.id)
            ? { ...item, status: 'compressing', error: undefined }
            : item
        )
      );
      void drainQueue();
    },
    [drainQueue]
  );

  const addFiles = useCallback(
    (incoming: File[]) => {
      const valid = incoming.filter(
        (f) => f.type.startsWith('image/') || /\.(png|jpe?g|webp|bmp|avif)$/i.test(f.name)
      );
      if (valid.length === 0) return;

      const sess = sessionEpochRef.current;
      const created: ImageItem[] = valid.map((file) => ({
        id: `${Date.now()}-${Math.random().toString(36).slice(2, 9)}`,
        file,
        thumbUrl: '',
        status: 'compressing',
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
          if (unmountedRef.current || sess !== sessionEpochRef.current) {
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
          isCancelled: () => unmountedRef.current || sess !== sessionEpochRef.current,
        }
      );

      const newIds = created.map((c) => c.id);
      setTimeout(() => {
        enqueueCompression(newIds, false);
      }, 20);
    },
    [enqueueCompression]
  );

  // Consume files passed from homepage SmartDropzone (StrictMode-safe)
  useInitialFiles(initialFiles, onConsumeInitialFiles, addFiles);

  // Global clipboard paste support (Ctrl+V / ⌘V)
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const pastedFiles: File[] = [];
      for (const item of Array.from(e.clipboardData?.items || [])) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) pastedFiles.push(f);
        }
      }
      if (pastedFiles.length > 0) {
        addFiles(pastedFiles);
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [addFiles]);

  // Debounced automatic re-compression when controls change
  const settingsInitRef = useRef(false);
  useEffect(() => {
    if (!settingsInitRef.current) {
      settingsInitRef.current = true;
      return;
    }
    if (itemsRef.current.length === 0) return;
    const timer = window.setTimeout(() => {
      enqueueCompression(
        itemsRef.current.map((i) => i.id),
        true
      );
    }, 240);
    return () => window.clearTimeout(timer);
  }, [quality, format, maxDimension, enqueueCompression]);

  const removeItem = (id: string) => {
    removedIdsRef.current.add(id);
    pendingQueueRef.current = pendingQueueRef.current.filter((qid) => qid !== id);
    const target = itemsRef.current.find((i) => i.id === id);
    const next = itemsRef.current.filter((i) => i.id !== id);
    itemsRef.current = next;
    setItems(next);
    if (selectedId === id) {
      setSelectedId(next[0]?.id ?? null);
    }
    if (target) {
      setTimeout(() => {
        revokeThumbUrl(target.thumbUrl);
      }, 200);
    }
  };

  const clearAll = () => {
    sessionEpochRef.current += 1;
    pendingQueueRef.current = [];
    batchAbortRef.current?.abort();
    removedIdsRef.current.clear();
    for (const item of itemsRef.current) {
      revokeThumbUrl(item.thumbUrl);
    }
    if (selectedOriginalUrlRef.current) {
      URL.revokeObjectURL(selectedOriginalUrlRef.current);
      selectedOriginalUrlRef.current = null;
    }
    if (selectedCompressedUrlRef.current) {
      URL.revokeObjectURL(selectedCompressedUrlRef.current);
      selectedCompressedUrlRef.current = null;
    }
    itemsRef.current = [];
    setItems([]);
    setSelectedId(null);
    setSelectedOriginalUrl(null);
    setSelectedCompressedUrl(null);
  };

  const selectedItem = useMemo(
    () => items.find((i) => i.id === selectedId) ?? items[0] ?? null,
    [items, selectedId]
  );

  // Lazily keep full-res Before/After object URLs ONLY for the single selected item
  useEffect(() => {
    const file = selectedItem?.file;
    if (!file) {
      if (selectedOriginalUrlRef.current) {
        const old = selectedOriginalUrlRef.current;
        selectedOriginalUrlRef.current = null;
        setTimeout(() => URL.revokeObjectURL(old), 200);
      }
      setSelectedOriginalUrl(null);
      return;
    }
    const nextUrl = URL.createObjectURL(file);
    const old = selectedOriginalUrlRef.current;
    selectedOriginalUrlRef.current = nextUrl;
    setSelectedOriginalUrl(nextUrl);
    if (old) setTimeout(() => URL.revokeObjectURL(old), 200);
  }, [selectedItem?.id, selectedItem?.file]);

  useEffect(() => {
    const blob = selectedItem?.result?.blob;
    if (!blob) {
      if (selectedCompressedUrlRef.current) {
        const old = selectedCompressedUrlRef.current;
        selectedCompressedUrlRef.current = null;
        setTimeout(() => URL.revokeObjectURL(old), 200);
      }
      setSelectedCompressedUrl(null);
      return;
    }
    const nextUrl = URL.createObjectURL(blob);
    const old = selectedCompressedUrlRef.current;
    selectedCompressedUrlRef.current = nextUrl;
    setSelectedCompressedUrl(nextUrl);
    if (old) setTimeout(() => URL.revokeObjectURL(old), 200);
  }, [selectedItem?.id, selectedItem?.result?.blob]);

  const summary = useMemo(() => {
    const done = items.filter((i) => i.status === 'done' && i.result);
    const totalOrig = done.reduce((acc, i) => acc + (i.result?.originalSize ?? 0), 0);
    const totalComp = done.reduce((acc, i) => acc + (i.result?.compressedSize ?? 0), 0);
    return {
      doneCount: done.length,
      totalOrig,
      totalComp,
      pctLabel: formatSavingsLabel(totalOrig, totalComp),
      pctNum: calcSavingsPercent(totalOrig, totalComp),
    };
  }, [items]);

  const handleDownloadOne = (item: ImageItem) => {
    if (!item.result) return;
    const base = getBaseName(item.file.name);
    downloadBlob(item.result.blob, `${base}-zerodrop.${item.result.extension}`);
  };

  const handleCopyOne = async (item: ImageItem) => {
    if (!item.result) return;
    const ok = await copyImageBlobToClipboard(item.result.blob);
    if (ok) {
      setCopiedId(item.id);
      setTimeout(() => setCopiedId((prev) => (prev === item.id ? null : prev)), 1800);
    }
  };

  const handleDownloadAllZip = async () => {
    const doneItems = items.filter((i) => i.status === 'done' && i.result);
    if (doneItems.length === 0) return;
    if (doneItems.length === 1) {
      handleDownloadOne(doneItems[0]);
      return;
    }
    setZipping(true);
    try {
      const zip = new JSZip();
      const usedNames = new Set<string>();
      for (const item of doneItems) {
        if (!item.result) continue;
        const base = getBaseName(item.file.name);
        let filename = `${base}-compressed.${item.result.extension}`;
        let counter = 1;
        while (usedNames.has(filename)) {
          filename = `${base}-compressed-${counter++}.${item.result.extension}`;
        }
        usedNames.add(filename);
        zip.file(filename, item.result.blob);
      }
      const zipBlob = await zip.generateAsync({ type: 'blob' });
      downloadBlob(zipBlob, `zerodrop-compressed-${doneItems.length}-images.zip`);
    } finally {
      setZipping(false);
    }
  };

  if (items.length === 0) {
    return (
      <div className="mx-auto max-w-3xl">
        <FileDropArea
          accept="image/png,image/jpeg,image/webp,image/avif,image/bmp"
          multiple
          onFiles={addFiles}
          title={t.common.dropOrClick}
          subtitle={
            locale === 'zh'
              ? '支持批量拖入 PNG / JPG / WebP · 支持 Ctrl+V / ⌘V 粘贴截图 · UPNG 真实调色板压缩'
              : 'Drop single or multiple PNG, JPG, WebP images · Ctrl+V / ⌘V paste supported · Real UPNG palette quantization'
          }
        />
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      {/* Left Main Workbench: Interactive Before/After Comparison + Batch List */}
      <div className="space-y-5 lg:col-span-8">
        {selectedItem && (
          <div className="zd-panel overflow-hidden p-4 sm:p-5">
            {/* Selected Image Top Metrics Bar */}
            <div className="mb-3.5 flex flex-wrap items-center justify-between gap-3">
              <div className="min-w-0 flex-1">
                <p className="truncate text-sm font-semibold text-slate-900 dark:text-white">
                  {selectedItem.file.name}
                </p>
                {selectedItem.result ? (
                  <div className="mt-0.5 flex flex-wrap items-center gap-2 font-mono text-xs tabular-nums">
                    <span className="text-slate-500 dark:text-slate-400">
                      {formatBytes(selectedItem.result.originalSize)}
                    </span>
                    <span className="text-slate-400">→</span>
                    <span className="font-semibold text-slate-900 dark:text-white">
                      {formatBytes(selectedItem.result.compressedSize)}
                    </span>
                    <span
                      className={`rounded-md px-1.5 py-0.5 text-[11px] font-semibold ${
                        calcSavingsPercent(
                          selectedItem.result.originalSize,
                          selectedItem.result.compressedSize
                        ) > 0
                          ? 'bg-emerald-500/12 text-emerald-700 dark:bg-emerald-500/20 dark:text-emerald-300'
                          : 'bg-slate-200 text-slate-700 dark:bg-slate-800 dark:text-slate-300'
                      }`}
                    >
                      {formatSavingsLabel(
                        selectedItem.result.originalSize,
                        selectedItem.result.compressedSize
                      )}
                    </span>
                    <span className="text-slate-400 dark:text-slate-500">·</span>
                    <span className="text-slate-500 dark:text-slate-400">
                      {selectedItem.result.width}×{selectedItem.result.height}
                    </span>
                  </div>
                ) : selectedItem.status === 'error' ? (
                  <p className="mt-0.5 text-xs font-medium text-rose-600 dark:text-rose-400">
                    {selectedItem.error || (locale === 'zh' ? '图片压缩失败' : 'Compression failed')}
                  </p>
                ) : (
                  <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                    {t.common.processing}
                  </p>
                )}
              </div>

              {selectedItem.result && (
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleCopyOne(selectedItem)}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-slate-900/[0.08] bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200 dark:hover:bg-[#222630]"
                  >
                    {copiedId === selectedItem.id ? (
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
                    onClick={() => handleDownloadOne(selectedItem)}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 px-3.5 py-1.5 text-xs font-semibold text-white shadow-sm transition-colors hover:bg-blue-700 dark:bg-blue-500 dark:hover:bg-blue-600"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>{t.common.download}</span>
                  </button>
                </div>
              )}
            </div>

            {selectedItem.result?.keptOriginal && (
              <div className="mb-3 flex items-center gap-2 rounded-xl border border-amber-500/25 bg-amber-500/[0.08] px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
                <AlertTriangle className="h-4 w-4 shrink-0" />
                <span>{t.common.largerWarning}</span>
              </div>
            )}

            {/* Split Comparison Canvas */}
            {selectedCompressedUrl && selectedOriginalUrl && selectedItem.result ? (
              <BeforeAfterSlider
                beforeSrc={selectedOriginalUrl}
                afterSrc={selectedCompressedUrl}
                beforeLabel={t.common.before}
                afterLabel={t.common.after}
                beforeSublabel={formatBytes(selectedItem.result.originalSize)}
                afterSublabel={`${formatBytes(selectedItem.result.compressedSize)} (${formatSavingsLabel(
                  selectedItem.result.originalSize,
                  selectedItem.result.compressedSize
                )})`}
              />
            ) : selectedItem.status === 'error' ? (
              <div className="flex aspect-[16/10] w-full flex-col items-center justify-center gap-2 rounded-xl border border-rose-500/25 bg-rose-500/[0.06] px-6 text-center">
                <AlertTriangle className="h-6 w-6 text-rose-500" />
                <p className="text-xs font-semibold text-rose-700 dark:text-rose-300">
                  {locale === 'zh' ? '该图片无法解码或压缩失败' : 'Failed to decode or compress this image'}
                </p>
                {selectedItem.error && (
                  <p className="max-w-md break-all text-[11px] text-rose-600/80 dark:text-rose-300/80">
                    {selectedItem.error}
                  </p>
                )}
              </div>
            ) : (
              <div className="checkerboard relative flex aspect-[16/10] w-full items-center justify-center overflow-hidden rounded-xl border border-slate-900/[0.08] dark:border-white/[0.08]">
                {(selectedOriginalUrl || selectedItem.thumbUrl) && (
                  <img
                    src={selectedOriginalUrl || selectedItem.thumbUrl}
                    alt={selectedItem.file.name}
                    className="h-full w-full object-contain opacity-60"
                  />
                )}
                <div className="absolute inset-0 flex items-center justify-center bg-black/15 backdrop-blur-[2px]">
                  <div className="flex items-center gap-2 rounded-xl bg-white/95 px-4 py-2 text-xs font-medium text-slate-900 shadow-lg dark:bg-[#13151A]/95 dark:text-white">
                    <Loader2 className="h-4 w-4 animate-spin text-blue-600 dark:text-blue-400" />
                    <span>{t.common.processing}</span>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* Batch Image Queue */}
        <div className="zd-panel p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                {locale === 'zh' ? `图片队列 (${items.length})` : `Image Queue (${items.length})`}
              </h2>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                {t.tools.imageCompressor.selectPreview}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <input
                ref={fileInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/avif,image/bmp"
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
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-900/[0.08] bg-slate-50 px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-100 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200 dark:hover:bg-[#222630]"
              >
                <Plus className="h-3.5 w-3.5" />
                <span>{t.common.addMore}</span>
              </button>
              <button
                type="button"
                onClick={clearAll}
                className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium text-slate-500 hover:bg-rose-500/10 hover:text-rose-600 dark:text-slate-400 dark:hover:text-rose-400"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>{t.common.clear}</span>
              </button>
            </div>
          </div>

          <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
            {items.map((item) => {
              const isSelected = selectedItem?.id === item.id;
              const savedPct = item.result
                ? calcSavingsPercent(item.result.originalSize, item.result.compressedSize)
                : 0;
              return (
                <div
                  key={item.id}
                  onClick={() => setSelectedId(item.id)}
                  className={`flex cursor-pointer items-center gap-3 rounded-xl border p-2.5 transition-all ${
                    isSelected
                      ? 'border-blue-500/50 bg-blue-500/[0.05] dark:border-blue-400/50 dark:bg-blue-500/[0.09]'
                      : 'border-slate-900/[0.06] bg-well-light/50 hover:border-slate-900/15 dark:border-white/[0.06] dark:bg-well-dark/60 dark:hover:border-white/15'
                  }`}
                >
                  {item.thumbUrl ? (
                    <img
                      src={item.thumbUrl}
                      alt=""
                      className="h-11 w-11 shrink-0 rounded-lg border border-slate-900/10 object-cover dark:border-white/10"
                    />
                  ) : (
                    <div className="h-11 w-11 shrink-0 rounded-lg border border-slate-900/10 bg-slate-200/70 dark:border-white/10 dark:bg-white/10" />
                  )}
                  <div className="min-w-0 flex-1">
                    <p className="truncate text-xs font-semibold text-slate-900 dark:text-white">
                      {item.file.name}
                    </p>
                    <div className="mt-0.5 flex items-center gap-1.5 font-mono text-[11px] tabular-nums text-slate-500 dark:text-slate-400">
                      <span>{formatBytes(item.file.size)}</span>
                      {item.status === 'compressing' && (
                        <span className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400">
                          <Loader2 className="h-3 w-3 animate-spin" />
                          {t.common.processing}
                        </span>
                      )}
                      {item.status === 'done' && item.result && (
                        <>
                          <span>→</span>
                          <span className="font-semibold text-slate-800 dark:text-slate-200">
                            {formatBytes(item.result.compressedSize)}
                          </span>
                          <span
                            className={`rounded px-1 py-0.5 text-[10px] font-semibold ${
                              savedPct > 0
                                ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                                : 'bg-slate-200 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
                            }`}
                          >
                            {formatSavingsLabel(
                              item.result.originalSize,
                              item.result.compressedSize
                            )}
                          </span>
                        </>
                      )}
                      {item.status === 'error' && (
                        <span className="text-rose-600 dark:text-rose-400">{item.error}</span>
                      )}
                    </div>
                  </div>
                  <div className="flex items-center gap-1">
                    {item.result && (
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          handleDownloadOne(item);
                        }}
                        title={t.common.download}
                        className="rounded-lg p-1.5 text-slate-500 hover:bg-slate-200/70 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-white/10 dark:hover:text-white"
                      >
                        <Download className="h-4 w-4" />
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={(e) => {
                        e.stopPropagation();
                        removeItem(item.id);
                      }}
                      title={t.common.clear}
                      className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-500/10 hover:text-rose-600 dark:hover:text-rose-400"
                    >
                      <Trash2 className="h-4 w-4" />
                    </button>
                  </div>
                </div>
              );
            })}
          </div>
        </div>
      </div>

      {/* Right Precision Inspector Panel */}
      <div className="space-y-4 lg:col-span-4">
        <div className="zd-panel space-y-5 p-5">
          {/* Quality Slider */}
          <div>
            <div className="mb-2 flex items-center justify-between">
              <label
                htmlFor="img-quality"
                className="text-xs font-semibold text-slate-700 dark:text-slate-200"
              >
                {t.tools.imageCompressor.qualityLabel}
              </label>
              <span className="rounded-md bg-blue-500/10 px-2 py-0.5 font-mono text-xs font-semibold tabular-nums text-blue-700 dark:text-blue-300">
                {quality}%
              </span>
            </div>
            <input
              id="img-quality"
              type="range"
              min={10}
              max={100}
              step={1}
              value={quality}
              onChange={(e) => setQuality(Number(e.target.value))}
              className="zd-range"
            />
            <div className="mt-1.5 flex justify-between font-mono text-[10px] text-slate-400">
              <span>10%</span>
              <span>50%</span>
              <span>80%</span>
              <span>100%</span>
            </div>
          </div>

          {/* Output Format */}
          <div>
            <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
              {t.tools.imageCompressor.formatLabel}
            </p>
            <div className="grid grid-cols-2 gap-2">
              {(
                [
                  { id: 'keep', label: t.tools.imageCompressor.keepOriginal },
                  { id: 'image/webp', label: 'WebP' },
                  { id: 'image/jpeg', label: 'JPEG' },
                  { id: 'image/png', label: 'PNG (UPNG)' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setFormat(opt.id)}
                  className={`rounded-xl border px-3 py-2 text-xs font-medium transition-all ${
                    format === opt.id
                      ? 'border-blue-600 bg-blue-600 text-white shadow-sm dark:border-blue-500 dark:bg-blue-500'
                      : 'border-slate-900/[0.08] bg-well-light/70 text-slate-700 hover:border-slate-900/20 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300 dark:hover:border-white/20'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
            <p className="mt-2 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
              {t.tools.imageCompressor.pngHint}
            </p>
          </div>

          {/* Max Width / Height */}
          <div>
            <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
              {t.tools.imageCompressor.maxDimLabel}
            </p>
            <div className="grid grid-cols-3 gap-1.5">
              {MAX_DIM_PRESETS.map((preset) => (
                <button
                  key={preset.value}
                  type="button"
                  onClick={() => setMaxDimension(preset.value)}
                  className={`rounded-lg border px-2 py-1.5 font-mono text-[11px] font-medium transition-colors ${
                    maxDimension === preset.value
                      ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:border-blue-400 dark:bg-blue-500/20 dark:text-blue-300'
                      : 'border-slate-900/[0.08] bg-well-light/60 text-slate-600 hover:bg-slate-100 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-400 dark:hover:bg-[#1A1D24]'
                  }`}
                >
                  {'labelKey' in preset ? t.tools.imageCompressor.noLimit : preset.label}
                </button>
              ))}
            </div>
          </div>

          {/* Re-compress manual trigger */}
          <button
            type="button"
            onClick={() => enqueueCompression(items.map((i) => i.id), true)}
            className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-slate-900/[0.08] bg-well-light px-4 py-2.5 text-xs font-semibold text-slate-800 transition-colors hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-100 dark:hover:bg-[#232732]"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>{t.tools.imageCompressor.compressAll}</span>
          </button>
        </div>

        {/* Batch Summary & Download All ZIP */}
        {summary.doneCount > 0 && (
          <div className="zd-panel space-y-3.5 p-5">
            <div className="flex items-center justify-between">
              <span className="text-xs font-medium text-slate-500 dark:text-slate-400">
                {t.common.saved}
              </span>
              <span
                className={`font-mono text-lg font-bold tabular-nums ${
                  summary.pctNum > 0
                    ? 'text-emerald-600 dark:text-emerald-400'
                    : 'text-slate-700 dark:text-slate-300'
                }`}
              >
                {summary.pctLabel}
              </span>
            </div>
            <p className="font-mono text-xs tabular-nums text-slate-600 dark:text-slate-300">
              {replaceTemplate(t.tools.imageCompressor.batchSummary, {
                count: summary.doneCount,
                before: formatBytes(summary.totalOrig),
                after: formatBytes(summary.totalComp),
                pct: summary.pctLabel,
              })}
            </p>
            <button
              type="button"
              disabled={zipping}
              onClick={() => void handleDownloadAllZip()}
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-emerald-700 disabled:opacity-50 dark:bg-emerald-500 dark:hover:bg-emerald-600"
            >
              {zipping ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : summary.doneCount > 1 ? (
                <Archive className="h-4 w-4" />
              ) : (
                <Download className="h-4 w-4" />
              )}
              <span>
                {summary.doneCount > 1 ? t.common.downloadAllZip : t.common.download}
              </span>
            </button>
            <MobileSaveToVaultButton
              sourceToolId="image-compressor"
              resetKey={`${quality}-${format}-${maxDimension}-${summary.doneCount}-${summary.totalComp}`}
              labelZh={summary.doneCount > 1 ? `全部保存本地 (${summary.doneCount})` : '保存本地'}
              labelEn={summary.doneCount > 1 ? `Save All Local (${summary.doneCount})` : 'Save Local'}
              className="w-full"
              getFiles={async () => {
                const ready = items.filter((i) => i.result);
                const seen = new Map<string, number>();
                return ready.map((i) => {
                  const ext = i.result!.extension;
                  const base = `${getBaseName(i.file.name)}-zerodrop`;
                  const key = `${base}.${ext}`.toLowerCase();
                  const count = (seen.get(key) ?? 0) + 1;
                  seen.set(key, count);
                  const filename = count > 1 ? `${base}-${count}.${ext}` : `${base}.${ext}`;
                  return {
                    blob: i.result!.blob,
                    filename,
                  };
                });
              }}
            />
            <p className="flex items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
              <ShieldCheck className="h-3.5 w-3.5 shrink-0 text-emerald-500" />
              <span>
                {locale === 'zh'
                  ? '原图只读不覆盖：导出自动附加 -zerodrop 后缀，同名自动编号。'
                  : 'Originals stay untouched: exports add -zerodrop and auto-number duplicates.'}
              </span>
            </p>
          </div>
        )}
      </div>
    </div>
  );
}
