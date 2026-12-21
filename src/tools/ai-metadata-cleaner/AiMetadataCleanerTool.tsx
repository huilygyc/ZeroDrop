import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import {
  Archive,
  Check,
  CheckCircle2,
  Copy,
  Download,
  FileJson,
  FileWarning,
  Info,
  Layers,
  Loader2,
  Plus,
  ShieldAlert,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import {
  inspectAiImageMetadata,
  type AiMetadataReport,
  type MetadataChunkCategory,
} from '../../lib/aiMetadata';
import { ModePicker, PrivacyReport } from './PrivacyPanel';
import { cleanImage, type PrivacyMode } from '../../lib/pixelPrivacy';
import type { ScrubResult } from '../../lib/metadataScrubber';
import { downloadBlob, formatBytes, getBaseName, getFileExtension } from '../../lib/format';
import { FileDropArea } from '../../components/FileDropArea';
import { MobileSaveToVaultButton } from '../../components/MobileSaveToVaultButton';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';

interface AiImageItem {
  id: string;
  file: File;
  url: string;
  scanning: boolean;
  report: AiMetadataReport | null;
  scrubbing: boolean;
  scrubbed?: ScrubResult;
  postReport?: AiMetadataReport;
  error?: string;
}

function getCategoryLabel(cat: MetadataChunkCategory, locale: 'zh' | 'en'): string {
  switch (cat) {
    case 'ai-prompt':
      return locale === 'zh' ? 'AI 提示词' : 'AI Prompt';
    case 'ai-workflow':
      return locale === 'zh' ? 'AI 工作流' : 'Workflow';
    case 'c2pa':
      return 'C2PA';
    case 'aigc':
      return locale === 'zh' ? 'AIGC 标识' : 'AIGC Tag';
    case 'exif':
      return 'EXIF / XMP';
    default:
      return locale === 'zh' ? '元数据' : 'Metadata';
  }
}

function getCategoryBadgeClass(cat: MetadataChunkCategory): string {
  switch (cat) {
    case 'ai-prompt':
      return 'bg-violet-500/12 text-violet-700 dark:text-violet-300';
    case 'ai-workflow':
      return 'bg-blue-500/12 text-blue-700 dark:text-blue-300';
    case 'c2pa':
      return 'bg-rose-500/12 text-rose-700 dark:text-rose-300';
    case 'aigc':
      return 'bg-amber-500/15 text-amber-800 dark:text-amber-300';
    case 'exif':
      return 'bg-cyan-500/12 text-cyan-700 dark:text-cyan-300';
    default:
      return 'bg-slate-500/12 text-slate-600 dark:text-slate-300';
  }
}

export default function AiMetadataCleanerTool({
  initialFiles,
  onConsumeInitialFiles,
}: ToolComponentProps) {
  const { locale, t } = useLanguage();
  const [items, setItems] = useState<AiImageItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [batchScrubbing, setBatchScrubbing] = useState(false);
  const zh = locale === 'zh';
  const [mode, setMode] = useState<PrivacyMode>('standard');
  const [flatten, setFlatten] = useState(false);
  const busy = batchScrubbing || items.some(i => i.scrubbing);
  const changeMode = (next: PrivacyMode, white: boolean) => {
    if (busy || (mode === next && white === flatten)) return;
    setMode(next);
    setFlatten(white);
    setItems(prev => prev.map(i => ({ ...i, scrubbed: undefined, postReport: undefined, error: undefined })));
  };
  const [zipping, setZipping] = useState(false);
  const [copiedKey, setCopiedKey] = useState<string | null>(null);

  const itemsRef = useRef<AiImageItem[]>([]);
  itemsRef.current = items;
  const addInputRef = useRef<HTMLInputElement>(null);

  useUnmountCleanup(() => {
    for (const item of itemsRef.current) URL.revokeObjectURL(item.url);
  });

  const addFiles = useCallback((incoming: File[]) => {
    const valid = incoming.filter(
      (f) => f.type.startsWith('image/') || /\.(png|jpe?g|webp|avif)$/i.test(f.name)
    );
    if (valid.length === 0) return;

    const created: AiImageItem[] = valid.map((file) => ({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      file,
      url: URL.createObjectURL(file),
      scanning: true,
      report: null,
      scrubbing: false,
    }));

    setItems((prev) => [...prev, ...created]);
    setSelectedId((prev) => prev ?? created[0].id);

    for (const entry of created) {
      void inspectAiImageMetadata(entry.file, entry.file.name)
        .then((report) => {
          setItems((prev) =>
            prev.map((i) => (i.id === entry.id ? { ...i, scanning: false, report } : i))
          );
        })
        .catch(() => {
          setItems((prev) =>
            prev.map((i) => (i.id === entry.id ? { ...i, scanning: false } : i))
          );
        });
    }
  }, []);

  useInitialFiles(initialFiles, onConsumeInitialFiles, addFiles);

  // Support Ctrl+V / Cmd+V clipboard paste directly inside the tool
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA')) return;
      const files: File[] = [];
      for (const item of Array.from(e.clipboardData?.items || [])) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
      if (files.length > 0) {
        e.preventDefault();
        addFiles(files);
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [addFiles]);

  const scrubItem = async (id: string) => {
    const target = itemsRef.current.find((i) => i.id === id);
    if (!target?.report || target.scrubbing) return;
    setItems((prev) =>
      prev.map((i) => (i.id === id ? { ...i, scrubbing: true, error: undefined } : i))
    );

    try {
      const scrubbed = await cleanImage(target.file, target.report, mode, flatten);
      const postReport = await inspectAiImageMetadata(scrubbed.blob, target.file.name);
      setItems((prev) =>
        prev.map((i) =>
          i.id === id ? { ...i, scrubbing: false, scrubbed, postReport } : i
        )
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : '';
      const msg = reason === 'ANIMATED_IMAGE'
        ? (zh ? '为避免丢失帧，动画不支持像素处理。' : 'Pixel editing is disabled for animations to protect all frames.')
        : reason === 'PIXEL_LIMIT'
          ? (zh ? '像素处理上限为 1677 万像素，请缩小图片或使用无损优先。' : 'Pixel editing supports up to 16.7 MP. Resize or choose Lossless first.')
          : (zh ? '图片处理或复检失败，请检查文件或切换模式。' : 'Processing or verification failed. Check the file or try another mode.');
      setItems((prev) =>
        prev.map((i) => (i.id === id ? { ...i, scrubbing: false, error: msg } : i))
      );
    }
  };

  const scrubAll = async () => {
    if (batchScrubbing) return;
    setBatchScrubbing(true);
    try {
      for (const item of itemsRef.current) {
        if (!item.scrubbed) {
          await scrubItem(item.id);
        }
      }
    } finally {
      setBatchScrubbing(false);
    }
  };

  const getCleanExt = (item: AiImageItem): string => {
    const mime = item.scrubbed?.blob.type;
    if (mime === 'image/png') return 'png';
    if (mime === 'image/webp') return 'webp';
    if (mime === 'image/jpeg') return 'jpg';
    return getFileExtension(item.file.name) || 'png';
  };

  const downloadOne = (item: AiImageItem) => {
    if (!item.scrubbed) return;
    downloadBlob(item.scrubbed.blob, `${getBaseName(item.file.name)}-clean.${getCleanExt(item)}`);
  };

  const downloadAllZip = async () => {
    const ready = items.filter((i) => i.scrubbed);
    if (ready.length === 0) return;
    if (ready.length === 1) {
      downloadOne(ready[0]);
      return;
    }
    setZipping(true);
    try {
      const zip = new JSZip();
      for (let idx = 0; idx < ready.length; idx++) {
        const it = ready[idx];
        if (!it.scrubbed) continue;
        zip.file(`${getBaseName(it.file.name)}-clean-${idx + 1}.${getCleanExt(it)}`, it.scrubbed.blob);
      }
      const blob = await zip.generateAsync({ type: 'blob' });
      downloadBlob(blob, `zerodrop-ai-clean-${ready.length}.zip`);
    } finally {
      setZipping(false);
    }
  };

  const copyText = async (key: string, text: string) => {
    try {
      await navigator.clipboard.writeText(text);
      setCopiedKey(key);
      window.setTimeout(() => setCopiedKey((prev) => (prev === key ? null : prev)), 1800);
    } catch {
      // Clipboard API unavailable
    }
  };

  const exportComfyJson = (item: AiImageItem) => {
    const json = item.report?.comfyWorkflowJson || item.report?.comfyPromptJson;
    if (!json) return;
    const pretty = (() => {
      try {
        return JSON.stringify(JSON.parse(json), null, 2);
      } catch {
        return json;
      }
    })();
    downloadBlob(
      new Blob([pretty], { type: 'application/json;charset=utf-8' }),
      `${getBaseName(item.file.name)}-workflow.json`
    );
  };

  const removeItem = (id: string) => {
    const target = itemsRef.current.find((i) => i.id === id);
    setItems((prev) => {
      const next = prev.filter((i) => i.id !== id);
      if (selectedId === id) setSelectedId(next[0]?.id ?? null);
      return next;
    });
    if (target) window.setTimeout(() => URL.revokeObjectURL(target.url), 200);
  };

  const clearAll = () => {
    for (const i of itemsRef.current) URL.revokeObjectURL(i.url);
    setItems([]);
    setSelectedId(null);
  };

  const selected = useMemo(
    () => items.find((i) => i.id === selectedId) ?? items[0] ?? null,
    [items, selectedId]
  );

  const scrubbedCount = items.filter((i) => i.scrubbed).length;
  const aiDetectedCount = items.filter((i) => i.report?.hasAiMetadata).length;

  if (items.length === 0) {
    return (
      <div className="mx-auto max-w-3xl space-y-4">
        <FileDropArea
          accept="image/png,image/jpeg,image/webp,image/avif"
          multiple
          onFiles={addFiles}
          title={t.common.dropOrClick}
          subtitle={
            locale === 'zh'
              ? '深度识别 ComfyUI 工作流、SD 提示词、C2PA 内容凭证与 AIGC 隐式标识 · 检测常见 NovelAI 隐写并对比清理结果'
              : 'Inspect ComfyUI workflows, SD prompts, C2PA credentials & AIGC tags · Scan for common NovelAI markers and compare results'
          }
        />

        <div className="grid grid-cols-1 gap-3 sm:grid-cols-3">
          {[
            {
              title: locale === 'zh' ? '提示词 & 工作流防泄密' : 'Prompt & Workflow Guard',
              desc:
                locale === 'zh'
                  ? '识别并彻底抹除 SD WebUI/Forge、ComfyUI、Midjourney、NovelAI 嵌入的 Prompt 与节点 JSON。'
                  : 'Detects & removes SD WebUI/Forge, ComfyUI, Midjourney & NovelAI prompts and full node graphs.',
            },
            {
              title: locale === 'zh' ? 'C2PA 与 AIGC 隐式标识' : 'C2PA & AIGC Credentials',
              desc:
                locale === 'zh'
                  ? '剥离 ChatGPT / Firefly / 豆包 / 即梦等写入的 PNG caBX、JPEG APP11、WebP C2PA 与 XMP 声明。'
                  : 'Strips PNG caBX, JPEG APP11 JUMBF, WebP C2PA & XMP DigitalSourceType declarations.',
            },
            {
              title: locale === 'zh' ? '三种清理模式' : 'Three cleaning modes',
              desc:
                locale === 'zh'
                  ? '从保留像素到清除已知隐写，导出前对比两次检测结果。'
                  : 'Choose how to handle pixel data and compare scans before downloading.',
            },
          ].map((card) => (
            <div
              key={card.title}
              className="rounded-2xl border border-slate-900/[0.07] bg-white p-4 dark:border-white/[0.07] dark:bg-[#13151A]"
            >
              <p className="text-xs font-bold text-slate-900 dark:text-white">{card.title}</p>
              <p className="mt-1.5 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                {card.desc}
              </p>
            </div>
          ))}
        </div>
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      {/* Left Inspector Panel */}
      <div className="space-y-4 lg:col-span-8">
        {selected && (
          <div className="zd-panel space-y-4 p-4 sm:p-5">
            {items.some(i => i.scrubbed) && (
              <p className="text-xs text-slate-500 dark:text-slate-400">
                {zh ? '切换清理设置会重置本批次结果，请先下载需要保留的图片。' : 'Changing settings resets all results. Download any images you want to keep first.'}
              </p>
            )}
            <ModePicker zh={zh} mode={mode} flatten={flatten} disabled={busy || zipping} change={changeMode} />
            {/* Top File Bar */}
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <img
                  src={selected.url}
                  alt=""
                  className="h-14 w-14 shrink-0 rounded-xl border border-slate-900/10 object-cover dark:border-white/10"
                />
                <div className="min-w-0">
                  <div className="flex items-center gap-1.5">
                    <p className="truncate text-sm font-bold text-slate-900 dark:text-white">
                      {selected.file.name}
                    </p>
                    {selected.report && (
                      <span className="shrink-0 rounded-md bg-slate-900/[0.06] px-1.5 py-0.5 font-mono text-[10px] font-semibold uppercase text-slate-600 dark:bg-white/[0.08] dark:text-slate-300">
                        {selected.report.format}
                      </span>
                    )}
                  </div>
                  <p className="mt-0.5 font-mono text-xs text-slate-500 dark:text-slate-400">
                    {formatBytes(selected.file.size)}
                    {selected.scrubbed
                      ? ` → ${formatBytes(selected.scrubbed.blob.size)}`
                      : selected.report && selected.report.totalMetadataBytes > 0
                        ? locale === 'zh'
                          ? ` · 含 ${formatBytes(selected.report.totalMetadataBytes)} 元数据`
                          : ` · ${formatBytes(selected.report.totalMetadataBytes)} metadata`
                        : ''}
                  </p>
                </div>
              </div>

              {selected.scrubbed ? (
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => downloadOne(selected)}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-700"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>{locale === 'zh' ? '下载清理后图片' : 'Download Clean Image'}</span>
                  </button>
                  <MobileSaveToVaultButton
                    sourceToolId="ai-metadata-cleaner"
                    blob={selected.scrubbed.blob}
                    filename={`${getBaseName(selected.file.name)}-clean.${getCleanExt(selected)}`}
                  />
                </div>
              ) : (
                <button
                  type="button"
                  disabled={busy || selected.scanning || !selected.report}
                  onClick={() => void scrubItem(selected.id)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-violet-600 px-4 py-2 text-xs font-semibold text-white hover:bg-violet-700 disabled:opacity-50"
                >
                  {selected.scrubbing ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="h-3.5 w-3.5" />
                  )}
                  <span>
                    {locale === 'zh' ? '清理 AI 元数据' : 'Clean AI Metadata'}
                  </span>
                </button>
              )}
            </div>

            {selected.error && (
              <div className="rounded-xl border border-rose-500/30 bg-rose-500/[0.08] p-3 text-xs text-rose-700 dark:text-rose-300">
                {selected.error}
              </div>
            )}

            {selected.report && <PrivacyReport before={selected.report} after={selected.postReport}
              lossless={selected.scrubbed?.lossless} zh={zh} />}
            {!selected.scanning && !selected.report && (
              <p role="alert">{zh ? '无法检测此文件，请重新选择。' : 'Could not scan this file. Please select it again.'}</p>
            )}
            <h3 className="text-sm font-semibold">{zh ? '原图详细信息' : 'Original image details'}</h3>
            {/* Scan Results */}
            {selected.scanning ? (
              <div className="flex items-center gap-2 py-8 text-xs text-slate-500">
                <Loader2 className="h-4 w-4 animate-spin text-violet-500" />
                <span>
                  {locale === 'zh'
                    ? '正在深度扫描 PNG/JPEG/WebP 二进制元数据块与 C2PA 凭证...'
                    : 'Scanning binary chunks, AI prompts, workflows & C2PA boxes...'}
                </span>
              </div>
            ) : selected.report ? (
              <div className="space-y-3.5">
                {/* Main AI Detection Status */}
                {selected.report.hasAiMetadata ? (
                  <div className="rounded-xl border border-violet-500/30 bg-violet-500/[0.07] p-3.5">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <div className="flex items-center gap-2 text-xs font-bold text-violet-800 dark:text-violet-200">
                        <FileWarning className="h-4 w-4 shrink-0 text-violet-600 dark:text-violet-400" />
                        <span>
                          {locale === 'zh'
                            ? '原图检出 AI 元数据或隐写标记'
                            : 'Embedded AI Generation Metadata Detected'}
                        </span>
                      </div>
                      <div className="flex flex-wrap gap-1.5">
                        {selected.report.detectedGenerators.map((gen) => (
                          <span
                            key={gen}
                            className="rounded-full bg-violet-600 px-2 py-0.5 text-[10px] font-semibold text-white"
                          >
                            {gen}
                          </span>
                        ))}
                        {selected.report.hasC2pa && (
                          <span className="rounded-full bg-rose-600 px-2 py-0.5 text-[10px] font-semibold text-white">
                            C2PA
                          </span>
                        )}
                        {selected.report.hasAigcDeclaration && (
                          <span className="rounded-full bg-amber-600 px-2 py-0.5 text-[10px] font-semibold text-white">
                            AIGC
                          </span>
                        )}
                      </div>
                    </div>
                    {(selected.report.c2paSummary || selected.report.aigcSummary) && (
                      <p className="mt-2 font-mono text-[11px] text-violet-900/80 dark:text-violet-200/80">
                        {[selected.report.c2paSummary, selected.report.aigcSummary]
                          .filter(Boolean)
                          .join(' | ')}
                      </p>
                    )}
                  </div>
                ) : !selected.report.pixels ? (
                  <p className="text-xs">{zh ? '仅显示已完成的文件信息检测。' : 'Only completed file checks are shown.'}</p>
                ) : selected.report.isClean ? (
                  <div className="flex items-center gap-2 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.06] px-3.5 py-2.5 text-xs text-emerald-700 dark:text-emerald-300">
                    <CheckCircle2 className="h-4 w-4 shrink-0" />
                    <span>
                      {locale === 'zh'
                        ? '原图未检测到 AI 提示词、工作流、C2PA 或 EXIF 隐藏元数据。'
                        : 'Original image: no AI prompts, workflows, C2PA credentials, or EXIF metadata found.'}
                    </span>
                  </div>
                ) : (
                  <div className="flex items-center gap-2 rounded-xl border border-amber-500/25 bg-amber-500/[0.07] px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-200">
                    <ShieldAlert className="h-4 w-4 shrink-0" />
                    <span>
                      {locale === 'zh'
                        ? `未发现明确 AI 提示词，但检测到 ${selected.report.rawChunks.length} 个常规元数据块（EXIF / XMP / 时间戳等），可选择清理。`
                        : `No AI prompt found, but ${selected.report.rawChunks.length} metadata block(s) (EXIF/XMP/timestamps) are present in the original.`}
                    </span>
                  </div>
                )}

                {/* 3-Card Metric Summary */}
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  <div className="rounded-xl border border-slate-900/[0.07] bg-well-light/70 p-3 dark:border-white/[0.07] dark:bg-well-dark">
                    <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-500">
                      <Sparkles className="h-3.5 w-3.5" />
                      <span>{locale === 'zh' ? '识别来源 / 凭证' : 'Source / Provenance'}</span>
                    </div>
                    <p className="mt-1 truncate text-xs font-semibold text-slate-900 dark:text-white">
                      {selected.report.detectedGenerators.length > 0
                        ? selected.report.detectedGenerators.join(', ')
                        : selected.report.software || (locale === 'zh' ? '无明确标识' : 'None detected')}
                    </p>
                  </div>

                  <div className="rounded-xl border border-slate-900/[0.07] bg-well-light/70 p-3 dark:border-white/[0.07] dark:bg-well-dark">
                    <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-500">
                      <Layers className="h-3.5 w-3.5" />
                      <span>{locale === 'zh' ? '提示词 / 工作流' : 'Prompt / Workflow'}</span>
                    </div>
                    <p className="mt-1 truncate text-xs font-semibold text-slate-900 dark:text-white">
                      {selected.report.hasWorkflow
                        ? locale === 'zh'
                          ? `ComfyUI 工作流 (${selected.report.comfyNodeCount || '?'} 节点)`
                          : `ComfyUI (${selected.report.comfyNodeCount || '?'} nodes)`
                        : selected.report.hasPrompt
                          ? locale === 'zh'
                            ? '含完整提示词与参数'
                            : 'Full Prompt & Params'
                          : locale === 'zh'
                            ? '未包含'
                            : 'None'}
                    </p>
                  </div>

                  <div className="rounded-xl border border-slate-900/[0.07] bg-well-light/70 p-3 dark:border-white/[0.07] dark:bg-well-dark">
                    <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-500">
                      <ShieldAlert className="h-3.5 w-3.5" />
                      <span>{locale === 'zh' ? '处理模式 & 隐藏块' : 'Mode & Chunks'}</span>
                    </div>
                    <p className="mt-1 font-mono text-xs font-bold text-slate-900 dark:text-white">
                      {mode === 'standard' && selected.report.isLosslessSupported
                        ? locale === 'zh'
                          ? `无损优先 · ${selected.report.rawChunks.length} 块`
                          : `Lossless · ${selected.report.rawChunks.length} blocks`
                        : locale === 'zh'
                          ? `纯净导出 · ${selected.report.rawChunks.length} 块`
                          : `Re-export · ${selected.report.rawChunks.length} blocks`}
                    </p>
                  </div>
                </div>

                {/* Extracted Prompt / Workflow Backup Card */}
                {(selected.report.positivePrompt ||
                  selected.report.negativePrompt ||
                  selected.report.generationParams.length > 0 ||
                  selected.report.comfyWorkflowJson ||
                  selected.report.comfyPromptJson) && (
                  <div className="space-y-3 rounded-xl border border-slate-900/[0.08] bg-well-light/50 p-3.5 dark:border-white/[0.08] dark:bg-well-dark/80">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <span className="text-xs font-bold text-slate-800 dark:text-slate-100">
                        {locale === 'zh'
                          ? '已提取的 AI 提示词与生成参数（抹除前可先备份）'
                          : 'Extracted AI Prompt & Parameters (Back up before stripping)'}
                      </span>
                      <div className="flex flex-wrap items-center gap-1.5">
                        {selected.report.positivePrompt && (
                          <button
                            type="button"
                            onClick={() => {
                              const full = [
                                selected.report?.positivePrompt,
                                selected.report?.negativePrompt
                                  ? `Negative prompt: ${selected.report.negativePrompt}`
                                  : '',
                                selected.report?.generationParams.length
                                  ? selected.report.generationParams
                                      .map(([k, v]) => `${k}: ${v}`)
                                      .join(', ')
                                  : '',
                              ]
                                .filter(Boolean)
                                .join('\n');
                              void copyText(`prompt-${selected.id}`, full);
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-white px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-white/10 dark:bg-[#171A21] dark:text-slate-200"
                          >
                            {copiedKey === `prompt-${selected.id}` ? (
                              <Check className="h-3 w-3 text-emerald-500" />
                            ) : (
                              <Copy className="h-3 w-3" />
                            )}
                            <span>
                              {copiedKey === `prompt-${selected.id}`
                                ? locale === 'zh'
                                  ? '已复制'
                                  : 'Copied'
                                : locale === 'zh'
                                  ? '复制提示词'
                                  : 'Copy Prompt'}
                            </span>
                          </button>
                        )}
                        {(selected.report.comfyWorkflowJson || selected.report.comfyPromptJson) && (
                          <button
                            type="button"
                            onClick={() => exportComfyJson(selected)}
                            className="inline-flex items-center gap-1 rounded-lg border border-blue-500/25 bg-blue-500/10 px-2.5 py-1 text-[11px] font-semibold text-blue-700 hover:bg-blue-500/15 dark:text-blue-300"
                          >
                            <FileJson className="h-3 w-3" />
                            <span>{locale === 'zh' ? '导出工作流 JSON' : 'Export Workflow JSON'}</span>
                          </button>
                        )}
                      </div>
                    </div>

                    {selected.report.positivePrompt && (
                      <div>
                        <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                          {locale === 'zh' ? '正向提示词 (Prompt)' : 'Positive Prompt'}
                        </p>
                        <p className="mt-1 max-h-28 overflow-y-auto break-words rounded-lg border border-slate-900/[0.06] bg-white p-2.5 font-mono text-[11px] leading-relaxed text-slate-800 dark:border-white/[0.06] dark:bg-[#13151A] dark:text-slate-200">
                          {selected.report.positivePrompt}
                        </p>
                      </div>
                    )}

                    {selected.report.negativePrompt && (
                      <div>
                        <p className="text-[10px] font-semibold uppercase tracking-wider text-slate-500">
                          {locale === 'zh' ? '负向提示词 (Negative Prompt)' : 'Negative Prompt'}
                        </p>
                        <p className="mt-1 max-h-20 overflow-y-auto break-words rounded-lg border border-slate-900/[0.06] bg-white p-2.5 font-mono text-[11px] leading-relaxed text-slate-600 dark:border-white/[0.06] dark:bg-[#13151A] dark:text-slate-400">
                          {selected.report.negativePrompt}
                        </p>
                      </div>
                    )}

                    {selected.report.generationParams.length > 0 && (
                      <div className="flex flex-wrap gap-1.5">
                        {selected.report.generationParams.map(([k, v]) => (
                          <span
                            key={`${k}-${v}`}
                            className="inline-flex max-w-full items-center gap-1 rounded-md border border-slate-900/[0.08] bg-white px-2 py-0.5 font-mono text-[10px] dark:border-white/[0.08] dark:bg-[#13151A]"
                          >
                            <span className="font-semibold text-slate-500 dark:text-slate-400">{k}:</span>
                            <span className="truncate text-slate-900 dark:text-slate-200">{v}</span>
                          </span>
                        ))}
                      </div>
                    )}
                  </div>
                )}

                {/* Raw Binary Metadata Chunks Table */}
                {selected.report.rawChunks.length > 0 && (
                  <div className="max-h-60 overflow-y-auto rounded-xl border border-slate-900/[0.07] dark:border-white/[0.07]">
                    <table className="w-full table-fixed text-left text-xs">
                      <thead className="sticky top-0 bg-well-light text-[11px] text-slate-500 dark:bg-[#171A21] dark:text-slate-400">
                        <tr>
                          <th className="w-28 px-3 py-2 font-semibold sm:w-36">
                            {locale === 'zh' ? '数据块' : 'Chunk'}
                          </th>
                          <th className="w-20 px-2 py-2 font-semibold sm:w-24">
                            {locale === 'zh' ? '类型' : 'Type'}
                          </th>
                          <th className="px-3 py-2 font-semibold">
                            {locale === 'zh' ? '隐藏内容预览' : 'Preview'}
                          </th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-900/[0.06] font-mono text-[11px] dark:divide-white/[0.06]">
                        {selected.report.rawChunks.map((chunk) => (
                          <tr key={chunk.id}>
                            <td className="break-words px-3 py-1.5 font-medium text-slate-700 dark:text-slate-300">
                              <div>{chunk.container} {chunk.chunkType}</div>
                              <div className="text-[10px] text-slate-400">
                                {chunk.key}
                                {chunk.sizeBytes > 0 ? ` · ${formatBytes(chunk.sizeBytes)}` : ''}
                              </div>
                            </td>
                            <td className="px-2 py-1.5">
                              <span
                                className={`inline-block rounded-md px-1.5 py-0.5 font-sans text-[10px] font-semibold ${getCategoryBadgeClass(chunk.category)}`}
                              >
                                {getCategoryLabel(chunk.category, locale)}
                              </span>
                            </td>
                            <td className="break-all px-3 py-1.5 text-slate-500 dark:text-slate-400">
                              {chunk.preview}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}

                {/* Technical Boundary & Color Profile Note */}
                <div className="flex items-start gap-2 rounded-xl border border-slate-900/[0.06] bg-well-light/50 p-3 text-[11px] leading-relaxed text-slate-500 dark:border-white/[0.06] dark:bg-well-dark/60 dark:text-slate-400">
                  <Info className="mt-0.5 h-3.5 w-3.5 shrink-0 text-slate-400" />
                  <span>
                    {locale === 'zh'
                      ? '以上内容来自原图。所有处理均在本机完成，切换模式会清空当前批次的导出结果，原图保持不变。'
                      : 'Details are from the original. All processing is local. Changing modes resets batch results and keeps originals.'}
                  </span>
                </div>
              </div>
            ) : null}
          </div>
        )}
      </div>

      {/* Right Batch Queue Panel */}
      <div className="space-y-4 lg:col-span-4">
        <div className="zd-panel space-y-4 p-4 sm:p-5">
          <div className="flex items-center justify-between">
            <div>
              <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                {locale === 'zh' ? `AI 图片队列 (${items.length})` : `Image Queue (${items.length})`}
              </h2>
              {aiDetectedCount > 0 && (
                <p className="mt-0.5 text-[11px] text-violet-600 dark:text-violet-400">
                  {locale === 'zh'
                    ? `${aiDetectedCount} 张含 AI 元数据`
                    : `${aiDetectedCount} with AI metadata`}
                </p>
              )}
            </div>
            <div className="flex items-center gap-1.5">
              <input
                ref={addInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/avif"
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
                className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-well-light px-2 py-1 text-[11px] font-medium text-slate-700 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
              >
                <Plus className="h-3 w-3" />
                <span>{locale === 'zh' ? '添加' : 'Add'}</span>
              </button>
              <button
                type="button"
                onClick={clearAll}
                aria-label={locale === 'zh' ? '清空队列' : 'Clear queue'}
                className="rounded-lg p-1 text-slate-400 hover:text-rose-500"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <div className="max-h-72 space-y-2 overflow-y-auto pr-1">
            {items.map((item) => (
              <div
                key={item.id}
                onClick={() => setSelectedId(item.id)}
                className={`flex cursor-pointer items-center gap-2.5 rounded-xl border p-2 transition-colors ${
                  selected?.id === item.id
                    ? 'border-violet-500/60 bg-violet-500/[0.06]'
                    : 'border-slate-900/[0.06] bg-well-light/50 dark:border-white/[0.06] dark:bg-well-dark'
                }`}
              >
                <img src={item.url} alt="" className="h-9 w-9 shrink-0 rounded-lg object-cover" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-semibold text-slate-900 dark:text-white">
                    {item.file.name}
                  </p>
                  <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px]">
                    {item.error || (!item.scanning && !item.report) ? (
                      <span className="text-rose-600 dark:text-rose-400">{zh ? '处理失败' : 'Failed'}</span>
                    ) : item.postReport?.pixels?.signatures.length ? (
                      <span className="text-amber-600 dark:text-amber-400">{zh ? '仍有隐写标记' : 'Stealth remains'}</span>
                    ) : item.scrubbed ? (
                      <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                        ✓ {zh ? '已处理' : 'Processed'}
                      </span>
                    ) : item.scanning ? (
                      <span className="text-slate-400">{locale === 'zh' ? '扫描中...' : 'Scanning...'}</span>
                    ) : item.report?.hasAiMetadata ? (
                      <span className="font-semibold text-violet-600 dark:text-violet-400">
                        {item.report.detectedGenerators[0] || 'AI'} · {item.report.rawChunks.length}{' '}
                        {locale === 'zh' ? '块' : 'blk'}
                      </span>
                    ) : item.report?.isClean ? (
                      <span className="text-emerald-600 dark:text-emerald-400">
                        {locale === 'zh' ? '未检出' : 'No matches'}
                      </span>
                    ) : (
                      <span className="text-slate-500">
                        {item.report ? `${item.report.rawChunks.length} ${locale === 'zh' ? '块元数据' : 'blocks'}` : '...'}
                      </span>
                    )}
                  </div>
                </div>
                <button
                  type="button"
                  onClick={(e) => {
                    e.stopPropagation();
                    removeItem(item.id);
                  }}
                  aria-label={locale === 'zh' ? '移除' : 'Remove'}
                  className="rounded p-1 text-slate-400 hover:text-rose-500"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            ))}
          </div>

          <div className="space-y-2 border-t border-slate-900/[0.07] pt-4 dark:border-white/[0.07]">
            <button
              type="button"
              disabled={busy || items.some(i => i.scanning)}
              onClick={() => void scrubAll()}
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-violet-600 px-4 py-2.5 text-xs font-semibold text-white hover:bg-violet-700 disabled:opacity-50"
            >
              {batchScrubbing ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Sparkles className="h-4 w-4" />
              )}
              <span>
                {locale === 'zh'
                  ? `批量清理 (${items.length})`
                  : `Clean All (${items.length})`}
              </span>
            </button>

            {scrubbedCount > 0 && (
              <>
                <button
                  type="button"
                  disabled={busy || zipping}
                  onClick={() => void downloadAllZip()}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  {zipping ? <Loader2 className="h-4 w-4 animate-spin" /> : <Archive className="h-4 w-4" />}
                  <span>
                    {scrubbedCount > 1
                      ? `${t.common.downloadAllZip} (${scrubbedCount})`
                      : locale === 'zh'
                        ? '下载清理后图片'
                        : t.common.download}
                  </span>
                </button>
                <MobileSaveToVaultButton
                  sourceToolId="ai-metadata-cleaner"
                  labelZh={scrubbedCount > 1 ? `全部保存本地 (${scrubbedCount})` : '保存本地'}
                  labelEn={scrubbedCount > 1 ? `Save All (${scrubbedCount})` : 'Save Local'}
                  className="w-full"
                  getFiles={async () =>
                    items
                      .filter((i) => i.scrubbed)
                      .map((i) => ({
                        blob: i.scrubbed!.blob,
                        filename: `${getBaseName(i.file.name)}-clean.${getCleanExt(i)}`,
                      }))
                  }
                />
              </>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
