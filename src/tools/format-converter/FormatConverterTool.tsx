import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import JSZip from 'jszip';
import {
  Archive,
  ArrowRight,
  BookOpen,
  CheckCircle2,
  Download,
  Image as ImageIcon,
  Loader2,
  Music,
  Plus,
  RefreshCw,
  Trash2,
  XCircle,
  Zap,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import {
  IMAGE_FORMAT_META,
  convertImageFile,
  decodeImageFile,
  detectAvifEncodeSupport,
  type ImageOutputFormat,
  type ImageResizeMode,
} from '../../lib/imageConverter';
import {
  AUDIO_FORMAT_META,
  convertAudioFile,
  probeAudioDuration,
  type AudioBitrate,
  type AudioChannels,
  type AudioOutputFormat,
  type AudioSampleRate,
} from '../../lib/audioConverter';
import {
  EBOOK_FORMAT_META,
  convertEbookFile,
  parseEbookFile,
  type EbookOutputFormat,
} from '../../lib/ebookConverter';
import { isFFmpegLoaded, isNativeFFmpegAvailable } from '../../lib/ffmpeg';
import {
  calcSavingsPercent,
  downloadBlob,
  formatBytes,
  formatDuration,
  formatSavingsLabel,
  getBaseName,
  getFileExtension,
} from '../../lib/format';
import { FileDropArea } from '../../components/FileDropArea';
import { ProgressBar } from '../../components/ProgressBar';
import { MobileSaveToVaultButton } from '../../components/MobileSaveToVaultButton';
import { NextToolHandoff } from '../../components/NextToolHandoff';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';
import { createDownscaledThumb, revokeThumbUrl } from '../../lib/thumbnail';
import { getBatchConcurrency, runBoundedPool } from '../../lib/concurrency';

type ConverterTab = 'image' | 'audio' | 'ebook';

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'bmp', 'gif', 'avif', 'svg', 'ico']);
const AUDIO_EXTS = new Set([
  'mp3', 'wav', 'flac', 'm4a', 'ogg', 'opus', 'aac', 'wma', 'aiff', 'aif', 'amr', 'mka', 'caf',
  'mp4', 'mov', 'mkv', 'webm', 'avi', 'flv', 'm4v', '3gp',
]);
const EBOOK_EXTS = new Set([
  'txt', 'epub', 'mobi', 'azw', 'azw3', 'prc', 'html', 'htm', 'xhtml', 'md', 'markdown',
]);

const IMAGE_FORMAT_ORDER: ImageOutputFormat[] = ['jpg', 'png', 'webp', 'bmp', 'ico', 'gif', 'avif'];
const AUDIO_FORMAT_ORDER: AudioOutputFormat[] = ['mp3', 'wav', 'flac', 'm4a', 'ogg', 'opus', 'aac'];
const EBOOK_FORMAT_ORDER: EbookOutputFormat[] = ['epub', 'mobi', 'txt', 'html', 'md'];

const MATTE_PRESETS = [
  { hex: '#FFFFFF', zh: '纯白', en: 'White' },
  { hex: '#000000', zh: '纯黑', en: 'Black' },
  { hex: '#F1F5F9', zh: '浅灰', en: 'Gray' },
];

interface ImageQueueItem {
  id: string;
  file: File;
  srcExt: string;
  thumbUrl: string;
  width: number;
  height: number;
  isSvg: boolean;
  status: 'idle' | 'converting' | 'done' | 'error';
  error?: string;
  outBlob: Blob | null;
  outExt: string;
  outWidth: number;
  outHeight: number;
}

interface AudioQueueItem {
  id: string;
  file: File;
  srcExt: string;
  srcUrl: string;
  duration: number | null;
  status: 'idle' | 'loading-core' | 'converting' | 'done' | 'error';
  progress: number;
  error?: string;
  outBlob: Blob | null;
  outUrl: string | null;
  outExt: string;
}

interface EbookQueueItem {
  id: string;
  file: File;
  srcExt: string;
  detectedTitle: string;
  detectedAuthor: string;
  chapterCount: number;
  totalChars: number;
  status: 'parsing' | 'idle' | 'converting' | 'done' | 'error';
  error?: string;
  outBlob: Blob | null;
  outExt: string;
}

function classifyFile(file: File): 'image' | 'audio' | 'ebook' | null {
  const mime = (file.type || '').toLowerCase();
  const ext = getFileExtension(file.name);
  if (mime.startsWith('image/') || IMAGE_EXTS.has(ext)) return 'image';
  if (mime.startsWith('audio/') || mime.startsWith('video/') || AUDIO_EXTS.has(ext)) return 'audio';
  if (
    EBOOK_EXTS.has(ext) ||
    mime === 'application/epub+zip' ||
    mime === 'application/x-mobipocket-ebook' ||
    mime === 'text/plain' ||
    mime === 'text/html' ||
    mime === 'text/markdown'
  ) {
    return 'ebook';
  }
  return null;
}

function safeConvertedBase(origName: string, outExt: string): string {
  const base = getBaseName(origName);
  const srcExt = getFileExtension(origName).toLowerCase();
  const normOut = outExt.toLowerCase();
  const sameExt =
    srcExt === normOut ||
    (srcExt === 'jpeg' && normOut === 'jpg') ||
    (srcExt === 'jpg' && normOut === 'jpeg');
  return sameExt ? `${base}-converted` : base;
}

function makeUniqueNames(items: Array<{ base: string; ext: string }>): string[] {
  const used = new Map<string, number>();
  return items.map(({ base, ext }) => {
    const key = `${base.toLowerCase()}.${ext}`;
    const count = used.get(key) ?? 0;
    used.set(key, count + 1);
    return count === 0 ? `${base}.${ext}` : `${base}_${count + 1}.${ext}`;
  });
}

function getZipExtLabel(exts: string[], fallback: string): string {
  const unique = Array.from(new Set(exts.map((e) => e.toLowerCase()).filter(Boolean)));
  if (unique.length === 1) return unique[0];
  if (unique.length > 1) return 'mixed';
  return fallback;
}

