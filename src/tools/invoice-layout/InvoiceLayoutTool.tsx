import { useCallback, useMemo, useRef, useState } from 'react';
import { PDFDocument, degrees, rgb } from 'pdf-lib';
import {
  ArrowDown,
  ArrowUp,
  FileDown,
  FileText,
  LayoutGrid,
  Loader2,
  Plus,
  Printer,
  Scissors,
  Trash2,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import { downloadBlob, getFileExtension } from '../../lib/format';
import { loadEditablePdfDocument, openPdfForRender, renderPdfPageToCanvas } from '../../lib/pdf';
import { FileDropArea } from '../../components/FileDropArea';
import { NextToolHandoff } from '../../components/NextToolHandoff';
import { MobileSaveToVaultButton } from '../../components/MobileSaveToVaultButton';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';

type LayoutMode = 'a4-2v' | 'a4-2h' | 'a4-4';

interface InvoiceTile {
  id: string;
  label: string;
  kind: 'pdf' | 'image';
  pdfBytes?: Uint8Array;
  pageIndex?: number; // 0-based for PDF
  imageFile?: File;
  thumbUrl: string;
  aspectRatio: number;
}

const A4_W = 595.28;
const A4_H = 841.89;

function getLayoutConfig(mode: LayoutMode): {
  pageW: number;
  pageH: number;
  cols: number;
  rows: number;
  perSheet: number;
} {
  if (mode === 'a4-2h') {
    return { pageW: A4_H, pageH: A4_W, cols: 2, rows: 1, perSheet: 2 };
  }
  if (mode === 'a4-4') {
    return { pageW: A4_W, pageH: A4_H, cols: 2, rows: 2, perSheet: 4 };
  }
  return { pageW: A4_W, pageH: A4_H, cols: 1, rows: 2, perSheet: 2 };
}

export function computeRotatedEmbeddedPageLayout(
  embeddedWidth: number,
  embeddedHeight: number,
  rotationDeg: number,
  cellX: number,
  cellY: number,
  cellW: number,
  cellH: number
): { x: number; y: number; width: number; height: number; rotateDeg: number } {
  const rot = ((Math.round(rotationDeg) % 360) + 360) % 360;
  const swapped = rot === 90 || rot === 270;
  const vw = swapped ? embeddedHeight : embeddedWidth;
  const vh = swapped ? embeddedWidth : embeddedHeight;
  const scale = Math.min(cellW / Math.max(1, vw), cellH / Math.max(1, vh));
  const dw = embeddedWidth * scale;
  const dh = embeddedHeight * scale;
  const boxW = vw * scale;
  const boxH = vh * scale;
  const bx = cellX + (cellW - boxW) / 2;
  const by = cellY + (cellH - boxH) / 2;

  if (rot === 90) {
    // PDF /Rotate 90 means 90° clockwise visually = -90° CCW in pdf-lib drawPage
    return { x: bx, y: by + boxH, width: dw, height: dh, rotateDeg: -90 };
  }
  if (rot === 180) {
    return { x: bx + boxW, y: by + boxH, width: dw, height: dh, rotateDeg: 180 };
  }
  if (rot === 270) {
    // PDF /Rotate 270 means 270° clockwise (90° CCW) visually = +90° CCW in pdf-lib drawPage
    return { x: bx + boxW, y: by, width: dw, height: dh, rotateDeg: 90 };
  }
  return { x: bx, y: by, width: dw, height: dh, rotateDeg: 0 };
}

async function imageFileToJpgBytes(file: File): Promise<{ bytes: Uint8Array; width: number; height: number }> {
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to load image'));
      el.src = url;
    });
    const w = img.naturalWidth || img.width;
    const h = img.naturalHeight || img.height;
    const scale = Math.min(1, 2200 / Math.max(1, w, h));
    const c = document.createElement('canvas');
    c.width = Math.max(1, Math.round(w * scale));
    c.height = Math.max(1, Math.round(h * scale));
    try {
      const ctx = c.getContext('2d', { willReadFrequently: true });
      if (ctx) {
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, c.width, c.height);
        ctx.drawImage(img, 0, 0, c.width, c.height);
      }
      const blob = await new Promise<Blob>((resolve, reject) =>
        c.toBlob((b) => (b ? resolve(b) : reject(new Error('Encode failed'))), 'image/jpeg', 0.92)
      );
      const cw = c.width;
      const ch = c.height;
      return { bytes: new Uint8Array(await blob.arrayBuffer()), width: cw, height: ch };
    } finally {
      c.width = 0;
      c.height = 0;
    }
  } finally {
    URL.revokeObjectURL(url);
  }
}

