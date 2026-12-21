import { useCallback, useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import {
  Archive,
  Camera,
  CheckCircle2,
  Clock,
  Download,
  Loader2,
  MapPin,
  Plus,
  ShieldAlert,
  ShieldCheck,
  Sparkles,
  Trash2,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import { scrubImageMetadata, type ScrubResult } from '../../lib/metadataScrubber';
import { downloadBlob, formatBytes, getBaseName, getFileExtension } from '../../lib/format';
import { FileDropArea } from '../../components/FileDropArea';
import { MobileSaveToVaultButton } from '../../components/MobileSaveToVaultButton';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';

interface ParsedExifSummary {
  hasGps: boolean;
  latitude?: number;
  longitude?: number;
  altitude?: number;
  camera?: string;
  lens?: string;
  software?: string;
  takenAt?: string;
  tagCount: number;
  rawEntries: Array<[string, string]>;
}

interface PhotoItem {
  id: string;
  file: File;
  url: string;
  scanning: boolean;
  exif: ParsedExifSummary | null;
  scrubbed?: ScrubResult;
  verifiedClean?: boolean;
  scrubbing: boolean;
  error?: string;
}

function formatTagValue(val: unknown): string {
  if (val instanceof Date) return val.toLocaleString();
  if (val instanceof Uint8Array || ArrayBuffer.isView(val)) {
    return `[Binary ${(val as ArrayBufferView).byteLength} B]`;
  }
  if (Array.isArray(val)) return val.slice(0, 6).join(', ');
  if (typeof val === 'object' && val !== null) return JSON.stringify(val);
  return String(val);
}

async function inspectPhotoExif(file: File): Promise<ParsedExifSummary> {
  try {
    const exifr = await import('exifr');
    const [allTags, gps] = await Promise.all([
      exifr
        .parse(file, {
          ihdr: false,
          jfif: false,
          icc: false,
          tiff: true,
          exif: true,
          gps: true,
          iptc: true,
          xmp: true,
        })
        .catch(() => null),
      exifr.gps(file).catch(() => null),
    ]);

    const entries: Array<[string, string]> = [];
    if (allTags && typeof allTags === 'object') {
      for (const [k, v] of Object.entries(allTags as Record<string, unknown>)) {
        if (k === 'errors' || v === undefined || v === null) continue;
        if (k === 'MakerNote' || k === 'UserComment') {
          entries.push([k, '[Present — will be scrubbed]']);
        } else {
          entries.push([k, formatTagValue(v).slice(0, 140)]);
        }
      }
    }

    const record = (allTags || {}) as Record<string, unknown>;
    const make = record.Make ? String(record.Make).trim() : '';
    const model = record.Model ? String(record.Model).trim() : '';
    const camera = [make, model && !model.startsWith(make) ? model : '']
      .filter(Boolean)
      .join(' ')
      .trim() || model || undefined;

    const takenRaw = record.DateTimeOriginal || record.CreateDate || record.ModifyDate;
    const takenAt = takenRaw ? formatTagValue(takenRaw) : undefined;
    const lat = gps?.latitude ?? (typeof record.latitude === 'number' ? record.latitude : undefined);
    const lng = gps?.longitude ?? (typeof record.longitude === 'number' ? record.longitude : undefined);

    return {
      hasGps: typeof lat === 'number' && typeof lng === 'number',
      latitude: lat,
      longitude: lng,
      altitude: typeof record.GPSAltitude === 'number' ? Math.round(record.GPSAltitude) : undefined,
      camera,
      lens: record.LensModel ? String(record.LensModel) : undefined,
      software: record.Software ? String(record.Software) : undefined,
      takenAt,
      tagCount: entries.length,
      rawEntries: entries,
    };
  } catch {
    return { hasGps: false, tagCount: 0, rawEntries: [] };
  }
}

export default function ExifScrubberTool({
  initialFiles,
  onConsumeInitialFiles,
}: ToolComponentProps) {
  const { locale, t } = useLanguage();
  const [items, setItems] = useState<PhotoItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [zipping, setZipping] = useState(false);

  const itemsRef = useRef<PhotoItem[]>([]);
  itemsRef.current = items;
  const addInputRef = useRef<HTMLInputElement>(null);

  useUnmountCleanup(() => {
    for (const item of itemsRef.current) URL.revokeObjectURL(item.url);
  });

  const addFiles = useCallback((incoming: File[]) => {
    const valid = incoming.filter(
      (f) => f.type.startsWith('image/') || /\.(jpe?g|png|webp|avif)$/i.test(f.name)
    );
    if (valid.length === 0) return;

    const created: PhotoItem[] = valid.map((file) => ({
      id: `${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      file,
      url: URL.createObjectURL(file),
      scanning: true,
      exif: null,
      scrubbing: false,
    }));

    setItems((prev) => [...prev, ...created]);
    setSelectedId((prev) => prev ?? created[0].id);

    for (const entry of created) {
      void inspectPhotoExif(entry.file).then((exif) => {
        setItems((prev) =>
          prev.map((i) => (i.id === entry.id ? { ...i, scanning: false, exif } : i))
        );
      });
    }
  }, []);

  useInitialFiles(initialFiles, onConsumeInitialFiles, addFiles);

  const scrubItem = async (id: string) => {
    const target = itemsRef.current.find((i) => i.id === id);
    if (!target) return;
    setItems((prev) =>
      prev.map((i) => (i.id === id ? { ...i, scrubbing: true, error: undefined } : i))
    );

    try {
      const scrubbed = await scrubImageMetadata(target.file);
      // Independently re-verify scrubbed bytes with exifr
      const exifr = await import('exifr');
      const remaining = await exifr
        .parse(scrubbed.blob, {
          ihdr: false,
          jfif: false,
          icc: false,
          tiff: true,
          exif: true,
          gps: true,
          iptc: true,
          xmp: true,
        })
        .catch(() => null);
      const remainingCount = remaining
        ? Object.keys(remaining as Record<string, unknown>).filter((k) => k !== 'errors').length
        : 0;

      setItems((prev) =>
        prev.map((i) =>
          i.id === id
            ? { ...i, scrubbing: false, scrubbed, verifiedClean: remainingCount === 0, error: undefined }
            : i
        )
      );
    } catch (err) {
      const reason = err instanceof Error ? err.message : '';
      const msg =
        reason === 'ANIMATED_IMAGE'
          ? locale === 'zh'
            ? '该动图无法在不丢帧的情况下清理，已跳过以保护所有帧。'
            : 'This animation cannot be stripped without flattening frames, so it was skipped to protect all frames.'
          : locale === 'zh'
            ? '元数据清理失败，请检查文件是否损坏。'
            : 'Failed to scrub metadata. Please check whether the image file is valid.';
      setItems((prev) =>
        prev.map((i) => (i.id === id ? { ...i, scrubbing: false, error: msg } : i))
      );
    }
  };

  const scrubAll = async () => {
    for (const item of itemsRef.current) {
      if (!item.scrubbed) {
        await scrubItem(item.id);
      }
    }
  };

  const getCleanExt = (item: PhotoItem): string => {
    const mime = item.scrubbed?.blob.type;
    if (mime === 'image/png') return 'png';
    if (mime === 'image/webp') return 'webp';
    if (mime === 'image/jpeg') return 'jpg';
    return getFileExtension(item.file.name) || 'jpg';
  };

  const downloadOne = (item: PhotoItem) => {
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
      downloadBlob(blob, `zerodrop-privacy-clean-${ready.length}.zip`);
    } finally {
      setZipping(false);
    }
  };

  const removeItem = (id: string) => {
    const target = itemsRef.current.find((i) => i.id === id);
    setItems((prev) => {
      const next = prev.filter((i) => i.id !== id);
      if (selectedId === id) setSelectedId(next[0]?.id ?? null);
      return next;
    });
    if (target) setTimeout(() => URL.revokeObjectURL(target.url), 200);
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

  if (items.length === 0) {
    return (
      <div className="mx-auto max-w-3xl">
        <FileDropArea
          accept="image/jpeg,image/png,image/webp"
          multiple
          onFiles={addFiles}
          title={t.common.dropOrClick}
          subtitle={
            locale === 'zh'
              ? '检测手机照片隐藏的 GPS 定位坐标、相机型号与拍摄时间 · JPEG / PNG / WebP 100% 无损剥离二进制元数据，画质零损失'
              : 'Inspect hidden GPS coordinates, camera serials, and timestamps · 100% lossless binary EXIF/XMP/C2PA scrubbing for JPEG, PNG & WebP'
          }
        />
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      {/* Left Inspector View */}
      <div className="space-y-4 lg:col-span-8">
        {selected && (
          <div className="zd-panel space-y-4 p-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div className="flex min-w-0 items-center gap-3">
                <img
                  src={selected.url}
                  alt=""
                  className="h-14 w-14 shrink-0 rounded-xl border border-slate-900/10 object-cover dark:border-white/10"
                />
                <div className="min-w-0">
                  <p className="truncate text-sm font-bold text-slate-900 dark:text-white">
                    {selected.file.name}
                  </p>
                  <p className="font-mono text-xs text-slate-500 dark:text-slate-400">
                    {formatBytes(selected.file.size)}
                    {selected.scrubbed
                      ? ` → ${formatBytes(selected.scrubbed.blob.size)} (-${formatBytes(selected.scrubbed.removedBytes)})`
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
                    <span>{locale === 'zh' ? '下载脱敏原图' : 'Download Clean Photo'}</span>
                  </button>
                  <MobileSaveToVaultButton
                    sourceToolId="exif-scrubber"
                    blob={selected.scrubbed.blob}
                    filename={`${getBaseName(selected.file.name)}-clean.${getCleanExt(selected)}`}
                  />
                </div>
              ) : (
                <button
                  type="button"
                  disabled={selected.scrubbing}
                  onClick={() => void scrubItem(selected.id)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-50"
                >
                  {selected.scrubbing ? (
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  ) : (
                    <Sparkles className="h-3.5 w-3.5" />
                  )}
                  <span>{locale === 'zh' ? '一键无损抹除隐私' : 'Scrub Metadata Losslessly'}</span>
                </button>
              )}
            </div>

            {selected.error && (
              <div className="rounded-xl border border-rose-500/30 bg-rose-500/[0.08] p-3 text-xs text-rose-700 dark:text-rose-300">
                {selected.error}
              </div>
            )}

            {/* Scrubbed Verified Banner */}
            {selected.scrubbed && (
              <div className="flex flex-wrap items-center justify-between gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/[0.08] p-3.5 text-xs text-emerald-800 dark:text-emerald-200">
                <div className="flex items-center gap-2 font-semibold">
                  <ShieldCheck className="h-4 w-4 text-emerald-600 dark:text-emerald-400" />
                  <span>
                    {selected.verifiedClean
                      ? locale === 'zh'
                        ? '二次校验通过：0 条 EXIF / 0 条 GPS 残留'
                        : 'Re-verified clean: 0 EXIF / 0 GPS tags remaining'
                      : locale === 'zh'
                        ? '已清除所有隐私段'
                        : 'Privacy segments removed'}
                  </span>
                </div>
                <span className="rounded-md bg-emerald-600/15 px-2 py-0.5 font-mono text-[11px] font-semibold">
                  {selected.scrubbed.lossless
                    ? locale === 'zh'
                      ? '100% 无损二进制剥离'
                      : '100% Lossless Binary Strip'
                    : 'Re-encoded'}
                </span>
              </div>
            )}

            {/* Privacy Risk Cards */}
            {selected.scanning ? (
              <div className="flex items-center gap-2 py-8 text-xs text-slate-500">
                <Loader2 className="h-4 w-4 animate-spin text-blue-500" />
                <span>{locale === 'zh' ? '正在扫描图片隐藏元数据...' : 'Scanning hidden image metadata...'}</span>
              </div>
            ) : selected.exif ? (
              <div className="space-y-3">
                {/* GPS Alert */}
                {selected.exif.hasGps ? (
                  <div className="rounded-xl border border-rose-500/30 bg-rose-500/[0.08] p-4">
                    <div className="flex items-center gap-2 text-xs font-bold text-rose-700 dark:text-rose-300">
                      <MapPin className="h-4 w-4" />
                      <span>
                        {locale === 'zh'
                          ? '高危隐私警告：检测到精确 GPS 定位坐标！'
                          : 'High Privacy Risk: Exact GPS Location Embedded!'}
                      </span>
                    </div>
                    <p className="mt-1.5 font-mono text-xs text-rose-800 dark:text-rose-200">
                      Lat: {selected.exif.latitude?.toFixed(6)} , Lng:{' '}
                      {selected.exif.longitude?.toFixed(6)}
                      {selected.exif.altitude !== undefined
                        ? ` · Alt: ${selected.exif.altitude}m`
                        : ''}
                    </p>
                  </div>
                ) : (
                  <div className="flex items-center gap-2 rounded-xl border border-emerald-500/20 bg-emerald-500/[0.05] px-3.5 py-2.5 text-xs text-emerald-700 dark:text-emerald-300">
                    <CheckCircle2 className="h-4 w-4" />
                    <span>
                      {locale === 'zh'
                        ? '未检测到 GPS 经纬度信息'
                        : 'No GPS coordinates detected'}
                    </span>
                  </div>
                )}

                {/* Device & Timestamp Highlights */}
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
                  <div className="rounded-xl border border-slate-900/[0.07] bg-well-light/70 p-3 dark:border-white/[0.07] dark:bg-well-dark">
                    <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-500">
                      <Camera className="h-3.5 w-3.5" />
                      <span>{locale === 'zh' ? '拍摄设备' : 'Device / Camera'}</span>
                    </div>
                    <p className="mt-1 truncate text-xs font-semibold text-slate-900 dark:text-white">
                      {selected.exif.camera || (locale === 'zh' ? '无记录' : 'None')}
                    </p>
                  </div>

                  <div className="rounded-xl border border-slate-900/[0.07] bg-well-light/70 p-3 dark:border-white/[0.07] dark:bg-well-dark">
                    <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-500">
                      <Clock className="h-3.5 w-3.5" />
                      <span>{locale === 'zh' ? '拍摄时间' : 'Capture Date'}</span>
                    </div>
                    <p className="mt-1 truncate font-mono text-xs font-semibold text-slate-900 dark:text-white">
                      {selected.exif.takenAt || (locale === 'zh' ? '无记录' : 'None')}
                    </p>
                  </div>

                  <div className="rounded-xl border border-slate-900/[0.07] bg-well-light/70 p-3 dark:border-white/[0.07] dark:bg-well-dark">
                    <div className="flex items-center gap-1.5 text-[11px] font-medium text-slate-500">
                      <ShieldAlert className="h-3.5 w-3.5" />
                      <span>{locale === 'zh' ? '隐藏字段总数' : 'Metadata Tags'}</span>
                    </div>
                    <p className="mt-1 font-mono text-xs font-bold text-slate-900 dark:text-white">
                      {selected.exif.tagCount} {locale === 'zh' ? '项' : 'tags'}
                    </p>
                  </div>
                </div>

                {/* Raw EXIF Tags Table */}
                {selected.exif.rawEntries.length > 0 && (
                  <div className="max-h-64 overflow-y-auto rounded-xl border border-slate-900/[0.07] dark:border-white/[0.07]">
                    <table className="w-full text-left text-xs">
                      <thead className="sticky top-0 bg-well-light text-[11px] text-slate-500 dark:bg-[#171A21] dark:text-slate-400">
                        <tr>
                          <th className="px-3 py-2 font-semibold">Tag</th>
                          <th className="px-3 py-2 font-semibold">Value</th>
                        </tr>
                      </thead>
                      <tbody className="divide-y divide-slate-900/[0.06] font-mono text-[11px] dark:divide-white/[0.06]">
                        {selected.exif.rawEntries.map(([k, v]) => (
                          <tr key={k}>
                            <td className="whitespace-nowrap px-3 py-1.5 font-medium text-slate-700 dark:text-slate-300">
                              {k}
                            </td>
                            <td className="break-all px-3 py-1.5 text-slate-500 dark:text-slate-400">
                              {v}
                            </td>
                          </tr>
                        ))}
                      </tbody>
                    </table>
                  </div>
                )}
              </div>
            ) : null}
          </div>
        )}
      </div>

      {/* Right Batch Queue & Actions */}
      <div className="space-y-4 lg:col-span-4">
        <div className="zd-panel space-y-4 p-5">
          <div className="flex items-center justify-between">
            <h2 className="text-xs font-semibold uppercase tracking-wider text-slate-500 dark:text-slate-400">
              {locale === 'zh' ? `照片队列 (${items.length})` : `Photo Queue (${items.length})`}
            </h2>
            <div className="flex items-center gap-1.5">
              <input
                ref={addInputRef}
                type="file"
                accept="image/jpeg,image/png,image/webp"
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
                    ? 'border-blue-500/60 bg-blue-500/[0.06]'
                    : 'border-slate-900/[0.06] bg-well-light/50 dark:border-white/[0.06] dark:bg-well-dark'
                }`}
              >
                <img src={item.url} alt="" className="h-9 w-9 shrink-0 rounded-lg object-cover" />
                <div className="min-w-0 flex-1">
                  <p className="truncate text-xs font-semibold text-slate-900 dark:text-white">
                    {item.file.name}
                  </p>
                  <div className="mt-0.5 flex items-center gap-1.5 text-[10px]">
                    {item.error ? (
                      <span className="font-semibold text-rose-600 dark:text-rose-400">
                        {locale === 'zh' ? '处理失败' : 'Failed'}
                      </span>
                    ) : item.scrubbed ? (
                      <span className="font-semibold text-emerald-600 dark:text-emerald-400">
                        ✓ {locale === 'zh' ? '已脱敏' : 'Clean'}
                      </span>
                    ) : item.exif?.hasGps ? (
                      <span className="font-semibold text-rose-600 dark:text-rose-400">
                        GPS! · {item.exif.tagCount} tags
                      </span>
                    ) : (
                      <span className="text-slate-500">
                        {item.exif ? `${item.exif.tagCount} tags` : '...'}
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
              onClick={() => void scrubAll()}
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-2.5 text-xs font-semibold text-white hover:bg-blue-700"
            >
              <Sparkles className="h-4 w-4" />
              <span>
                {locale === 'zh'
                  ? `一键全部无损抹除 (${items.length})`
                  : `Scrub All Photos (${items.length})`}
              </span>
            </button>

            {scrubbedCount > 0 && (
              <>
                <button
                  type="button"
                  disabled={zipping}
                  onClick={() => void downloadAllZip()}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  {zipping ? <Loader2 className="h-4 w-4 animate-spin" /> : <Archive className="h-4 w-4" />}
                  <span>
                    {scrubbedCount > 1
                      ? `${t.common.downloadAllZip} (${scrubbedCount})`
                      : t.common.download}
                  </span>
                </button>
                <MobileSaveToVaultButton
                  sourceToolId="exif-scrubber"
                  labelZh={scrubbedCount > 1 ? `全部保存本地 (${scrubbedCount})` : '保存本地'}
                  labelEn={scrubbedCount > 1 ? `Save All (${scrubbedCount})` : 'Save Local'}
                  className="w-full"
                  getFiles={async () =>
                    items
                      .filter((i) => i.scrubbed)
                      .map((i) => ({
                        blob: i.scrubbed!.blob,
                        filename: `${getBaseName(i.file.name)}-clean.${getFileExtension(i.file.name) || 'jpg'}`,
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
