import { useCallback, useEffect, useMemo, useState } from 'react';
import JSZip from 'jszip';
import {
  Archive,
  ArrowLeft,
  ArrowRight,
  Check,
  CheckSquare,
  Download,
  Edit3,
  Eye,
  FileAudio,
  FileText,
  FileVideo,
  FolderOpen,
  HardDrive,
  Image as ImageIcon,
  Loader2,
  Search,
  Share2,
  Square,
  Trash2,
  X,
} from 'lucide-react';
import { useLanguage } from '../i18n/LanguageContext';
import { registerBackHandler } from '../lib/backHandler';
import { downloadBlob, formatBytes, getFileExtension, sanitizeFilename } from '../lib/format';
import {
  clearMobileVault,
  deleteMobileVaultFiles,
  getMobileVaultBlob,
  listMobileVaultFiles,
  renameMobileVaultFile,
  subscribeMobileVault,
  type MobileVaultItem,
  type VaultFileCategory,
} from '../lib/mobileFileVault';
import { matchToolsForFiles } from '../tools/registry';
import type { ToolDefinition } from '../types/tool';

interface MobileFileVaultProps {
  onBack: () => void;
  onHandoffToTool: (tool: ToolDefinition, files: File[]) => void;
}

type VaultFilter = 'all' | 'image' | 'pdf' | 'media' | 'other';

function formatSavedTime(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getMonth() + 1}/${d.getDate()} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