export default function InvoiceLayoutTool({
  initialFiles,
  onConsumeInitialFiles,
  onHandoffToTool,
}: ToolComponentProps) {
  const { locale } = useLanguage();
  const [tiles, setTiles] = useState<InvoiceTile[]>([]);
  const [loading, setLoading] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const [layout, setLayout] = useState<LayoutMode>('a4-2v');
  const [cutLines, setCutLines] = useState<boolean>(true);
  const [marginPt, setMarginPt] = useState<number>(20);
  const [gapPt, setGapPt] = useState<number>(18);

  const addInputRef = useRef<HTMLInputElement>(null);
  const thumbUrlsRef = useRef<string[]>([]);

  useUnmountCleanup(() => {
    for (const u of thumbUrlsRef.current) URL.revokeObjectURL(u);
    thumbUrlsRef.current = [];
  });

  const ingestFiles = useCallback(
    async (incoming: File[]) => {
      if (incoming.length === 0) return;
      setLoading(true);
      setError(null);
      const created: InvoiceTile[] = [];

      try {
        for (const f of incoming) {
          const ext = getFileExtension(f.name);
          const isPdf = f.type === 'application/pdf' || ext === 'pdf';
          const isImg =
            f.type.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'bmp'].includes(ext);

          if (isPdf) {
            const rawBytes = new Uint8Array(await f.arrayBuffer());
            const proxy = await openPdfForRender(rawBytes);
            try {
              for (let p = 1; p <= proxy.numPages; p++) {
                const { canvas, width, height } = await renderPdfPageToCanvas(proxy, p, 0.75, 640);
                const thumbUrl = canvas.toDataURL('image/jpeg', 0.82);
                canvas.width = 0;
                canvas.height = 0;
                created.push({
                  id: `inv-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                  label: proxy.numPages > 1 ? `${f.name} (P${p})` : f.name,
                  kind: 'pdf',
                  pdfBytes: rawBytes,
                  pageIndex: p - 1,
                  thumbUrl,
                  aspectRatio: width / Math.max(1, height),
                });
              }
            } finally {
              await proxy.destroy();
            }
          } else if (isImg) {
            const thumbUrl = URL.createObjectURL(f);
            try {
              const img = await new Promise<HTMLImageElement>((resolve, reject) => {
                const el = new Image();
                el.onload = () => resolve(el);
                el.onerror = () => reject(new Error('Image load failed'));
                el.src = thumbUrl;
              });
              thumbUrlsRef.current.push(thumbUrl);
              created.push({
                id: `inv-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
                label: f.name,
                kind: 'image',
                imageFile: f,
                thumbUrl,
                aspectRatio: (img.naturalWidth || 1) / Math.max(1, img.naturalHeight || 1),
              });
            } catch (imgErr) {
              URL.revokeObjectURL(thumbUrl);
              throw imgErr;
            }
          }
        }

        if (created.length > 0) {
          setTiles((prev) => [...prev, ...created]);
        }
      } catch (err) {
        setError(
          locale === 'zh'
            ? `部分发票文件读取失败：${err instanceof Error ? err.message : String(err)}`
            : `Failed to parse file: ${err instanceof Error ? err.message : String(err)}`
        );
      } finally {
        setLoading(false);
      }
    },
    [locale]
  );

  useInitialFiles(initialFiles, onConsumeInitialFiles, (files) => {
    void ingestFiles(files);
  });

  const cfg = useMemo(() => getLayoutConfig(layout), [layout]);

  const sheets = useMemo(() => {
    const groups: InvoiceTile[][] = [];
    for (let i = 0; i < tiles.length; i += cfg.perSheet) {
      groups.push(tiles.slice(i, i + cfg.perSheet));
    }
    return groups;
  }, [tiles, cfg.perSheet]);

  const moveTile = (idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    setTiles((prev) => {
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const [item] = next.splice(idx, 1);
      next.splice(target, 0, item);
      return next;
    });
  };

  const removeTile = (tileId: string) => {
    setTiles((prev) => {
      const target = prev.find((t) => t.id === tileId);
      if (target && target.thumbUrl.startsWith('blob:')) {
        URL.revokeObjectURL(target.thumbUrl);
        thumbUrlsRef.current = thumbUrlsRef.current.filter((u) => u !== target.thumbUrl);
      }
      return prev.filter((t) => t.id !== tileId);
    });
  };

  const clearAllTiles = () => {
    for (const u of thumbUrlsRef.current) URL.revokeObjectURL(u);
    thumbUrlsRef.current = [];
    setTiles([]);
  };

  const buildImposedPdfFile = async (): Promise<File> => {
    const outDoc = await PDFDocument.create();
    const { pageW, pageH, cols, rows } = cfg;
    const cellW = (pageW - marginPt * 2 - gapPt * (cols - 1)) / cols;
    const cellH = (pageH - marginPt * 2 - gapPt * (rows - 1)) / rows;

    // Cache loaded source PDFDocuments so multi-page PDFs aren't parsed repeatedly
    const pdfCache = new Map<Uint8Array, PDFDocument>();

    for (const group of sheets) {
      const page = outDoc.addPage([pageW, pageH]);

      for (let slot = 0; slot < group.length; slot++) {
        const tile = group[slot];
        const col = slot % cols;
        const row = Math.floor(slot / cols);
        const cellX = marginPt + col * (cellW + gapPt);
        // PDF origin is bottom-left, so top row is near pageH
        const cellY = pageH - marginPt - (row + 1) * cellH - row * gapPt;

        if (tile.kind === 'pdf' && tile.pdfBytes && tile.pageIndex !== undefined) {
          let srcDoc = pdfCache.get(tile.pdfBytes);
          if (!srcDoc) {
            const loaded = await loadEditablePdfDocument(tile.pdfBytes, {
              scale: 2.2,
              maxSidePx: 2200,
              jpegQuality: 0.93,
            });
            srcDoc = loaded.pdfDoc;
            pdfCache.set(tile.pdfBytes, srcDoc);
          }
          const srcPage = srcDoc.getPage(tile.pageIndex);
          const embedded = await outDoc.embedPage(srcPage);
          const drawLayout = computeRotatedEmbeddedPageLayout(
            embedded.width,
            embedded.height,
            srcPage.getRotation().angle,
            cellX,
            cellY,
            cellW,
            cellH
          );
          page.drawPage(embedded, {
            x: drawLayout.x,
            y: drawLayout.y,
            width: drawLayout.width,
            height: drawLayout.height,
            ...(drawLayout.rotateDeg !== 0 ? { rotate: degrees(drawLayout.rotateDeg) } : {}),
          });
        } else if (tile.kind === 'image' && tile.imageFile) {
          const { bytes, width, height } = await imageFileToJpgBytes(tile.imageFile);
          const jpg = await outDoc.embedJpg(bytes);
          const scale = Math.min(cellW / Math.max(1, width), cellH / Math.max(1, height));
          const dw = width * scale;
          const dh = height * scale;
          page.drawImage(jpg, {
            x: cellX + (cellW - dw) / 2,
            y: cellY + (cellH - dh) / 2,
            width: dw,
            height: dh,
          });
        }
      }

      // Draw crisp dashed scissors cutting lines between slots
      if (cutLines) {
        const lineColor = rgb(0.62, 0.66, 0.72);
        for (let c = 1; c < cols; c++) {
          const gx = marginPt + c * cellW + (c - 0.5) * gapPt;
          page.drawLine({
            start: { x: gx, y: 12 },
            end: { x: gx, y: pageH - 12 },
            thickness: 0.75,
            color: lineColor,
            dashArray: [5, 4],
          });
        }
        for (let r = 1; r < rows; r++) {
          const gy = pageH - marginPt - r * cellH - (r - 0.5) * gapPt;
          page.drawLine({
            start: { x: 12, y: gy },
            end: { x: pageW - 12, y: gy },
            thickness: 0.75,
            color: lineColor,
            dashArray: [5, 4],
          });
        }
      }
    }

    const bytes = await outDoc.save({ useObjectStreams: true });
    return new File(
      [bytes as BlobPart],
      `ZeroDrop-Invoices-${layout}-${sheets.length}pages.pdf`,
      { type: 'application/pdf' }
    );
  };

  const handleExportPdf = async () => {
    if (tiles.length === 0 || exporting) return;
    setExporting(true);
    setError(null);
    try {
      const file = await buildImposedPdfFile();
      downloadBlob(file, file.name);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setExporting(false);
    }
  };

  return (
    <div className="space-y-5">
      <input
        ref={addInputRef}
        type="file"
        accept="application/pdf,.pdf,image/png,image/jpeg,image/webp"
        multiple
        onChange={(e) => {
          const files = Array.from(e.target.files || []);
          if (files.length > 0) void ingestFiles(files);
          e.target.value = '';
        }}
        className="hidden"
      />

      {error && (
        <div className="rounded-xl border border-rose-500/25 bg-rose-500/10 px-4 py-2.5 text-xs text-rose-700 dark:text-rose-300">
          {error}
        </div>
      )}

      {tiles.length === 0 ? (
        <div className="mx-auto max-w-3xl">
          {loading ? (
            <div className="zd-panel flex min-h-[260px] items-center justify-center gap-2 text-sm text-slate-600 dark:text-slate-300">
              <Loader2 className="h-5 w-5 animate-spin text-blue-500" />
              <span>{locale === 'zh' ? '正在解析电子发票 PDF...' : 'Parsing invoice files...'}</span>
            </div>
          ) : (
            <FileDropArea
              accept="application/pdf,.pdf,image/png,image/jpeg,image/webp"
              multiple
              onFiles={(files) => void ingestFiles(files)}
              title={
                locale === 'zh'
                  ? '批量拖入电子发票 PDF / 行程单图片，一键拼版打印'
                  : 'Drop electronic invoice PDFs or receipt images to arrange on A4'
              }
              subtitle={
                locale === 'zh'
                  ? '支持国税电子发票 2合1（上下）/ 4合1（四宫格）矢量无损合并 · 自动加裁剪虚线 · 打印报销省一半纸'
                  : 'Vector-sharp A4 2-in-1 or 4-in-1 PDF imposition · Optional dashed scissors cut lines · 100% local'
              }
            />
          )}
        </div>
      ) : (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
          {/* Left: Live A4 Print Sheet Previews */}
          <div className="space-y-4 lg:col-span-8">
            <div className="zd-panel p-4 sm:p-5">
              <div className="mb-3.5 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <Printer className="h-4 w-4 text-blue-500" />
                  <h3 className="text-xs font-bold text-slate-900 dark:text-white sm:text-sm">
                    {locale === 'zh'
                      ? `A4 拼版打印预览（共 ${tiles.length} 张发票 → ${sheets.length} 张 A4 纸）`
                      : `A4 Print Preview (${tiles.length} invoices → ${sheets.length} sheets)`}
                  </h3>
                </div>
                <button
                  type="button"
                  onClick={() => addInputRef.current?.click()}
                  className="inline-flex items-center gap-1 rounded-xl bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700"
                >
                  <Plus className="h-3.5 w-3.5" />
                  <span>{locale === 'zh' ? '继续添加发票' : 'Add Invoices'}</span>
                </button>
              </div>

              {loading && (
                <div className="mb-3 flex items-center gap-2 text-xs text-blue-600 dark:text-blue-400">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  <span>{locale === 'zh' ? '正在解析新加入的发票...' : 'Loading more invoices...'}</span>
                </div>
              )}

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2">
                {sheets.map((group, sheetIdx) => (
                  <div key={sheetIdx} className="space-y-1.5">
                    <div
                      className={`relative mx-auto overflow-hidden rounded-xl border border-slate-300 bg-white p-3 shadow-md dark:border-white/15 ${
                        layout === 'a4-2h' ? 'aspect-[297/210]' : 'aspect-[210/297]'
                      }`}
                    >
                      <div
                        className="grid h-full w-full gap-2"
                        style={{
                          gridTemplateColumns: `repeat(${cfg.cols}, minmax(0, 1fr))`,
                          gridTemplateRows: `repeat(${cfg.rows}, minmax(0, 1fr))`,
                        }}
                      >
                        {Array.from({ length: cfg.perSheet }).map((_, slotIdx) => {
                          const tile = group[slotIdx];
                          return (
                            <div
                              key={slotIdx}
                              className="flex items-center justify-center overflow-hidden rounded border border-slate-200/70 bg-slate-50/50 p-1"
                            >
                              {tile ? (
                                <img
                                  src={tile.thumbUrl}
                                  alt={tile.label}
                                  className="max-h-full max-w-full object-contain"
                                />
                              ) : (
                                <span className="text-[10px] text-slate-500 dark:text-slate-400">
                                  {locale === 'zh' ? '空位' : 'Empty'}
                                </span>
                              )}
                            </div>
                          );
                        })}
                      </div>

                      {/* Cut lines visual indicator */}
                      {cutLines && cfg.rows === 2 && (
                        <div className="pointer-events-none absolute inset-x-2 top-1/2 border-t border-dashed border-slate-400/80" />
                      )}
                      {cutLines && cfg.cols === 2 && (
                        <div className="pointer-events-none absolute inset-y-2 left-1/2 border-l border-dashed border-slate-400/80" />
                      )}
                    </div>
                    <p className="text-center font-mono text-[11px] text-slate-500">
                      {locale === 'zh' ? `第 ${sheetIdx + 1} 张 A4 纸` : `A4 Sheet #${sheetIdx + 1}`}
                    </p>
                  </div>
                ))}
              </div>
            </div>

            {/* Invoice Tile Queue (Reorder / Delete) */}
            <div className="zd-panel p-4">
              <div className="mb-2.5 flex items-center justify-between">
                <span className="text-xs font-bold text-slate-700 dark:text-slate-200">
                  {locale === 'zh' ? '已载入发票顺序' : 'Loaded Invoices'}
                </span>
                <button
                  type="button"
                  onClick={clearAllTiles}
                  className="text-xs text-slate-500 hover:text-rose-500 dark:text-slate-400"
                >
                  {locale === 'zh' ? '清空全部' : 'Clear All'}
                </button>
              </div>
              <div className="max-h-56 space-y-1.5 overflow-y-auto pr-1">
                {tiles.map((tile, idx) => (
                  <div
                    key={tile.id}
                    className="flex items-center justify-between gap-2 rounded-xl border border-slate-900/[0.08] bg-well-light/60 px-3 py-2 dark:border-white/[0.08] dark:bg-well-dark"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="font-mono text-[11px] font-bold text-blue-600 dark:text-blue-400">
                        #{idx + 1}
                      </span>
                      <FileText className="h-3.5 w-3.5 shrink-0 text-slate-400" />
                      <span className="truncate text-xs font-medium text-slate-800 dark:text-slate-200">
                        {tile.label}
                      </span>
                    </div>
                    <div className="flex shrink-0 items-center gap-0.5">
                      <button
                        type="button"
                        disabled={idx === 0}
                        onClick={() => moveTile(idx, -1)}
                        className="rounded p-1 text-slate-500 hover:bg-slate-200 disabled:opacity-25 dark:hover:bg-white/10"
                      >
                        <ArrowUp className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={idx === tiles.length - 1}
                        onClick={() => moveTile(idx, 1)}
                        className="rounded p-1 text-slate-500 hover:bg-slate-200 disabled:opacity-25 dark:hover:bg-white/10"
                      >
                        <ArrowDown className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() => removeTile(tile.id)}
                        className="rounded p-1 text-slate-500 hover:text-rose-500 dark:text-slate-400"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>
            </div>
          </div>

          {/* Right Layout Controls & Export */}
          <div className="space-y-4 lg:col-span-4">
            <div className="zd-panel space-y-5 p-4 sm:p-5">
              <div>
                <p className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200">
                  <LayoutGrid className="h-3.5 w-3.5 text-blue-500" />
                  <span>{locale === 'zh' ? 'A4 拼版方式' : 'A4 Imposition Layout'}</span>
                </p>
                <div className="space-y-1.5">
                  {(
                    [
                      {
                        id: 'a4-2v',
                        zh: 'A4 纵向 2 合 1（上下排，国税发票首选）',
                        en: 'A4 Portrait 2-in-1 (Top & Bottom)',
                      },
                      {
                        id: 'a4-2h',
                        zh: 'A4 横向 2 合 1（左右排）',
                        en: 'A4 Landscape 2-in-1 (Side by Side)',
                      },
                      {
                        id: 'a4-4',
                        zh: 'A4 纵向 4 合 1（2×2 火车票/小票）',
                        en: 'A4 Portrait 4-in-1 (2×2 Grid)',
                      },
                    ] as const
                  ).map((opt) => (
                    <button
                      key={opt.id}
                      type="button"
                      onClick={() => setLayout(opt.id)}
                      className={`w-full rounded-xl border px-3 py-2.5 text-left text-xs font-semibold transition-colors ${
                        layout === opt.id
                          ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:border-blue-400 dark:text-blue-200'
                          : 'border-slate-900/10 bg-well-light/70 text-slate-700 dark:border-white/10 dark:bg-well-dark dark:text-slate-300'
                      }`}
                    >
                      {locale === 'zh' ? opt.zh : opt.en}
                    </button>
                  ))}
                </div>
              </div>

              <label className="flex cursor-pointer items-center justify-between rounded-xl border border-slate-900/[0.08] bg-well-light/60 px-3 py-2.5 text-xs font-medium text-slate-700 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-200">
                <span className="flex items-center gap-1.5">
                  <Scissors className="h-3.5 w-3.5 text-blue-500" />
                  <span>{locale === 'zh' ? '绘制裁剪虚线（方便裁开）' : 'Draw Dashed Cut Lines'}</span>
                </span>
                <input
                  type="checkbox"
                  checked={cutLines}
                  onChange={(e) => setCutLines(e.target.checked)}
                  className="h-4 w-4 rounded text-blue-600"
                />
              </label>

              <div className="space-y-3">
                <div>
                  <div className="mb-1 flex justify-between text-xs text-slate-500">
                    <span>{locale === 'zh' ? '页面外边距' : 'Page Margin'}</span>
                    <span className="font-mono">{marginPt} pt</span>
                  </div>
                  <input
                    type="range"
                    min={8}
                    max={40}
                    step={2}
                    value={marginPt}
                    onChange={(e) => setMarginPt(Number(e.target.value))}
                    className="zd-range"
                  />
                </div>
                <div>
                  <div className="mb-1 flex justify-between text-xs text-slate-500">
                    <span>{locale === 'zh' ? '发票间距' : 'Invoice Gap'}</span>
                    <span className="font-mono">{gapPt} pt</span>
                  </div>
                  <input
                    type="range"
                    min={8}
                    max={36}
                    step={2}
                    value={gapPt}
                    onChange={(e) => setGapPt(Number(e.target.value))}
                    className="zd-range"
                  />
                </div>
              </div>

              <div className="space-y-2.5 border-t border-slate-900/[0.07] pt-4 dark:border-white/[0.07]">
                <button
                  type="button"
                  disabled={exporting}
                  onClick={() => void handleExportPdf()}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-sm font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:opacity-50"
                >
                  {exporting ? <Loader2 className="h-4 w-4 animate-spin" /> : <FileDown className="h-4 w-4" />}
                  <span>
                    {locale === 'zh'
                      ? `导出矢量拼版 PDF（${sheets.length} 张 A4）`
                      : `Export Print-Ready PDF (${sheets.length}p)`}
                  </span>
                </button>
                <MobileSaveToVaultButton
                  sourceToolId="invoice-layout"
                  disabled={exporting}
                  className="w-full"
                  getFiles={async () => {
                    const pdf = await buildImposedPdfFile();
                    return [{ blob: pdf, filename: pdf.name }];
                  }}
                />

                <NextToolHandoff
                  targetToolIds={['pdf-watermark', 'pdf-sign-protect', 'pdf-compressor']}
                  disabled={exporting}
                  getFiles={async () => [await buildImposedPdfFile()]}
                  onHandoffToTool={onHandoffToTool}
                />
              </div>
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
