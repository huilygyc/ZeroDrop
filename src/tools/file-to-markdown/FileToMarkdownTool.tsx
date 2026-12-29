import React, { useCallback, useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import {
  AlertTriangle,
  Archive,
  Check,
  CheckCircle2,
  Code2,
  Copy,
  Download,
  Eye,
  FileCode2,
  FileText,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  Sparkles,
  Square,
  Trash2,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import { extractFileToMarkdown } from '../../lib/markdownExtractor';
import { downloadBlob, formatBytes, getBaseName, getFileExtension } from '../../lib/format';
import { FileDropArea } from '../../components/FileDropArea';
import { ProgressBar } from '../../components/ProgressBar';
import { MobileSaveToVaultButton } from '../../components/MobileSaveToVaultButton';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';

interface ExtractQueueItem {
  id: string;
  file: File;
  srcExt: string;
  status: 'idle' | 'extracting' | 'done' | 'error';
  progress: number;
  progressLabel: string;
  markdown: string;
  title: string;
  charCount: number;
  wordCount: number;
  usedOcr: boolean;
  warnings: string[];
  error?: string;
}

const ACCEPTED_FILES =
  '.pdf,.docx,.xlsx,.pptx,.epub,.mobi,.azw,.azw3,.prc,.txt,.html,.htm,.csv,.tsv,.json,.xml,.rtf,.md,.markdown,.yaml,.yml,.sql,.log,.js,.ts,.tsx,.py,.java,.go,.rs,.css,.png,.jpg,.jpeg,.webp,.bmp,.avif,application/pdf,text/plain,text/html,text/csv,application/json,image/*';

function makeUniqueMdNames(items: ExtractQueueItem[]): string[] {
  const used = new Map<string, number>();
  return items.map((it) => {
    const base = getBaseName(it.file.name) || 'document';
    const key = base.toLowerCase();
    const c = used.get(key) ?? 0;
    used.set(key, c + 1);
    return c === 0 ? `${base}.md` : `${base}_${c + 1}.md`;
  });
}

/**
 * Lightweight, zero-XSS React Markdown preview renderer (headings, tables, lists, code blocks, quotes, inline styles).
 */
function SafeMarkdownPreview({ markdown }: { markdown: string }) {
  const lines = markdown.replace(/\r\n/g, '\n').split('\n');
  const nodes: React.ReactNode[] = [];

  const renderInline = (text: string): React.ReactNode => {
    // Simple safe tokenizer for **bold**, `code`, and [link](url)
    const parts = text.split(/(\*\*[^*]+\*\*|`[^`]+`|\[[^\]]+\]\(https?:\/\/[^)]+\))/g);
    return parts.map((part, idx) => {
      if (part.startsWith('**') && part.endsWith('**') && part.length > 4) {
        return (
          <strong key={idx} className="font-semibold text-slate-900 dark:text-white">
            {part.slice(2, -2)}
          </strong>
        );
      }
      if (part.startsWith('`') && part.endsWith('`') && part.length > 2) {
        return (
          <code
            key={idx}
            className="rounded bg-slate-200/70 px-1 py-0.5 font-mono text-[12px] text-slate-800 dark:bg-white/10 dark:text-sky-300"
          >
            {part.slice(1, -1)}
          </code>
        );
      }
      const linkMatch = part.match(/^\[([^\]]+)\]\((https?:\/\/[^)]+)\)$/);
      if (linkMatch) {
        return (
          <a
            key={idx}
            href={linkMatch[2]}
            target="_blank"
            rel="noopener noreferrer"
            className="text-blue-600 underline decoration-blue-500/40 hover:decoration-blue-600 dark:text-blue-400"
          >
            {linkMatch[1]}
          </a>
        );
      }
      return <React.Fragment key={idx}>{part}</React.Fragment>;
    });
  };

  let i = 0;
  let keyIdx = 0;

  while (i < lines.length) {
    const line = lines[i];
    const trimmed = line.trim();

    if (!trimmed || trimmed.startsWith('<!--')) {
      i++;
      continue;
    }

    // Fenced code block
    if (trimmed.startsWith('```')) {
      const codeLines: string[] = [];
      i++;
      while (i < lines.length && !lines[i].trim().startsWith('```')) {
        codeLines.push(lines[i]);
        i++;
      }
      i++; // skip closing fence
      nodes.push(
        <pre
          key={keyIdx++}
          className="my-3 overflow-x-auto rounded-xl border border-slate-900/10 bg-slate-900 p-3.5 font-mono text-xs leading-relaxed text-slate-100 dark:border-white/10 dark:bg-[#0D1017]"
        >
          <code>{codeLines.join('\n')}</code>
        </pre>
      );
      continue;
    }

    // Horizontal rule or YAML frontmatter block
    if (trimmed === '---' && i === 0) {
      const fmLines: string[] = [];
      i++;
      while (i < lines.length && lines[i].trim() !== '---') {
        fmLines.push(lines[i]);
        i++;
      }
      i++;
      nodes.push(
        <div
          key={keyIdx++}
          className="mb-4 rounded-xl border border-indigo-500/20 bg-indigo-500/[0.06] px-3.5 py-2.5 font-mono text-[11px] text-indigo-800 dark:text-indigo-200"
        >
          {fmLines.map((fl, fi) => (
            <div key={fi} className="truncate">
              {fl}
            </div>
          ))}
        </div>
      );
      continue;
    }

    if (/^-{3,}$/.test(trimmed)) {
      nodes.push(<hr key={keyIdx++} className="my-5 border-slate-200 dark:border-white/10" />);
      i++;
      continue;
    }

    // Headings
    const hMatch = trimmed.match(/^(#{1,6})\s+(.+)$/);
    if (hMatch) {
      const lvl = hMatch[1].length;
      const cls =
        lvl === 1
          ? 'mt-2 mb-3 text-xl font-bold text-slate-900 dark:text-white'
          : lvl === 2
            ? 'mt-5 mb-2.5 border-b border-slate-200/80 pb-1 text-base font-bold text-slate-900 dark:border-white/10 dark:text-white'
            : 'mt-4 mb-2 text-sm font-bold text-slate-800 dark:text-slate-100';
      nodes.push(
        <div key={keyIdx++} className={cls}>
          {renderInline(hMatch[2])}
        </div>
      );
      i++;
      continue;
    }

    // GFM Table
    if (trimmed.startsWith('|') && i + 1 < lines.length && /^\|[\s:-]+\|/.test(lines[i + 1].trim())) {
      const splitCells = (row: string) =>
        row
          .trim()
          .replace(/^\|/, '')
          .replace(/\|$/, '')
          .split(/(?<!\\)\|/)
          .map((c) => c.replace(/\\\|/g, '|').trim());

      const headerCells = splitCells(trimmed);
      i += 2; // skip header & divider
      const bodyRows: string[][] = [];
      while (i < lines.length && lines[i].trim().startsWith('|')) {
        bodyRows.push(splitCells(lines[i]));
        i++;
      }

      nodes.push(
        <div
          key={keyIdx++}
          className="my-3 overflow-x-auto rounded-xl border border-slate-900/10 dark:border-white/10"
        >
          <table className="w-full border-collapse text-left text-xs">
            <thead>
              <tr className="bg-slate-100/90 dark:bg-white/[0.06]">
                {headerCells.map((hc, ci) => (
                  <th
                    key={ci}
                    className="border-b border-slate-900/10 px-3 py-2 font-semibold text-slate-800 dark:border-white/10 dark:text-slate-100"
                  >
                    {renderInline(hc)}
                  </th>
                ))}
              </tr>
            </thead>
            <tbody>
              {bodyRows.map((row, ri) => (
                <tr
                  key={ri}
                  className="border-b border-slate-900/[0.06] last:border-0 dark:border-white/[0.06]"
                >
                  {headerCells.map((_, ci) => (
                    <td
                      key={ci}
                      className="px-3 py-2 text-slate-700 dark:text-slate-300"
                    >
                      {renderInline(row[ci] ?? '')}
                    </td>
                  ))}
                </tr>
              ))}
            </tbody>
          </table>
        </div>
      );
      continue;
    }

    // Blockquote
    if (trimmed.startsWith('>')) {
      const quoteLines: string[] = [];
      while (i < lines.length && lines[i].trim().startsWith('>')) {
        quoteLines.push(lines[i].trim().replace(/^>\s?/, ''));
        i++;
      }
      nodes.push(
        <blockquote
          key={keyIdx++}
          className="my-2.5 border-l-3 border-blue-500/60 bg-blue-500/[0.04] py-1.5 pl-3.5 pr-2 text-xs text-slate-600 dark:text-slate-300"
        >
          {quoteLines.map((ql, qi) => (
            <p key={qi}>{renderInline(ql)}</p>
          ))}
        </blockquote>
      );
      continue;
    }

    // Bullet / Numbered list
    if (/^[-*+]\s+/.test(trimmed) || /^\d+\.\s+/.test(trimmed)) {
      const listItems: string[] = [];
      while (
        i < lines.length &&
        (/^[-*+]\s+/.test(lines[i].trim()) || /^\d+\.\s+/.test(lines[i].trim()))
      ) {
        listItems.push(lines[i].trim().replace(/^(?:[-*+]|\d+\.)\s+/, ''));
        i++;
      }
      nodes.push(
        <ul key={keyIdx++} className="my-2.5 list-disc space-y-1 pl-5 text-sm text-slate-700 dark:text-slate-200">
          {listItems.map((li, liIdx) => (
            <li key={liIdx}>{renderInline(li)}</li>
          ))}
        </ul>
      );
      continue;
    }

    // Normal paragraph
    nodes.push(
      <p key={keyIdx++} className="my-2 text-sm leading-relaxed text-slate-700 dark:text-slate-200">
        {renderInline(trimmed)}
      </p>
    );
    i++;
  }

  return <div className="break-words">{nodes}</div>;
}

export default function FileToMarkdownTool({
  initialFiles,
  onConsumeInitialFiles,
}: ToolComponentProps) {
  const { locale, t } = useLanguage();
  const [items, setItems] = useState<ExtractQueueItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [viewMode, setViewMode] = useState<'source' | 'preview'>('source');

  // Extraction Options
  const [includeFrontmatter, setIncludeFrontmatter] = useState<boolean>(false);
  const [includePageBreaks, setIncludePageBreaks] = useState<boolean>(true);
  const [enableOcr, setEnableOcr] = useState<boolean>(true);
  const [pdfRangeEnabled, setPdfRangeEnabled] = useState<boolean>(false);
  const [pdfRangeStart, setPdfRangeStart] = useState<string>('1');
  const [pdfRangeEnd, setPdfRangeEnd] = useState<string>('');

  const [processing, setProcessing] = useState<boolean>(false);
  const [stopping, setStopping] = useState<boolean>(false);
  const [zipping, setZipping] = useState<boolean>(false);
  const [copied, setCopied] = useState<boolean>(false);

  const fileInputRef = useRef<HTMLInputElement>(null);
  const optionsRef = useRef({
    includeFrontmatter,
    includePageBreaks,
    enableOcr,
    pdfRangeEnabled,
    pdfRangeStart,
    pdfRangeEnd,
  });
  optionsRef.current = {
    includeFrontmatter,
    includePageBreaks,
    enableOcr,
    pdfRangeEnabled,
    pdfRangeStart,
    pdfRangeEnd,
  };
  const extractQueueRef = useRef<ExtractQueueItem[]>([]);
  const extractRunningRef = useRef(false);
  const activeRunControllerRef = useRef<AbortController | null>(null);
  const sessionEpochRef = useRef(0);
  const unmountedRef = useRef(false);
  const localeRef = useRef(locale);
  localeRef.current = locale;

  useUnmountCleanup(() => {
    unmountedRef.current = true;
    sessionEpochRef.current += 1;
    extractQueueRef.current = [];
    activeRunControllerRef.current?.abort();
    activeRunControllerRef.current = null;
  });

  const drainExtractQueue = useCallback(async () => {
    if (extractRunningRef.current) return;
    extractRunningRef.current = true;
    setStopping(false);
    setProcessing(true);

    try {
      while (extractQueueRef.current.length > 0 && !unmountedRef.current) {
        const item = extractQueueRef.current.shift()!;
        const runController = new AbortController();
        activeRunControllerRef.current = runController;
        const runEpoch = sessionEpochRef.current;

        setItems((prev) =>
          prev.map((it) =>
            it.id === item.id
              ? {
                  ...it,
                  status: 'extracting',
                  progress: 8,
                  progressLabel: 'reading',
                  markdown: '',
                  warnings: [],
                  error: undefined,
                }
              : it
          )
        );

        try {
          const opts = optionsRef.current;
          const startNum = parseInt(opts.pdfRangeStart, 10);
          const endNum = parseInt(opts.pdfRangeEnd, 10);
          const pdfPageRange =
            opts.pdfRangeEnabled && (Number.isFinite(startNum) || Number.isFinite(endNum))
              ? {
                  start: Number.isFinite(startNum) ? Math.max(1, startNum) : 1,
                  end: Number.isFinite(endNum) ? Math.max(1, endNum) : 999999,
                }
              : undefined;

          const res = await extractFileToMarkdown(item.file, {
            includeFrontmatter: opts.includeFrontmatter,
            includePageBreaks: opts.includePageBreaks,
            enableOcr: opts.enableOcr,
            locale: localeRef.current,
            pdfPageRange,
            signal: runController.signal,
            onProgress: (pct, label) => {
              if (
                unmountedRef.current ||
                runEpoch !== sessionEpochRef.current ||
                runController.signal.aborted
              ) {
                return;
              }
              setItems((prev) =>
                prev.map((it) =>
                  it.id === item.id ? { ...it, progress: pct, progressLabel: label } : it
                )
              );
            },
            onPartialMarkdown: (partialMd, donePages, totalP) => {
              if (
                unmountedRef.current ||
                runEpoch !== sessionEpochRef.current ||
                runController.signal.aborted
              ) {
                return;
              }
              setItems((prev) =>
                prev.map((it) =>
                  it.id === item.id
                    ? {
                        ...it,
                        markdown: partialMd,
                        charCount: partialMd.length,
                        progressLabel: `${donePages}/${totalP}`,
                      }
                    : it
                )
              );
            },
          });

          if (unmountedRef.current) break;
          if (runEpoch === sessionEpochRef.current) {
            setItems((prev) =>
              prev.map((it) =>
                it.id === item.id
                  ? {
                      ...it,
                      status: 'done',
                      progress: 100,
                      progressLabel: 'done',
                      markdown: res.markdown,
                      title: res.title,
                      charCount: res.charCount,
                      wordCount: res.wordCount,
                      usedOcr: res.usedOcr,
                      warnings: res.warnings,
                      error: undefined,
                    }
                  : it
              )
            );
          }
        } catch (err) {
          if (unmountedRef.current) break;
          if (runEpoch === sessionEpochRef.current) {
            const isAbort = err instanceof DOMException && err.name === 'AbortError';
            if (isAbort) {
              const stopNote =
                localeRef.current === 'en'
                  ? 'Extraction stopped manually.'
                  : '已手动停止提取。';
              setItems((prev) =>
                prev.map((it) =>
                  it.id === item.id
                    ? {
                        ...it,
                        status: it.markdown ? 'done' : 'idle',
                        progress: it.markdown ? 100 : 0,
                        progressLabel: it.markdown ? 'stopped' : '',
                        warnings: it.markdown ? [...it.warnings, stopNote] : it.warnings,
                        error: undefined,
                      }
                    : it
                )
              );
            } else {
              setItems((prev) =>
                prev.map((it) =>
                  it.id === item.id
                    ? {
                        ...it,
                        status: 'error',
                        progress: 0,
                        error: err instanceof Error ? err.message : String(err),
                      }
                    : it
                )
              );
            }
          }
        } finally {
          if (activeRunControllerRef.current === runController) {
            activeRunControllerRef.current = null;
          }
        }

        // If user dropped new files after clicking Stop, continue cleanly without wiping them
        if (!unmountedRef.current && extractQueueRef.current.length > 0) {
          setStopping(false);
        }
      }
    } finally {
      activeRunControllerRef.current = null;
      extractRunningRef.current = false;
      if (!unmountedRef.current) {
        setStopping(false);
        setProcessing(false);
        if (extractQueueRef.current.length > 0) {
          void drainExtractQueue();
        }
      }
    }
  }, []);

  const extractList = useCallback(
    (targets: ExtractQueueItem[]) => {
      if (targets.length === 0) return;
      extractQueueRef.current.push(...targets);
      setStopping(false);
      void drainExtractQueue();
    },
    [drainExtractQueue]
  );

  const addFiles = useCallback(
    (incoming: File[]) => {
      if (incoming.length === 0) return;
      const created: ExtractQueueItem[] = incoming.map((file) => ({
        id: `md-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
        file,
        srcExt: (getFileExtension(file.name) || 'TXT').toUpperCase(),
        status: 'idle',
        progress: 0,
        progressLabel: '',
        markdown: '',
        title: getBaseName(file.name),
        charCount: 0,
        wordCount: 0,
        usedOcr: false,
        warnings: [],
      }));

      setItems((prev) => [...prev, ...created]);
      setSelectedId((cur) => cur || created[0].id);
      void extractList(created);
    },
    [extractList]
  );

  useInitialFiles(initialFiles, onConsumeInitialFiles, addFiles);

  const selectedItem = useMemo(
    () => items.find((it) => it.id === selectedId) || items[0] || null,
    [items, selectedId]
  );

  const doneItems = useMemo(
    () => items.filter((it) => it.status === 'done' && it.markdown.trim().length > 0),
    [items]
  );

  const handleReExtractAll = () => {
    if (items.length === 0 || processing) return;
    void extractList([...items]);
  };

  const handleRetryItem = (item: ExtractQueueItem) => {
    if (processing) return;
    void extractList([item]);
  };

  const pendingOrFailedItems = useMemo(
    () => items.filter((it) => it.status === 'idle' || it.status === 'error'),
    [items]
  );

  const handleResumePending = () => {
    if (processing || pendingOrFailedItems.length === 0) return;
    void extractList(pendingOrFailedItems);
  };

  const handleUpdateMarkdown = (id: string, nextMd: string) => {
    setItems((prev) =>
      prev.map((it) => (it.id === id ? { ...it, markdown: nextMd, charCount: nextMd.length } : it))
    );
  };

  const handleRemoveItem = (id: string) => {
    setItems((prev) => {
      const next = prev.filter((it) => it.id !== id);
      if (selectedId === id) {
        setSelectedId(next[0]?.id ?? null);
      }
      return next;
    });
  };

  const handleStopExtraction = () => {
    if (!processing) return;
    extractQueueRef.current = [];
    activeRunControllerRef.current?.abort();
    setStopping(true);
  };

  const handleClear = () => {
    sessionEpochRef.current += 1;
    extractQueueRef.current = [];
    activeRunControllerRef.current?.abort();
    setItems([]);
    setSelectedId(null);
  };

  const handleCopyActive = async () => {
    if (!selectedItem?.markdown) return;
    let ok = false;
    if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
      try {
        await navigator.clipboard.writeText(selectedItem.markdown);
        ok = true;
      } catch {
        // Fallback below
      }
    }
    if (!ok) {
      try {
        const ta = document.createElement('textarea');
        ta.value = selectedItem.markdown;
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
      setCopied(true);
      setTimeout(() => setCopied(false), 1600);
    }
  };

  const handleDownloadSingle = (item: ExtractQueueItem) => {
    if (!item.markdown) return;
    downloadBlob(
      new Blob([item.markdown], { type: 'text/markdown;charset=utf-8' }),
      `${getBaseName(item.file.name) || 'extracted'}.md`
    );
  };

  const handleDownloadMerged = () => {
    if (doneItems.length === 0) return;
    const merged = doneItems.map((it) => it.markdown.trim()).join('\n\n---\n\n') + '\n';
    downloadBlob(
      new Blob([merged], { type: 'text/markdown;charset=utf-8' }),
      `zerodrop-merged-${doneItems.length}-files.md`
    );
  };

  const handleDownloadZip = async () => {
    if (doneItems.length === 0 || zipping) return;
    if (doneItems.length === 1) {
      handleDownloadSingle(doneItems[0]);
      return;
    }
    setZipping(true);
    try {
      const zip = new JSZip();
      const names = makeUniqueMdNames(doneItems);
      doneItems.forEach((it, idx) => {
        zip.file(names[idx], it.markdown);
      });
      const blob = await zip.generateAsync({ type: 'blob' });
      downloadBlob(blob, `zerodrop-markdown-${doneItems.length}.zip`);
    } finally {
      setZipping(false);
    }
  };

  if (items.length === 0) {
    return (
      <div className="mx-auto max-w-3xl space-y-4">
        <FileDropArea
          accept={ACCEPTED_FILES}
          multiple
          onFiles={addFiles}
          title={
            locale === 'zh'
              ? '拖入任意文档、表格、电子书或截图，一键提取为标准 Markdown (.md)'
              : 'Drop PDF, Word, Excel, PowerPoint, E-Books, HTML, CSV, or Images → Markdown (.md)'
          }
          subtitle={
            locale === 'zh'
              ? '支持 PDF（含扫描件本地 OCR）/ DOCX / XLSX / PPTX / EPUB / MOBI / AZW3 / HTML / CSV / JSON / TXT / 图片，100% 离线提取，适配 Obsidian / Notion / AI 知识库'
              : 'Supports PDF (with local OCR fallback), DOCX, XLSX, PPTX, EPUB, MOBI, HTML, CSV, JSON, TXT & Images — 100% local for Obsidian, Notion & AI RAG'
          }
        />

        <div className="flex flex-wrap justify-center gap-1.5 text-[11px] font-medium text-slate-500 dark:text-slate-400">
          {[
            'PDF',
            'DOCX',
            'XLSX',
            'PPTX',
            'EPUB',
            'MOBI',
            'HTML',
            'CSV',
            'JSON',
            'TXT',
            locale === 'zh' ? 'OCR 图片' : 'OCR Image',
          ].map(
            (badge) => (
              <span
                key={badge}
                className="rounded-lg border border-slate-900/[0.08] bg-white px-2.5 py-1 font-mono dark:border-white/[0.08] dark:bg-[#171A22]"
              >
                {badge}
              </span>
            )
          )}
        </div>
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-5 lg:grid-cols-[340px_1fr]">
      <input
        ref={fileInputRef}
        type="file"
        multiple
        accept={ACCEPTED_FILES}
        className="hidden"
        onChange={(e) => {
          const picked = Array.from(e.target.files ?? []);
          if (picked.length > 0) addFiles(picked);
          e.target.value = '';
        }}
      />

      {/* Left Column: Options + File Queue + Batch Export */}
      <div className="min-w-0 space-y-4">
        {/* Extraction Settings */}
        <div className="space-y-3 rounded-2xl border border-slate-900/[0.08] bg-white p-4 dark:border-white/[0.08] dark:bg-[#171A22]">
          <div className="flex items-center justify-between">
            <span className="text-xs font-semibold text-slate-900 dark:text-white">
              {locale === 'zh' ? 'Markdown 提取设置' : 'Extraction Options'}
            </span>
            <div className="flex items-center gap-1.5">
              {processing && (
                <button
                  type="button"
                  disabled={stopping}
                  onClick={handleStopExtraction}
                  className="inline-flex items-center gap-1 rounded-lg border border-rose-500/40 bg-rose-500/10 px-2 py-1 text-[11px] font-semibold text-rose-700 hover:bg-rose-500/20 disabled:opacity-50 dark:text-rose-300"
                >
                  <Square className="h-3 w-3 fill-current" />
                  <span>{locale === 'zh' ? (stopping ? '停止中' : '停止') : stopping ? 'Stopping' : 'Stop'}</span>
                </button>
              )}
              <button
                type="button"
                disabled={processing}
                onClick={handleReExtractAll}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-45 dark:border-white/10 dark:bg-white/[0.05] dark:text-slate-200"
              >
                <RefreshCw className={`h-3 w-3 ${processing ? 'animate-spin' : ''}`} />
                <span>{locale === 'zh' ? '重新提取' : 'Re-extract'}</span>
              </button>
            </div>
          </div>

          <div className="space-y-2 text-xs text-slate-700 dark:text-slate-300">
            <label className="flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={includeFrontmatter}
                onChange={(e) => setIncludeFrontmatter(e.target.checked)}
                className="h-3.5 w-3.5 rounded accent-emerald-600"
              />
              <span>
                {locale === 'zh'
                  ? '添加 YAML Frontmatter 元数据（适配 Obsidian）'
                  : 'Include YAML Frontmatter (Obsidian / RAG)'}
              </span>
            </label>
            <label className="flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={includePageBreaks}
                onChange={(e) => setIncludePageBreaks(e.target.checked)}
                className="h-3.5 w-3.5 rounded accent-emerald-600"
              />
              <span>
                {locale === 'zh' ? '保留 PDF 分页分隔线 (---)' : 'Keep PDF page separators (---)'}
              </span>
            </label>
            <label className="flex cursor-pointer items-center gap-2">
              <input
                type="checkbox"
                checked={enableOcr}
                onChange={(e) => setEnableOcr(e.target.checked)}
                className="h-3.5 w-3.5 rounded accent-emerald-600"
              />
              <span>
                {locale === 'zh'
                  ? '启用本地 OCR 识别图片与扫描 PDF（不限页数）'
                  : 'Local PaddleOCR for images & scanned PDFs (all pages)'}
              </span>
            </label>
            {items.some((it) => it.srcExt === 'PDF') && (
              <div className="space-y-1.5 rounded-xl border border-slate-900/[0.06] bg-well-light/60 p-2.5 dark:border-white/[0.06] dark:bg-well-dark/70">
                <label className="flex cursor-pointer items-center gap-2">
                  <input
                    type="checkbox"
                    checked={pdfRangeEnabled}
                    disabled={processing}
                    onChange={(e) => setPdfRangeEnabled(e.target.checked)}
                    className="h-3.5 w-3.5 rounded accent-emerald-600"
                  />
                  <span className="font-medium">
                    {locale === 'zh' ? '自定义 PDF 页码范围（默认全部页）' : 'Custom PDF page range'}
                  </span>
                </label>
                {pdfRangeEnabled && (
                  <div className="flex items-center gap-1.5 pl-5 text-[11px]">
                    <span className="text-slate-500">{locale === 'zh' ? '第' : 'From'}</span>
                    <input
                      type="number"
                      min={1}
                      disabled={processing}
                      value={pdfRangeStart}
                      onChange={(e) => setPdfRangeStart(e.target.value)}
                      className="w-14 rounded-md border border-slate-900/12 bg-white px-1.5 py-0.5 text-center font-mono text-xs text-slate-900 dark:border-white/15 dark:bg-[#13151A] dark:text-white"
                    />
                    <span className="text-slate-500">{locale === 'zh' ? '页 至' : 'to'}</span>
                    <input
                      type="number"
                      min={1}
                      disabled={processing}
                      placeholder={locale === 'zh' ? '末页' : 'End'}
                      value={pdfRangeEnd}
                      onChange={(e) => setPdfRangeEnd(e.target.value)}
                      className="w-14 rounded-md border border-slate-900/12 bg-white px-1.5 py-0.5 text-center font-mono text-xs text-slate-900 dark:border-white/15 dark:bg-[#13151A] dark:text-white"
                    />
                    <span className="text-slate-500">{locale === 'zh' ? '页' : ''}</span>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>

        {/* File Queue */}
        <div className="space-y-3 rounded-2xl border border-slate-900/[0.08] bg-white p-4 dark:border-white/[0.08] dark:bg-[#171A22]">
          <div className="flex items-center justify-between gap-2">
            <div className="flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100">
              <FileCode2 className="h-4 w-4 text-emerald-500" />
              <span>
                {locale === 'zh'
                  ? `文件列表 (${doneItems.length}/${items.length})`
                  : `Files (${doneItems.length}/${items.length})`}
              </span>
            </div>
            <div className="flex items-center gap-1.5">
              {!processing && pendingOrFailedItems.length > 0 && (
                <button
                  type="button"
                  onClick={handleResumePending}
                  className="inline-flex items-center gap-1 rounded-lg border border-amber-500/35 bg-amber-500/10 px-2 py-1 text-[11px] font-semibold text-amber-800 hover:bg-amber-500/20 dark:text-amber-300"
                >
                  <RefreshCw className="h-3 w-3" />
                  <span>
                    {locale === 'zh'
                      ? `续跑/重试 (${pendingOrFailedItems.length})`
                      : `Retry (${pendingOrFailedItems.length})`}
                  </span>
                </button>
              )}
              <button
                type="button"
                disabled={processing}
                onClick={() => fileInputRef.current?.click()}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-slate-50 px-2.5 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 disabled:opacity-45 dark:border-white/10 dark:bg-white/[0.05] dark:text-slate-200"
              >
                <Plus className="h-3 w-3" />
                <span>{t.common.addMore}</span>
              </button>
              <button
                type="button"
                disabled={processing}
                onClick={handleClear}
                className="rounded-lg border border-rose-500/20 bg-rose-500/[0.06] p-1 text-rose-600 hover:bg-rose-500/12 disabled:opacity-45 dark:text-rose-400"
                title={t.common.clear}
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <div className="max-h-[380px] space-y-2 overflow-y-auto pr-0.5">
            {items.map((item) => {
              const active = selectedItem?.id === item.id;
              return (
                <div
                  key={item.id}
                  onClick={() => setSelectedId(item.id)}
                  className={`cursor-pointer rounded-xl border p-2.5 transition-all ${
                    active
                      ? 'border-emerald-500 bg-emerald-500/[0.07] dark:border-emerald-400 dark:bg-emerald-500/15'
                      : 'border-slate-900/[0.07] bg-slate-50/70 hover:border-slate-300 dark:border-white/[0.07] dark:bg-white/[0.03] dark:hover:border-white/20'
                  }`}
                >
                  <div className="flex items-center gap-2">
                    <div className="shrink-0">
                      {item.status === 'done' ? (
                        <CheckCircle2 className="h-4 w-4 text-emerald-500" />
                      ) : item.status === 'extracting' ? (
                        <Loader2 className="h-4 w-4 animate-spin text-blue-500" />
                      ) : item.status === 'error' ? (
                        <AlertTriangle className="h-4 w-4 text-rose-500" />
                      ) : (
                        <FileText className="h-4 w-4 text-slate-400" />
                      )}
                    </div>
                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-semibold text-slate-900 dark:text-slate-100">
                        {item.file.name}
                      </p>
                      <div className="mt-0.5 flex flex-wrap items-center gap-1.5 text-[10px] text-slate-500 dark:text-slate-400">
                        <span className="rounded bg-slate-200/70 px-1 py-0.2 font-mono font-semibold text-slate-700 dark:bg-white/10 dark:text-slate-300">
                          {item.srcExt}
                        </span>
                        <span>{formatBytes(item.file.size)}</span>
                        {item.status === 'done' && (
                          <span>
                            · {item.charCount.toLocaleString()} {locale === 'zh' ? '字' : 'ch'}
                          </span>
                        )}
                        {item.usedOcr && (
                          <span className="rounded bg-cyan-500/15 px-1 font-semibold text-cyan-700 dark:text-cyan-300">
                            OCR
                          </span>
                        )}
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-0.5">
                      {!processing && (item.status === 'error' || item.status === 'idle') && (
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            handleRetryItem(item);
                          }}
                          title={locale === 'zh' ? '重新提取此文件' : 'Retry this file'}
                          className="rounded-lg p-1 text-amber-600 hover:bg-amber-500/15 dark:text-amber-400"
                        >
                          <RefreshCw className="h-3.5 w-3.5" />
                        </button>
                      )}
                      <button
                        type="button"
                        disabled={processing}
                        onClick={(e) => {
                          e.stopPropagation();
                          handleRemoveItem(item.id);
                        }}
                        aria-label="Remove file"
                        className="rounded-lg p-1 text-slate-400 hover:bg-slate-200/60 hover:text-rose-500 disabled:opacity-40 dark:hover:bg-white/10"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>

                  {item.status === 'extracting' && (
                    <div className="mt-2">
                      <ProgressBar
                        percent={item.progress}
                        label={
                          locale === 'zh'
                            ? `提取中 (${item.progressLabel})...`
                            : `Extracting (${item.progressLabel})...`
                        }
                      />
                    </div>
                  )}

                  {item.status === 'error' && item.error && (
                    <p className="mt-1.5 text-[11px] text-rose-600 dark:text-rose-400">
                      {item.error}
                    </p>
                  )}
                </div>
              );
            })}
          </div>

          {/* Batch Export Controls */}
          {doneItems.length > 0 && !processing && (
            <div className="space-y-2 border-t border-slate-900/[0.06] pt-3 dark:border-white/[0.06]">
              <div className="flex flex-wrap gap-2">
                <button
                  type="button"
                  disabled={zipping}
                  onClick={() => void handleDownloadZip()}
                  className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-3 py-2 text-xs font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:opacity-50"
                >
                  {zipping ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : doneItems.length > 1 ? (
                    <Archive className="h-3.5 w-3.5" />
                  ) : (
                    <Download className="h-3.5 w-3.5" />
                  )}
                  <span>
                    {doneItems.length > 1
                      ? locale === 'zh'
                        ? `打包 ZIP (${doneItems.length} 个 .md)`
                        : `Download ZIP (${doneItems.length})`
                      : locale === 'zh'
                        ? '下载 .MD 文件'
                        : 'Download .MD'}
                  </span>
                </button>

                <MobileSaveToVaultButton
                  sourceToolId="file-to-markdown"
                  resetKey={doneItems.map((x) => `${x.id}:${x.charCount}`).join(',')}
                  getFiles={async () => {
                    const names = makeUniqueMdNames(doneItems);
                    return doneItems.map((it, idx) => ({
                      blob: new Blob([it.markdown], { type: 'text/markdown;charset=utf-8' }),
                      filename: names[idx],
                    }));
                  }}
                  labelZh="保存本地"
                  labelEn="Save Local"
                />
              </div>

              {doneItems.length > 1 && (
                <button
                  type="button"
                  onClick={handleDownloadMerged}
                  className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-emerald-500/30 bg-emerald-500/[0.08] px-3 py-2 text-xs font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/15 dark:text-emerald-300"
                >
                  <Layers className="h-3.5 w-3.5" />
                  <span>
                    {locale === 'zh'
                      ? `合并全部为 1 个 .MD（${doneItems.length} 份）`
                      : `Merge All into 1 .MD (${doneItems.length})`}
                  </span>
                </button>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Right Column: Editable Markdown Source & Rendered Preview */}
      <div className="min-w-0">
        <div className="zd-panel flex min-h-[520px] flex-col p-4 sm:p-5">
          {/* Header Bar */}
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2 border-b border-slate-900/[0.06] pb-3 dark:border-white/[0.06]">
            <div className="min-w-0 flex-1">
              <div className="flex flex-wrap items-center gap-2">
                <span className="truncate text-sm font-semibold text-slate-900 dark:text-white">
                  {selectedItem ? `${getBaseName(selectedItem.file.name)}.md` : 'Markdown'}
                </span>
                {selectedItem?.status === 'done' && (
                  <span className="rounded-md bg-emerald-500/12 px-2 py-0.5 font-mono text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                    {selectedItem.charCount.toLocaleString()} {locale === 'zh' ? '字符' : 'chars'}
                  </span>
                )}
              </div>
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              {/* Source vs Preview Toggle */}
              <div className="inline-flex rounded-xl border border-slate-900/[0.08] bg-slate-100/80 p-0.5 dark:border-white/10 dark:bg-white/[0.04]">
                <button
                  type="button"
                  onClick={() => setViewMode('source')}
                  className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                    viewMode === 'source'
                      ? 'bg-white text-slate-900 shadow-sm dark:bg-[#232733] dark:text-white'
                      : 'text-slate-500 hover:text-slate-800 dark:text-slate-400'
                  }`}
                >
                  <Code2 className="h-3.5 w-3.5" />
                  <span>{locale === 'zh' ? '源码' : 'Source'}</span>
                </button>
                <button
                  type="button"
                  onClick={() => setViewMode('preview')}
                  className={`inline-flex items-center gap-1 rounded-lg px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                    viewMode === 'preview'
                      ? 'bg-white text-slate-900 shadow-sm dark:bg-[#232733] dark:text-white'
                      : 'text-slate-500 hover:text-slate-800 dark:text-slate-400'
                  }`}
                >
                  <Eye className="h-3.5 w-3.5" />
                  <span>{locale === 'zh' ? '预览' : 'Preview'}</span>
                </button>
              </div>

              <button
                type="button"
                disabled={!selectedItem?.markdown}
                onClick={() => void handleCopyActive()}
                className="inline-flex items-center gap-1 rounded-xl border border-slate-900/[0.08] bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-200/70 disabled:opacity-40 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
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
                disabled={!selectedItem?.markdown}
                onClick={() => selectedItem && handleDownloadSingle(selectedItem)}
                className="inline-flex items-center gap-1 rounded-xl bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-40"
              >
                <Download className="h-3.5 w-3.5" />
                <span>.MD</span>
              </button>
            </div>
          </div>

          {/* Warnings if any */}
          {selectedItem?.warnings && selectedItem.warnings.length > 0 && (
            <div className="mb-3 space-y-1 rounded-xl border border-amber-500/25 bg-amber-500/[0.08] px-3 py-2 text-xs text-amber-800 dark:text-amber-200">
              {selectedItem.warnings.map((w, idx) => (
                <p key={idx}>{w}</p>
              ))}
            </div>
          )}

          {/* Body Content — streams partial pages live while PDF OCR is running */}
          {selectedItem?.status === 'extracting' && !selectedItem.markdown ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-3 p-8 text-center">
              <Loader2 className="h-7 w-7 animate-spin text-emerald-500" />
              <p className="text-xs font-medium text-slate-600 dark:text-slate-300">
                {locale === 'zh'
                  ? `正在本地解析并生成 Markdown (${selectedItem.progress}% · ${selectedItem.progressLabel})...`
                  : `Extracting Markdown locally (${selectedItem.progress}% · ${selectedItem.progressLabel})...`}
              </p>
            </div>
          ) : selectedItem?.status === 'error' ? (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 rounded-xl border border-rose-500/25 bg-rose-500/[0.06] p-8 text-center">
              <AlertTriangle className="h-7 w-7 text-rose-500" />
              <p className="text-xs font-medium text-rose-700 dark:text-rose-300">
                {selectedItem.error}
              </p>
            </div>
          ) : selectedItem?.markdown ? (
            <div className="flex flex-1 flex-col space-y-2.5">
              {selectedItem.status === 'extracting' && (
                <div className="flex items-center justify-between gap-2 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.06] px-3 py-2 text-xs text-emerald-800 dark:text-emerald-200">
                  <div className="flex items-center gap-2 font-medium">
                    <Loader2 className="h-3.5 w-3.5 animate-spin text-emerald-600 dark:text-emerald-400" />
                    <span>
                      {locale === 'zh'
                        ? `正在实时逐页输出 (${selectedItem.progress}% · ${selectedItem.progressLabel})...`
                        : `Streaming pages live (${selectedItem.progress}% · ${selectedItem.progressLabel})...`}
                    </span>
                  </div>
                  <button
                    type="button"
                    disabled={stopping}
                    onClick={handleStopExtraction}
                    className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-rose-500/35 bg-rose-500/10 px-2 py-1 text-[11px] font-semibold text-rose-700 hover:bg-rose-500/20 dark:text-rose-300"
                  >
                    <Square className="h-3 w-3 fill-current" />
                    <span>{locale === 'zh' ? '停止' : 'Stop'}</span>
                  </button>
                </div>
              )}
              {viewMode === 'source' ? (
                <textarea
                  value={selectedItem.markdown}
                  onChange={(e) => handleUpdateMarkdown(selectedItem.id, e.target.value)}
                  spellCheck={false}
                  className="min-h-[420px] w-full flex-1 resize-y rounded-xl border border-slate-900/10 bg-well-light p-4 font-mono text-xs leading-relaxed text-slate-900 focus:border-emerald-500 focus:outline-none dark:border-white/10 dark:bg-well-dark dark:text-slate-100"
                />
              ) : (
                <div className="min-h-[420px] flex-1 overflow-y-auto rounded-xl border border-slate-900/10 bg-white p-5 dark:border-white/10 dark:bg-[#12151C]">
                  <SafeMarkdownPreview markdown={selectedItem.markdown} />
                </div>
              )}
            </div>
          ) : (
            <div className="flex flex-1 flex-col items-center justify-center gap-2 text-slate-400">
              <Sparkles className="h-7 w-7" />
              <p className="text-xs">
                {locale === 'zh' ? '选择左侧文件查看生成的 Markdown' : 'Select a file to inspect Markdown'}
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
