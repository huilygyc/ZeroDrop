import React, { useCallback, useRef, useState } from 'react';
import { PDFDocument } from 'pdf-lib';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  FilePlus2,
  GripVertical,
  Loader2,
  RotateCcw,
  RotateCw,
  Trash2,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import { downloadBlob, formatBytes } from '../../lib/format';
import { readJpegExifOrientation } from '../../lib/metadataScrubber';
import { FileDropArea } from '../../components/FileDropArea';
import { MobileSaveToVaultButton } from '../../components/MobileSaveToVaultButton';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';

type PageSizeOpt = 'a4' | 'letter' | 'fit';
type OrientationOpt = 'auto' | 'portrait' | 'landscape';
type MarginOpt = 0 | 18 | 36;

interface ImagePageItem {
  id: string;
  file: File;
  url: string;
  rotation: number; // 0 | 90 | 180 | 270
}

const PAGE_DIMENSIONS: Record<'a4' | 'letter', [number, number]> = {
  a4: [595.28, 841.89],
  letter: [612, 792],
};

async function decodeImageSource(
  file: File
): Promise<{ source: CanvasImageSource; width: number; height: number; release: () => void }> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(file);
      return {
        source: bitmap,
        width: bitmap.width,
        height: bitmap.height,
        release: () => bitmap.close(),
      };
    } catch {
      // Fallback to HTMLImageElement below (older Android WebView or unusual EXIF/PNG)
    }
  }
  const url = URL.createObjectURL(file);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error(`Failed to decode image: ${file.name}`));
      el.src = url;
    });
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      release: () => URL.revokeObjectURL(url),
    };
  } catch (err) {
    URL.revokeObjectURL(url);
    throw err;
  }
}

async function prepareImageForPdf(
  file: File,
  rotation: number
): Promise<{ bytes: Uint8Array; isPng: boolean; width: number; height: number }> {
  // Sniff magic bytes so Android content:// uploads with empty file.type preserve PNG transparency & JPEG lossless fast-path
  const header = new Uint8Array(await file.slice(0, 8).arrayBuffer());
  const isPngMagic =
    header.length >= 4 &&
    header[0] === 0x89 &&
    header[1] === 0x50 &&
    header[2] === 0x4e &&
    header[3] === 0x47;
  const isJpegMagic = header.length >= 2 && header[0] === 0xff && header[1] === 0xd8;
  const isPng = isPngMagic || (!isJpegMagic && file.type === 'image/png');
  const isJpeg = isJpegMagic || (!isPngMagic && file.type === 'image/jpeg');

  const decoded = await decodeImageSource(file);
  try {
    const rotated = rotation === 90 || rotation === 270;
    const outW = rotated ? decoded.height : decoded.width;
    const outH = rotated ? decoded.width : decoded.height;

    // Fast lossless path ONLY when user didn't rotate AND JPEG has upright EXIF Orientation === 1
    // (Portrait phone JPEGs have EXIF Orientation 6/8; embedding raw bytes without baking rotation produces sideways squished pages!)
    if (rotation === 0 && (isJpeg || isPng)) {
      const bytes = new Uint8Array(await file.arrayBuffer());
      if (isPng || readJpegExifOrientation(bytes) === 1) {
        return { bytes, isPng, width: outW, height: outH };
      }
    }

    const canvas = document.createElement('canvas');
    canvas.width = outW;
    canvas.height = outH;
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        throw new Error('Canvas 2D context unavailable');
      }

      if (!isPng) {
        // Fill opaque white background so transparent WebP/AVIF/GIF never turn solid black in JPEG
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, outW, outH);
      }

      ctx.save();
      ctx.translate(outW / 2, outH / 2);
      ctx.rotate((rotation * Math.PI) / 180);
      ctx.drawImage(decoded.source, -decoded.width / 2, -decoded.height / 2);
      ctx.restore();

      const blob = await new Promise<Blob>((resolve, reject) => {
        canvas.toBlob(
          (b) => (b ? resolve(b) : reject(new Error('Image conversion failed'))),
          isPng ? 'image/png' : 'image/jpeg',
          isPng ? undefined : 0.92
        );
      });

      return {
        bytes: new Uint8Array(await blob.arrayBuffer()),
        isPng,
        width: outW,
        height: outH,
      };
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  } finally {
    decoded.release();
  }
}