export default function FormatConverterTool({
  initialFiles,
  onConsumeInitialFiles,
  onHandoffToTool,
}: ToolComponentProps) {
  const { locale, t } = useLanguage();
  const [tab, setTab] = useState<ConverterTab>('image');

  // ── Image Converter State ─────────────────────────────────────────
  const [imgItems, setImgItems] = useState<ImageQueueItem[]>([]);
  const [imgFormat, setImgFormat] = useState<ImageOutputFormat>('jpg');
  const [imgQuality, setImgQuality] = useState<number>(92);
  const [matteColor, setMatteColor] = useState<string>('#FFFFFF');
  const [resizeMode, setResizeMode] = useState<ImageResizeMode>('keep');
  const [maxSide, setMaxSide] = useState<number>(1920);
  const [maxSideDraft, setMaxSideDraft] = useState<string>('1920');
  const [scalePercent, setScalePercent] = useState<number>(75);
  const [svgScale, setSvgScale] = useState<number>(2);
  const [icoSize, setIcoSize] = useState<'multi' | 256 | 128 | 64 | 32>('multi');
  const [avifSupported, setAvifSupported] = useState<boolean>(false);
  const [imgConverting, setImgConverting] = useState<boolean>(false);
  const [imgZipping, setImgZipping] = useState<boolean>(false);

  // ── Audio Converter State ─────────────────────────────────────────
  const [audItems, setAudItems] = useState<AudioQueueItem[]>([]);
  const [audFormat, setAudFormat] = useState<AudioOutputFormat>('mp3');
  const [audBitrate, setAudBitrate] = useState<AudioBitrate>('192k');
  const [audSampleRate, setAudSampleRate] = useState<AudioSampleRate>('keep');
  const [audChannels, setAudChannels] = useState<AudioChannels>('keep');
  const [audConverting, setAudConverting] = useState<boolean>(false);
  const [audZipping, setAudZipping] = useState<boolean>(false);
  const [audBatchIndex, setAudBatchIndex] = useState<number>(0);
  const [audBatchTotal, setAudBatchTotal] = useState<number>(0);

  // ── E-Book Converter State ────────────────────────────────────────
  const [ebookItems, setEbookItems] = useState<EbookQueueItem[]>([]);
  const [ebookFormat, setEbookFormat] = useState<EbookOutputFormat>('epub');
  const [ebookAutoSplit, setEbookAutoSplit] = useState<boolean>(true);
  const [ebookCustomTitle, setEbookCustomTitle] = useState<string>('');
  const [ebookCustomAuthor, setEbookCustomAuthor] = useState<string>('');
  const [ebookConverting, setEbookConverting] = useState<boolean>(false);
  const [ebookZipping, setEbookZipping] = useState<boolean>(false);

  const imgInputRef = useRef<HTMLInputElement>(null);
  const audInputRef = useRef<HTMLInputElement>(null);
  const ebookInputRef = useRef<HTMLInputElement>(null);
  const imgAbortRef = useRef<AbortController | null>(null);
  const audAbortRef = useRef<AbortController | null>(null);
  const imgItemsRef = useRef<ImageQueueItem[]>([]);
  const audItemsRef = useRef<AudioQueueItem[]>([]);
  const removedImgIdsRef = useRef<Set<string>>(new Set());
  const unmountedRef = useRef(false);
  const imgClearSeqRef = useRef(0);
  const audClearSeqRef = useRef(0);
  const ebookClearSeqRef = useRef(0);
  imgItemsRef.current = imgItems;
  audItemsRef.current = audItems;

  useEffect(() => {
    void detectAvifEncodeSupport().then(setAvifSupported);
  }, []);

  useUnmountCleanup(() => {
    unmountedRef.current = true;
    imgClearSeqRef.current += 1;
    audClearSeqRef.current += 1;
    ebookClearSeqRef.current += 1;
    imgAbortRef.current?.abort();
    audAbortRef.current?.abort();
    for (const item of imgItemsRef.current) {
      revokeThumbUrl(item.thumbUrl);
    }
    for (const item of audItemsRef.current) {
      URL.revokeObjectURL(item.srcUrl);
      if (item.outUrl) URL.revokeObjectURL(item.outUrl);
    }
  });

  // ── Ingest Files (Smart Auto-Routing for Image / Audio / Mixed) ──
  const addImageFiles = useCallback(async (files: File[]) => {
    if (files.length === 0) return;
    const seq = imgClearSeqRef.current;
    const created: ImageQueueItem[] = files.map((file, idx) => ({
      id: `img-${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 8)}`,
      file,
      srcExt: (getFileExtension(file.name) || file.type.split('/')[1] || 'img').toUpperCase(),
      thumbUrl: '',
      width: 0,
      height: 0,
      isSvg: file.type === 'image/svg+xml' || file.name.toLowerCase().endsWith('.svg'),
      status: 'idle',
      outBlob: null,
      outExt: '',
      outWidth: 0,
      outHeight: 0,
    }));

    setImgItems((prev) => [...prev, ...created]);

    // Populate compact 192px thumbnails & natural dimensions in small yielded chunks
    const CHUNK_SIZE = 4;
    for (let start = 0; start < created.length; start += CHUNK_SIZE) {
      if (unmountedRef.current || seq !== imgClearSeqRef.current) return;
      const slice = created.slice(start, start + CHUNK_SIZE);
      const updates = new Map<string, { thumbUrl: string; width: number; height: number; isSvg: boolean }>();

      for (const item of slice) {
        if (unmountedRef.current || seq !== imgClearSeqRef.current) {
          for (const u of updates.values()) revokeThumbUrl(u.thumbUrl);
          return;
        }
        if (removedImgIdsRef.current.has(item.id)) continue;

        let width = 0;
        let height = 0;
        let isSvg = item.isSvg;
        const thumb = await createDownscaledThumb(item.file, 192);
        width = thumb.width;
        height = thumb.height;

        if (isSvg && (width === 0 || height === 0)) {
          try {
            const meta = await decodeImageFile(item.file, 1);
            try {
              width = meta.width;
              height = meta.height;
              isSvg = meta.isSvg;
            } finally {
              meta.cleanup();
            }
          } catch {
            // Keep 0x0 if SVG intrinsic size unavailable
          }
        }

        if (
          unmountedRef.current ||
          seq !== imgClearSeqRef.current ||
          removedImgIdsRef.current.has(item.id)
        ) {
          revokeThumbUrl(thumb.thumbUrl);
          continue;
        }
        updates.set(item.id, { thumbUrl: thumb.thumbUrl, width, height, isSvg });
      }

      if (unmountedRef.current || seq !== imgClearSeqRef.current) {
        for (const u of updates.values()) revokeThumbUrl(u.thumbUrl);
        return;
      }
      if (updates.size > 0) {
        setImgItems((prev) =>
          prev.map((it) => {
            const u = updates.get(it.id);
            return u ? { ...it, ...u } : it;
          })
        );
      }
      if (start + CHUNK_SIZE < created.length) {
        await new Promise<void>((resolve) => setTimeout(resolve, 0));
      }
    }
  }, []);

  const addAudioFiles = useCallback(async (files: File[]) => {
    if (files.length === 0) return;
    const seq = audClearSeqRef.current;
    const created: AudioQueueItem[] = files.map((file) => ({
      id: `aud-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      file,
      srcExt: (getFileExtension(file.name) || file.type.split('/')[1] || 'audio').toUpperCase(),
      srcUrl: URL.createObjectURL(file),
      duration: null,
      status: 'idle',
      progress: 0,
      outBlob: null,
      outUrl: null,
      outExt: '',
    }));
    setAudItems((prev) => [...prev, ...created]);

    // Probe durations lazily without blocking UI
    for (const item of created) {
      void probeAudioDuration(item.srcUrl).then((dur) => {
        if (dur === null || unmountedRef.current || seq !== audClearSeqRef.current) return;
        setAudItems((prev) => prev.map((it) => (it.id === item.id ? { ...it, duration: dur } : it)));
      });
    }
  }, []);

  const addEbookFiles = useCallback(async (files: File[]) => {
    if (files.length === 0) return;
    const seq = ebookClearSeqRef.current;
    const created: EbookQueueItem[] = files.map((file) => ({
      id: `ebk-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`,
      file,
      srcExt: (getFileExtension(file.name) || 'TXT').toUpperCase(),
      detectedTitle: getBaseName(file.name),
      detectedAuthor: '',
      chapterCount: 0,
      totalChars: 0,
      status: 'parsing',
      outBlob: null,
      outExt: '',
    }));
    setEbookItems((prev) => [...prev, ...created]);

    // Auto-select smart default output format if user drops EPUB/MOBI/TXT
    const firstExt = getFileExtension(files[0].name);
    if (firstExt === 'epub') setEbookFormat('txt');
    else if (firstExt === 'mobi' || firstExt === 'azw' || firstExt === 'azw3') setEbookFormat('epub');
    else if (firstExt === 'txt' || firstExt === 'md') setEbookFormat('epub');

    for (const item of created) {
      if (unmountedRef.current || seq !== ebookClearSeqRef.current) break;
      try {
        const parsed = await parseEbookFile(item.file, true);
        if (unmountedRef.current || seq !== ebookClearSeqRef.current) break;
        setEbookItems((prev) =>
          prev.map((it) =>
            it.id === item.id
              ? {
                  ...it,
                  detectedTitle: parsed.title,
                  detectedAuthor: parsed.author,
                  chapterCount: parsed.chapters.length,
                  totalChars: parsed.totalChars,
                  status: 'idle',
                  error: undefined,
                }
              : it
          )
        );
      } catch (err) {
        if (unmountedRef.current || seq !== ebookClearSeqRef.current) break;
        setEbookItems((prev) =>
          prev.map((it) =>
            it.id === item.id
              ? {
                  ...it,
                  status: 'error',
                  error: err instanceof Error ? err.message : String(err),
                }
              : it
          )
        );
      }
    }
  }, []);

  const handleIncomingFiles = useCallback(
    (incoming: File[]) => {
      const imgs: File[] = [];
      const auds: File[] = [];
      const ebooks: File[] = [];
      for (const f of incoming) {
        const kind = classifyFile(f);
        if (kind === 'image') imgs.push(f);
        else if (kind === 'audio') auds.push(f);
        else if (kind === 'ebook') ebooks.push(f);
      }
      if (imgs.length > 0) void addImageFiles(imgs);
      if (auds.length > 0) void addAudioFiles(auds);
      if (ebooks.length > 0) void addEbookFiles(ebooks);

      if (ebooks.length > 0 && imgs.length === 0 && auds.length === 0) {
        setTab('ebook');
      } else if (auds.length > 0 && imgs.length === 0 && ebooks.length === 0) {
        setTab('audio');
      } else if (imgs.length > 0 && auds.length === 0 && ebooks.length === 0) {
        setTab('image');
      }
    },
    [addImageFiles, addAudioFiles, addEbookFiles]
  );

  useInitialFiles(initialFiles, onConsumeInitialFiles, handleIncomingFiles);

  // Global paste image support when on Image tab
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (tab !== 'image') return;
      const items = e.clipboardData?.items;
      if (!items) return;
      const pasted: File[] = [];
      for (let i = 0; i < items.length; i++) {
        if (items[i].type.startsWith('image/')) {
          const f = items[i].getAsFile();
          if (f) pasted.push(f);
        }
      }
      if (pasted.length > 0) {
        e.preventDefault();
        void addImageFiles(pasted);
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [tab, addImageFiles]);

  // ── Image Batch Conversion ────────────────────────────────────────
  const handleSelectImgFormat = (fmt: ImageOutputFormat) => {
    if (fmt === imgFormat) return;
    setImgFormat(fmt);
    setImgItems((prev) =>
      prev.map((it) =>
        it.status === 'done' || it.status === 'error'
          ? {
              ...it,
              status: 'idle',
              outBlob: null,
              outExt: '',
              outWidth: 0,
              outHeight: 0,
              error: undefined,
            }
          : it
      )
    );
  };

  const handleConvertImages = async () => {
    if (imgItems.length === 0 || imgConverting) return;
    const seq = imgClearSeqRef.current;
    imgAbortRef.current?.abort();
    const controller = new AbortController();
    imgAbortRef.current = controller;
    setImgConverting(true);
    const snapshot = [...imgItems];

    try {
      await runBoundedPool(
        snapshot,
        getBatchConcurrency(false),
        async (item) => {
          if (
            unmountedRef.current ||
            seq !== imgClearSeqRef.current ||
            removedImgIdsRef.current.has(item.id)
          ) {
            return;
          }
          setImgItems((prev) =>
            prev.map((it) => (it.id === item.id ? { ...it, status: 'converting', error: undefined } : it))
          );
          try {
            const res = await convertImageFile(item.file, {
              format: imgFormat,
              quality: imgQuality / 100,
              matteColor,
              resizeMode,
              maxSide,
              scalePercent,
              svgScale,
              icoSize,
            });
            if (
              unmountedRef.current ||
              seq !== imgClearSeqRef.current ||
              removedImgIdsRef.current.has(item.id)
            ) {
              return;
            }
            setImgItems((prev) =>
              prev.map((it) =>
                it.id === item.id
                  ? {
                      ...it,
                      status: 'done',
                      outBlob: res.blob,
                      outExt: res.ext,
                      outWidth: res.width,
                      outHeight: res.height,
                      error: undefined,
                    }
                  : it
              )
            );
          } catch (err) {
            if (
              unmountedRef.current ||
              seq !== imgClearSeqRef.current ||
              removedImgIdsRef.current.has(item.id)
            ) {
              return;
            }
            setImgItems((prev) =>
              prev.map((it) =>
                it.id === item.id
                  ? {
                      ...it,
                      status: 'error',
                      outBlob: null,
                      error: err instanceof Error ? err.message : String(err),
                    }
                  : it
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
      if (imgAbortRef.current === controller) {
        imgAbortRef.current = null;
      }
      if (!unmountedRef.current) setImgConverting(false);
    }
  };

  const removeImgItem = (id: string) => {
    removedImgIdsRef.current.add(id);
    const target = imgItemsRef.current.find((it) => it.id === id);
    if (target) revokeThumbUrl(target.thumbUrl);
    setImgItems((prev) => prev.filter((it) => it.id !== id));
  };

  const clearImgItems = () => {
    imgClearSeqRef.current += 1;
    imgAbortRef.current?.abort();
    removedImgIdsRef.current.clear();
    for (const it of imgItemsRef.current) revokeThumbUrl(it.thumbUrl);
    setImgItems([]);
  };

  const doneImgItems = useMemo(
    () => imgItems.filter((it) => it.status === 'done' && it.outBlob),
    [imgItems]
  );

  const hasSvgInput = useMemo(() => imgItems.some((it) => it.isSvg), [imgItems]);

  const handleDownloadImagesZip = async () => {
    if (doneImgItems.length === 0 || imgZipping) return;
    if (doneImgItems.length === 1) {
      const only = doneImgItems[0];
      if (only.outBlob) {
        downloadBlob(only.outBlob, `${safeConvertedBase(only.file.name, only.outExt)}.${only.outExt}`);
      }
      return;
    }
    setImgZipping(true);
    try {
      const zip = new JSZip();
      const names = makeUniqueNames(
        doneImgItems.map((it) => ({ base: safeConvertedBase(it.file.name, it.outExt), ext: it.outExt }))
      );
      doneImgItems.forEach((it, idx) => {
        if (it.outBlob) zip.file(names[idx], it.outBlob);
      });
      const blob = await zip.generateAsync({ type: 'blob' });
      const label = getZipExtLabel(doneImgItems.map((it) => it.outExt), imgFormat);
      downloadBlob(blob, `zerodrop-images-${label}.zip`);
    } finally {
      setImgZipping(false);
    }
  };

  // ── Audio Batch Conversion ────────────────────────────────────────
  const handleSelectAudFormat = (fmt: AudioOutputFormat) => {
    if (fmt === audFormat) return;
    setAudFormat(fmt);
    for (const it of audItemsRef.current) {
      if (it.outUrl) URL.revokeObjectURL(it.outUrl);
    }
    setAudItems((prev) =>
      prev.map((it) =>
        it.status === 'done' || it.status === 'error'
          ? {
              ...it,
              status: 'idle',
              progress: 0,
              outBlob: null,
              outUrl: null,
              outExt: '',
              error: undefined,
            }
          : it
      )
    );
  };

  const handleConvertAudios = async () => {
    if (audItems.length === 0 || audConverting) return;
    audAbortRef.current?.abort();
    const controller = new AbortController();
    audAbortRef.current = controller;
    const seq = audClearSeqRef.current;

    setAudConverting(true);
    const snapshot = [...audItems];
    setAudBatchTotal(snapshot.length);

    try {
      for (let idx = 0; idx < snapshot.length; idx++) {
        if (controller.signal.aborted || unmountedRef.current || seq !== audClearSeqRef.current) break;
        const item = snapshot[idx];
        setAudBatchIndex(idx + 1);

        const initialStatus =
          audFormat === 'wav' || isNativeFFmpegAvailable() || isFFmpegLoaded()
            ? 'converting'
            : 'loading-core';

        setAudItems((prev) =>
          prev.map((it) =>
            it.id === item.id
              ? { ...it, status: initialStatus, progress: 0, error: undefined }
              : it
          )
        );

        try {
          const res = await convertAudioFile(
            item.file,
            {
              format: audFormat,
              bitrate: audBitrate,
              sampleRate: audSampleRate,
              channels: audChannels,
            },
            {
              signal: controller.signal,
              onLoadProgress: (pct) => {
                if (unmountedRef.current || seq !== audClearSeqRef.current) return;
                setAudItems((prev) =>
                  prev.map((it) =>
                    it.id === item.id
                      ? {
                          ...it,
                          status: pct >= 100 ? 'converting' : 'loading-core',
                          progress: pct >= 100 ? 0 : pct,
                        }
                      : it
                  )
                );
              },
              onProgress: (pct) => {
                if (unmountedRef.current || seq !== audClearSeqRef.current) return;
                setAudItems((prev) =>
                  prev.map((it) =>
                    it.id === item.id ? { ...it, status: 'converting', progress: pct } : it
                  )
                );
              },
            }
          );

          if (
            unmountedRef.current ||
            seq !== audClearSeqRef.current ||
            !audItemsRef.current.some((it) => it.id === item.id)
          ) {
            continue;
          }
          const prevItem = audItemsRef.current.find((it) => it.id === item.id);
          const oldOutUrl = prevItem?.outUrl ?? null;
          const nextOutUrl = URL.createObjectURL(res.blob);
          if (oldOutUrl) URL.revokeObjectURL(oldOutUrl);
          setAudItems((prev) =>
            prev.map((it) => {
              if (it.id !== item.id) return it;
              return {
                ...it,
                status: 'done',
                progress: 100,
                outBlob: res.blob,
                outUrl: nextOutUrl,
                outExt: res.ext,
                error: undefined,
              };
            })
          );
        } catch (err) {
          if (unmountedRef.current || seq !== audClearSeqRef.current) break;
          if (err instanceof DOMException && err.name === 'AbortError') {
            setAudItems((prev) =>
              prev.map((it) =>
                it.id === item.id && (it.status === 'converting' || it.status === 'loading-core')
                  ? { ...it, status: 'idle', progress: 0 }
                  : it
              )
            );
            break;
          }
          setAudItems((prev) =>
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
      audAbortRef.current = null;
      if (!unmountedRef.current) setAudConverting(false);
    }
  };

  const handleCancelAudio = () => {
    audAbortRef.current?.abort();
  };

  const removeAudItem = (id: string) => {
    const target = audItemsRef.current.find((it) => it.id === id);
    if (target) {
      URL.revokeObjectURL(target.srcUrl);
      if (target.outUrl) URL.revokeObjectURL(target.outUrl);
    }
    setAudItems((prev) => prev.filter((it) => it.id !== id));
  };

  const clearAudItems = () => {
    audClearSeqRef.current += 1;
    audAbortRef.current?.abort();
    for (const it of audItemsRef.current) {
      URL.revokeObjectURL(it.srcUrl);
      if (it.outUrl) URL.revokeObjectURL(it.outUrl);
    }
    setAudItems([]);
  };

  const doneAudItems = useMemo(
    () => audItems.filter((it) => it.status === 'done' && it.outBlob),
    [audItems]
  );

  const handleDownloadAudiosZip = async () => {
    if (doneAudItems.length === 0 || audZipping) return;
    if (doneAudItems.length === 1) {
      const only = doneAudItems[0];
      if (only.outBlob) {
        downloadBlob(only.outBlob, `${safeConvertedBase(only.file.name, only.outExt)}.${only.outExt}`);
      }
      return;
    }
    setAudZipping(true);
    try {
      const zip = new JSZip();
      const names = makeUniqueNames(
        doneAudItems.map((it) => ({ base: safeConvertedBase(it.file.name, it.outExt), ext: it.outExt }))
      );
      doneAudItems.forEach((it, idx) => {
        if (it.outBlob) zip.file(names[idx], it.outBlob);
      });
      const blob = await zip.generateAsync({ type: 'blob' });
      const label = getZipExtLabel(doneAudItems.map((it) => it.outExt), audFormat);
      downloadBlob(blob, `zerodrop-audio-${label}.zip`);
    } finally {
      setAudZipping(false);
    }
  };

  // ── E-Book Batch Conversion ───────────────────────────────────────
  const handleSelectEbookFormat = (fmt: EbookOutputFormat) => {
    if (fmt === ebookFormat) return;
    setEbookFormat(fmt);
    setEbookItems((prev) =>
      prev.map((it) =>
        it.status === 'done' || it.status === 'error'
          ? { ...it, status: 'idle', outBlob: null, outExt: '', error: undefined }
          : it
      )
    );
  };

  const handleConvertEbooks = async () => {
    if (ebookItems.length === 0 || ebookConverting) return;
    const seq = ebookClearSeqRef.current;
    setEbookConverting(true);
    const snapshot = [...ebookItems];
    const applyCustomTitle = snapshot.length === 1 && ebookCustomTitle.trim().length > 0;

    try {
      for (const item of snapshot) {
        if (unmountedRef.current || seq !== ebookClearSeqRef.current) break;
        setEbookItems((prev) =>
          prev.map((it) => (it.id === item.id ? { ...it, status: 'converting', error: undefined } : it))
        );
        try {
          const res = await convertEbookFile(item.file, {
            format: ebookFormat,
            autoSplitChapters: ebookAutoSplit,
            title: applyCustomTitle ? ebookCustomTitle.trim() : undefined,
            author: ebookCustomAuthor.trim() ? ebookCustomAuthor.trim() : undefined,
            locale,
          });
          if (unmountedRef.current || seq !== ebookClearSeqRef.current) break;
          setEbookItems((prev) =>
            prev.map((it) =>
              it.id === item.id
                ? {
                    ...it,
                    detectedTitle: res.book.title,
                    detectedAuthor: res.book.author,
                    chapterCount: res.book.chapters.length,
                    totalChars: res.book.totalChars,
                    status: 'done',
                    outBlob: res.blob,
                    outExt: res.ext,
                    error: undefined,
                  }
                : it
            )
          );
        } catch (err) {
          if (unmountedRef.current || seq !== ebookClearSeqRef.current) break;
          setEbookItems((prev) =>
            prev.map((it) =>
              it.id === item.id
                ? {
                    ...it,
                    status: 'error',
                    outBlob: null,
                    error: err instanceof Error ? err.message : String(err),
                  }
                : it
            )
          );
        }
      }
    } finally {
      if (!unmountedRef.current) setEbookConverting(false);
    }
  };

  const removeEbookItem = (id: string) => {
    setEbookItems((prev) => prev.filter((it) => it.id !== id));
  };

  const clearEbookItems = () => {
    ebookClearSeqRef.current += 1;
    setEbookItems([]);
    setEbookCustomTitle('');
    setEbookCustomAuthor('');
  };

  const doneEbookItems = useMemo(
    () => ebookItems.filter((it) => it.status === 'done' && it.outBlob),
    [ebookItems]
  );

  const handleDownloadEbooksZip = async () => {
    if (doneEbookItems.length === 0 || ebookZipping) return;
    if (doneEbookItems.length === 1) {
      const only = doneEbookItems[0];
      if (only.outBlob) {
        downloadBlob(only.outBlob, `${safeConvertedBase(only.file.name, only.outExt)}.${only.outExt}`);
      }
      return;
    }
    setEbookZipping(true);
    try {
      const zip = new JSZip();
      const names = makeUniqueNames(
        doneEbookItems.map((it) => ({ base: safeConvertedBase(it.file.name, it.outExt), ext: it.outExt }))
      );
      doneEbookItems.forEach((it, idx) => {
        if (it.outBlob) zip.file(names[idx], it.outBlob);
      });
      const blob = await zip.generateAsync({ type: 'blob' });
      const label = getZipExtLabel(doneEbookItems.map((it) => it.outExt), ebookFormat);
      downloadBlob(blob, `zerodrop-ebooks-${label}.zip`);
    } finally {
      setEbookZipping(false);
    }
  };

  const activeImgMeta = IMAGE_FORMAT_META[imgFormat];
  const activeAudMeta = AUDIO_FORMAT_META[audFormat];
  const activeEbookMeta = EBOOK_FORMAT_META[ebookFormat];
  const nativeFFmpeg = isNativeFFmpegAvailable();

  return (
    <div className="space-y-5">
      {/* Top Mode Switcher */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div
          role="tablist"
          className="grid w-full grid-cols-3 rounded-2xl border border-slate-900/[0.08] bg-slate-100/80 p-1 sm:inline-flex sm:w-auto dark:border-white/[0.08] dark:bg-white/[0.04]"
        >
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'image'}
            onClick={() => setTab('image')}
            className={`inline-flex items-center justify-center gap-1.5 rounded-xl px-2 py-2 text-[11px] font-semibold transition-all sm:gap-2 sm:px-4 sm:text-sm ${
              tab === 'image'
                ? 'bg-white text-blue-600 shadow-sm dark:bg-[#1E222B] dark:text-blue-400'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
            }`}
          >
            <ImageIcon className="h-3.5 w-3.5 shrink-0 sm:h-4 sm:w-4" />
            <span className="truncate">{locale === 'zh' ? '图片转换' : 'Images'}</span>
            {imgItems.length > 0 && (
              <span className="rounded-full bg-blue-500/15 px-1.5 py-0.5 text-[10px] font-bold text-blue-600 dark:text-blue-300">
                {imgItems.length}
              </span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'audio'}
            onClick={() => setTab('audio')}
            className={`inline-flex items-center justify-center gap-1.5 rounded-xl px-2 py-2 text-[11px] font-semibold transition-all sm:gap-2 sm:px-4 sm:text-sm ${
              tab === 'audio'
                ? 'bg-white text-violet-600 shadow-sm dark:bg-[#1E222B] dark:text-violet-400'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
            }`}
          >
            <Music className="h-3.5 w-3.5 shrink-0 sm:h-4 sm:w-4" />
            <span className="truncate">{locale === 'zh' ? '音频转换' : 'Audio'}</span>
            {audItems.length > 0 && (
              <span className="rounded-full bg-violet-500/15 px-1.5 py-0.5 text-[10px] font-bold text-violet-600 dark:text-violet-300">
                {audItems.length}
              </span>
            )}
          </button>
          <button
            type="button"
            role="tab"
            aria-selected={tab === 'ebook'}
            onClick={() => setTab('ebook')}
            className={`inline-flex items-center justify-center gap-1.5 rounded-xl px-2 py-2 text-[11px] font-semibold transition-all sm:gap-2 sm:px-4 sm:text-sm ${
              tab === 'ebook'
                ? 'bg-white text-amber-600 shadow-sm dark:bg-[#1E222B] dark:text-amber-400'
                : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
            }`}
          >
            <BookOpen className="h-3.5 w-3.5 shrink-0 sm:h-4 sm:w-4" />
            <span className="truncate">{locale === 'zh' ? '电子书转换' : 'E-Books'}</span>
            {ebookItems.length > 0 && (
              <span className="rounded-full bg-amber-500/15 px-1.5 py-0.5 text-[10px] font-bold text-amber-600 dark:text-amber-300">
                {ebookItems.length}
              </span>
            )}
          </button>
        </div>

        <div className="hidden items-center gap-1.5 rounded-full border border-emerald-500/20 bg-emerald-500/[0.06] px-3 py-1 text-[11px] font-medium text-emerald-700 sm:inline-flex dark:text-emerald-300">
          <Zap className="h-3.5 w-3.5" />
          <span>
            {tab === 'image'
              ? locale === 'zh'
                ? '纯本地毫秒级编码 · 支持批量互转 7 种主流格式'
                : 'Instant local encoding · 7 output formats in batch'
              : tab === 'ebook'
                ? locale === 'zh'
                  ? '纯本地解析与构建 · TXT/EPUB/MOBI/AZW3 智能分章无乱码'
                  : '100% Local E-Book Engine · TXT/EPUB/MOBI/AZW3 Smart Chapters'
                : nativeFFmpeg
                  ? locale === 'zh'
                    ? '桌面原生多核 FFmpeg 加速 · 批量高速转码'
                    : 'Native Multi-Core FFmpeg · Fast Batch Transcoding'
                  : locale === 'zh'
                    ? '纯本地离线转码 · 支持批量 7 种音频格式与试听'
                    : '100% Local Audio Transcoding · 7 Formats + Instant Playback'}
          </span>
        </div>
      </div>

      {/* ════════════════════════════════════════════════════════════════
          TAB 1: IMAGE BATCH FORMAT CONVERTER
         ════════════════════════════════════════════════════════════════ */}
      {tab === 'image' && (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1fr_330px]">
          {/* Left: Dropzone & Batch Queue */}
          <div className="min-w-0 space-y-4">
            <input
              ref={imgInputRef}
              type="file"
              multiple
              accept="image/*,.png,.jpg,.jpeg,.webp,.bmp,.gif,.svg,.ico,.avif"
              className="hidden"
              onChange={(e) => {
                const picked = Array.from(e.target.files ?? []);
                if (picked.length > 0) handleIncomingFiles(picked);
                e.target.value = '';
              }}
            />

            {imgItems.length === 0 ? (
              <FileDropArea
                accept="image/*,.png,.jpg,.jpeg,.webp,.bmp,.gif,.svg,.ico,.avif"
                multiple
                onFiles={handleIncomingFiles}
                title={
                  locale === 'zh'
                    ? '拖入任意多张图片，或点击批量选择（也支持 Ctrl+V 粘贴）'
                    : 'Drop images here or click to browse (Ctrl+V paste supported)'
                }
                subtitle={
                  locale === 'zh'
                    ? '支持 PNG / JPG / WebP / BMP / GIF / SVG / ICO / AVIF 批量高速互转'
                    : 'Batch convert PNG, JPG, WebP, BMP, GIF, SVG, ICO & AVIF 100% locally'
                }
              />
            ) : (
              <div className="space-y-3">
                {/* Queue Toolbar */}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-slate-900/[0.08] bg-white px-4 py-3 dark:border-white/[0.08] dark:bg-[#171A22]">
                  <div className="flex items-center gap-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
                    <ImageIcon className="h-4 w-4 text-blue-500" />
                    <span>
                      {locale === 'zh'
                        ? `共 ${imgItems.length} 张图片`
                        : `${imgItems.length} image${imgItems.length > 1 ? 's' : ''}`}
                    </span>
                    {doneImgItems.length > 0 && (
                      <span className="rounded-full bg-emerald-500/12 px-2 py-0.5 text-[11px] text-emerald-700 dark:text-emerald-300">
                        {locale === 'zh'
                          ? `已转换 ${doneImgItems.length}/${imgItems.length}`
                          : `${doneImgItems.length}/${imgItems.length} ready`}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={imgConverting}
                      onClick={() => imgInputRef.current?.click()}
                      className="inline-flex items-center gap-1 rounded-xl border border-slate-900/[0.09] bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-50 dark:border-white/10 dark:bg-white/[0.05] dark:text-slate-200 dark:hover:bg-white/10"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>{t.common.addMore}</span>
                    </button>
                    <button
                      type="button"
                      disabled={imgConverting}
                      onClick={clearImgItems}
                      className="inline-flex items-center gap-1 rounded-xl border border-rose-500/20 bg-rose-500/[0.06] px-2.5 py-1.5 text-xs font-medium text-rose-600 transition-colors hover:bg-rose-500/12 disabled:opacity-50 dark:text-rose-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>{t.common.clear}</span>
                    </button>
                  </div>
                </div>

                {/* Image Queue List */}
                <div className="space-y-2.5">
                  {imgItems.map((item) => {
                    const outSize = item.outBlob?.size ?? 0;
                    const savingsPct =
                      item.outBlob ? calcSavingsPercent(item.file.size, outSize) : null;
                    return (
                      <div
                        key={item.id}
                        className="flex flex-wrap items-center gap-3 rounded-2xl border border-slate-900/[0.08] bg-white p-3 transition-colors dark:border-white/[0.08] dark:bg-[#171A22]"
                      >
                        {/* Thumbnail with transparency checker */}
                        <div
                          className="h-14 w-14 shrink-0 overflow-hidden rounded-xl border border-slate-900/[0.08] bg-[length:12px_12px] bg-[linear-gradient(45deg,#e2e8f0_25%,transparent_25%,transparent_75%,#e2e8f0_75%),linear-gradient(45deg,#e2e8f0_25%,transparent_25%,transparent_75%,#e2e8f0_75%)] bg-[position:0_0,6px_6px] dark:border-white/10 dark:bg-[linear-gradient(45deg,#262b36_25%,transparent_25%,transparent_75%,#262b36_75%),linear-gradient(45deg,#262b36_25%,transparent_25%,transparent_75%,#262b36_75%)]"
                        >
                          {item.thumbUrl ? (
                            <img
                              src={item.thumbUrl}
                              alt={item.file.name}
                              className="h-full w-full object-contain"
                            />
                          ) : (
                            <div className="h-full w-full bg-slate-200/50 dark:bg-white/5" />
                          )}
                        </div>

                        {/* Metadata */}
                        <div className="min-w-0 flex-1">
                          <div className="flex items-center gap-2">
                            <p className="truncate text-sm font-semibold text-slate-900 dark:text-slate-100">
                              {item.file.name}
                            </p>
                          </div>
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                            <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono font-semibold text-slate-600 dark:bg-white/[0.08] dark:text-slate-300">
                              {item.srcExt}
                            </span>
                            <ArrowRight className="h-3 w-3 text-slate-400" />
                            <span className="rounded bg-blue-500/12 px-1.5 py-0.5 font-mono font-semibold text-blue-600 dark:text-blue-300">
                              {(item.outExt || imgFormat).toUpperCase()}
                            </span>
                            {item.width > 0 && (
                              <span>
                                · {item.width}×{item.height}
                                {item.status === 'done' &&
                                  (item.outWidth !== item.width || item.outHeight !== item.height) &&
                                  ` → ${item.outWidth}×${item.outHeight}`}
                              </span>
                            )}
                            <span>· {formatBytes(item.file.size)}</span>
                            {item.status === 'done' && item.outBlob && (
                              <>
                                <ArrowRight className="h-3 w-3 text-slate-400" />
                                <span className="font-semibold text-slate-800 dark:text-slate-100">
                                  {formatBytes(outSize)}
                                </span>
                                {savingsPct !== null && (
                                  <span
                                    className={`rounded-full px-1.5 py-0.5 font-semibold ${
                                      savingsPct >= 0
                                        ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                                        : 'bg-slate-200/80 text-slate-600 dark:bg-white/10 dark:text-slate-300'
                                    }`}
                                  >
                                    {formatSavingsLabel(item.file.size, outSize)}
                                  </span>
                                )}
                              </>
                            )}
                          </div>
                          {item.status === 'error' && item.error && (
                            <p className="mt-1 text-[11px] text-rose-600 dark:text-rose-400">
                              {item.error}
                            </p>
                          )}
                        </div>

                        {/* Actions */}
                        <div className="flex shrink-0 items-center gap-1.5">
                          {item.status === 'converting' && (
                            <span className="inline-flex items-center gap-1 rounded-xl bg-blue-500/10 px-2.5 py-1.5 text-xs font-medium text-blue-600 dark:text-blue-300">
                              <Loader2 className="h-3.5 w-3.5 animate-spin" />
                              <span>{locale === 'zh' ? '转换中' : 'Converting'}</span>
                            </span>
                          )}
                          {item.status === 'done' && item.outBlob && (
                            <button
                              type="button"
                              onClick={() =>
                                downloadBlob(
                                  item.outBlob!,
                                  `${safeConvertedBase(item.file.name, item.outExt)}.${item.outExt}`
                                )
                              }
                              className="inline-flex items-center gap-1 rounded-xl bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white shadow-sm transition-colors hover:bg-blue-700"
                            >
                              <Download className="h-3.5 w-3.5" />
                              <span>{t.common.download}</span>
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={imgConverting}
                            onClick={() => removeImgItem(item.id)}
                            aria-label="Remove image"
                            className="rounded-xl p-1.5 text-slate-400 transition-colors hover:bg-slate-100 hover:text-rose-500 disabled:opacity-40 dark:hover:bg-white/[0.06]"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Right: Image Settings & Export Panel */}
          <div className="space-y-4">
            <div className="space-y-4 rounded-2xl border border-slate-900/[0.08] bg-white p-4 dark:border-white/[0.08] dark:bg-[#171A22]">
              {/* Target Format Grid */}
              <div>
                <label className="mb-2 block text-xs font-semibold text-slate-700 dark:text-slate-200">
                  {locale === 'zh' ? '目标图片格式' : 'Target Image Format'}
                </label>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-2">
                  {IMAGE_FORMAT_ORDER.map((fmt) => {
                    const meta = IMAGE_FORMAT_META[fmt];
                    const disabled = fmt === 'avif' && !avifSupported;
                    const active = imgFormat === fmt;
                    return (
                      <button
                        key={fmt}
                        type="button"
                        disabled={disabled || imgConverting}
                        onClick={() => handleSelectImgFormat(fmt)}
                        className={`flex flex-col items-start rounded-xl border px-3 py-2 text-left transition-all ${
                          active
                            ? 'border-blue-500 bg-blue-500/[0.08] ring-1 ring-blue-500/30 dark:border-blue-400 dark:bg-blue-500/15'
                            : 'border-slate-900/[0.08] bg-slate-50/70 hover:border-slate-300 dark:border-white/[0.08] dark:bg-white/[0.03] dark:hover:border-white/20'
                        } disabled:cursor-not-allowed disabled:opacity-45`}
                      >
                        <span
                          className={`text-xs font-bold ${
                            active ? 'text-blue-700 dark:text-blue-300' : 'text-slate-800 dark:text-slate-100'
                          }`}
                        >
                          {meta.label}
                        </span>
                        <span className="mt-0.5 text-[10px] text-slate-500 dark:text-slate-400">
                          {disabled
                            ? locale === 'zh'
                              ? '内核暂不支持'
                              : 'Unsupported'
                            : locale === 'zh'
                              ? meta.badgeZh
                              : meta.badgeEn}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Quality Slider (for JPG / WebP / AVIF) */}
              {activeImgMeta.supportsQuality && (
                <div>
                  <div className="mb-1.5 flex items-center justify-between text-xs">
                    <span className="font-semibold text-slate-700 dark:text-slate-200">
                      {locale === 'zh' ? '导出画质' : 'Export Quality'}
                    </span>
                    <span className="font-mono font-bold text-blue-600 dark:text-blue-400">
                      {imgQuality}%
                    </span>
                  </div>
                  <input
                    type="range"
                    min={50}
                    max={100}
                    step={1}
                    value={imgQuality}
                    onChange={(e) => setImgQuality(Number(e.target.value))}
                    className="w-full accent-blue-600"
                  />
                </div>
              )}

              {/* Transparency Matte Color (for JPG / BMP) */}
              {!activeImgMeta.supportsAlpha && (
                <div>
                  <label className="mb-1.5 block text-xs font-semibold text-slate-700 dark:text-slate-200">
                    {locale === 'zh' ? '透明背景填充色' : 'Transparency Matte Color'}
                  </label>
                  <div className="flex flex-wrap items-center gap-2">
                    {MATTE_PRESETS.map((p) => (
                      <button
                        key={p.hex}
                        type="button"
                        onClick={() => setMatteColor(p.hex)}
                        className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1 text-[11px] font-medium transition-colors ${
                          matteColor.toLowerCase() === p.hex.toLowerCase()
                            ? 'border-blue-500 bg-blue-500/10 text-blue-700 dark:text-blue-300'
                            : 'border-slate-900/[0.08] bg-slate-50 text-slate-600 dark:border-white/10 dark:bg-white/[0.04] dark:text-slate-300'
                        }`}
                      >
                        <span
                          className="h-3 w-3 rounded-full border border-slate-300 dark:border-white/25"
                          style={{ backgroundColor: p.hex }}
                        />
                        <span>{locale === 'zh' ? p.zh : p.en}</span>
                      </button>
                    ))}
                    <label className="inline-flex cursor-pointer items-center gap-1.5 rounded-lg border border-slate-900/[0.08] bg-slate-50 px-2 py-1 text-[11px] font-medium text-slate-600 dark:border-white/10 dark:bg-white/[0.04] dark:text-slate-300">
                      <input
                        type="color"
                        value={matteColor}
                        onChange={(e) => setMatteColor(e.target.value)}
                        className="h-4 w-4 cursor-pointer border-0 bg-transparent p-0"
                      />
                      <span>{locale === 'zh' ? '自定义' : 'Custom'}</span>
                    </label>
                  </div>
                </div>
              )}

              {/* ICO Resolution Selector */}
              {imgFormat === 'ico' && (
                <div>
                  <label className="mb-1.5 block text-xs font-semibold text-slate-700 dark:text-slate-200">
                    {locale === 'zh' ? 'ICO 图标分辨率' : 'ICO Icon Resolution'}
                  </label>
                  <div className="flex flex-wrap gap-1.5">
                    {(['multi', 256, 128, 64, 32] as const).map((sz) => (
                      <button
                        key={String(sz)}
                        type="button"
                        onClick={() => setIcoSize(sz)}
                        className={`rounded-lg border px-2.5 py-1 text-[11px] font-semibold transition-colors ${
                          icoSize === sz
                            ? 'border-blue-500 bg-blue-500/10 text-blue-700 dark:text-blue-300'
                            : 'border-slate-900/[0.08] bg-slate-50 text-slate-600 dark:border-white/10 dark:bg-white/[0.04] dark:text-slate-300'
                        }`}
                      >
                        {sz === 'multi'
                          ? locale === 'zh'
                            ? '多尺寸全套'
                            : 'Multi (16-256)'
                          : `${sz}×${sz}`}
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* SVG Raster Scale */}
              {hasSvgInput && (
                <div>
                  <label className="mb-1.5 block text-xs font-semibold text-slate-700 dark:text-slate-200">
                    {locale === 'zh' ? 'SVG 矢量清晰度倍率' : 'SVG Raster Scale'}
                  </label>
                  <div className="grid grid-cols-3 gap-1.5">
                    {[1, 2, 3].map((s) => (
                      <button
                        key={s}
                        type="button"
                        onClick={() => setSvgScale(s)}
                        className={`rounded-lg border py-1 text-xs font-semibold transition-colors ${
                          svgScale === s
                            ? 'border-blue-500 bg-blue-500/10 text-blue-700 dark:text-blue-300'
                            : 'border-slate-900/[0.08] bg-slate-50 text-slate-600 dark:border-white/10 dark:bg-white/[0.04] dark:text-slate-300'
                        }`}
                      >
                        {s}×
                      </button>
                    ))}
                  </div>
                </div>
              )}

              {/* Resize Options (non-ICO) */}
              {imgFormat !== 'ico' && (
                <div>
                  <label className="mb-1.5 block text-xs font-semibold text-slate-700 dark:text-slate-200">
                    {locale === 'zh' ? '尺寸调整' : 'Resize'}
                  </label>
                  <div className="grid grid-cols-3 gap-1.5">
                    {(
                      [
                        ['keep', '保持原尺寸', 'Original'],
                        ['maxSide', '限制最大边', 'Max Side'],
                        ['percent', '比例缩放', 'Percent'],
                      ] as const
                    ).map(([id, zh, en]) => (
                      <button
                        key={id}
                        type="button"
                        onClick={() => setResizeMode(id)}
                        className={`rounded-lg border py-1.5 text-[11px] font-semibold transition-colors ${
                          resizeMode === id
                            ? 'border-blue-500 bg-blue-500/10 text-blue-700 dark:text-blue-300'
                            : 'border-slate-900/[0.08] bg-slate-50 text-slate-600 dark:border-white/10 dark:bg-white/[0.04] dark:text-slate-300'
                        }`}
                      >
                        {locale === 'zh' ? zh : en}
                      </button>
                    ))}
                  </div>
                  {resizeMode === 'maxSide' && (
                    <div className="mt-2 flex flex-wrap items-center gap-1.5">
                      {[1920, 1280, 1080, 800].map((v) => (
                        <button
                          key={v}
                          type="button"
                          onClick={() => {
                            setMaxSide(v);
                            setMaxSideDraft(String(v));
                          }}
                          className={`rounded-lg px-2 py-1 text-[11px] font-mono font-semibold ${
                            maxSide === v
                              ? 'bg-blue-600 text-white'
                              : 'bg-slate-100 text-slate-600 dark:bg-white/[0.07] dark:text-slate-300'
                          }`}
                        >
                          {v}px
                        </button>
                      ))}
                      <input
                        type="number"
                        min={64}
                        max={8192}
                        value={maxSideDraft}
                        onChange={(e) => {
                          const raw = e.target.value;
                          setMaxSideDraft(raw);
                          const parsed = Number(raw);
                          if (raw.trim() !== '' && Number.isFinite(parsed) && parsed >= 64 && parsed <= 8192) {
                            setMaxSide(Math.round(parsed));
                          }
                        }}
                        onBlur={() => {
                          const parsed = Number(maxSideDraft);
                          const clamped =
                            maxSideDraft.trim() !== '' && Number.isFinite(parsed)
                              ? Math.max(64, Math.min(8192, Math.round(parsed)))
                              : maxSide;
                          setMaxSide(clamped);
                          setMaxSideDraft(String(clamped));
                        }}
                        className="w-20 rounded-lg border border-slate-900/10 bg-white px-2 py-1 text-xs font-mono text-slate-800 dark:border-white/15 dark:bg-white/[0.05] dark:text-slate-100"
                      />
                    </div>
                  )}
                  {resizeMode === 'percent' && (
                    <div className="mt-2 flex items-center gap-2">
                      <input
                        type="range"
                        min={10}
                        max={100}
                        step={5}
                        value={scalePercent}
                        onChange={(e) => setScalePercent(Number(e.target.value))}
                        className="flex-1 accent-blue-600"
                      />
                      <span className="w-10 text-right font-mono text-xs font-bold text-blue-600 dark:text-blue-400">
                        {scalePercent}%
                      </span>
                    </div>
                  )}
                </div>
              )}

              {/* Primary Action Buttons */}
              <div className="space-y-2 border-t border-slate-900/[0.06] pt-3 dark:border-white/[0.06]">
                <button
                  type="button"
                  disabled={imgItems.length === 0 || imgConverting}
                  onClick={() => void handleConvertImages()}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {imgConverting ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      <span>{locale === 'zh' ? '正在批量转换...' : 'Converting...'}</span>
                    </>
                  ) : (
                    <>
                      <RefreshCw className="h-4 w-4" />
                      <span>
                        {locale === 'zh'
                          ? `转换为 ${activeImgMeta.label}${imgItems.length > 0 ? ` (${imgItems.length} 张)` : ''}`
                          : `Convert to ${activeImgMeta.label}${imgItems.length > 0 ? ` (${imgItems.length})` : ''}`}
                      </span>
                    </>
                  )}
                </button>

                {doneImgItems.length > 0 && (
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={imgZipping}
                      onClick={() => void handleDownloadImagesZip()}
                      className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white shadow-sm transition-colors hover:bg-emerald-700 disabled:opacity-50"
                    >
                      {imgZipping ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : doneImgItems.length > 1 ? (
                        <Archive className="h-3.5 w-3.5" />
                      ) : (
                        <Download className="h-3.5 w-3.5" />
                      )}
                      <span>
                        {doneImgItems.length > 1
                          ? locale === 'zh'
                            ? `打包下载全部 (${doneImgItems.length})`
                            : `Download ZIP (${doneImgItems.length})`
                          : t.common.download}
                      </span>
                    </button>

                    <MobileSaveToVaultButton
                      sourceToolId="format-converter"
                      resetKey={`${imgFormat}-${doneImgItems.map((x) => x.outBlob?.size).join(',')}`}
                      getFiles={async () => {
                        const names = makeUniqueNames(
                          doneImgItems.map((it) => ({
                            base: safeConvertedBase(it.file.name, it.outExt),
                            ext: it.outExt,
                          }))
                        );
                        return doneImgItems
                          .filter((it) => it.outBlob)
                          .map((it, idx) => ({ blob: it.outBlob!, filename: names[idx] }));
                      }}
                      labelZh="保存本地"
                      labelEn="Save Local"
                    />
                  </div>
                )}
              </div>
            </div>

            {doneImgItems.length > 0 &&
              ['jpg', 'png', 'webp', 'bmp'].includes(doneImgItems[0].outExt) && (
                <NextToolHandoff
                  targetToolIds={['image-compressor', 'watermark-remover', 'images-to-pdf']}
                  onHandoffToTool={onHandoffToTool}
                  getFiles={async () =>
                    doneImgItems
                      .filter((it) => it.outBlob)
                      .map(
                        (it) =>
                          new File([it.outBlob!], `${getBaseName(it.file.name)}.${it.outExt}`, {
                            type: it.outBlob!.type,
                          })
                      )
                  }
                />
              )}
          </div>
        </div>
      )}

      {/* ════════════════════════════════════════════════════════════════
          TAB 2: AUDIO BATCH FORMAT CONVERTER
         ════════════════════════════════════════════════════════════════ */}
      {tab === 'audio' && (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1fr_330px]">
          {/* Left: Dropzone & Batch Audio Queue */}
          <div className="min-w-0 space-y-4">
            <input
              ref={audInputRef}
              type="file"
              multiple
              accept="audio/*,video/*,.mp3,.wav,.flac,.m4a,.ogg,.opus,.aac,.wma,.aiff,.aif,.amr,.webm,.mp4,.mov,.mkv"
              className="hidden"
              onChange={(e) => {
                const picked = Array.from(e.target.files ?? []);
                if (picked.length > 0) handleIncomingFiles(picked);
                e.target.value = '';
              }}
            />

            {audItems.length === 0 ? (
              <FileDropArea
                accept="audio/*,video/*,.mp3,.wav,.flac,.m4a,.ogg,.opus,.aac,.wma,.aiff,.aif,.amr,.webm,.mp4,.mov,.mkv"
                multiple
                onFiles={handleIncomingFiles}
                title={
                  locale === 'zh'
                    ? '拖入任意多个音频或视频文件，批量转换为目标音频格式'
                    : 'Drop audio or video files here to batch-convert audio formats'
                }
                subtitle={
                  locale === 'zh'
                    ? '支持 MP3 / WAV / FLAC / M4A / OGG / OPUS / AAC / WMA / AMR / AIFF 及视频抽音频互转'
                    : 'Convert MP3, WAV, FLAC, M4A, OGG, OPUS, AAC, WMA, AIFF & video soundtracks locally'
                }
              />
            ) : (
              <div className="space-y-3">
                {/* Audio Queue Toolbar */}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-slate-900/[0.08] bg-white px-4 py-3 dark:border-white/[0.08] dark:bg-[#171A22]">
                  <div className="flex items-center gap-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
                    <Music className="h-4 w-4 text-violet-500" />
                    <span>
                      {locale === 'zh'
                        ? `共 ${audItems.length} 个音频`
                        : `${audItems.length} audio file${audItems.length > 1 ? 's' : ''}`}
                    </span>
                    {doneAudItems.length > 0 && (
                      <span className="rounded-full bg-emerald-500/12 px-2 py-0.5 text-[11px] text-emerald-700 dark:text-emerald-300">
                        {locale === 'zh'
                          ? `已完成 ${doneAudItems.length}/${audItems.length}`
                          : `${doneAudItems.length}/${audItems.length} ready`}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={audConverting}
                      onClick={() => audInputRef.current?.click()}
                      className="inline-flex items-center gap-1 rounded-xl border border-slate-900/[0.09] bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-50 dark:border-white/10 dark:bg-white/[0.05] dark:text-slate-200 dark:hover:bg-white/10"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>{t.common.addMore}</span>
                    </button>
                    <button
                      type="button"
                      disabled={audConverting}
                      onClick={clearAudItems}
                      className="inline-flex items-center gap-1 rounded-xl border border-rose-500/20 bg-rose-500/[0.06] px-2.5 py-1.5 text-xs font-medium text-rose-600 transition-colors hover:bg-rose-500/12 disabled:opacity-50 dark:text-rose-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>{t.common.clear}</span>
                    </button>
                  </div>
                </div>

                {/* Audio Queue List */}
                <div className="space-y-2.5">
                  {audItems.map((item) => {
                    const outSize = item.outBlob?.size ?? 0;
                    const savingsPct =
                      item.outBlob ? calcSavingsPercent(item.file.size, outSize) : null;
                    return (
                      <div
                        key={item.id}
                        className="space-y-2.5 rounded-2xl border border-slate-900/[0.08] bg-white p-3.5 dark:border-white/[0.08] dark:bg-[#171A22]"
                      >
                        <div className="flex flex-wrap items-center gap-3">
                          <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-violet-500/12 text-violet-600 dark:text-violet-300">
                            {item.status === 'done' ? (
                              <CheckCircle2 className="h-5 w-5 text-emerald-500" />
                            ) : item.status === 'converting' || item.status === 'loading-core' ? (
                              <Loader2 className="h-5 w-5 animate-spin text-violet-500" />
                            ) : (
                              <Music className="h-5 w-5" />
                            )}
                          </div>

                          <div className="min-w-0 flex-1">
                            <p className="truncate text-sm font-semibold text-slate-900 dark:text-slate-100">
                              {item.file.name}
                            </p>
                            <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                              <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono font-semibold text-slate-600 dark:bg-white/[0.08] dark:text-slate-300">
                                {item.srcExt}
                              </span>
                              <ArrowRight className="h-3 w-3 text-slate-400" />
                              <span className="rounded bg-violet-500/12 px-1.5 py-0.5 font-mono font-semibold text-violet-600 dark:text-violet-300">
                                {(item.outExt || audFormat).toUpperCase()}
                              </span>
                              {item.duration !== null && (
                                <span>· {formatDuration(item.duration)}</span>
                              )}
                              <span>· {formatBytes(item.file.size)}</span>
                              {item.status === 'done' && item.outBlob && (
                                <>
                                  <ArrowRight className="h-3 w-3 text-slate-400" />
                                  <span className="font-semibold text-slate-800 dark:text-slate-100">
                                    {formatBytes(outSize)}
                                  </span>
                                  {savingsPct !== null && (
                                    <span
                                      className={`rounded-full px-1.5 py-0.5 font-semibold ${
                                        savingsPct >= 0
                                          ? 'bg-emerald-500/12 text-emerald-700 dark:text-emerald-300'
                                          : 'bg-slate-200/80 text-slate-600 dark:bg-white/10 dark:text-slate-300'
                                      }`}
                                    >
                                      {formatSavingsLabel(item.file.size, outSize)}
                                    </span>
                                  )}
                                </>
                              )}
                            </div>
                          </div>

                          <div className="flex shrink-0 items-center gap-1.5">
                            {item.status === 'done' && item.outBlob && (
                              <button
                                type="button"
                                onClick={() =>
                                  downloadBlob(
                                    item.outBlob!,
                                    `${safeConvertedBase(item.file.name, item.outExt)}.${item.outExt}`
                                  )
                                }
                                className="inline-flex items-center gap-1 rounded-xl bg-violet-600 px-3 py-1.5 text-xs font-semibold text-white shadow-sm transition-colors hover:bg-violet-700"
                              >
                                <Download className="h-3.5 w-3.5" />
                                <span>{t.common.download}</span>
                              </button>
                            )}
                            <button
                              type="button"
                              disabled={audConverting}
                              onClick={() => removeAudItem(item.id)}
                              aria-label="Remove audio"
                              className="rounded-xl p-1.5 text-slate-400 transition-colors hover:bg-slate-100 hover:text-rose-500 disabled:opacity-40 dark:hover:bg-white/[0.06]"
                            >
                              <Trash2 className="h-4 w-4" />
                            </button>
                          </div>
                        </div>

                        {(item.status === 'loading-core' || item.status === 'converting') && (
                          <ProgressBar
                            percent={item.progress}
                            label={
                              item.status === 'loading-core'
                                ? t.common.ffmpegLoading
                                : locale === 'zh'
                                  ? `正在本地转码为 ${activeAudMeta.label}...`
                                  : `Transcoding to ${activeAudMeta.label}...`
                            }
                          />
                        )}

                        {item.status === 'error' && item.error && (
                          <p className="rounded-lg bg-rose-500/10 px-2.5 py-1.5 text-[11px] text-rose-600 dark:text-rose-400">
                            {item.error}
                          </p>
                        )}

                        {item.status === 'done' && item.outUrl && (
                          <audio
                            controls
                            preload="metadata"
                            src={item.outUrl}
                            className="h-9 w-full rounded-lg"
                          />
                        )}
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Right: Audio Settings & Export Panel */}
          <div className="space-y-4">
            <div className="space-y-4 rounded-2xl border border-slate-900/[0.08] bg-white p-4 dark:border-white/[0.08] dark:bg-[#171A22]">
              {/* Target Audio Format Grid */}
              <div>
                <label className="mb-2 block text-xs font-semibold text-slate-700 dark:text-slate-200">
                  {locale === 'zh' ? '目标音频格式' : 'Target Audio Format'}
                </label>
                <div className="grid grid-cols-2 gap-2 sm:grid-cols-3 lg:grid-cols-2">
                  {AUDIO_FORMAT_ORDER.map((fmt) => {
                    const meta = AUDIO_FORMAT_META[fmt];
                    const active = audFormat === fmt;
                    return (
                      <button
                        key={fmt}
                        type="button"
                        disabled={audConverting}
                        onClick={() => handleSelectAudFormat(fmt)}
                        className={`flex flex-col items-start rounded-xl border px-3 py-2 text-left transition-all ${
                          active
                            ? 'border-violet-500 bg-violet-500/[0.08] ring-1 ring-violet-500/30 dark:border-violet-400 dark:bg-violet-500/15'
                            : 'border-slate-900/[0.08] bg-slate-50/70 hover:border-slate-300 dark:border-white/[0.08] dark:bg-white/[0.03] dark:hover:border-white/20'
                        } disabled:opacity-50`}
                      >
                        <span
                          className={`text-xs font-bold ${
                            active
                              ? 'text-violet-700 dark:text-violet-300'
                              : 'text-slate-800 dark:text-slate-100'
                          }`}
                        >
                          {meta.label}
                        </span>
                        <span className="mt-0.5 text-[10px] text-slate-500 dark:text-slate-400">
                          {locale === 'zh' ? meta.badgeZh : meta.badgeEn}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Bitrate Selector (for lossy formats) */}
              {activeAudMeta.lossy ? (
                <div>
                  <label className="mb-1.5 block text-xs font-semibold text-slate-700 dark:text-slate-200">
                    {locale === 'zh' ? '音质比特率' : 'Audio Bitrate'}
                  </label>
                  <div className="grid grid-cols-5 gap-1">
                    {(['96k', '128k', '192k', '256k', '320k'] as const).map((br) => (
                      <button
                        key={br}
                        type="button"
                        disabled={audConverting}
                        onClick={() => setAudBitrate(br)}
                        className={`rounded-lg border py-1.5 font-mono text-[11px] font-semibold transition-colors ${
                          audBitrate === br
                            ? 'border-violet-500 bg-violet-500/12 text-violet-700 dark:text-violet-300'
                            : 'border-slate-900/[0.08] bg-slate-50 text-slate-600 dark:border-white/10 dark:bg-white/[0.04] dark:text-slate-300'
                        }`}
                      >
                        {br}
                      </button>
                    ))}
                  </div>
                </div>
              ) : (
                <div className="rounded-xl border border-emerald-500/20 bg-emerald-500/[0.06] px-3 py-2 text-[11px] text-emerald-700 dark:text-emerald-300">
                  {locale === 'zh'
                    ? `${activeAudMeta.label} 为无损编码，将完整保留原始母带音质，无需设置压缩比特率。`
                    : `${activeAudMeta.label} is lossless — preserves full original audio fidelity.`}
                </div>
              )}

              {/* Sample Rate */}
              <div>
                <label className="mb-1.5 block text-xs font-semibold text-slate-700 dark:text-slate-200">
                  {locale === 'zh' ? '采样率' : 'Sample Rate'}
                </label>
                <div className="grid grid-cols-2 gap-1.5">
                  {(
                    [
                      ['keep', '保持原采样率', 'Keep Original'],
                      [48000, '48 kHz (影音)', '48 kHz'],
                      [44100, '44.1 kHz (CD)', '44.1 kHz'],
                      [22050, '22.05 kHz (语音)', '22.05 kHz'],
                    ] as const
                  ).map(([val, zh, en]) => (
                    <button
                      key={String(val)}
                      type="button"
                      disabled={audConverting}
                      onClick={() => setAudSampleRate(val)}
                      className={`rounded-lg border px-2 py-1.5 text-[11px] font-semibold transition-colors ${
                        audSampleRate === val
                          ? 'border-violet-500 bg-violet-500/12 text-violet-700 dark:text-violet-300'
                          : 'border-slate-900/[0.08] bg-slate-50 text-slate-600 dark:border-white/10 dark:bg-white/[0.04] dark:text-slate-300'
                      }`}
                    >
                      {locale === 'zh' ? zh : en}
                    </button>
                  ))}
                </div>
              </div>

              {/* Channels */}
              <div>
                <label className="mb-1.5 block text-xs font-semibold text-slate-700 dark:text-slate-200">
                  {locale === 'zh' ? '声道' : 'Channels'}
                </label>
                <div className="grid grid-cols-3 gap-1.5">
                  {(
                    [
                      ['keep', '原声道', 'Original'],
                      [2, '立体声', 'Stereo'],
                      [1, '单声道', 'Mono'],
                    ] as const
                  ).map(([val, zh, en]) => (
                    <button
                      key={String(val)}
                      type="button"
                      disabled={audConverting}
                      onClick={() => setAudChannels(val)}
                      className={`rounded-lg border py-1.5 text-[11px] font-semibold transition-colors ${
                        audChannels === val
                          ? 'border-violet-500 bg-violet-500/12 text-violet-700 dark:text-violet-300'
                          : 'border-slate-900/[0.08] bg-slate-50 text-slate-600 dark:border-white/10 dark:bg-white/[0.04] dark:text-slate-300'
                      }`}
                    >
                      {locale === 'zh' ? zh : en}
                    </button>
                  ))}
                </div>
              </div>

              {/* Primary Audio Actions */}
              <div className="space-y-2 border-t border-slate-900/[0.06] pt-3 dark:border-white/[0.06]">
                {audConverting ? (
                  <button
                    type="button"
                    onClick={handleCancelAudio}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-2.5 text-sm font-semibold text-rose-600 transition-colors hover:bg-rose-500/15 dark:text-rose-300"
                  >
                    <XCircle className="h-4 w-4" />
                    <span>
                      {locale === 'zh'
                        ? `取消转码 (${audBatchIndex}/${audBatchTotal})`
                        : `Cancel (${audBatchIndex}/${audBatchTotal})`}
                    </span>
                  </button>
                ) : (
                  <button
                    type="button"
                    disabled={audItems.length === 0}
                    onClick={() => void handleConvertAudios()}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-violet-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-violet-700 disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <RefreshCw className="h-4 w-4" />
                    <span>
                      {locale === 'zh'
                        ? `转换为 ${activeAudMeta.label}${audItems.length > 0 ? ` (${audItems.length} 个)` : ''}`
                        : `Convert to ${activeAudMeta.label}${audItems.length > 0 ? ` (${audItems.length})` : ''}`}
                    </span>
                  </button>
                )}

                {doneAudItems.length > 0 && !audConverting && (
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={audZipping}
                      onClick={() => void handleDownloadAudiosZip()}
                      className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white shadow-sm transition-colors hover:bg-emerald-700 disabled:opacity-50"
                    >
                      {audZipping ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : doneAudItems.length > 1 ? (
                        <Archive className="h-3.5 w-3.5" />
                      ) : (
                        <Download className="h-3.5 w-3.5" />
                      )}
                      <span>
                        {doneAudItems.length > 1
                          ? locale === 'zh'
                            ? `打包下载全部 (${doneAudItems.length})`
                            : `Download ZIP (${doneAudItems.length})`
                          : t.common.download}
                      </span>
                    </button>

                    <MobileSaveToVaultButton
                      sourceToolId="format-converter"
                      resetKey={`${audFormat}-${doneAudItems.map((x) => x.outBlob?.size).join(',')}`}
                      getFiles={async () => {
                        const names = makeUniqueNames(
                          doneAudItems.map((it) => ({
                            base: safeConvertedBase(it.file.name, it.outExt),
                            ext: it.outExt,
                          }))
                        );
                        return doneAudItems
                          .filter((it) => it.outBlob)
                          .map((it, idx) => ({ blob: it.outBlob!, filename: names[idx] }));
                      }}
                      labelZh="保存本地"
                      labelEn="Save Local"
                    />
                  </div>
                )}
              </div>
            </div>

            {doneAudItems.length > 0 && !audConverting && (
              <NextToolHandoff
                targetToolIds={['audio-studio']}
                onHandoffToTool={onHandoffToTool}
                getFiles={async () =>
                  doneAudItems
                    .filter((it) => it.outBlob)
                    .map(
                      (it) =>
                        new File([it.outBlob!], `${getBaseName(it.file.name)}.${it.outExt}`, {
                          type: it.outBlob!.type,
                        })
                    )
                }
              />
            )}
          </div>
        </div>
      )}

      {/* ════════════════════════════════════════════════════════════════
          TAB 3: E-BOOK BATCH FORMAT CONVERTER (TXT / EPUB / MOBI / AZW3 / HTML / MD)
         ════════════════════════════════════════════════════════════════ */}
      {tab === 'ebook' && (
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-[1fr_330px]">
          {/* Left: Dropzone & Batch E-Book Queue */}
          <div className="min-w-0 space-y-4">
            <input
              ref={ebookInputRef}
              type="file"
              multiple
              accept=".txt,.epub,.mobi,.azw,.azw3,.prc,.html,.htm,.md,.markdown,application/epub+zip,text/plain,text/html,text/markdown"
              className="hidden"
              onChange={(e) => {
                const picked = Array.from(e.target.files ?? []);
                if (picked.length > 0) handleIncomingFiles(picked);
                e.target.value = '';
              }}
            />

            {ebookItems.length === 0 ? (
              <FileDropArea
                accept=".txt,.epub,.mobi,.azw,.azw3,.prc,.html,.htm,.md,.markdown,application/epub+zip,text/plain,text/html,text/markdown"
                multiple
                onFiles={handleIncomingFiles}
                title={
                  locale === 'zh'
                    ? '拖入 TXT / EPUB / MOBI / AZW3 / HTML / MD 电子书，离线极速互转'
                    : 'Drop TXT, EPUB, MOBI, AZW3, HTML, or Markdown e-books to convert locally'
                }
                subtitle={
                  locale === 'zh'
                    ? '自动识别 GBK / UTF-8 中文编码零乱码 · 智能识别章节目录 · 生成微信读书/Apple Books/Kindle 标准电子书'
                    : 'Auto-detects UTF-8 / GB18030 encoding · Smart chapter detection · Spec-compliant EPUB 3 & MOBI 6 output'
                }
              />
            ) : (
              <div className="space-y-3">
                {/* E-Book Queue Toolbar */}
                <div className="flex flex-wrap items-center justify-between gap-2 rounded-2xl border border-slate-900/[0.08] bg-white px-4 py-3 dark:border-white/[0.08] dark:bg-[#171A22]">
                  <div className="flex items-center gap-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
                    <BookOpen className="h-4 w-4 text-amber-500" />
                    <span>
                      {locale === 'zh'
                        ? `共 ${ebookItems.length} 本电子书`
                        : `${ebookItems.length} e-book${ebookItems.length > 1 ? 's' : ''}`}
                    </span>
                    {doneEbookItems.length > 0 && (
                      <span className="rounded-full bg-emerald-500/12 px-2 py-0.5 text-[11px] text-emerald-700 dark:text-emerald-300">
                        {locale === 'zh'
                          ? `已完成 ${doneEbookItems.length}/${ebookItems.length}`
                          : `${doneEbookItems.length}/${ebookItems.length} ready`}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-2">
                    <button
                      type="button"
                      disabled={ebookConverting}
                      onClick={() => ebookInputRef.current?.click()}
                      className="inline-flex items-center gap-1 rounded-xl border border-slate-900/[0.09] bg-slate-50 px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-100 disabled:opacity-50 dark:border-white/10 dark:bg-white/[0.05] dark:text-slate-200 dark:hover:bg-white/10"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>{t.common.addMore}</span>
                    </button>
                    <button
                      type="button"
                      disabled={ebookConverting}
                      onClick={clearEbookItems}
                      className="inline-flex items-center gap-1 rounded-xl border border-rose-500/20 bg-rose-500/[0.06] px-2.5 py-1.5 text-xs font-medium text-rose-600 transition-colors hover:bg-rose-500/12 disabled:opacity-50 dark:text-rose-400"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                      <span>{t.common.clear}</span>
                    </button>
                  </div>
                </div>

                {/* E-Book Queue List */}
                <div className="space-y-2.5">
                  {ebookItems.map((item) => {
                    const outSize = item.outBlob?.size ?? 0;
                    return (
                      <div
                        key={item.id}
                        className="flex flex-wrap items-center gap-3 rounded-2xl border border-slate-900/[0.08] bg-white p-3.5 dark:border-white/[0.08] dark:bg-[#171A22]"
                      >
                        <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-xl bg-amber-500/12 text-amber-600 dark:text-amber-300">
                          {item.status === 'done' ? (
                            <CheckCircle2 className="h-5 w-5 text-emerald-500" />
                          ) : item.status === 'converting' || item.status === 'parsing' ? (
                            <Loader2 className="h-5 w-5 animate-spin text-amber-500" />
                          ) : (
                            <BookOpen className="h-5 w-5" />
                          )}
                        </div>

                        <div className="min-w-0 flex-1">
                          <p className="truncate text-sm font-semibold text-slate-900 dark:text-slate-100">
                            {item.detectedTitle || item.file.name}
                          </p>
                          <div className="mt-1 flex flex-wrap items-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400">
                            <span className="rounded bg-slate-100 px-1.5 py-0.5 font-mono font-semibold text-slate-600 dark:bg-white/[0.08] dark:text-slate-300">
                              {item.srcExt}
                            </span>
                            <ArrowRight className="h-3 w-3 text-slate-400" />
                            <span className="rounded bg-amber-500/12 px-1.5 py-0.5 font-mono font-semibold text-amber-700 dark:text-amber-300">
                              {(item.outExt || ebookFormat).toUpperCase()}
                            </span>
                            {item.chapterCount > 0 && (
                              <span>
                                · {item.chapterCount} {locale === 'zh' ? '章' : 'ch'}
                              </span>
                            )}
                            {item.totalChars > 0 && (
                              <span>
                                · {item.totalChars >= 10000
                                  ? locale === 'zh'
                                    ? `${(item.totalChars / 10000).toFixed(1)}万字`
                                    : `${(item.totalChars / 1000).toFixed(1)}k chars`
                                  : `${item.totalChars} ${locale === 'zh' ? '字' : 'chars'}`}
                              </span>
                            )}
                            <span>· {formatBytes(item.file.size)}</span>
                            {item.status === 'done' && item.outBlob && (
                              <>
                                <ArrowRight className="h-3 w-3 text-slate-400" />
                                <span className="font-semibold text-slate-800 dark:text-slate-100">
                                  {formatBytes(outSize)}
                                </span>
                              </>
                            )}
                          </div>
                          {item.status === 'error' && item.error && (
                            <p className="mt-1.5 rounded-lg bg-rose-500/10 px-2.5 py-1 text-[11px] text-rose-600 dark:text-rose-400">
                              {item.error}
                            </p>
                          )}
                        </div>

                        <div className="flex shrink-0 items-center gap-1.5">
                          {item.status === 'done' && item.outBlob && (
                            <button
                              type="button"
                              onClick={() =>
                                downloadBlob(
                                  item.outBlob!,
                                  `${safeConvertedBase(item.file.name, item.outExt)}.${item.outExt}`
                                )
                              }
                              className="inline-flex items-center gap-1 rounded-xl bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white shadow-sm transition-colors hover:bg-amber-700"
                            >
                              <Download className="h-3.5 w-3.5" />
                              <span>{t.common.download}</span>
                            </button>
                          )}
                          <button
                            type="button"
                            disabled={ebookConverting}
                            onClick={() => removeEbookItem(item.id)}
                            aria-label="Remove e-book"
                            className="rounded-xl p-1.5 text-slate-400 transition-colors hover:bg-slate-100 hover:text-rose-500 disabled:opacity-40 dark:hover:bg-white/[0.06]"
                          >
                            <Trash2 className="h-4 w-4" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>
            )}
          </div>

          {/* Right: E-Book Settings & Export Panel */}
          <div className="space-y-4">
            <div className="space-y-4 rounded-2xl border border-slate-900/[0.08] bg-white p-4 dark:border-white/[0.08] dark:bg-[#171A22]">
              {/* Target E-Book Format Grid */}
              <div>
                <label className="mb-2 block text-xs font-semibold text-slate-700 dark:text-slate-200">
                  {locale === 'zh' ? '目标电子书格式' : 'Target E-Book Format'}
                </label>
                <div className="grid grid-cols-2 gap-2">
                  {EBOOK_FORMAT_ORDER.map((fmt) => {
                    const meta = EBOOK_FORMAT_META[fmt];
                    const active = ebookFormat === fmt;
                    return (
                      <button
                        key={fmt}
                        type="button"
                        disabled={ebookConverting}
                        onClick={() => handleSelectEbookFormat(fmt)}
                        className={`flex flex-col items-start rounded-xl border px-3 py-2 text-left transition-all ${
                          active
                            ? 'border-amber-500 bg-amber-500/[0.08] ring-1 ring-amber-500/30 dark:border-amber-400 dark:bg-amber-500/15'
                            : 'border-slate-900/[0.08] bg-slate-50/70 hover:border-slate-300 dark:border-white/[0.08] dark:bg-white/[0.03] dark:hover:border-white/20'
                        } disabled:opacity-50`}
                      >
                        <span
                          className={`text-xs font-bold ${
                            active
                              ? 'text-amber-700 dark:text-amber-300'
                              : 'text-slate-800 dark:text-slate-100'
                          }`}
                        >
                          {meta.label}
                        </span>
                        <span className="mt-0.5 text-[10px] text-slate-500 dark:text-slate-400">
                          {locale === 'zh' ? meta.badgeZh : meta.badgeEn}
                        </span>
                      </button>
                    );
                  })}
                </div>
              </div>

              {/* Smart Chapter Split Toggle */}
              <label className="flex cursor-pointer items-start gap-2.5 rounded-xl border border-slate-900/[0.07] bg-slate-50/80 p-3 dark:border-white/[0.07] dark:bg-white/[0.03]">
                <input
                  type="checkbox"
                  checked={ebookAutoSplit}
                  onChange={(e) => setEbookAutoSplit(e.target.checked)}
                  className="mt-0.5 h-4 w-4 rounded accent-amber-600"
                />
                <span className="text-xs leading-relaxed text-slate-700 dark:text-slate-300">
                  <strong className="block font-semibold text-slate-900 dark:text-white">
                    {locale === 'zh' ? '智能识别章节与目录' : 'Smart Chapter & TOC Detection'}
                  </strong>
                  <span className="text-[11px] text-slate-500 dark:text-slate-400">
                    {locale === 'zh'
                      ? '自动识别“第X章/回/卷”与 Chapter 标题，TXT 转 EPUB/MOBI 自动生成可跳转目录'
                      : 'Automatically detects Chinese/English chapter headings and generates navigable TOC'}
                  </span>
                </span>
              </label>

              {/* Optional Metadata Overrides (for EPUB / MOBI / HTML) */}
              {ebookFormat !== 'txt' && (
                <div className="space-y-2.5">
                  {ebookItems.length <= 1 && (
                    <div>
                      <label className="mb-1 block text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                        {locale === 'zh' ? '书名（留空自动识别）' : 'Book Title (auto if blank)'}
                      </label>
                      <input
                        type="text"
                        value={ebookCustomTitle}
                        onChange={(e) => setEbookCustomTitle(e.target.value)}
                        placeholder={
                          ebookItems[0]?.detectedTitle ||
                          (locale === 'zh' ? '例如：三体' : 'e.g. The Three-Body Problem')
                        }
                        className="w-full rounded-xl border border-slate-900/10 bg-slate-50 px-3 py-1.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-amber-500 focus:outline-none dark:border-white/10 dark:bg-white/[0.05] dark:text-white"
                      />
                    </div>
                  )}
                  <div>
                    <label className="mb-1 block text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                      {locale === 'zh' ? '作者（选填）' : 'Author (optional)'}
                    </label>
                    <input
                      type="text"
                      value={ebookCustomAuthor}
                      onChange={(e) => setEbookCustomAuthor(e.target.value)}
                      placeholder={
                        ebookItems[0]?.detectedAuthor ||
                        (locale === 'zh' ? '留空保留原信息' : 'Keep original if blank')
                      }
                      className="w-full rounded-xl border border-slate-900/10 bg-slate-50 px-3 py-1.5 text-xs text-slate-900 placeholder:text-slate-400 focus:border-amber-500 focus:outline-none dark:border-white/10 dark:bg-white/[0.05] dark:text-white"
                    />
                  </div>
                </div>
              )}

              {/* Primary E-Book Actions */}
              <div className="space-y-2 border-t border-slate-900/[0.06] pt-3 dark:border-white/[0.06]">
                <button
                  type="button"
                  disabled={ebookItems.length === 0 || ebookConverting}
                  onClick={() => void handleConvertEbooks()}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-amber-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-amber-700 disabled:cursor-not-allowed disabled:opacity-45"
                >
                  {ebookConverting ? (
                    <>
                      <Loader2 className="h-4 w-4 animate-spin" />
                      <span>{locale === 'zh' ? '正在转换电子书...' : 'Converting e-books...'}</span>
                    </>
                  ) : (
                    <>
                      <RefreshCw className="h-4 w-4" />
                      <span>
                        {locale === 'zh'
                          ? `转换为 ${activeEbookMeta.label}${ebookItems.length > 0 ? ` (${ebookItems.length} 本)` : ''}`
                          : `Convert to ${activeEbookMeta.label}${ebookItems.length > 0 ? ` (${ebookItems.length})` : ''}`}
                      </span>
                    </>
                  )}
                </button>

                {doneEbookItems.length > 0 && !ebookConverting && (
                  <div className="flex flex-wrap gap-2">
                    <button
                      type="button"
                      disabled={ebookZipping}
                      onClick={() => void handleDownloadEbooksZip()}
                      className="inline-flex flex-1 items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-2 text-xs font-semibold text-white shadow-sm transition-colors hover:bg-emerald-700 disabled:opacity-50"
                    >
                      {ebookZipping ? (
                        <Loader2 className="h-3.5 w-3.5 animate-spin" />
                      ) : doneEbookItems.length > 1 ? (
                        <Archive className="h-3.5 w-3.5" />
                      ) : (
                        <Download className="h-3.5 w-3.5" />
                      )}
                      <span>
                        {doneEbookItems.length > 1
                          ? locale === 'zh'
                            ? `打包下载全部 (${doneEbookItems.length})`
                            : `Download ZIP (${doneEbookItems.length})`
                          : t.common.download}
                      </span>
                    </button>

                    <MobileSaveToVaultButton
                      sourceToolId="format-converter"
                      resetKey={`${ebookFormat}-${doneEbookItems.map((x) => x.outBlob?.size).join(',')}`}
                      getFiles={async () => {
                        const names = makeUniqueNames(
                          doneEbookItems.map((it) => ({
                            base: safeConvertedBase(it.file.name, it.outExt),
                            ext: it.outExt,
                          }))
                        );
                        return doneEbookItems
                          .filter((it) => it.outBlob)
                          .map((it, idx) => ({ blob: it.outBlob!, filename: names[idx] }));
                      }}
                      labelZh="保存本地"
                      labelEn="Save Local"
                    />
                  </div>
                )}
              </div>
            </div>

            <div className="rounded-2xl border border-slate-900/[0.06] bg-slate-50/70 p-3.5 text-[11px] leading-relaxed text-slate-600 dark:border-white/[0.06] dark:bg-white/[0.02] dark:text-slate-400">
              {locale === 'zh'
                ? '提示：支持无 DRM 加密的 TXT、EPUB、MOBI、AZW3、HTML、MD 电子书互转；自动兼容中文 GBK/GB18030 老旧 TXT 小说编码，无需手动转码。'
                : 'Tip: Supports DRM-free TXT, EPUB, MOBI, AZW3, HTML, and Markdown e-books with automatic UTF-8 & GB18030 detection.'}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
