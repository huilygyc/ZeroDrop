import React, { useCallback, useRef, useState } from 'react';
import { PDFDocument, degrees } from 'pdf-lib';
import JSZip from 'jszip';
import {
  Archive,
  CheckSquare,
  Download,
  FilePlus2,
  GripVertical,
  Loader2,
  RotateCcw,
  RotateCw,
  Scissors,
  Square,
  Trash2,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import { openPdfForRender, renderPdfPageToCanvas } from '../../lib/pdf';
import { downloadBlob, getBaseName, replaceTemplate } from '../../lib/format';
import { FileDropArea } from '../../components/FileDropArea';
import { ProgressBar } from '../../components/ProgressBar';
import { useInitialFiles } from '../../hooks/useInitialFiles';

interface PageEntry {
  id: string;
  sourceId: string;
  sourceName: string;
  pageIndex: number; // 0-based index in source PDF
  rotation: number; // extra clockwise degrees: 0 | 90 | 180 | 270
  thumbUrl: string;
  selected: boolean;
}

function parsePageRange(input: string, maxPages: number): number[] {
  const result: number[] = [];
  const seen = new Set<number>();
  for (const part of input.split(/[,，\s]+/)) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    if (trimmed.includes('-')) {
      const [aStr, bStr] = trimmed.split('-');
      const a = parseInt(aStr, 10);
      const b = parseInt(bStr, 10);
      if (Number.isFinite(a) && Number.isFinite(b)) {
        const start = Math.max(1, Math.min(a, b));
        const end = Math.min(maxPages, Math.max(a, b));
        for (let p = start; p <= end; p++) {
          if (!seen.has(p - 1)) {
            seen.add(p - 1);
            result.push(p - 1);
          }
        }
      }
    } else {
      const num = parseInt(trimmed, 10);
      if (Number.isFinite(num) && num >= 1 && num <= maxPages && !seen.has(num - 1)) {
        seen.add(num - 1);
        result.push(num - 1);
      }
    }
  }
  return result;
}