export default function ImagesToPdfTool({
  initialFiles,
  onConsumeInitialFiles,
}: ToolComponentProps) {
  const { locale, t } = useLanguage();
  const [items, setItems] = useState<ImagePageItem[]>([]);
  const [pageSize, setPageSize] = useState<PageSizeOpt>('a4');
  const [orientation, setOrientation] = useState<OrientationOpt>('auto');
  const [margin, setMargin] = useState<MarginOpt>(18);
  const [building, setBuilding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [dragIdx, setDragIdx] = useState<number | null>(null);
  const [dragOverIdx, setDragOverIdx] = useState<number | null>(null);

  const itemsRef = useRef<ImagePageItem[]>([]);
  itemsRef.current = items;
  const addInputRef = useRef<HTMLInputElement>(null);

  useUnmountCleanup(() => {
    for (const item of itemsRef.current) URL.revokeObjectURL(item.url);
  });

  const addFiles = useCallback((incoming: File[]) => {
    const valid = incoming.filter(
      (f) => f.type.startsWith('image/') || /\.(png|jpe?g|webp|bmp|avif)$/i.test(f.name)
    );
    if (valid.length === 0) return;

    const created: ImagePageItem[] = valid.map((file) => ({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      file,
      url: URL.createObjectURL(file),
      rotation: 0,
    }));

    setItems((prev) => [...prev, ...created]);
    setError(null);
  }, []);

  useInitialFiles(initialFiles, onConsumeInitialFiles, addFiles);

  const rotateItem = (id: string, delta: number) => {
    setItems((prev) =>
      prev.map((i) => (i.id === id ? { ...i, rotation: (i.rotation + delta + 360) % 360 } : i))
    );
  };

  const removeItem = (id: string) => {
    const target = itemsRef.current.find((i) => i.id === id);
    setItems((prev) => prev.filter((i) => i.id !== id));
    if (target) setTimeout(() => URL.revokeObjectURL(target.url), 200);
  };

  const reorder = (from: number, to: number) => {
    if (from === to) return;
    setItems((prev) => {
      const next = [...prev];
      const [moved] = next.splice(from, 1);
      next.splice(to, 0, moved);
      return next;
    });
  };

  const clearAll = () => {
    for (const i of itemsRef.current) URL.revokeObjectURL(i.url);
    setItems([]);
    setError(null);
  };

  const buildPdfBlob = async (): Promise<Blob> => {
    const pdfDoc = await PDFDocument.create();

    for (const item of items) {
      const prepared = await prepareImageForPdf(item.file, item.rotation);
      const embedded = prepared.isPng
        ? await pdfDoc.embedPng(prepared.bytes)
        : await pdfDoc.embedJpg(prepared.bytes);

      let pageW: number;
      let pageH: number;

      if (pageSize === 'fit') {
        const scale = Math.min(1, 1200 / Math.max(prepared.width, prepared.height));
        pageW = prepared.width * scale + margin * 2;
        pageH = prepared.height * scale + margin * 2;
      } else {
        const [shortSide, longSide] = PAGE_DIMENSIONS[pageSize];
        const isLandscape =
          orientation === 'landscape' ||
          (orientation === 'auto' && prepared.width > prepared.height);
        pageW = isLandscape ? longSide : shortSide;
        pageH = isLandscape ? shortSide : longSide;
      }

      const page = pdfDoc.addPage([pageW, pageH]);
      const availW = Math.max(10, pageW - margin * 2);
      const availH = Math.max(10, pageH - margin * 2);
      const fitScale = Math.min(availW / prepared.width, availH / prepared.height);
      const drawW = prepared.width * fitScale;
      const drawH = prepared.height * fitScale;

      page.drawImage(embedded, {
        x: (pageW - drawW) / 2,
        y: (pageH - drawH) / 2,
        width: drawW,
        height: drawH,
      });
    }

    const pdfBytes = await pdfDoc.save({ useObjectStreams: true });
    return new Blob([pdfBytes as BlobPart], { type: 'application/pdf' });
  };

  const handleBuildPdf = async () => {
    if (items.length === 0) return;
    setBuilding(true);
    setError(null);

    try {
      const blob = await buildPdfBlob();
      downloadBlob(blob, `zerodrop-images-${items.length}-pages.pdf`);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBuilding(false);
    }
  };

  if (items.length === 0) {
    return (
      <div className="mx-auto max-w-3xl">
        <FileDropArea
          accept="image/png,image/jpeg,image/webp,image/bmp,image/avif"
          multiple
          onFiles={addFiles}
          title={t.common.dropOrClick}
          subtitle={
            locale === 'zh'
              ? '批量拖入多张发票、扫描件、证件照或截图 · 支持拖拽排序、单张旋转，一键合成 A4 / 自适应 PDF'
              : 'Drop multiple PNG, JPG, or WebP images · Drag to reorder, rotate, and export a clean A4, Letter, or Fit-to-Image PDF'
          }
        />
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      {/* Left Reorderable Image Grid */}
      <div className="space-y-4 lg:col-span-8">
        <div className="zd-panel p-4">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div>
              <p className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
                {locale === 'zh'
                  ? `已添加 ${items.length} 张图片（拖拽调整顺序）`
                  : `${items.length} images (drag to reorder)`}
              </p>
            </div>
            <div className="flex items-center gap-2">
              <input
                ref={addInputRef}
                type="file"
                accept="image/png,image/jpeg,image/webp,image/bmp,image/avif"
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
                className="inline-flex items-center gap-1.5 rounded-lg border border-slate-900/10 bg-well-light px-3 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
              >
                <FilePlus2 className="h-3.5 w-3.5 text-blue-500" />
                <span>{t.common.addMore}</span>
              </button>
              <button
                type="button"
                onClick={clearAll}
                className="inline-flex items-center gap-1 rounded-lg px-2.5 py-1.5 text-xs font-medium text-slate-500 hover:bg-rose-500/10 hover:text-rose-500"
              >
                <Trash2 className="h-3.5 w-3.5" />
                <span>{t.common.clear}</span>
              </button>
            </div>
          </div>

          {error && (
            <div className="mb-3 rounded-xl border border-rose-500/30 bg-rose-500/[0.08] p-3 text-xs text-rose-700 dark:text-rose-300">
              {error}
            </div>
          )}

          <div className="grid grid-cols-2 gap-3 sm:grid-cols-3">
            {items.map((item, idx) => (
              <div
                key={item.id}
                draggable
                onDragStart={() => setDragIdx(idx)}
                onDragOver={(e: React.DragEvent) => {
                  e.preventDefault();
                  setDragOverIdx(idx);
                }}
                onDragLeave={() => setDragOverIdx((cur) => (cur === idx ? null : cur))}
                onDrop={(e: React.DragEvent) => {
                  e.preventDefault();
                  if (dragIdx !== null) reorder(dragIdx, idx);
                  setDragIdx(null);
                  setDragOverIdx(null);
                }}
                onDragEnd={() => {
                  setDragIdx(null);
                  setDragOverIdx(null);
                }}
                className={`flex flex-col rounded-xl border bg-well-light/50 p-2.5 transition-all dark:bg-well-dark/70 ${
                  dragOverIdx === idx
                    ? 'scale-[1.02] border-blue-500 ring-2 ring-blue-500/30'
                    : 'border-slate-900/[0.07] dark:border-white/[0.08]'
                }`}
              >
                <div className="mb-2 flex items-center justify-between text-xs font-mono font-semibold text-slate-500">
                  <span>#{idx + 1}</span>
                  <div className="flex items-center gap-0.5">
                    {items.length > 1 && (
                      <>
                        <button
                          type="button"
                          disabled={idx === 0}
                          onClick={() => reorder(idx, idx - 1)}
                          title={locale === 'zh' ? '前移一张' : 'Move earlier'}
                          className="rounded p-0.5 text-slate-500 hover:bg-slate-200/70 disabled:opacity-25 dark:text-slate-400 dark:hover:bg-white/10"
                        >
                          <ChevronLeft className="h-3.5 w-3.5" />
                        </button>
                        <button
                          type="button"
                          disabled={idx === items.length - 1}
                          onClick={() => reorder(idx, idx + 1)}
                          title={locale === 'zh' ? '后移一张' : 'Move later'}
                          className="rounded p-0.5 text-slate-500 hover:bg-slate-200/70 disabled:opacity-25 dark:text-slate-400 dark:hover:bg-white/10"
                        >
                          <ChevronRight className="h-3.5 w-3.5" />
                        </button>
                      </>
                    )}
                    <GripVertical className="h-4 w-4 cursor-grab text-slate-400" />
                  </div>
                </div>

                <div className="flex aspect-[3/4] items-center justify-center overflow-hidden rounded-lg border border-slate-900/[0.06] bg-white p-1.5 dark:border-white/[0.06] dark:bg-[#13151A]">
                  <img
                    src={item.url}
                    alt={item.file.name}
                    draggable={false}
                    style={{ transform: `rotate(${item.rotation}deg)` }}
                    className="max-h-full max-w-full rounded object-contain transition-transform duration-200"
                  />
                </div>

                <div className="mt-2 flex items-center justify-between gap-1">
                  <span className="truncate text-[10px] text-slate-500" title={item.file.name}>
                    {formatBytes(item.file.size)}
                  </span>
                  <div className="flex items-center gap-0.5">
                    <button
                      type="button"
                      onClick={() => rotateItem(item.id, -90)}
                      className="rounded p-1 text-slate-500 hover:bg-slate-200/70 dark:hover:bg-white/10"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => rotateItem(item.id, 90)}
                      className="rounded p-1 text-slate-500 hover:bg-slate-200/70 dark:hover:bg-white/10"
                    >
                      <RotateCw className="h-3.5 w-3.5" />
                    </button>
                    <button
                      type="button"
                      onClick={() => removeItem(item.id)}
                      className="rounded p-1 text-slate-400 hover:bg-rose-500/10 hover:text-rose-500"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                </div>
              </div>
            ))}
          </div>
        </div>
      </div>

      {/* Right PDF Layout Settings */}
      <div className="lg:col-span-4">
        <div className="zd-panel space-y-5 p-5">
          <div>
            <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
              {locale === 'zh' ? '纸张尺寸' : 'Page Size'}
            </p>
            <div className="grid grid-cols-3 gap-1.5">
              {(
                [
                  { id: 'a4', label: 'A4' },
                  { id: 'letter', label: 'Letter' },
                  { id: 'fit', label: locale === 'zh' ? '适应原图' : 'Fit Image' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setPageSize(opt.id)}
                  className={`rounded-lg border px-2 py-2 text-xs font-semibold transition-colors ${
                    pageSize === opt.id
                      ? 'border-blue-600 bg-blue-600 text-white'
                      : 'border-slate-900/[0.08] bg-well-light text-slate-700 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {pageSize !== 'fit' && (
            <div>
              <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
                {locale === 'zh' ? '页面方向' : 'Orientation'}
              </p>
              <div className="grid grid-cols-3 gap-1.5">
                {(
                  [
                    { id: 'auto', label: locale === 'zh' ? '智能自动' : 'Auto' },
                    { id: 'portrait', label: locale === 'zh' ? '竖向' : 'Portrait' },
                    { id: 'landscape', label: locale === 'zh' ? '横向' : 'Landscape' },
                  ] as const
                ).map((opt) => (
                  <button
                    key={opt.id}
                    type="button"
                    onClick={() => setOrientation(opt.id)}
                    className={`rounded-lg border px-2 py-2 text-xs font-medium transition-colors ${
                      orientation === opt.id
                        ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:border-blue-400 dark:bg-blue-500/20 dark:text-blue-300'
                        : 'border-slate-900/[0.08] bg-well-light text-slate-600 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-400'
                    }`}
                  >
                    {opt.label}
                  </button>
                ))}
              </div>
            </div>
          )}

          <div>
            <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
              {locale === 'zh' ? '页边距' : 'Page Margins'}
            </p>
            <div className="grid grid-cols-3 gap-1.5">
              {(
                [
                  { value: 0, label: locale === 'zh' ? '无边距' : 'None' },
                  { value: 18, label: locale === 'zh' ? '紧凑' : 'Small' },
                  { value: 36, label: locale === 'zh' ? '标准' : 'Normal' },
                ] as const
              ).map((m) => (
                <button
                  key={m.value}
                  type="button"
                  onClick={() => setMargin(m.value)}
                  className={`rounded-lg border px-2 py-2 text-xs font-medium transition-colors ${
                    margin === m.value
                      ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:border-blue-400 dark:bg-blue-500/20 dark:text-blue-300'
                      : 'border-slate-900/[0.08] bg-well-light text-slate-600 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-400'
                  }`}
                >
                  {m.label}
                </button>
              ))}
            </div>
          </div>

          <div className="space-y-2">
            <button
              type="button"
              disabled={building}
              onClick={() => void handleBuildPdf()}
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-sm font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:opacity-50 dark:bg-emerald-500 dark:hover:bg-emerald-600"
            >
              {building ? (
                <Loader2 className="h-4 w-4 animate-spin" />
              ) : (
                <Download className="h-4 w-4" />
              )}
              <span>
                {locale === 'zh'
                  ? `合成并下载 PDF（${items.length} 页）`
                  : `Export PDF (${items.length} ${items.length === 1 ? 'page' : 'pages'})`}
              </span>
            </button>
            <MobileSaveToVaultButton
              sourceToolId="images-to-pdf"
              disabled={building}
              className="w-full"
              getFiles={async () => {
                const blob = await buildPdfBlob();
                return [{ blob, filename: `zerodrop-images-${items.length}-pages.pdf` }];
              }}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
