import React, { useCallback, useRef, useState } from 'react';
import { PDFDocument, degrees } from 'pdf-lib';
import JSZip from 'jszip';
import {
  Archive,
  CheckSquare,
  ChevronLeft,
  ChevronRight,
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
import { openPdfForRender, renderPdfPageToCanvas, renderPdfThumbnailBlob } from '../../lib/pdf';
import { downloadBlob, getBaseName, replaceTemplate } from '../../lib/format';
import { FileDropArea } from '../../components/FileDropArea';
import { ProgressBar } from '../../components/ProgressBar';
import { MobileSaveToVaultButton } from '../../components/MobileSaveToVaultButton';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';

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
  const [exportProgress, setExportProgress] = useState(0);
  const [rangeText, setRangeText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [infoNotice, setInfoNotice] = useState<string | null>(null);
  const [dragIndex, setDragIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);

  const sourceMapRef = useRef<Map<string, Uint8Array>>(new Map());
  const pagesRef = useRef<PageEntry[]>([]);
  pagesRef.current = pages;
  const addInputRef = useRef<HTMLInputElement>(null);
  const loadSessionRef = useRef(0);
  const unmountedRef = useRef(false);

  useUnmountCleanup(() => {
    unmountedRef.current = true;
    loadSessionRef.current += 1;
    for (const p of pagesRef.current) {
      if (p.thumbUrl.startsWith('blob:')) URL.revokeObjectURL(p.thumbUrl);
    }
    sourceMapRef.current.clear();
  });

  const addPdfFiles = useCallback(async (files: File[]) => {
    const pdfs = files.filter(
      (f) => f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf')
    );
    if (pdfs.length === 0) return;

    const mySession = loadSessionRef.current;
    const isStale = () => unmountedRef.current || loadSessionRef.current !== mySession;

    setLoading(true);
    setLoadProgress(2);
    setError(null);
    setInfoNotice(null);

    try {
      // Load & render ONE PDF sequentially at a time to keep peak PDF.js Worker & GPU RAM tiny
      // (prevents OOM renderer crashes when merging multiple large or multi-hundred-page PDFs!)
      for (let fileIdx = 0; fileIdx < pdfs.length; fileIdx++) {
        if (isStale()) break;
        const f = pdfs[fileIdx];
        const bytes = new Uint8Array(await f.arrayBuffer());
        if (isStale()) break;
        const sourceId = `${Date.now()}-${fileIdx}-${Math.random().toString(36).slice(2, 8)}`;
        const pdfDoc = await openPdfForRender(bytes);
        if (isStale()) {
          await pdfDoc.destroy();
          break;
        }
        sourceMapRef.current.set(sourceId, bytes);

        const fileBatch: PageEntry[] = [];
        try {
          const numPages = pdfDoc.numPages;
          const maxSide = numPages > 80 ? 200 : 260;

          for (let p = 1; p <= numPages; p++) {
            if (isStale()) break;
            const thumbBlob = await renderPdfThumbnailBlob(pdfDoc, p, maxSide);
            if (isStale()) break;
            const thumbUrl = URL.createObjectURL(thumbBlob);
            fileBatch.push({
              id: `${sourceId}-p${p}-${Math.random().toString(36).slice(2, 6)}`,
              sourceId,
              sourceName: f.name,
              pageIndex: p - 1,
              rotation: 0,
              thumbUrl,
              selected: false,
            });

            const overallPct = Math.round(
              ((fileIdx + p / Math.max(1, numPages)) / pdfs.length) * 100
            );
            setLoadProgress(Math.min(99, Math.max(2, overallPct)));

            // Flush thumbnails incrementally & yield to browser GC every 4 pages so UI stays 60 FPS
            if (fileBatch.length >= 4 || p === numPages) {
              if (isStale()) break;
              const chunk = fileBatch.splice(0, fileBatch.length);
              setPages((prev) => [...prev, ...chunk]);
              await new Promise((r) => setTimeout(r, 0));
            }
          }
        } finally {
          for (const leftover of fileBatch) {
            if (leftover.thumbUrl.startsWith('blob:')) URL.revokeObjectURL(leftover.thumbUrl);
          }
          if (isStale()) {
            sourceMapRef.current.delete(sourceId);
          }
          await pdfDoc.destroy();
        }
      }
      if (!isStale()) {
        setLoadProgress(100);
      }
    } catch (err) {
      if (!isStale()) {
        setError(
          err instanceof Error
            ? err.message
            : locale === 'zh'
              ? 'PDF 读取失败，请检查文件是否已损坏或有打开密码'
              : String(err)
        );
      }
    } finally {
      if (!isStale()) {
        setLoading(false);
      }
    }
  }, [locale]);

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
    setPages((prev) => {
      const target = prev.find((p) => p.id === id);
      if (target && target.thumbUrl.startsWith('blob:')) {
        URL.revokeObjectURL(target.thumbUrl);
      }
      const next = prev.filter((p) => p.id !== id);
      // Reclaim raw source PDF bytes if no remaining pages reference it
      if (target && !next.some((p) => p.sourceId === target.sourceId)) {
        sourceMapRef.current.delete(target.sourceId);
      }
      return next;
    });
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

  /**
   * Memory-safe, crash-proof PDF assembly:
   *  1. Groups all requested page indices per source PDF and invokes `outDoc.copyPages(srcDoc, batch)`
   *     ONCE per source document (prevents pdf-lib from duplicating shared CJK fonts N times & crashing!).
   *  2. Loads with `{ ignoreEncryption: true, throwOnInvalidObject: false }` for owner-locked e-invoices/docs.
   *  3. Automatically falls back to crisp 150 DPI PDF.js raster embedding if a malformed/XFA PDF fails copyPages!
   */
  const buildPdfFromEntries = async (
    entries: PageEntry[],
    onProgress?: (pct: number) => void
  ): Promise<Blob> => {
    const outDoc = await PDFDocument.create();
    // Group entry positions by sourceId so each source PDF is parsed & copied ONCE
    const sourceBuckets = new Map<string, number[]>();
    entries.forEach((entry, outPos) => {
      const list = sourceBuckets.get(entry.sourceId);
      if (list) list.push(outPos);
      else sourceBuckets.set(entry.sourceId, [outPos]);
    });

    type PreparedSlot =
      | { kind: 'copied'; page: Awaited<ReturnType<PDFDocument['copyPages']>>[number] }
      | { kind: 'raster'; jpgBytes: Uint8Array; pageW: number; pageH: number; rotation: number };

    const preparedPages: Array<PreparedSlot | null> = new Array(entries.length).fill(null);

    let rasterizedCount = 0;
    let processedSources = 0;
    const totalSources = Math.max(1, sourceBuckets.size);

    for (const [sourceId, positions] of sourceBuckets.entries()) {
      const bytes = sourceMapRef.current.get(sourceId);
      if (!bytes) continue;

      const pageIndices = positions.map((pos) => entries[pos].pageIndex);
      let vectorOk = false;

      try {
        // Do NOT pass ignoreEncryption: true — pdf-lib cannot decrypt streams, so copying from an
        // encrypted PDF produces blank white pages! Let encrypted PDFs fall through to crisp pdf.js rendering.
        const srcDoc = await PDFDocument.load(bytes, {
          ignoreEncryption: false,
          throwOnInvalidObject: false,
        });
        if (srcDoc.isEncrypted) {
          throw new Error('Encrypted PDF requires raster fallback');
        }
        const maxIdx = srcDoc.getPageCount() - 1;
        const validPairs: Array<{ pos: number; pageIdx: number }> = [];
        for (let k = 0; k < positions.length; k++) {
          if (pageIndices[k] >= 0 && pageIndices[k] <= maxIdx) {
            validPairs.push({ pos: positions[k], pageIdx: pageIndices[k] });
          }
        }
        if (validPairs.length > 0) {
          // Single batched copyPages call shares embedded fonts/resources across all copied pages!
          const copiedBatch = await outDoc.copyPages(
            srcDoc,
            validPairs.map((vp) => vp.pageIdx)
          );
          for (let k = 0; k < validPairs.length; k++) {
            const page = copiedBatch[k];
            const entry = entries[validPairs[k].pos];
            if (entry.rotation !== 0) {
              const nativeRot = page.getRotation().angle;
              page.setRotation(degrees((nativeRot + entry.rotation) % 360));
            }
            preparedPages[validPairs[k].pos] = { kind: 'copied', page };
          }
        }
        vectorOk = true;
      } catch {
        // Fallback below: malformed XRef / encrypted / XFA PDF -> render crisp pages via pdf.js
        vectorOk = false;
      }

      if (!vectorOk) {
        const pdfDoc = await openPdfForRender(bytes);
        try {
          for (const pos of positions) {
            const entry = entries[pos];
            const pageNum = entry.pageIndex + 1;
            if (pageNum < 1 || pageNum > pdfDoc.numPages) continue;
            const pageObj = await pdfDoc.getPage(pageNum);
            let pageW = 595.28;
            let pageH = 841.89;
            try {
              const vp = pageObj.getViewport({ scale: 1 });
              pageW = Math.max(72, vp.width);
              pageH = Math.max(72, vp.height);
            } finally {
              pageObj.cleanup();
            }
            const { canvas } = await renderPdfPageToCanvas(pdfDoc, pageNum, 2.0, 2200);
            try {
              const jpgBlob = await new Promise<Blob>((resolve, reject) => {
                canvas.toBlob(
                  (b) => (b ? resolve(b) : reject(new Error('Raster fallback encode failed'))),
                  'image/jpeg',
                  0.9
                );
              });
              const jpgBytes = new Uint8Array(await jpgBlob.arrayBuffer());
              preparedPages[pos] = {
                kind: 'raster',
                jpgBytes,
                pageW,
                pageH,
                rotation: entry.rotation,
              };
              rasterizedCount++;
            } finally {
              canvas.width = 0;
              canvas.height = 0;
            }
            await new Promise((r) => setTimeout(r, 0));
          }
        } finally {
          await pdfDoc.destroy();
        }
      }

      processedSources++;
      onProgress?.(Math.round((processedSources / totalSources) * 85));
      await new Promise((r) => setTimeout(r, 0));
    }

    for (const slot of preparedPages) {
      if (!slot) continue;
      if (slot.kind === 'copied') {
        outDoc.addPage(slot.page);
      } else {
        const embedded = await outDoc.embedJpg(slot.jpgBytes);
        const page = outDoc.addPage([slot.pageW, slot.pageH]);
        page.drawImage(embedded, { x: 0, y: 0, width: slot.pageW, height: slot.pageH });
        if (slot.rotation !== 0) {
          page.setRotation(degrees(slot.rotation % 360));
        }
      }
    }

    if (rasterizedCount > 0) {
      setInfoNotice(
        locale === 'zh'
          ? `检测到部分 PDF 含特殊加密或非标结构，已自动以高清兼容模式安全合并（共 ${rasterizedCount} 页），避免闪退。`
          : `Safely raster-merged ${rasterizedCount} non-standard/protected page(s) for full compatibility.`
      );
    }

    onProgress?.(92);
    const pdfBytes = await outDoc.save({ useObjectStreams: false });
    onProgress?.(100);
    return new Blob([pdfBytes as BlobPart], { type: 'application/pdf' });
  };

  const handleMergeDownload = async () => {
    if (pages.length === 0) return;
    setExporting(true);
    setExportProgress(5);
    setError(null);
    setInfoNotice(null);
    try {
      const blob = await buildPdfFromEntries(pages, setExportProgress);
      const firstName = getBaseName(pages[0].sourceName);
      downloadBlob(blob, `${firstName}-organized.pdf`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setExporting(false);
      setExportProgress(0);
    }
  };

  const handleExtractSelected = async () => {
    const selected = pages.filter((p) => p.selected);
    if (selected.length === 0) return;
    setExporting(true);
    setExportProgress(5);
    setError(null);
    setInfoNotice(null);
    try {
      const blob = await buildPdfFromEntries(selected, setExportProgress);
      downloadBlob(blob, `zerodrop-extracted-${selected.length}-pages.pdf`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setExporting(false);
      setExportProgress(0);
    }
  };

  const handleExtractRange = async () => {
    const indices = parsePageRange(rangeText, pages.length);
    if (indices.length === 0) return;
    const subset = indices.map((i) => pages[i]).filter(Boolean);
    setExporting(true);
    setExportProgress(5);
    setError(null);
    setInfoNotice(null);
    try {
      const blob = await buildPdfFromEntries(subset, setExportProgress);
      const safeRange =
        rangeText
          .replace(/[^0-9,-]+/g, '-')
          .replace(/^-+|-+$/g, '') || 'selection';
      downloadBlob(blob, `zerodrop-pages-${safeRange}.pdf`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setExporting(false);
      setExportProgress(0);
    }
  };

  const handleSplitAllZip = async () => {
    if (pages.length === 0) return;
    setExporting(true);
    setExportProgress(2);
    setError(null);
    setInfoNotice(null);
    try {
      const zip = new JSZip();
      // Cache parsed source PDFDocument and PDF.js render proxy ONCE per sourceId instead of re-opening per page!
      const parsedCache = new Map<string, PDFDocument | null>();
      const renderCache = new Map<string, Awaited<ReturnType<typeof openPdfForRender>>>();
      try {
        for (let i = 0; i < pages.length; i++) {
          const entry = pages[i];
          let srcDoc = parsedCache.get(entry.sourceId);
          if (srcDoc === undefined) {
            const bytes = sourceMapRef.current.get(entry.sourceId);
            if (!bytes) continue;
            try {
              const loaded = await PDFDocument.load(bytes, {
                ignoreEncryption: false,
                throwOnInvalidObject: false,
              });
              srcDoc = loaded.isEncrypted ? null : loaded;
            } catch {
              srcDoc = null;
            }
            parsedCache.set(entry.sourceId, srcDoc);
          }
          let wroteVector = false;
          if (srcDoc) {
            try {
              const singleDoc = await PDFDocument.create();
              const [copied] = await singleDoc.copyPages(srcDoc, [entry.pageIndex]);
              if (entry.rotation !== 0) {
                const nativeRot = copied.getRotation().angle;
                copied.setRotation(degrees((nativeRot + entry.rotation) % 360));
              }
              singleDoc.addPage(copied);
              const singleBytes = await singleDoc.save({ useObjectStreams: false });
              zip.file(`page-${String(i + 1).padStart(3, '0')}.pdf`, singleBytes);
              wroteVector = true;
            } catch {
              wroteVector = false;
            }
          }
          if (!wroteVector) {
            const bytes = sourceMapRef.current.get(entry.sourceId);
            if (!bytes) continue;
            let renderDoc = renderCache.get(entry.sourceId);
            if (!renderDoc) {
              renderDoc = await openPdfForRender(bytes);
              renderCache.set(entry.sourceId, renderDoc);
            }
            const pageNum = entry.pageIndex + 1;
            if (pageNum >= 1 && pageNum <= renderDoc.numPages) {
              const pageObj = await renderDoc.getPage(pageNum);
              let pageW = 595.28;
              let pageH = 841.89;
              try {
                const vp = pageObj.getViewport({ scale: 1 });
                pageW = Math.max(72, vp.width);
                pageH = Math.max(72, vp.height);
              } finally {
                pageObj.cleanup();
              }
              const { canvas } = await renderPdfPageToCanvas(renderDoc, pageNum, 2.0, 2200);
              let jpgBytes: Uint8Array;
              try {
                const jpgBlob = await new Promise<Blob>((resolve, reject) => {
                  canvas.toBlob(
                    (b) => (b ? resolve(b) : reject(new Error('Raster fallback encode failed'))),
                    'image/jpeg',
                    0.9
                  );
                });
                jpgBytes = new Uint8Array(await jpgBlob.arrayBuffer());
              } finally {
                canvas.width = 0;
                canvas.height = 0;
              }
              const singleDoc = await PDFDocument.create();
              const embedded = await singleDoc.embedJpg(jpgBytes);
              const outPage = singleDoc.addPage([pageW, pageH]);
              outPage.drawImage(embedded, { x: 0, y: 0, width: pageW, height: pageH });
              if (entry.rotation !== 0) {
                outPage.setRotation(degrees(entry.rotation % 360));
              }
              const singleBytes = await singleDoc.save({ useObjectStreams: false });
              zip.file(`page-${String(i + 1).padStart(3, '0')}.pdf`, singleBytes);
            }
          }
          setExportProgress(Math.round(((i + 1) / pages.length) * 90));
          if (i % 4 === 3) await new Promise((r) => setTimeout(r, 0));
        }
      } finally {
        for (const doc of renderCache.values()) {
          await doc.destroy().catch(() => {});
        }
        renderCache.clear();
      }
      const zipBlob = await zip.generateAsync({ type: 'blob' });
      setExportProgress(100);
      downloadBlob(zipBlob, `zerodrop-split-${pages.length}-pages.zip`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setExporting(false);
      setExportProgress(0);
    }
  };

  const handleClear = () => {
    loadSessionRef.current += 1;
    setLoading(false);
    setLoadProgress(0);
    for (const p of pages) {
      if (p.thumbUrl.startsWith('blob:')) URL.revokeObjectURL(p.thumbUrl);
    }
    sourceMapRef.current.clear();
    setPages([]);
    setRangeText('');
    setError(null);
    setInfoNotice(null);
  };

  if (pages.length === 0 && !loading) {
    return (
      <div className="mx-auto max-w-3xl space-y-3">
        {error && (
          <div className="rounded-xl border border-rose-500/30 bg-rose-500/[0.07] p-3.5 text-xs text-rose-700 dark:text-rose-300">
            {t.common.errorPrefix}: {error}
          </div>
        )}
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

          <MobileSaveToVaultButton
            sourceToolId="pdf-organize"
            disabled={exporting || pages.length === 0}
            resetKey={`${pages.length}-${pages.map((p) => `${p.id}:${p.rotation}`).join(',')}`}
            getFiles={async () => {
              const blob = await buildPdfFromEntries(pages);
              const firstName = pages[0] ? getBaseName(pages[0].sourceName) : 'merged';
              return [{ blob, filename: `${firstName}-organized.pdf` }];
            }}
            labelZh="保存本地"
            labelEn="Save Local"
            compact
          />
        </div>
      </div>

      {loading && (
        <div className="zd-panel p-5">
          <ProgressBar percent={loadProgress} label={t.tools.pdfOrganize.renderingThumbs} />
        </div>
      )}

      {exporting && exportProgress > 0 && (
        <div className="zd-panel p-4">
          <ProgressBar
            percent={exportProgress}
            accent="emerald"
            label={locale === 'zh' ? '正在本地安全合并 PDF...' : 'Merging PDF locally...'}
          />
        </div>
      )}

      {infoNotice && (
        <div className="rounded-xl border border-amber-500/30 bg-amber-500/[0.08] p-3.5 text-xs text-amber-800 dark:text-amber-200">
          {infoNotice}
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
              <div className="flex items-center gap-0.5">
                {pages.length > 1 && (
                  <>
                    <button
                      type="button"
                      disabled={idx === 0}
                      onClick={() => handleDropReorder(idx, idx - 1)}
                      title={locale === 'zh' ? '前移一页' : 'Move earlier'}
                      className="rounded p-0.5 text-slate-500 hover:bg-slate-100 disabled:opacity-25 dark:text-slate-400 dark:hover:bg-white/10"
                    >
                      <ChevronLeft className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      disabled={idx === pages.length - 1}
                      onClick={() => handleDropReorder(idx, idx + 1)}
                      title={locale === 'zh' ? '后移一页' : 'Move later'}
                      className="rounded p-0.5 text-slate-500 hover:bg-slate-100 disabled:opacity-25 dark:text-slate-400 dark:hover:bg-white/10"
                    >
                      <ChevronRight className="h-3.5 w-3.5" />
                    </button>
                  </>
                )}
                <GripVertical className="h-4 w-4 cursor-grab text-slate-400 active:cursor-grabbing" />
              </div>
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