export default function PdfOrganizeTool({
  initialFiles,
  onConsumeInitialFiles,
}: ToolComponentProps) {
  const { t, locale } = useLanguage();
  const [pages, setPages] = useState<PageEntry[]>([]);
  const [loading, setLoading] = useState(false);
  const [loadProgress, setLoadProgress] = useState(0);
  const [exporting, setExporting] = useState(false);
  const [rangeText, setRangeText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);

  const sourceMapRef = useRef<Map<string, Uint8Array>>(new Map());
  const addInputRef = useRef<HTMLInputElement>(null);

  const addPdfFiles = useCallback(async (files: File[]) => {
    const pdfs = files.filter(
      (f) => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf')
    );
    if (pdfs.length === 0) return;

    setLoading(true);
    setLoadProgress(5);
    setError(null);

    try {
      const createdPages: PageEntry[] = [];
      let totalSteps = 0;
      const loadedDocs: Array<{
        sourceId: string;
        name: string;
        bytes: Uint8Array;
        pdfDoc: Awaited<ReturnType<typeof openPdfForRender>>;
      }> = [];

      for (const f of pdfs) {
        const bytes = new Uint8Array(await f.arrayBuffer());
        const sourceId = `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
        const pdfDoc = await openPdfForRender(bytes);
        sourceMapRef.current.set(sourceId, bytes);
        totalSteps += pdfDoc.numPages;
        loadedDocs.push({ sourceId, name: f.name, bytes, pdfDoc });
      }

      let done = 0;
      for (const docInfo of loadedDocs) {
        for (let p = 1; p <= docInfo.pdfDoc.numPages; p++) {
          const { canvas } = await renderPdfPageToCanvas(docInfo.pdfDoc, p, 0.42);
          const thumbUrl = canvas.toDataURL('image/jpeg', 0.78);
          createdPages.push({
            id: `${docInfo.sourceId}-p${p}-${Math.random().toString(36).slice(2, 6)}`,
            sourceId: docInfo.sourceId,
            sourceName: docInfo.name,
            pageIndex: p - 1,
            rotation: 0,
            thumbUrl,
            selected: false,
          });
          done += 1;
          setLoadProgress(Math.round((done / Math.max(1, totalSteps)) * 100));
        }
        await docInfo.pdfDoc.destroy();
      }

      setPages((prev) => [...prev, ...createdPages]);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setLoading(false);
    }
  }, []);

  useInitialFiles(initialFiles, onConsumeInitialFiles, (files) => {
    void addPdfFiles(files);
  });

  const rotatePage = (id: string, delta: number) => {
    setPages((prev) =>
      prev.map((p) =>
        p.id === id ? { ...p, rotation: (p.rotation + delta + 360) % 360 } : p
      )
    );
  };

  const removePage = (id: string) => {
    setPages((prev) => prev.filter((p) => p.id !== id));
  };

  const toggleSelect = (id: string) => {
    setPages((prev) =>
      prev.map((p) => (p.id === id ? { ...p, selected: !p.selected } : p))
    );
  };

  const handleDropReorder = (fromIdx: number, toIdx: number) => {
    if (fromIdx === toIdx) return;
    setPages((prev) => {
      const next = [...prev];
      const [moved] = next.splice(fromIdx, 1);
      next.splice(toIdx, 0, moved);
      return next;
    });
  };

  const buildPdfFromEntries = async (entries: PageEntry[]): Promise<Blob> => {
    const outDoc = await PDFDocument.create();
    const loadedSourceCache = new Map<string, PDFDocument>();

    for (const entry of entries) {
      let srcDoc = loadedSourceCache.get(entry.sourceId);
      if (!srcDoc) {
        const bytes = sourceMapRef.current.get(entry.sourceId);
        if (!bytes) continue;
        srcDoc = await PDFDocument.load(bytes);
        loadedSourceCache.set(entry.sourceId, srcDoc);
      }

      const [copied] = await outDoc.copyPages(srcDoc, [entry.pageIndex]);
      if (entry.rotation !== 0) {
        const nativeRot = copied.getRotation().angle;
        copied.setRotation(degrees((nativeRot + entry.rotation) % 360));
      }
      outDoc.addPage(copied);
    }

    const pdfBytes = await outDoc.save({ useObjectStreams: true });
    return new Blob([pdfBytes as BlobPart], { type: 'application/pdf' });
  };

  const handleMergeDownload = async () => {
    if (pages.length === 0) return;
    setExporting(true);
    setError(null);
    try {
      const blob = await buildPdfFromEntries(pages);
      const firstName = getBaseName(pages[0].sourceName);
      downloadBlob(blob, `${firstName}-organized.pdf`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setExporting(false);
    }
  };

  const handleExtractSelected = async () => {
    const selected = pages.filter((p) => p.selected);
    if (selected.length === 0) return;
    setExporting(true);
    setError(null);
    try {
      const blob = await buildPdfFromEntries(selected);
      downloadBlob(blob, `zerodrop-extracted-${selected.length}-pages.pdf`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setExporting(false);
    }
  };

  const handleExtractRange = async () => {
    const indices = parsePageRange(rangeText, pages.length);
    if (indices.length === 0) return;
    const subset = indices.map((i) => pages[i]).filter(Boolean);
    setExporting(true);
    setError(null);
    try {
      const blob = await buildPdfFromEntries(subset);
      downloadBlob(blob, `zerodrop-pages-${rangeText.replace(/\s+/g, '')}.pdf`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setExporting(false);
    }
  };

  const handleSplitAllZip = async () => {
    if (pages.length === 0) return;
    setExporting(true);
    setError(null);
    try {
      const zip = new JSZip();
      for (let i = 0; i < pages.length; i++) {
        const singleBlob = await buildPdfFromEntries([pages[i]]);
        zip.file(`page-${String(i + 1).padStart(3, '0')}.pdf`, singleBlob);
      }
      const zipBlob = await zip.generateAsync({ type: 'blob' });
      downloadBlob(zipBlob, `zerodrop-split-${pages.length}-pages.zip`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setExporting(false);
    }
  };

  const handleClear = () => {
    sourceMapRef.current.clear();
    setPages([]);
    setRangeText('');
    setError(null);
  };

  if (pages.length === 0 && !loading) {
    return (
      <div className="mx-auto max-w-3xl">
        <FileDropArea
          accept="application/pdf,.pdf"
          multiple
          onFiles={(f) => void addPdfFiles(f)}
          title={t.common.dropOrClick}
          subtitle={
            locale === 'zh'
              ? '支持同时拖入多个 PDF · 可视化缩略图拖拽排序、单页旋转、删除、合并或按页拆分'
              : 'Drop one or multiple PDF files · Drag thumbnails to reorder, rotate, delete, merge, or split pages'
          }
        />
      </div>
    );
  }

  const selectedCount = pages.filter((p) => p.selected).length;

  return (
    <div className="space-y-5">
      {/* Top Action Toolbar */}
      <div className="zd-panel flex flex-wrap items-center justify-between gap-3 p-4">
        <div className="flex flex-wrap items-center gap-2.5">
          <input
            ref={addInputRef}
            type="file"
            accept="application/pdf,.pdf"
            multiple
            onChange={(e) => {
              const files = Array.from(e.target.files || []);
              if (files.length > 0) void addPdfFiles(files);
              e.target.value = '';
            }}
            className="hidden"
          />
          <button
            type="button"
            disabled={loading || exporting}
            onClick={() => addInputRef.current?.click()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-900/[0.09] bg-well-light px-3 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-100"
          >
            <FilePlus2 className="h-3.5 w-3.5 text-blue-600 dark:text-blue-400" />
            <span>{t.tools.pdfOrganize.addPdf}</span>
          </button>

          <span className="rounded-lg bg-slate-100 px-2.5 py-1 font-mono text-xs font-medium text-slate-700 dark:bg-white/10 dark:text-slate-300">
            {replaceTemplate(t.tools.pdfOrganize.pagesCount, { count: pages.length })}
          </span>

          <button
            type="button"
            onClick={() =>
              setPages((prev) =>
                prev.map((p) => ({ ...p, selected: selectedCount < prev.length }))
              )
            }
            className="text-xs font-medium text-blue-600 hover:underline dark:text-blue-400"
          >
            {selectedCount === pages.length
              ? t.tools.pdfOrganize.deselectAll
              : t.tools.pdfOrganize.selectAll}
          </button>

          <button
            type="button"
            onClick={handleClear}
            className="text-xs font-medium text-slate-500 hover:text-rose-600 dark:text-slate-400 dark:hover:text-rose-400"
          >
            {t.common.clear}
          </button>
        </div>

        <div className="flex flex-wrap items-center gap-2">
          {/* Range Extract */}
          <div className="flex items-center gap-1.5">
            <input
              type="text"
              value={rangeText}
              onChange={(e) => setRangeText(e.target.value)}
              placeholder={t.tools.pdfOrganize.rangePlaceholder}
              className="w-28 rounded-xl border border-slate-900/10 bg-well-light px-2.5 py-2 font-mono text-xs text-slate-900 placeholder:text-slate-400 dark:border-white/10 dark:bg-well-dark dark:text-white"
            />
            <button
              type="button"
              disabled={!rangeText.trim() || exporting}
              onClick={() => void handleExtractRange()}
              className="inline-flex items-center gap-1 rounded-xl border border-slate-900/10 bg-well-light px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-200/70 disabled:opacity-40 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
            >
              <Scissors className="h-3.5 w-3.5" />
              <span>{t.tools.pdfOrganize.extractRange}</span>
            </button>
          </div>

          {selectedCount > 0 && (
            <button
              type="button"
              disabled={exporting}
              onClick={() => void handleExtractSelected()}
              className="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 px-3.5 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
            >
              <Scissors className="h-3.5 w-3.5" />
              <span>
                {replaceTemplate(t.tools.pdfOrganize.splitSelected, {
                  count: selectedCount,
                })}
              </span>
            </button>
          )}

          <button
            type="button"
            disabled={exporting || pages.length === 0}
            onClick={() => void handleSplitAllZip()}
            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-900/10 bg-well-light px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-200/70 disabled:opacity-40 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
          >
            <Archive className="h-3.5 w-3.5" />
            <span>{t.tools.pdfOrganize.splitAllZip}</span>
          </button>

          <button
            type="button"
            disabled={exporting || pages.length === 0}
            onClick={() => void handleMergeDownload()}
            className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:opacity-50 dark:bg-emerald-500 dark:hover:bg-emerald-600"
          >
            {exporting ? (
              <Loader2 className="h-3.5 w-3.5 animate-spin" />
            ) : (
              <Download className="h-3.5 w-3.5" />
            )}
            <span>{t.tools.pdfOrganize.mergeDownload}</span>
          </button>
        </div>
      </div>

      {loading && (
        <div className="zd-panel p-5">
          <ProgressBar percent={loadProgress} label={t.tools.pdfOrganize.renderingThumbs} />
        </div>
      )}

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/[0.07] p-3.5 text-xs text-rose-700 dark:text-rose-300">
          {t.common.errorPrefix}: {error}
        </div>
      )}

      <p className="text-xs text-slate-500 dark:text-slate-400">
        {t.tools.pdfOrganize.dragHint}
      </p>

      {/* Draggable Visual Thumbnail Grid */}
      <div className="grid grid-cols-2 gap-4 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-5">
        {pages.map((page, idx) => (
          <div
            key={page.id}
            draggable
            onDragStart={() => setDragIndex(idx)}
            onDragOver={(e: React.DragEvent) => {
              e.preventDefault();
              setDragOverIndex(idx);
            }}
            onDragLeave={() => setDragOverIndex((cur) => (cur === idx ? null : cur))}
            onDrop={(e: React.DragEvent) => {
              e.preventDefault();
              if (dragIndex !== null) {
                handleDropReorder(dragIndex, idx);
              }
              setDragIndex(null);
              setDragOverIndex(null);
            }}
            onDragEnd={() => {
              setDragIndex(null);
              setDragOverIndex(null);
            }}
            className={`group relative flex flex-col overflow-hidden rounded-2xl border bg-white p-2.5 transition-all dark:bg-[#13151A] ${
              dragOverIndex === idx
                ? 'scale-[1.02] border-blue-500 ring-2 ring-blue-500/30'
                : page.selected
                  ? 'border-blue-500/70 ring-1 ring-blue-500/30'
                  : 'border-slate-900/[0.08] hover:border-slate-900/20 dark:border-white/[0.08] dark:hover:border-white/20'
            }`}
          >
            {/* Top Bar: Select checkbox + Drag grip + Page Number */}
            <div className="mb-2 flex items-center justify-between">
              <button
                type="button"
                onClick={() => toggleSelect(page.id)}
                className="flex items-center gap-1 text-xs font-mono font-semibold text-slate-600 dark:text-slate-300"
              >
                {page.selected ? (
                  <CheckSquare className="h-4 w-4 text-blue-600 dark:text-blue-400" />
                ) : (
                  <Square className="h-4 w-4 text-slate-400" />
                )}
                <span>#{idx + 1}</span>
              </button>
              <GripVertical className="h-4 w-4 cursor-grab text-slate-400 active:cursor-grabbing" />
            </div>

            {/* Thumbnail Preview */}
            <div
              onClick={() => toggleSelect(page.id)}
              className="flex aspect-[3/4] cursor-pointer items-center justify-center overflow-hidden rounded-xl border border-slate-900/[0.06] bg-well-light p-2 dark:border-white/[0.06] dark:bg-well-dark"
            >
              <img
                src={page.thumbUrl}
                alt={`Page ${idx + 1}`}
                draggable={false}
                style={{ transform: `rotate(${page.rotation}deg)` }}
                className="max-h-full max-w-full rounded object-contain shadow-sm transition-transform duration-200"
              />
            </div>

            {/* Source Filename + Controls */}
            <div className="mt-2 flex items-center justify-between gap-1">
              <span
                className="truncate text-[10px] text-slate-400"
                title={`${page.sourceName} (p.${page.pageIndex + 1})`}
              >
                {page.sourceName}
              </span>
              <div className="flex shrink-0 items-center gap-0.5">
                <button
                  type="button"
                  title={t.tools.pdfOrganize.rotateLeft}
                  onClick={() => rotatePage(page.id, -90)}
                  className="rounded-md p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-white/10 dark:hover:text-white"
                >
                  <RotateCcw className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  title={t.tools.pdfOrganize.rotateRight}
                  onClick={() => rotatePage(page.id, 90)}
                  className="rounded-md p-1 text-slate-500 hover:bg-slate-100 hover:text-slate-900 dark:text-slate-400 dark:hover:bg-white/10 dark:hover:text-white"
                >
                  <RotateCw className="h-3.5 w-3.5" />
                </button>
                <button
                  type="button"
                  title={t.tools.pdfOrganize.removePage}
                  onClick={() => removePage(page.id)}
                  className="rounded-md p-1 text-slate-400 hover:bg-rose-500/10 hover:text-rose-600 dark:hover:text-rose-400"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              </div>
            </div>
          </div>
        ))}
      </div>
    </div>
  );
}