export function MobileFileVault({ onBack, onHandoffToTool }: MobileFileVaultProps) {
  const { locale } = useLanguage();
  const [items, setItems] = useState<MobileVaultItem[]>([]);
  const [loading, setLoading] = useState(true);
  const [filter, setFilter] = useState<VaultFilter>('all');
  const [query, setQuery] = useState('');
  const [selectMode, setSelectMode] = useState(false);
  const [selectedIds, setSelectedIds] = useState<Set<string>>(new Set());
  const [zipping, setZipping] = useState(false);
  const [vaultError, setVaultError] = useState<string | null>(null);

  // Fullscreen preview modal (Blob lazily loaded from `vault_blobs` only when opened)
  const [previewItem, setPreviewItem] = useState<MobileVaultItem | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [previewBlob, setPreviewBlob] = useState<Blob | null>(null);
  const [previewLoading, setPreviewLoading] = useState(false);

  // Handoff bottom sheet ("继续用其他工具处理")
  const [handoffItem, setHandoffItem] = useState<MobileVaultItem | null>(null);
  const [handoffBusy, setHandoffBusy] = useState(false);

  // Inline rename modal
  const [renamingItem, setRenamingItem] = useState<MobileVaultItem | null>(null);
  const [renameDraft, setRenameDraft] = useState('');

  const loadFiles = useCallback(async () => {
    const list = await listMobileVaultFiles();
    setItems(list);
    setLoading(false);
  }, []);

  useEffect(() => {
    void loadFiles();
    return subscribeMobileVault(() => {
      void loadFiles();
    });
  }, [loadFiles]);

  const previewItemId = previewItem?.id ?? null;
  const previewItemBlob = previewItem?.blob ?? null;

  // Lazily load Blob & manage object URL only while preview modal is open (keyed by id so rename doesn't reload)
  useEffect(() => {
    if (!previewItemId) {
      setPreviewUrl(null);
      setPreviewBlob(null);
      setPreviewLoading(false);
      return;
    }
    let cancelled = false;
    let createdUrl: string | null = null;
    setPreviewLoading(true);
    setPreviewUrl(null);
    setPreviewBlob(null);

    const loadPreviewBlob = async () => {
      try {
        const blob = previewItemBlob ?? (await getMobileVaultBlob(previewItemId));
        if (cancelled) return;
        if (!blob) {
          setVaultError(
            locale === 'zh' ? '文件数据不存在或已被清理' : 'File content is missing or unavailable'
          );
          setPreviewItem(null);
          return;
        }
        createdUrl = URL.createObjectURL(blob);
        setPreviewBlob(blob);
        setPreviewUrl(createdUrl);
      } catch (err) {
        if (cancelled) return;
        setVaultError(
          err instanceof Error
            ? err.message
            : locale === 'zh'
              ? '读取文件预览失败'
              : 'Failed to load file preview'
        );
        setPreviewItem(null);
      } finally {
        if (!cancelled) setPreviewLoading(false);
      }
    };

    void loadPreviewBlob();
    return () => {
      cancelled = true;
      if (createdUrl) URL.revokeObjectURL(createdUrl);
    };
  }, [previewItemId, previewItemBlob, locale]);

  // Android Back-button integration: close modal/sheet/selectMode first, then exit Vault to Home
  useEffect(() => {
    return registerBackHandler(() => {
      if (renamingItem) {
        setRenamingItem(null);
        return true;
      }
      if (handoffItem) {
        setHandoffItem(null);
        return true;
      }
      if (previewItem) {
        setPreviewItem(null);
        return true;
      }
      if (selectMode) {
        setSelectMode(false);
        setSelectedIds(new Set());
        return true;
      }
      onBack();
      return true;
    });
  }, [renamingItem, handoffItem, previewItem, selectMode, onBack]);

  const counts = useMemo(() => {
    let image = 0;
    let pdf = 0;
    let media = 0;
    let other = 0;
    let totalBytes = 0;
    for (const item of items) {
      totalBytes += item.size || 0;
      if (item.category === 'image') image++;
      else if (item.category === 'pdf') pdf++;
      else if (item.category === 'video' || item.category === 'audio') media++;
      else other++;
    }
    return { all: items.length, image, pdf, media, other, totalBytes };
  }, [items]);

  const visibleItems = useMemo(() => {
    const q = query.trim().toLowerCase();
    return items.filter((item) => {
      if (filter === 'image' && item.category !== 'image') return false;
      if (filter === 'pdf' && item.category !== 'pdf') return false;
      if (filter === 'media' && item.category !== 'video' && item.category !== 'audio') return false;
      if (filter === 'other' && item.category !== 'other') return false;
      if (q) {
        const hay = `${item.name} ${item.sourceToolNameZh} ${item.sourceToolNameEn}`.toLowerCase();
        return hay.includes(q);
      }
      return true;
    });
  }, [items, filter, query]);

  // Clear selection whenever category tab or search query changes so hidden items are never acted on
  useEffect(() => {
    setSelectedIds(new Set());
  }, [filter, query]);

  const visibleSelectedItems = useMemo(
    () => visibleItems.filter((item) => selectedIds.has(item.id)),
    [visibleItems, selectedIds]
  );

  const handoffTools = useMemo(() => {
    if (!handoffItem) return [];
    // matchToolsForFiles inspects filename & MIME type only — no need to load the Blob yet
    const placeholder = new File([], handoffItem.name, { type: handoffItem.mimeType });
    return matchToolsForFiles([placeholder]);
  }, [handoffItem]);

  const toggleSelect = (id: string) => {
    setSelectedIds((prev) => {
      const next = new Set(prev);
      if (next.has(id)) next.delete(id);
      else next.add(id);
      return next;
    });
  };

  const handleBatchDelete = async () => {
    if (visibleSelectedItems.length === 0) return;
    setVaultError(null);
    try {
      await deleteMobileVaultFiles(visibleSelectedItems.map((i) => i.id));
      setSelectedIds(new Set());
      setSelectMode(false);
    } catch (err) {
      setVaultError(
        err instanceof Error
          ? err.message
          : locale === 'zh'
            ? '批量删除失败'
            : 'Batch delete failed'
      );
    }
  };

  const handleBatchZip = async () => {
    if (visibleSelectedItems.length === 0) return;
    setZipping(true);
    setVaultError(null);
    try {
      const zip = new JSZip();
      const used = new Map<string, number>();
      let addedCount = 0;
      for (const item of visibleSelectedItems) {
        const blob = item.blob ?? (await getMobileVaultBlob(item.id));
        if (!blob) continue;
        const n = used.get(item.name) || 0;
        used.set(item.name, n + 1);
        const entryName = n === 0 ? item.name : `${n + 1}-${item.name}`;
        zip.file(entryName, blob);
        addedCount++;
      }
      if (addedCount === 0) {
        setVaultError(locale === 'zh' ? '未能读取选中文件的数据' : 'Could not read selected file data');
        return;
      }
      const zipBlob = await zip.generateAsync({ type: 'blob' });
      downloadBlob(zipBlob, `zerodrop-vault-${addedCount}-files.zip`);
    } catch (err) {
      setVaultError(
        err instanceof Error
          ? err.message
          : locale === 'zh'
            ? '打包 ZIP 失败，文件过大或内存不足'
            : 'Failed to build ZIP archive'
      );
    } finally {
      setZipping(false);
    }
  };

  const handleRenameSubmit = async () => {
    if (!renamingItem || !renameDraft.trim()) return;
    setVaultError(null);
    let clean = sanitizeFilename(renameDraft.trim());
    const origExt = getFileExtension(renamingItem.name);
    if (origExt && !getFileExtension(clean)) {
      clean = `${clean}.${origExt}`;
    }
    try {
      await renameMobileVaultFile(renamingItem.id, clean);
      if (previewItem?.id === renamingItem.id) {
        setPreviewItem({ ...previewItem, name: clean });
      }
      setRenamingItem(null);
    } catch (err) {
      setVaultError(
        err instanceof Error
          ? err.message
          : locale === 'zh'
            ? '重命名失败'
            : 'Failed to rename file'
      );
    }
  };

  const handleDeleteSingle = async (id: string) => {
    setVaultError(null);
    try {
      await deleteMobileVaultFiles([id]);
    } catch (err) {
      setVaultError(
        err instanceof Error
          ? err.message
          : locale === 'zh'
            ? '删除文件失败'
            : 'Failed to delete file'
      );
    }
  };

  const handleClearAll = async () => {
    setVaultError(null);
    try {
      await clearMobileVault();
    } catch (err) {
      setVaultError(
        err instanceof Error
          ? err.message
          : locale === 'zh'
            ? '清空文件库失败'
            : 'Failed to clear vault'
      );
    }
  };

  const handleDownloadItem = async (item: MobileVaultItem) => {
    setVaultError(null);
    try {
      const blob =
        (previewItem?.id === item.id ? previewBlob : null) ??
        item.blob ??
        (await getMobileVaultBlob(item.id));
      if (!blob) {
        setVaultError(
          locale === 'zh' ? '文件数据不存在或已被清理' : 'File content is missing or unavailable'
        );
        return;
      }
      downloadBlob(blob, item.name);
    } catch (err) {
      setVaultError(
        err instanceof Error
          ? err.message
          : locale === 'zh'
            ? '导出文件失败'
            : 'Failed to export file'
      );
    }
  };

  const handleSendToTool = async (item: MobileVaultItem, tool: ToolDefinition) => {
    if (handoffBusy) return;
    setHandoffBusy(true);
    setVaultError(null);
    try {
      const blob =
        (previewItem?.id === item.id ? previewBlob : null) ??
        item.blob ??
        (await getMobileVaultBlob(item.id));
      if (!blob) {
        setVaultError(
          locale === 'zh' ? '文件数据不存在或已被清理' : 'File content is missing or unavailable'
        );
        setHandoffItem(null);
        return;
      }
      const file = new File([blob], item.name, { type: item.mimeType });
      setHandoffItem(null);
      setPreviewItem(null);
      onHandoffToTool(tool, [file]);
    } catch (err) {
      setVaultError(
        err instanceof Error
          ? err.message
          : locale === 'zh'
            ? '读取文件失败，无法发送到工具'
            : 'Failed to load file for tool handoff'
      );
    } finally {
      setHandoffBusy(false);
    }
  };

  const renderCategoryBadge = (cat: VaultFileCategory) => {
    switch (cat) {
      case 'image':
        return <ImageIcon className="h-7 w-7 text-emerald-500" />;
      case 'pdf':
        return <FileText className="h-7 w-7 text-rose-500" />;
      case 'video':
        return <FileVideo className="h-7 w-7 text-blue-500" />;
      case 'audio':
        return <FileAudio className="h-7 w-7 text-violet-500" />;
      default:
        return <FolderOpen className="h-7 w-7 text-slate-400" />;
    }
  };

  return (
    <div className="mx-auto w-full max-w-3xl px-3.5 pb-16 pt-4">
      {/* Top Bar */}
      <div className="mb-4 flex items-center justify-between gap-2">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex items-center gap-1.5 rounded-xl border border-slate-900/10 bg-white px-3 py-1.5 text-xs font-semibold text-slate-700 shadow-sm dark:border-white/10 dark:bg-[#13151A] dark:text-slate-200"
        >
          <ArrowLeft className="h-3.5 w-3.5" />
          <span>{locale === 'zh' ? '全部工具' : 'All Tools'}</span>
        </button>

        {items.length > 0 && (
          <div className="flex items-center gap-1.5">
            <button
              type="button"
              onClick={() => {
                setSelectMode((v) => !v);
                setSelectedIds(new Set());
              }}
              className={`inline-flex items-center gap-1 rounded-xl border px-2.5 py-1.5 text-xs font-semibold transition-colors ${
                selectMode
                  ? 'border-blue-600 bg-blue-600 text-white'
                  : 'border-slate-900/10 bg-white text-slate-700 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-200'
              }`}
            >
              <CheckSquare className="h-3.5 w-3.5" />
              <span>{selectMode ? (locale === 'zh' ? '完成' : 'Done') : locale === 'zh' ? '批量管理' : 'Select'}</span>
            </button>

            {!selectMode && (
              <button
                type="button"
                onClick={() => {
                  if (
                    window.confirm(
                      locale === 'zh'
                        ? `确定清空全部 ${items.length} 个本地已保存文件吗？此操作不可恢复。`
                        : `Delete all ${items.length} locally saved files?`
                    )
                  ) {
                    void handleClearAll();
                  }
                }}
                className="inline-flex items-center justify-center rounded-xl border border-rose-500/20 bg-rose-500/[0.07] p-1.5 text-rose-600 dark:text-rose-400"
                title={locale === 'zh' ? '清空文件库' : 'Clear All'}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            )}
          </div>
        )}
      </div>

      {/* Vault Header Card */}
      <div className="zd-panel mb-4 p-4">
        <div className="flex items-center justify-between gap-3">
          <div className="flex items-center gap-3">
            <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-indigo-500/20 bg-indigo-500/10 text-indigo-600 dark:text-indigo-400">
              <FolderOpen className="h-5 w-5" />
            </div>
            <div>
              <h1 className="font-display text-base font-bold text-slate-950 dark:text-white">
                {locale === 'zh' ? '本地文件库' : 'Local File Vault'}
              </h1>
              <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                {locale === 'zh'
                  ? `共 ${counts.all} 个文件 · 占用 ${formatBytes(counts.totalBytes)}（仅存本机）`
                  : `${counts.all} files · ${formatBytes(counts.totalBytes)} stored on device`}
              </p>
            </div>
          </div>
          <span className="inline-flex shrink-0 items-center gap-1 rounded-full bg-emerald-500/10 px-2.5 py-1 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
            <HardDrive className="h-3 w-3" />
            <span>{locale === 'zh' ? '离线持久' : 'Offline'}</span>
          </span>
        </div>

        {/* Search Input when >= 4 files */}
        {items.length >= 4 && (
          <div className="relative mt-3">
            <Search className="pointer-events-none absolute left-3 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={query}
              onChange={(e) => setQuery(e.target.value)}
              placeholder={locale === 'zh' ? '搜索文件名或来源工具...' : 'Search filename or source tool...'}
              className="w-full rounded-xl border border-slate-900/10 bg-well-light py-2 pl-8 pr-3 text-xs text-slate-900 outline-none focus:border-blue-500 dark:border-white/10 dark:bg-well-dark dark:text-white"
            />
          </div>
        )}
      </div>

      {/* Category Filter Tabs */}
      <div className="no-scrollbar mb-3.5 flex flex-nowrap items-center gap-1.5 overflow-x-auto pb-0.5">
        {(
          [
            { id: 'all', zh: '全部', en: 'All', count: counts.all },
            { id: 'image', zh: '图片', en: 'Images', count: counts.image },
            { id: 'pdf', zh: 'PDF', en: 'PDF', count: counts.pdf },
            { id: 'media', zh: '音视频', en: 'Media', count: counts.media },
            ...(counts.other > 0 ? [{ id: 'other' as const, zh: '其他', en: 'Other', count: counts.other }] : []),
          ] as const
        ).map((tab) => (
          <button
            key={tab.id}
            type="button"
            onClick={() => setFilter(tab.id)}
            className={`inline-flex shrink-0 items-center gap-1 rounded-full px-3 py-1.5 text-xs font-semibold transition-colors ${
              filter === tab.id
                ? 'bg-slate-900 text-white dark:bg-white dark:text-slate-950'
                : 'border border-slate-900/10 bg-white text-slate-600 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-300'
            }`}
          >
            <span>{locale === 'zh' ? tab.zh : tab.en}</span>
            <span className="font-mono text-[10px] opacity-75">{tab.count}</span>
          </button>
        ))}
      </div>

      {/* Error Feedback Banner */}
      {vaultError && (
        <div className="mb-3.5 flex items-center justify-between gap-2 rounded-xl border border-rose-500/25 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300">
          <span className="min-w-0 flex-1 break-words">{vaultError}</span>
          <button
            type="button"
            onClick={() => setVaultError(null)}
            className="shrink-0 rounded-md p-0.5 hover:bg-rose-500/15"
            aria-label="Dismiss error"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      {/* Multi-Select Batch Action Bar */}
      {selectMode && (
        <div className="mb-3.5 flex items-center justify-between gap-2 rounded-2xl border border-blue-500/25 bg-blue-500/[0.08] px-3.5 py-2.5">
          <button
            type="button"
            onClick={() => {
              if (visibleItems.length > 0 && visibleSelectedItems.length === visibleItems.length) {
                setSelectedIds(new Set());
              } else {
                setSelectedIds(new Set(visibleItems.map((i) => i.id)));
              }
            }}
            className="text-xs font-semibold text-blue-700 dark:text-blue-300"
          >
            {visibleItems.length > 0 && visibleSelectedItems.length === visibleItems.length
              ? locale === 'zh'
                ? '取消全选'
                : 'Deselect All'
              : locale === 'zh'
                ? `全选 (${visibleItems.length})`
                : `Select All (${visibleItems.length})`}
          </button>

          <div className="flex items-center gap-2">
            <button
              type="button"
              disabled={visibleSelectedItems.length === 0 || zipping}
              onClick={() => void handleBatchZip()}
              className="inline-flex items-center gap-1 rounded-xl bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-40"
            >
              {zipping ? <Loader2 className="h-3.5 w-3.5 animate-spin" /> : <Archive className="h-3.5 w-3.5" />}
              <span>{locale === 'zh' ? `打包 (${visibleSelectedItems.length})` : `ZIP (${visibleSelectedItems.length})`}</span>
            </button>
            <button
              type="button"
              disabled={visibleSelectedItems.length === 0}
              onClick={() => void handleBatchDelete()}
              className="inline-flex items-center gap-1 rounded-xl bg-rose-600 px-3 py-1.5 text-xs font-semibold text-white disabled:opacity-40"
            >
              <Trash2 className="h-3.5 w-3.5" />
              <span>{locale === 'zh' ? '删除' : 'Delete'}</span>
            </button>
          </div>
        </div>
      )}

      {/* File Grid */}
      {loading ? (
        <div className="zd-panel flex items-center justify-center py-14 text-xs text-slate-500">
          <Loader2 className="mr-2 h-4 w-4 animate-spin text-blue-500" />
          <span>{locale === 'zh' ? '正在加载本地文件库...' : 'Loading local files...'}</span>
        </div>
      ) : visibleItems.length === 0 ? (
        <div className="zd-panel py-12 text-center">
          <div className="mx-auto mb-3 flex h-12 w-12 items-center justify-center rounded-2xl bg-slate-500/10 text-slate-400">
            <FolderOpen className="h-6 w-6" />
          </div>
          <p className="text-sm font-semibold text-slate-700 dark:text-slate-200">
            {items.length === 0
              ? locale === 'zh'
                ? '本地文件库还是空的'
                : 'Your local vault is empty'
              : locale === 'zh'
                ? '当前分类暂无文件'
                : 'No files in this category'}
          </p>
          <p className="mx-auto mt-1.5 max-w-xs text-xs leading-relaxed text-slate-500 dark:text-slate-400">
            {locale === 'zh'
              ? '在任意工具中处理完图片、证件照、扫描件、PDF 或音视频后，点击「保存本地」即可统一存放在这里。'
              : 'After editing any image, scan, PDF, or media file, tap "Save Local" to keep it right here.'}
          </p>
        </div>
      ) : (
        <div className="grid grid-cols-2 gap-3">
          {visibleItems.map((item) => {
            const isSelected = selectedIds.has(item.id);
            return (
              <div
                key={item.id}
                onClick={() => {
                  if (selectMode) toggleSelect(item.id);
                  else setPreviewItem(item);
                }}
                className={`group relative flex flex-col overflow-hidden rounded-2xl border bg-white transition-all dark:bg-[#13151A] ${
                  isSelected
                    ? 'border-blue-600 ring-2 ring-blue-500/30'
                    : 'border-slate-900/[0.08] dark:border-white/[0.08]'
                }`}
              >
                {/* Thumbnail Stage */}
                <div className="relative flex aspect-[4/3] w-full items-center justify-center overflow-hidden bg-well-light dark:bg-well-dark">
                  {item.thumbDataUrl ? (
                    <img
                      src={item.thumbDataUrl}
                      alt={item.name}
                      className="h-full w-full object-cover"
                    />
                  ) : (
                    <div className="flex flex-col items-center gap-1">
                      {renderCategoryBadge(item.category)}
                      <span className="font-mono text-[10px] font-bold uppercase text-slate-500">
                        {item.name.split('.').pop()?.slice(0, 5) || 'FILE'}
                      </span>
                    </div>
                  )}

                  {selectMode && (
                    <div className="absolute right-2 top-2 rounded-lg bg-black/55 p-1 text-white backdrop-blur-sm">
                      {isSelected ? (
                        <CheckSquare className="h-4 w-4 text-blue-400" />
                      ) : (
                        <Square className="h-4 w-4" />
                      )}
                    </div>
                  )}

                  <span className="absolute bottom-1.5 left-1.5 max-w-[85%] truncate rounded-md bg-black/65 px-1.5 py-0.5 text-[9px] font-semibold text-white backdrop-blur-sm">
                    {locale === 'zh' ? item.sourceToolNameZh : item.sourceToolNameEn}
                  </span>
                </div>

                {/* Metadata + Quick Actions */}
                <div className="flex flex-1 flex-col p-2.5">
                  <p className="truncate text-xs font-bold text-slate-900 dark:text-white">
                    {item.name}
                  </p>
                  <p className="mt-0.5 font-mono text-[10px] text-slate-500 dark:text-slate-400">
                    {formatBytes(item.size)} · {formatSavedTime(item.createdAt)}
                  </p>

                  {!selectMode && (
                    <div className="mt-2.5 flex items-center justify-between gap-1 border-t border-slate-900/[0.06] pt-2 dark:border-white/[0.06]">
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDownloadItem(item);
                        }}
                        className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg bg-emerald-500/12 py-1 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300"
                      >
                        <Share2 className="h-3 w-3" />
                        <span>{locale === 'zh' ? '导出' : 'Export'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          setHandoffItem(item);
                        }}
                        className="inline-flex flex-1 items-center justify-center gap-1 rounded-lg bg-blue-500/10 py-1 text-[10px] font-semibold text-blue-700 dark:text-blue-300"
                      >
                        <ArrowRight className="h-3 w-3" />
                        <span>{locale === 'zh' ? '再处理' : 'Edit'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={(e) => {
                          e.stopPropagation();
                          void handleDeleteSingle(item.id);
                        }}
                        className="inline-flex items-center justify-center rounded-lg bg-rose-500/10 p-1 text-rose-600 dark:text-rose-400"
                        aria-label="Delete"
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  )}
                </div>
              </div>
            );
          })}
        </div>
      )}

      {/* Fullscreen Preview Lightbox Modal */}
      {previewItem && (
        <div className="fixed inset-0 z-[90] flex h-screen w-full flex-col bg-black/95 text-white">
          <div className="flex shrink-0 items-center justify-between gap-2 bg-black/80 px-3.5 py-3">
            <button
              type="button"
              onClick={() => setPreviewItem(null)}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/10 text-white"
              aria-label="Close preview"
            >
              <X className="h-5 w-5" />
            </button>
            <div className="min-w-0 flex-1 text-center">
              <p className="truncate text-xs font-bold">{previewItem.name}</p>
              <p className="font-mono text-[10px] text-slate-400">
                {formatBytes(previewItem.size)} ·{' '}
                {locale === 'zh' ? previewItem.sourceToolNameZh : previewItem.sourceToolNameEn}
              </p>
            </div>
            <button
              type="button"
              onClick={() => {
                setRenamingItem(previewItem);
                setRenameDraft(previewItem.name);
              }}
              className="flex h-9 w-9 shrink-0 items-center justify-center rounded-full bg-white/10 text-white"
              aria-label="Rename"
            >
              <Edit3 className="h-4 w-4" />
            </button>
          </div>

          <div className="flex min-h-0 flex-1 items-center justify-center overflow-auto p-4">
            {previewLoading || !previewUrl ? (
              <div className="flex flex-col items-center gap-2 text-xs text-slate-300">
                <Loader2 className="h-6 w-6 animate-spin text-blue-400" />
                <span>{locale === 'zh' ? '正在加载原文件...' : 'Loading file...'}</span>
              </div>
            ) : previewItem.category === 'image' ? (
              <img
                src={previewUrl}
                alt={previewItem.name}
                className="max-h-full max-w-full rounded-lg object-contain"
              />
            ) : previewItem.category === 'video' ? (
              <video src={previewUrl} controls playsInline className="max-h-full max-w-full rounded-lg" />
            ) : previewItem.category === 'audio' ? (
              <div className="w-full max-w-sm rounded-2xl bg-white/10 p-6 text-center">
                <FileAudio className="mx-auto mb-3 h-12 w-12 text-violet-400" />
                <p className="mb-4 truncate text-sm font-semibold">{previewItem.name}</p>
                <audio src={previewUrl} controls className="w-full" />
              </div>
            ) : (
              <div className="w-full max-w-sm rounded-2xl bg-white/10 p-6 text-center">
                <FileText className="mx-auto mb-3 h-12 w-12 text-rose-400" />
                <p className="text-sm font-semibold">{previewItem.name}</p>
                <p className="mt-1 font-mono text-xs text-slate-400">{formatBytes(previewItem.size)}</p>
                <button
                  type="button"
                  onClick={() => void handleDownloadItem(previewItem)}
                  className="mt-5 inline-flex items-center gap-1.5 rounded-xl bg-blue-600 px-4 py-2 text-xs font-semibold text-white"
                >
                  <Eye className="h-4 w-4" />
                  <span>{locale === 'zh' ? '调用系统打开 / 分享' : 'Open / Share'}</span>
                </button>
              </div>
            )}
          </div>

          <div className="grid shrink-0 grid-cols-3 gap-2 bg-black/90 px-4 pb-5 pt-3">
            <button
              type="button"
              onClick={() => void handleDownloadItem(previewItem)}
              className="flex flex-col items-center justify-center gap-1 rounded-xl bg-emerald-600 py-2.5 text-[11px] font-semibold text-white"
            >
              <Download className="h-4 w-4" />
              <span>{locale === 'zh' ? '导出/分享' : 'Export'}</span>
            </button>
            <button
              type="button"
              onClick={() => setHandoffItem(previewItem)}
              className="flex flex-col items-center justify-center gap-1 rounded-xl bg-blue-600 py-2.5 text-[11px] font-semibold text-white"
            >
              <ArrowRight className="h-4 w-4" />
              <span>{locale === 'zh' ? '继续处理' : 'Send to Tool'}</span>
            </button>
            <button
              type="button"
              onClick={async () => {
                const targetId = previewItem.id;
                setPreviewItem(null);
                await handleDeleteSingle(targetId);
              }}
              className="flex flex-col items-center justify-center gap-1 rounded-xl bg-rose-600/85 py-2.5 text-[11px] font-semibold text-white"
            >
              <Trash2 className="h-4 w-4" />
              <span>{locale === 'zh' ? '删除' : 'Delete'}</span>
            </button>
          </div>
        </div>
      )}

      {/* Handoff Tool Picker Sheet */}
      {handoffItem && (
        <div
          className="fixed inset-0 z-[95] flex items-end justify-center bg-black/60 backdrop-blur-sm"
          onClick={() => setHandoffItem(null)}
        >
          <div
            className="w-full max-w-lg rounded-t-3xl bg-white p-5 pb-7 shadow-2xl dark:bg-[#13151A]"
            onClick={(e) => e.stopPropagation()}
          >
            <div className="mb-3 flex items-center justify-between">
              <div>
                <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                  {locale === 'zh' ? '选择工具继续处理' : 'Continue in Another Tool'}
                </h3>
                <p className="mt-0.5 truncate text-[11px] text-slate-500">{handoffItem.name}</p>
              </div>
              <button
                type="button"
                onClick={() => setHandoffItem(null)}
                className="rounded-full bg-slate-500/10 p-1.5 text-slate-500"
              >
                <X className="h-4 w-4" />
              </button>
            </div>
            {handoffTools.length === 0 ? (
              <p className="rounded-xl border border-slate-900/[0.07] bg-well-light px-4 py-6 text-center text-xs text-slate-500 dark:border-white/[0.07] dark:bg-well-dark dark:text-slate-400">
                {locale === 'zh'
                  ? '暂无支持继续编辑此文件格式的工具，你可以先导出或分享该文件。'
                  : 'No compatible follow-up tools for this file format yet. You can export or share it directly.'}
              </p>
            ) : (
              <div className="grid max-h-[50vh] grid-cols-2 gap-2 overflow-y-auto">
                {handoffTools.map((tool) => {
                  const Icon = tool.icon;
                  return (
                    <button
                      key={tool.id}
                      type="button"
                      disabled={handoffBusy}
                      onClick={() => void handleSendToTool(handoffItem, tool)}
                      className="flex items-center gap-2 rounded-xl border border-slate-900/10 bg-well-light px-3 py-2.5 text-left text-xs font-semibold text-slate-800 hover:border-blue-500/40 disabled:opacity-50 dark:border-white/10 dark:bg-well-dark dark:text-slate-100"
                    >
                      <Icon className="h-4 w-4 shrink-0 text-blue-600 dark:text-blue-400" />
                      <span className="truncate">{tool.shortAction[locale]}</span>
                    </button>
                  );
                })}
              </div>
            )}
          </div>
        </div>
      )}

      {/* Rename Modal */}
      {renamingItem && (
        <div
          className="fixed inset-0 z-[96] flex items-center justify-center bg-black/60 p-4 backdrop-blur-sm"
          onClick={() => setRenamingItem(null)}
        >
          <div
            className="w-full max-w-sm rounded-2xl bg-white p-4 shadow-2xl dark:bg-[#13151A]"
            onClick={(e) => e.stopPropagation()}
          >
            <h3 className="text-sm font-bold text-slate-900 dark:text-white">
              {locale === 'zh' ? '重命名文件' : 'Rename File'}
            </h3>
            <input
              type="text"
              value={renameDraft}
              onChange={(e) => setRenameDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === 'Enter') void handleRenameSubmit();
              }}
              autoFocus
              className="mt-3 w-full rounded-xl border border-blue-500 bg-white px-3 py-2 text-xs text-slate-900 outline-none dark:bg-[#0F1116] dark:text-white"
            />
            <div className="mt-3.5 flex justify-end gap-2">
              <button
                type="button"
                onClick={() => setRenamingItem(null)}
                className="rounded-xl border border-slate-900/10 px-3 py-1.5 text-xs font-semibold text-slate-600 dark:border-white/10 dark:text-slate-300"
              >
                {locale === 'zh' ? '取消' : 'Cancel'}
              </button>
              <button
                type="button"
                onClick={() => void handleRenameSubmit()}
                className="inline-flex items-center gap-1 rounded-xl bg-blue-600 px-3.5 py-1.5 text-xs font-semibold text-white"
              >
                <Check className="h-3.5 w-3.5" />
                <span>{locale === 'zh' ? '保存' : 'Save'}</span>
              </button>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
