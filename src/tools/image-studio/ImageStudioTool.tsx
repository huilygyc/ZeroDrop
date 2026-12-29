import React, { useCallback, useEffect, useRef, useState } from 'react';
import JSZip from 'jszip';
import {
  Archive,
  ArrowDown,
  ArrowUp,
  Check,
  Copy,
  Crop,
  Download,
  FlipHorizontal,
  FlipVertical,
  Grid3x3,
  Image as ImageIcon,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  Repeat,
  RotateCw,
  Stamp,
  Trash2,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import {
  copyImageBlobToClipboard,
  downloadBlob,
  formatBytes,
  getBaseName,
  getFileExtension,
} from '../../lib/format';
import { FileDropArea } from '../../components/FileDropArea';
import { NextToolHandoff } from '../../components/NextToolHandoff';
import { MobileSaveToVaultButton } from '../../components/MobileSaveToVaultButton';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';
import { createDownscaledThumb, revokeThumbUrl } from '../../lib/thumbnail';

type StudioTab = 'convert' | 'crop' | 'stitch' | 'watermark';
type TargetFmt = 'image/jpeg' | 'image/png' | 'image/webp';
type ResizeMode = 'keep' | 'maxSide' | 'percent';
type AspectKey = 'free' | '1:1' | '4:3' | '3:4' | '16:9' | '9:16';
type GridPreset = '3x3' | '2x2' | '1x3' | '3x1';

interface BatchImageItem {
  id: string;
  file: File;
  thumbUrl: string;
  width: number;
  height: number;
  outBlob: Blob | null;
}

interface CropRect {
  x: number; // normalized 0..1
  y: number;
  w: number;
  h: number;
}

const WATERMARK_PRESETS_ZH = [
  '仅供办理入职使用，他用无效',
  '仅供银行开户验证，复印无效',
  '仅供租房签约使用，他用无效',
  'FOR VERIFICATION ONLY',
];

const WATERMARK_PRESETS_EN = [
  'FOR VERIFICATION ONLY',
  'CONFIDENTIAL · DO NOT DISTRIBUTE',
  'FOR ONBOARDING USE ONLY',
  'COPY INVALID FOR OTHER USE',
];

const WATERMARK_COLORS = [
  { id: 'gray', zh: '灰', en: 'Gray', hex: '#475569' },
  { id: 'red', zh: '红', en: 'Red', hex: '#DC2626' },
  { id: 'blue', zh: '蓝', en: 'Blue', hex: '#2563EB' },
  { id: 'white', zh: '白', en: 'White', hex: '#FFFFFF' },
  { id: 'black', zh: '黑', en: 'Black', hex: '#0F1115' },
];

async function decodeImageEl(file: File | Blob): Promise<HTMLImageElement> {
  let blob: Blob = file;
  if (file instanceof File && (!file.type || file.type === 'application/octet-stream')) {
    const ext = file.name.split('.').pop()?.toLowerCase() || '';
    const map: Record<string, string> = {
      avif: 'image/avif',
      webp: 'image/webp',
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      bmp: 'image/bmp',
      gif: 'image/gif',
    };
    if (map[ext]) blob = new Blob([file], { type: map[ext] });
  }
  const url = URL.createObjectURL(blob);
  return new Promise((resolve, reject) => {
    const img = new Image();
    const timer = window.setTimeout(() => {
      URL.revokeObjectURL(url);
      reject(new Error('Image decode timeout'));
    }, 12000);
    img.onload = () => {
      window.clearTimeout(timer);
      URL.revokeObjectURL(url);
      resolve(img);
    };
    img.onerror = () => {
      window.clearTimeout(timer);
      URL.revokeObjectURL(url);
      reject(new Error('Image decode failed'));
    };
    img.src = url;
  });
}

function getExtFromMime(mime: TargetFmt): string {
  if (mime === 'image/png') return 'png';
  if (mime === 'image/webp') return 'webp';
  return 'jpg';
}

function aspectValue(key: AspectKey): number | null {
  switch (key) {
    case '1:1':
      return 1;
    case '4:3':
      return 4 / 3;
    case '3:4':
      return 3 / 4;
    case '16:9':
      return 16 / 9;
    case '9:16':
      return 9 / 16;
    default:
      return null;
  }
}

export default function ImageStudioTool({
  initialFiles,
  onConsumeInitialFiles,
  onHandoffToTool,
}: ToolComponentProps) {
  const { locale } = useLanguage();
  const [tab, setTab] = useState<StudioTab>('convert');

  // Shared multi-image list (used by Batch Convert & Stitch)
  const [items, setItems] = useState<BatchImageItem[]>([]);
  const [busy, setBusy] = useState(false);
  const [copied, setCopied] = useState(false);

  // Tab 1: Convert & Resize
  const [targetFmt, setTargetFmt] = useState<TargetFmt>('image/jpeg');
  const [quality, setQuality] = useState<number>(90);
  const [resizeMode, setResizeMode] = useState<ResizeMode>('keep');
  const [maxSidePx, setMaxSidePx] = useState<number>(1920);
  const [maxSideDraft, setMaxSideDraft] = useState<string>('1920');
  const [scalePct, setScalePct] = useState<number>(75);

  // Shared single-image working canvas (used by Crop, Grid Split, Watermark)
  const [singleFile, setSingleFile] = useState<File | null>(null);
  const [singleImg, setSingleImg] = useState<HTMLImageElement | null>(null);

  // Tab 2: Crop & Transform
  const [cropRect, setCropRect] = useState<CropRect>({ x: 0.08, y: 0.08, w: 0.84, h: 0.84 });
  const [aspectKey, setAspectKey] = useState<AspectKey>('free');
  const [rotation, setRotation] = useState<0 | 90 | 180 | 270>(0);
  const [flipH, setFlipH] = useState(false);
  const [flipV, setFlipV] = useState(false);
  const cropCanvasRef = useRef<HTMLCanvasElement>(null);
  const cropDragRef = useRef<{
    mode: 'move' | 'tl' | 'tr' | 'br' | 'bl';
    startX: number;
    startY: number;
    orig: CropRect;
  } | null>(null);

  // Tab 3: Stitch & Grid Split
  const [stitchSubMode, setStitchSubMode] = useState<'stitch' | 'grid'>('stitch');
  const [stitchDir, setStitchDir] = useState<'vertical' | 'horizontal'>('vertical');
  const [stitchGap, setStitchGap] = useState<number>(0);
  const [stitchBg, setStitchBg] = useState<'#FFFFFF' | '#0F1115' | 'transparent'>('#FFFFFF');
  const [gridPreset, setGridPreset] = useState<GridPreset>('3x3');
  const [gridError, setGridError] = useState<string | null>(null);
  const stitchCanvasRef = useRef<HTMLCanvasElement>(null);
  const gridCanvasRef = useRef<HTMLCanvasElement>(null);

  // Tab 4: Anti-Theft Watermark
  const [wmText, setWmText] = useState<string>(
    locale === 'zh' ? WATERMARK_PRESETS_ZH[0] : WATERMARK_PRESETS_EN[0]
  );
  const [wmColor, setWmColor] = useState<string>('#475569');
  const [wmOpacity, setWmOpacity] = useState<number>(28);
  const [wmSize, setWmSize] = useState<number>(28);
  const [wmAngle, setWmAngle] = useState<number>(-28);
  const [wmDensity, setWmDensity] = useState<number>(180);
  const wmCanvasRef = useRef<HTMLCanvasElement>(null);

  const addMoreRef = useRef<HTMLInputElement>(null);
  const itemsRef = useRef<BatchImageItem[]>([]);
  itemsRef.current = items;
  const unmountedRef = useRef(false);
  const batchEpochRef = useRef(0);
  const thumbUrlsRef = useRef<string[]>([]);
  const cropBaseCacheRef = useRef<{
    img: HTMLImageElement;
    rotation: number;
    flipH: boolean;
    flipV: boolean;
    canvas: HTMLCanvasElement;
  } | null>(null);
  const decodedItemCacheRef = useRef<Map<string, HTMLImageElement>>(new Map());

  useUnmountCleanup(() => {
    unmountedRef.current = true;
    batchEpochRef.current += 1;
    for (const u of thumbUrlsRef.current) revokeThumbUrl(u);
    thumbUrlsRef.current = [];
    if (cropBaseCacheRef.current) {
      cropBaseCacheRef.current.canvas.width = 0;
      cropBaseCacheRef.current.canvas.height = 0;
      cropBaseCacheRef.current = null;
    }
    decodedItemCacheRef.current.clear();
  });

  const removeBatchItem = useCallback((id: string) => {
    const target = itemsRef.current.find((x) => x.id === id);
    if (target) {
      revokeThumbUrl(target.thumbUrl);
      thumbUrlsRef.current = thumbUrlsRef.current.filter((u) => u !== target.thumbUrl);
    }
    decodedItemCacheRef.current.delete(id);
    setItems((prev) => prev.filter((x) => x.id !== id));
  }, []);

  const clearBatchItems = useCallback(() => {
    batchEpochRef.current += 1;
    for (const x of itemsRef.current) {
      revokeThumbUrl(x.thumbUrl);
    }
    thumbUrlsRef.current = [];
    decodedItemCacheRef.current.clear();
    setItems([]);
  }, []);

  const loadSingleImage = useCallback(async (f: File) => {
    try {
      const img = await decodeImageEl(f);
      if (unmountedRef.current) return;
      setSingleFile(f);
      setSingleImg(img);
      setGridError(null);
      setRotation(0);
      setFlipH(false);
      setFlipV(false);
      setCropRect({ x: 0.08, y: 0.08, w: 0.84, h: 0.84 });
    } catch {
      // ignore invalid file
    }
  }, []);

  const addBatchFiles = useCallback(
    async (incoming: File[]) => {
      const valid = incoming.filter(
        (f) => f.type.startsWith('image/') || /\.(png|jpe?g|webp|bmp|avif|gif)$/i.test(f.name)
      );
      if (valid.length === 0) return;

      if (!singleFile) {
        void loadSingleImage(valid[0]);
      }

      const epoch = batchEpochRef.current;
      const CHUNK_SIZE = 4;
      for (let start = 0; start < valid.length; start += CHUNK_SIZE) {
        if (unmountedRef.current || epoch !== batchEpochRef.current) return;
        const slice = valid.slice(start, start + CHUNK_SIZE);
        const chunkAdded: BatchImageItem[] = [];

        for (let i = 0; i < slice.length; i++) {
          if (unmountedRef.current || epoch !== batchEpochRef.current) {
            for (const a of chunkAdded) revokeThumbUrl(a.thumbUrl);
            return;
          }
          const f = slice[i];
          const thumb = await createDownscaledThumb(f, 192);
          if (unmountedRef.current || epoch !== batchEpochRef.current) {
            revokeThumbUrl(thumb.thumbUrl);
            for (const a of chunkAdded) revokeThumbUrl(a.thumbUrl);
            return;
          }
          if (thumb.isFallback && thumb.width === 0) {
            revokeThumbUrl(thumb.thumbUrl);
            continue;
          }
          chunkAdded.push({
            id: `img-${Date.now()}-${start + i}-${Math.random().toString(36).slice(2, 6)}`,
            file: f,
            thumbUrl: thumb.thumbUrl,
            width: thumb.width,
            height: thumb.height,
            outBlob: null,
          });
        }

        if (unmountedRef.current || epoch !== batchEpochRef.current) {
          for (const a of chunkAdded) revokeThumbUrl(a.thumbUrl);
          return;
        }
        if (chunkAdded.length > 0) {
          for (const a of chunkAdded) thumbUrlsRef.current.push(a.thumbUrl);
          setItems((prev) => [...prev, ...chunkAdded]);
        }
        if (start + CHUNK_SIZE < valid.length) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
      }
    },
    [loadSingleImage, singleFile]
  );

  useInitialFiles(initialFiles, onConsumeInitialFiles, (files) => {
    void addBatchFiles(files);
  });

  // --- Tab 1: Batch Convert & Resize ---
  const convertOne = useCallback(
    async (item: BatchImageItem): Promise<Blob | null> => {
      const img = await decodeImageEl(item.file);
      const sw = img.naturalWidth || img.width;
      const sh = img.naturalHeight || img.height;
      let tw = sw;
      let th = sh;

      if (resizeMode === 'maxSide') {
        const s = Math.min(1, maxSidePx / Math.max(1, sw, sh));
        tw = Math.max(1, Math.round(sw * s));
        th = Math.max(1, Math.round(sh * s));
      } else if (resizeMode === 'percent') {
        const s = Math.max(0.1, Math.min(2, scalePct / 100));
        tw = Math.max(1, Math.round(sw * s));
        th = Math.max(1, Math.round(sh * s));
      }

      const canvas = document.createElement('canvas');
      canvas.width = tw;
      canvas.height = th;
      try {
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) return null;
        if (targetFmt === 'image/jpeg') {
          ctx.fillStyle = '#FFFFFF';
          ctx.fillRect(0, 0, tw, th);
        }
        ctx.imageSmoothingEnabled = true;
        ctx.imageSmoothingQuality = 'high';
        ctx.drawImage(img, 0, 0, tw, th);
        return await new Promise<Blob | null>((r) =>
          canvas.toBlob((b) => r(b), targetFmt, targetFmt === 'image/png' ? undefined : quality / 100)
        );
      } finally {
        canvas.width = 0;
        canvas.height = 0;
      }
    },
    [maxSidePx, quality, resizeMode, scalePct, targetFmt]
  );

  const runBatchConvert = async () => {
    if (items.length === 0 || busy) return;
    setBusy(true);
    try {
      const updated = [...items];
      for (let i = 0; i < updated.length; i++) {
        const blob = await convertOne(updated[i]);
        updated[i] = { ...updated[i], outBlob: blob };
      }
      setItems(updated);

      const ext = getExtFromMime(targetFmt);
      if (updated.length === 1 && updated[0].outBlob) {
        const srcExt = getFileExtension(updated[0].file.name).toLowerCase();
        const outBase =
          srcExt === ext.toLowerCase() || (srcExt === 'jpeg' && ext === 'jpg')
            ? `${getBaseName(updated[0].file.name)}-edited`
            : getBaseName(updated[0].file.name);
        downloadBlob(updated[0].outBlob, `${outBase}.${ext}`);
      } else if (updated.length > 1) {
        const zip = new JSZip();
        updated.forEach((it, idx) => {
          if (it.outBlob) {
            zip.file(`${String(idx + 1).padStart(2, '0')}-${getBaseName(it.file.name)}.${ext}`, it.outBlob);
          }
        });
        const zipBlob = await zip.generateAsync({ type: 'blob' });
        downloadBlob(zipBlob, `ZeroDrop-Converted-${updated.length}imgs.zip`);
      }
    } finally {
      setBusy(false);
    }
  };

  // --- Tab 2: Crop & Transform Helpers ---
  const buildTransformedSource = useCallback(
    (img: HTMLImageElement): HTMLCanvasElement => {
      const iw = img.naturalWidth || img.width;
      const ih = img.naturalHeight || img.height;
      const swapped = rotation === 90 || rotation === 270;
      const w = swapped ? ih : iw;
      const h = swapped ? iw : ih;
      const c = document.createElement('canvas');
      c.width = w;
      c.height = h;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      if (!ctx) return c;
      ctx.translate(w / 2, h / 2);
      ctx.rotate((rotation * Math.PI) / 180);
      ctx.scale(flipH ? -1 : 1, flipV ? -1 : 1);
      ctx.drawImage(img, -iw / 2, -ih / 2);
      return c;
    },
    [flipH, flipV, rotation]
  );

  // Repaint Crop Editor Canvas (caches display-sized rotated/flipped base so dragging crop box is locked 60 FPS!)
  useEffect(() => {
    if (tab !== 'crop' || !singleImg || !cropCanvasRef.current) return;
    const rafId = requestAnimationFrame(() => {
      const canvas = cropCanvasRef.current;
      if (!canvas || !singleImg) return;

      let cached = cropBaseCacheRef.current;
      if (
        !cached ||
        cached.img !== singleImg ||
        cached.rotation !== rotation ||
        cached.flipH !== flipH ||
        cached.flipV !== flipV
      ) {
        if (cached) {
          cached.canvas.width = 0;
          cached.canvas.height = 0;
        }
        const iw = singleImg.naturalWidth || singleImg.width;
        const ih = singleImg.naturalHeight || singleImg.height;
        const swapped = rotation === 90 || rotation === 270;
        const tw = swapped ? ih : iw;
        const th = swapped ? iw : ih;
        const scale = Math.min(1, 1080 / Math.max(1, tw, th));
        const pw = Math.max(1, Math.round(tw * scale));
        const ph = Math.max(1, Math.round(th * scale));
        const base = document.createElement('canvas');
        base.width = pw;
        base.height = ph;
        const bCtx = base.getContext('2d');
        if (bCtx) {
          bCtx.translate(pw / 2, ph / 2);
          bCtx.rotate((rotation * Math.PI) / 180);
          bCtx.scale(flipH ? -1 : 1, flipV ? -1 : 1);
          const drawW = swapped ? ph : pw;
          const drawH = swapped ? pw : ph;
          bCtx.drawImage(singleImg, -drawW / 2, -drawH / 2, drawW, drawH);
        }
        cached = { img: singleImg, rotation, flipH, flipV, canvas: base };
        cropBaseCacheRef.current = cached;
      }

      const pw = cached.canvas.width;
      const ph = cached.canvas.height;
      if (canvas.width !== pw || canvas.height !== ph) {
        canvas.width = pw;
        canvas.height = ph;
      }
      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      ctx.drawImage(cached.canvas, 0, 0);

      const rx = cropRect.x * pw;
      const ry = cropRect.y * ph;
      const rw = cropRect.w * pw;
      const rh = cropRect.h * ph;

      // Darken exterior
      ctx.save();
      ctx.fillStyle = 'rgba(11, 12, 15, 0.52)';
      ctx.beginPath();
      ctx.rect(0, 0, pw, ph);
      ctx.rect(rx, ry, rw, rh);
      ctx.fill('evenodd');

      // Crisp crop border & rule-of-thirds grid
      ctx.strokeStyle = '#3B82F6';
      ctx.lineWidth = Math.max(2, pw / 320);
      ctx.strokeRect(rx, ry, rw, rh);

      ctx.strokeStyle = 'rgba(255,255,255,0.45)';
      ctx.lineWidth = 1;
      for (let i = 1; i <= 2; i++) {
        ctx.beginPath();
        ctx.moveTo(rx + (rw * i) / 3, ry);
        ctx.lineTo(rx + (rw * i) / 3, ry + rh);
        ctx.moveTo(rx, ry + (rh * i) / 3);
        ctx.lineTo(rx + rw, ry + (rh * i) / 3);
        ctx.stroke();
      }

      // 4 Corner handles
      const hr = Math.max(10, Math.round(Math.min(pw, ph) / 36));
      const corners = [
        [rx, ry],
        [rx + rw, ry],
        [rx + rw, ry + rh],
        [rx, ry + rh],
      ];
      for (const [cx, cy] of corners) {
        ctx.beginPath();
        ctx.arc(cx, cy, hr, 0, Math.PI * 2);
        ctx.fillStyle = '#2563EB';
        ctx.fill();
        ctx.lineWidth = 2.5;
        ctx.strokeStyle = '#FFFFFF';
        ctx.stroke();
      }
      ctx.restore();
    });
    return () => cancelAnimationFrame(rafId);
  }, [tab, singleImg, cropRect, rotation, flipH, flipV]);

  const applyAspectPreset = (key: AspectKey) => {
    setAspectKey(key);
    const ratio = aspectValue(key);
    if (!ratio || !singleImg) return;
    const swapped = rotation === 90 || rotation === 270;
    const iw = swapped ? singleImg.naturalHeight : singleImg.naturalWidth;
    const ih = swapped ? singleImg.naturalWidth : singleImg.naturalHeight;
    const imgRatio = iw / Math.max(1, ih);

    let w = 0.8;
    let h = (w * imgRatio) / ratio;
    if (h > 0.85) {
      h = 0.85;
      w = (h * ratio) / imgRatio;
    }
    setCropRect({
      x: (1 - w) / 2,
      y: (1 - h) / 2,
      w: Math.min(1, w),
      h: Math.min(1, h),
    });
  };

  const handleCropPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const c = cropCanvasRef.current;
    if (!c) return;
    const rect = c.getBoundingClientRect();
    const nx = (e.clientX - rect.left) / Math.max(1, rect.width);
    const ny = (e.clientY - rect.top) / Math.max(1, rect.height);
    const corners: Array<{ mode: 'tl' | 'tr' | 'br' | 'bl'; x: number; y: number }> = [
      { mode: 'tl', x: cropRect.x, y: cropRect.y },
      { mode: 'tr', x: cropRect.x + cropRect.w, y: cropRect.y },
      { mode: 'br', x: cropRect.x + cropRect.w, y: cropRect.y + cropRect.h },
      { mode: 'bl', x: cropRect.x, y: cropRect.y + cropRect.h },
    ];
    let hitMode: 'move' | 'tl' | 'tr' | 'br' | 'bl' | null = null;
    for (const pt of corners) {
      if (Math.hypot(pt.x - nx, pt.y - ny) < 0.08) {
        hitMode = pt.mode;
        break;
      }
    }
    if (
      !hitMode &&
      nx >= cropRect.x &&
      nx <= cropRect.x + cropRect.w &&
      ny >= cropRect.y &&
      ny <= cropRect.y + cropRect.h
    ) {
      hitMode = 'move';
    }
    if (!hitMode) return;
    try {
      e.currentTarget.setPointerCapture(e.pointerId);
    } catch {
      // ignore
    }
    cropDragRef.current = { mode: hitMode, startX: nx, startY: ny, orig: { ...cropRect } };
  };

  const handleCropPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const drag = cropDragRef.current;
    const c = cropCanvasRef.current;
    if (!drag || !c) return;
    const rect = c.getBoundingClientRect();
    const nx = Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width)));
    const ny = Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height)));
    const dx = nx - drag.startX;
    const dy = ny - drag.startY;
    const o = drag.orig;
    const minS = 0.08;

    if (drag.mode === 'move') {
      setCropRect({
        x: Math.max(0, Math.min(1 - o.w, o.x + dx)),
        y: Math.max(0, Math.min(1 - o.h, o.y + dy)),
        w: o.w,
        h: o.h,
      });
      return;
    }

    const ratio = aspectValue(aspectKey);
    if (ratio && singleImg) {
      const swapped = rotation === 90 || rotation === 270;
      const iw = swapped ? singleImg.naturalHeight : singleImg.naturalWidth;
      const ih = swapped ? singleImg.naturalWidth : singleImg.naturalHeight;
      const imgRatio = iw / Math.max(1, ih);
      // Normalized aspect k = w / h = ratio / imgRatio; anchor the opposite corner
      const k = ratio / imgRatio;
      const anchorLeft = drag.mode === 'tr' || drag.mode === 'br';
      const anchorTop = drag.mode === 'bl' || drag.mode === 'br';
      const ax = anchorLeft ? o.x : o.x + o.w;
      const ay = anchorTop ? o.y : o.y + o.h;
      const maxW = anchorLeft ? 1 - ax : ax;
      const maxH = anchorTop ? 1 - ay : ay;
      const wantW = Math.max(0, anchorLeft ? nx - ax : ax - nx);
      const wantH = Math.max(0, anchorTop ? ny - ay : ay - ny);

      const capW = Math.min(maxW, maxH * k);
      const floorW = Math.min(capW, Math.max(minS, minS * k));
      const candW = Math.max(wantW, wantH * k);
      const newW = Math.max(floorW, Math.min(capW, candW));
      const newH = newW / k;
      const newX = anchorLeft ? ax : ax - newW;
      const newY = anchorTop ? ay : ay - newH;
      setCropRect({
        x: Math.max(0, Math.min(1 - newW, newX)),
        y: Math.max(0, Math.min(1 - newH, newY)),
        w: newW,
        h: newH,
      });
    } else {
      let x1 = o.x;
      let y1 = o.y;
      let x2 = o.x + o.w;
      let y2 = o.y + o.h;
      if (drag.mode === 'tl' || drag.mode === 'bl') x1 = Math.min(x2 - minS, Math.max(0, nx));
      if (drag.mode === 'tr' || drag.mode === 'br') x2 = Math.max(x1 + minS, Math.min(1, nx));
      if (drag.mode === 'tl' || drag.mode === 'tr') y1 = Math.min(y2 - minS, Math.max(0, ny));
      if (drag.mode === 'bl' || drag.mode === 'br') y2 = Math.max(y1 + minS, Math.min(1, ny));
      setCropRect({ x: x1, y: y1, w: x2 - x1, h: y2 - y1 });
    }
  };

  const exportCroppedBlob = async (): Promise<Blob | null> => {
    if (!singleImg) return null;
    const full = buildTransformedSource(singleImg);
    const out = document.createElement('canvas');
    try {
      const sx = Math.round(cropRect.x * full.width);
      const sy = Math.round(cropRect.y * full.height);
      const sw = Math.max(1, Math.round(cropRect.w * full.width));
      const sh = Math.max(1, Math.round(cropRect.h * full.height));

      out.width = sw;
      out.height = sh;
      const ctx = out.getContext('2d', { willReadFrequently: true });
      if (ctx) ctx.drawImage(full, sx, sy, sw, sh, 0, 0, sw, sh);
      return await new Promise<Blob | null>((r) => out.toBlob((b) => r(b), 'image/png'));
    } finally {
      full.width = 0;
      full.height = 0;
      out.width = 0;
      out.height = 0;
    }
  };

  // --- Tab 3: Stitch & Grid Split ---
  const buildStitchedCanvas = useCallback(
    async (maxWidthCap: number): Promise<HTMLCanvasElement | null> => {
      if (items.length === 0) return null;
      const cache = decodedItemCacheRef.current;
      const decoded = await Promise.all(
        items.map(async (it) => {
          const hit = cache.get(it.id);
          if (hit) return hit;
          const img = await decodeImageEl(it.file);
          cache.set(it.id, img);
          return img;
        })
      );

      if (stitchDir === 'vertical') {
        const baseW = Math.min(
          maxWidthCap,
          Math.max(...decoded.map((im) => im.naturalWidth || im.width))
        );
        const scaledHeights = decoded.map((im) =>
          Math.max(1, Math.round(((im.naturalHeight || im.height) / Math.max(1, im.naturalWidth || im.width)) * baseW))
        );
        const totalH =
          scaledHeights.reduce((a, b) => a + b, 0) + stitchGap * Math.max(0, decoded.length - 1);
        // Uniformly scale BOTH width & height when exceeding 16000px so long stitches never distort/squish!
        const fitScale = totalH > 16000 ? 16000 / totalH : 1;
        const drawW = Math.max(1, Math.round(baseW * fitScale));
        const gapPx = Math.round(stitchGap * fitScale);
        const drawHeights = scaledHeights.map((h) => Math.max(1, Math.round(h * fitScale)));
        const finalH = drawHeights.reduce((a, b) => a + b, 0) + gapPx * Math.max(0, decoded.length - 1);

        const canvas = document.createElement('canvas');
        canvas.width = drawW;
        canvas.height = Math.max(1, Math.min(16000, finalH));
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) {
          canvas.width = 0;
          canvas.height = 0;
          return null;
        }
        if (stitchBg !== 'transparent') {
          ctx.fillStyle = stitchBg;
          ctx.fillRect(0, 0, canvas.width, canvas.height);
        }
        let y = 0;
        decoded.forEach((im, idx) => {
          const h = drawHeights[idx];
          ctx.drawImage(im, 0, y, drawW, h);
          y += h + gapPx;
        });
        return canvas;
      } else {
        const baseH = Math.min(
          maxWidthCap,
          Math.max(...decoded.map((im) => im.naturalHeight || im.height))
        );
        const scaledWidths = decoded.map((im) =>
          Math.max(1, Math.round(((im.naturalWidth || im.width) / Math.max(1, im.naturalHeight || im.height)) * baseH))
        );
        const totalW =
          scaledWidths.reduce((a, b) => a + b, 0) + stitchGap * Math.max(0, decoded.length - 1);
        const fitScale = totalW > 16000 ? 16000 / totalW : 1;
        const drawH = Math.max(1, Math.round(baseH * fitScale));
        const gapPx = Math.round(stitchGap * fitScale);
        const drawWidths = scaledWidths.map((w) => Math.max(1, Math.round(w * fitScale)));
        const finalW = drawWidths.reduce((a, b) => a + b, 0) + gapPx * Math.max(0, decoded.length - 1);

        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.min(16000, finalW));
        canvas.height = drawH;
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (!ctx) {
          canvas.width = 0;
          canvas.height = 0;
          return null;
        }
        if (stitchBg !== 'transparent') {
          ctx.fillStyle = stitchBg;
          ctx.fillRect(0, 0, canvas.width, canvas.height);
        }
        let x = 0;
        decoded.forEach((im, idx) => {
          const w = drawWidths[idx];
          ctx.drawImage(im, x, 0, w, drawH);
          x += w + gapPx;
        });
        return canvas;
      }
    },
    [items, stitchBg, stitchDir, stitchGap]
  );

  useEffect(() => {
    if (tab !== 'stitch' || stitchSubMode !== 'stitch' || items.length === 0 || !stitchCanvasRef.current)
      return;
    let canceled = false;
    void buildStitchedCanvas(900).then((built) => {
      if (canceled || !built || !stitchCanvasRef.current) {
        if (built) {
          built.width = 0;
          built.height = 0;
        }
        return;
      }
      const preview = stitchCanvasRef.current;
      preview.width = built.width;
      preview.height = built.height;
      const ctx = preview.getContext('2d', { willReadFrequently: true });
      if (ctx) ctx.drawImage(built, 0, 0);
      built.width = 0;
      built.height = 0;
    });
    return () => {
      canceled = true;
    };
  }, [tab, stitchSubMode, items, buildStitchedCanvas]);

  const getGridDims = (preset: GridPreset): { cols: number; rows: number } => {
    if (preset === '2x2') return { cols: 2, rows: 2 };
    if (preset === '1x3') return { cols: 3, rows: 1 };
    if (preset === '3x1') return { cols: 1, rows: 3 };
    return { cols: 3, rows: 3 };
  };

  useEffect(() => {
    if (tab !== 'stitch' || stitchSubMode !== 'grid' || !singleImg || !gridCanvasRef.current) return;
    const iw = singleImg.naturalWidth || singleImg.width;
    const ih = singleImg.naturalHeight || singleImg.height;
    const scale = Math.min(1, 1000 / Math.max(1, iw, ih));
    const pw = Math.round(iw * scale);
    const ph = Math.round(ih * scale);
    const c = gridCanvasRef.current;
    c.width = pw;
    c.height = ph;
    const ctx = c.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;
    ctx.drawImage(singleImg, 0, 0, pw, ph);

    const { cols, rows } = getGridDims(gridPreset);
    ctx.save();
    ctx.strokeStyle = '#FFFFFF';
    ctx.lineWidth = 3;
    ctx.setLineDash([8, 6]);
    for (let x = 1; x < cols; x++) {
      ctx.beginPath();
      ctx.moveTo((pw * x) / cols, 0);
      ctx.lineTo((pw * x) / cols, ph);
      ctx.stroke();
    }
    for (let y = 1; y < rows; y++) {
      ctx.beginPath();
      ctx.moveTo(0, (ph * y) / rows);
      ctx.lineTo(pw, (ph * y) / rows);
      ctx.stroke();
    }
    ctx.restore();
  }, [tab, stitchSubMode, singleImg, gridPreset]);

  const exportGridZip = async () => {
    if (!singleImg || !singleFile || busy) return;
    const { cols, rows } = getGridDims(gridPreset);
    const iw = singleImg.naturalWidth || singleImg.width;
    const ih = singleImg.naturalHeight || singleImg.height;
    const tileW = Math.floor(iw / cols);
    const tileH = Math.floor(ih / rows);
    if (tileW < 1 || tileH < 1) {
      setGridError(
        locale === 'zh'
          ? `图片尺寸（${iw}×${ih}px）过小，无法切分为 ${cols}×${rows} 网格。`
          : `Image (${iw}×${ih}px) is too small to split into a ${cols}×${rows} grid.`
      );
      return;
    }
    setGridError(null);
    setBusy(true);
    try {
      const zip = new JSZip();
      let idx = 1;
      for (let r = 0; r < rows; r++) {
        for (let c = 0; c < cols; c++) {
          const tc = document.createElement('canvas');
          tc.width = tileW;
          tc.height = tileH;
          try {
            const tCtx = tc.getContext('2d', { willReadFrequently: true });
            if (tCtx) {
              tCtx.drawImage(singleImg, c * tileW, r * tileH, tileW, tileH, 0, 0, tileW, tileH);
            }
            const blob = await new Promise<Blob | null>((res) => tc.toBlob((b) => res(b), 'image/png'));
            if (blob) zip.file(`grid-${String(idx++).padStart(2, '0')}.png`, blob);
          } finally {
            tc.width = 0;
            tc.height = 0;
          }
        }
      }
      const zipBlob = await zip.generateAsync({ type: 'blob' });
      downloadBlob(zipBlob, `${getBaseName(singleFile.name)}-${gridPreset}.zip`);
    } finally {
      setBusy(false);
    }
  };

  // --- Tab 4: Anti-Theft Watermark ---
  const renderWatermarkedCanvas = useCallback(
    (img: HTMLImageElement, maxDim?: number): HTMLCanvasElement => {
      const iw = img.naturalWidth || img.width;
      const ih = img.naturalHeight || img.height;
      const scale = maxDim ? Math.min(1, maxDim / Math.max(1, iw, ih)) : 1;
      const w = Math.max(1, Math.round(iw * scale));
      const h = Math.max(1, Math.round(ih * scale));

      const canvas = document.createElement('canvas');
      canvas.width = w;
      canvas.height = h;
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      if (!ctx) return canvas;

      ctx.drawImage(img, 0, 0, w, h);

      if (wmText.trim()) {
        const refScale = Math.max(0.5, Math.min(w, h) / 900);
        const fontPx = Math.max(12, Math.round(wmSize * refScale));

        ctx.save();
        ctx.translate(w / 2, h / 2);
        ctx.rotate((wmAngle * Math.PI) / 180);
        ctx.font = `600 ${fontPx}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif`;
        ctx.fillStyle = wmColor;
        ctx.globalAlpha = wmOpacity / 100;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';

        const measuredW = ctx.measureText(wmText).width;
        const stepX = Math.max(measuredW + Math.round(wmDensity * 0.65 * refScale), fontPx * 4);
        const stepY = Math.max(fontPx * 2.4, Math.round(wmDensity * 1.1 * refScale));

        const diag = Math.hypot(w, h) * 1.15;
        let rowIdx = 0;
        for (let y = -diag; y <= diag; y += stepY) {
          const offset = (rowIdx++ % 2) * (stepX * 0.5);
          for (let x = -diag; x <= diag; x += stepX) {
            ctx.fillText(wmText, x + offset, y);
          }
        }
        ctx.restore();
      }
      return canvas;
    },
    [wmAngle, wmColor, wmDensity, wmOpacity, wmSize, wmText]
  );

  useEffect(() => {
    if (tab !== 'watermark' || !singleImg || !wmCanvasRef.current) return;
    const rafId = requestAnimationFrame(() => {
      const c = wmCanvasRef.current;
      if (!c || !singleImg) return;
      const built = renderWatermarkedCanvas(singleImg, 1000);
      if (c.width !== built.width || c.height !== built.height) {
        c.width = built.width;
        c.height = built.height;
      }
      const ctx = c.getContext('2d');
      if (ctx) ctx.drawImage(built, 0, 0);
      built.width = 0;
      built.height = 0;
    });
    return () => cancelAnimationFrame(rafId);
  }, [tab, singleImg, renderWatermarkedCanvas]);

  const exportWatermarkedBlob = async (): Promise<Blob | null> => {
    if (!singleImg) return null;
    const full = renderWatermarkedCanvas(singleImg, 4096);
    try {
      return await new Promise<Blob | null>((r) => full.toBlob((b) => r(b), 'image/png'));
    } finally {
      full.width = 0;
      full.height = 0;
    }
  };

  const moveItem = (idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    setItems((prev) => {
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const [item] = next.splice(idx, 1);
      next.splice(target, 0, item);
      return next;
    });
  };

  return (
    <div className="space-y-5">
      <input
        ref={addMoreRef}
        type="file"
        accept="image/*"
        multiple
        onChange={(e) => {
          const files = Array.from(e.target.files || []);
          if (files.length > 0) void addBatchFiles(files);
          e.target.value = '';
        }}
        className="hidden"
      />

      {/* 4-Tab Bar */}
      <div className="no-scrollbar flex flex-nowrap items-center gap-1 overflow-x-auto rounded-2xl border border-slate-900/[0.08] bg-white p-1 shadow-sm dark:border-white/[0.08] dark:bg-[#13151A]">
        {(
          [
            { id: 'convert', icon: Repeat, zh: '批量格式转换/缩放', en: 'Convert & Resize' },
            { id: 'crop', icon: Crop, zh: '裁剪与旋转', en: 'Crop & Rotate' },
            { id: 'stitch', icon: Layers, zh: '拼长图 / 九宫格', en: 'Stitch & Grid' },
            { id: 'watermark', icon: Stamp, zh: '证件防盗水印', en: 'ID Watermark' },
          ] as const
        ).map((tItem) => {
          const Icon = tItem.icon;
          return (
            <button
              key={tItem.id}
              type="button"
              onClick={() => setTab(tItem.id)}
              className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl px-3.5 py-2 text-xs font-semibold transition-colors ${
                tab === tItem.id
                  ? 'bg-blue-600 text-white shadow-sm'
                  : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
              }`}
            >
              <Icon className="h-3.5 w-3.5" />
              <span>{locale === 'zh' ? tItem.zh : tItem.en}</span>
            </button>
          );
        })}
      </div>

      {/* TAB 1: Batch Convert & Resize */}
      {tab === 'convert' && (
        items.length === 0 ? (
          <div className="mx-auto max-w-3xl">
            <FileDropArea
              accept="image/*"
              multiple
              onFiles={(files) => void addBatchFiles(files)}
              title={locale === 'zh' ? '拖入单张或多张图片，批量转换格式与修改尺寸' : 'Drop images to batch convert format & resize'}
              subtitle={
                locale === 'zh'
                  ? '支持 WEBP / AVIF / PNG / JPG / BMP 互转 · 批量统一尺寸 · 一键打包 ZIP 下载'
                  : 'Convert between WEBP, AVIF, PNG, JPG & BMP · Resize by max edge or % · Batch ZIP'
              }
            />
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            <div className="zd-panel space-y-3 p-4 lg:col-span-7">
              <div className="flex items-center justify-between">
                <span className="text-xs font-bold text-slate-900 dark:text-white">
                  {locale === 'zh' ? `图片队列 (${items.length} 张)` : `Queue (${items.length})`}
                </span>
                <div className="flex gap-1.5">
                  <button
                    type="button"
                    onClick={() => addMoreRef.current?.click()}
                    className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-2.5 py-1.5 text-xs font-semibold text-white"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>{locale === 'zh' ? '添加' : 'Add'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={clearBatchItems}
                    className="rounded-lg border border-slate-900/10 px-2.5 py-1.5 text-xs text-slate-500 hover:text-rose-500 dark:border-white/10"
                  >
                    {locale === 'zh' ? '清空' : 'Clear'}
                  </button>
                </div>
              </div>

              <div className="max-h-[420px] space-y-2 overflow-y-auto pr-1">
                {items.map((it) => (
                  <div
                    key={it.id}
                    className="flex items-center justify-between gap-3 rounded-xl border border-slate-900/[0.08] bg-well-light/60 p-2.5 dark:border-white/[0.08] dark:bg-well-dark"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <img src={it.thumbUrl} alt="" className="h-11 w-11 shrink-0 rounded-lg object-cover" />
                      <div className="min-w-0">
                        <p className="truncate text-xs font-semibold text-slate-900 dark:text-white">
                          {it.file.name}
                        </p>
                        <p className="font-mono text-[10px] text-slate-500">
                          {it.width}×{it.height} · {formatBytes(it.file.size)}
                          {it.outBlob ? ` → ${formatBytes(it.outBlob.size)}` : ''}
                        </p>
                      </div>
                    </div>
                    <button
                      type="button"
                      onClick={() => removeBatchItem(it.id)}
                      className="rounded-lg p-1.5 text-slate-400 hover:text-rose-500"
                    >
                      <Trash2 className="h-3.5 w-3.5" />
                    </button>
                  </div>
                ))}
              </div>
            </div>

            <div className="zd-panel space-y-4 p-4 sm:p-5 lg:col-span-5">
              <div>
                <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
                  {locale === 'zh' ? '输出格式' : 'Target Format'}
                </p>
                <div className="grid grid-cols-3 gap-1.5">
                  {(
                    [
                      { id: 'image/jpeg', label: 'JPG' },
                      { id: 'image/png', label: 'PNG' },
                      { id: 'image/webp', label: 'WebP' },
                    ] as const
                  ).map((f) => (
                    <button
                      key={f.id}
                      type="button"
                      onClick={() => setTargetFmt(f.id)}
                      className={`rounded-xl border py-2 font-mono text-xs font-bold ${
                        targetFmt === f.id
                          ? 'border-blue-600 bg-blue-600 text-white'
                          : 'border-slate-900/10 bg-well-light text-slate-700 dark:border-white/10 dark:bg-well-dark dark:text-slate-300'
                      }`}
                    >
                      {f.label}
                    </button>
                  ))}
                </div>
              </div>

              {targetFmt !== 'image/png' && (
                <div>
                  <div className="mb-1 flex justify-between text-xs">
                    <span className="text-slate-600 dark:text-slate-300">
                      {locale === 'zh' ? '画质质量' : 'Quality'}
                    </span>
                    <span className="font-mono text-slate-500">{quality}%</span>
                  </div>
                  <input
                    type="range"
                    min={45}
                    max={100}
                    value={quality}
                    onChange={(e) => setQuality(Number(e.target.value))}
                    className="zd-range"
                  />
                </div>
              )}

              <div>
                <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
                  {locale === 'zh' ? '尺寸调整' : 'Resize Mode'}
                </p>
                <div className="grid grid-cols-3 gap-1.5">
                  {(
                    [
                      { id: 'keep', zh: '原尺寸', en: 'Keep' },
                      { id: 'maxSide', zh: '限最长边', en: 'Max Side' },
                      { id: 'percent', zh: '按比例', en: 'Scale %' },
                    ] as const
                  ).map((m) => (
                    <button
                      key={m.id}
                      type="button"
                      onClick={() => setResizeMode(m.id)}
                      className={`rounded-lg border py-1.5 text-xs font-semibold ${
                        resizeMode === m.id
                          ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:text-blue-300'
                          : 'border-slate-900/10 bg-well-light text-slate-700 dark:border-white/10 dark:bg-well-dark dark:text-slate-300'
                      }`}
                    >
                      {locale === 'zh' ? m.zh : m.en}
                    </button>
                  ))}
                </div>
                {resizeMode === 'maxSide' && (
                  <div className="mt-2.5 flex items-center gap-2">
                    <input
                      type="number"
                      min={100}
                      max={8000}
                      value={maxSideDraft}
                      onChange={(e) => {
                        const raw = e.target.value;
                        setMaxSideDraft(raw);
                        const parsed = Math.round(Number(raw));
                        if (Number.isFinite(parsed) && parsed >= 100 && parsed <= 8000) {
                          setMaxSidePx(parsed);
                        }
                      }}
                      onBlur={() => {
                        const clamped = Math.max(100, Math.min(8000, Math.round(Number(maxSideDraft) || 1920)));
                        setMaxSidePx(clamped);
                        setMaxSideDraft(String(clamped));
                      }}
                      className="w-28 rounded-lg border border-slate-900/15 bg-white px-2.5 py-1.5 font-mono text-xs dark:border-white/15 dark:bg-[#0F1116]"
                    />
                    <span className="text-xs text-slate-500">px</span>
                  </div>
                )}
                {resizeMode === 'percent' && (
                  <div className="mt-2.5">
                    <div className="mb-1 flex justify-between text-xs text-slate-500">
                      <span>{locale === 'zh' ? '缩放比例' : 'Scale'}</span>
                      <span className="font-mono">{scalePct}%</span>
                    </div>
                    <input
                      type="range"
                      min={15}
                      max={150}
                      step={5}
                      value={scalePct}
                      onChange={(e) => setScalePct(Number(e.target.value))}
                      className="zd-range"
                    />
                  </div>
                )}
              </div>

              <button
                type="button"
                disabled={busy}
                onClick={() => void runBatchConvert()}
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-sm font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:opacity-50"
              >
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : items.length > 1 ? <Archive className="h-4 w-4" /> : <Download className="h-4 w-4" />}
                <span>
                  {items.length > 1
                    ? locale === 'zh'
                      ? `批量转换并打包 ZIP (${items.length} 张)`
                      : `Convert All & Download ZIP (${items.length})`
                    : locale === 'zh'
                      ? `转换并下载 .${getExtFromMime(targetFmt).toUpperCase()}`
                      : `Convert & Download`}
                </span>
              </button>
              <MobileSaveToVaultButton
                sourceToolId="image-studio"
                resetKey={`conv-${items.map((i) => i.id).join(',')}-${targetFmt}-${quality}-${resizeMode}-${maxSidePx}-${scalePct}`}
                disabled={busy}
                labelZh={items.length > 1 ? `转换并保存本地 (${items.length})` : '转换并保存本地'}
                labelEn={items.length > 1 ? `Save All Local (${items.length})` : 'Save Local'}
                className="w-full"
                getFiles={async () => {
                  const ext = getExtFromMime(targetFmt);
                  const out: Array<{ blob: Blob; filename: string }> = [];
                  const seen = new Map<string, number>();
                  for (let i = 0; i < items.length; i++) {
                    const blob = await convertOne(items[i]);
                    if (blob) {
                      const srcExt = getFileExtension(items[i].file.name).toLowerCase();
                      const rawBase = getBaseName(items[i].file.name);
                      const base =
                        srcExt === ext.toLowerCase() || (srcExt === 'jpeg' && ext === 'jpg')
                          ? `${rawBase}-edited`
                          : rawBase;
                      const key = `${base}.${ext}`.toLowerCase();
                      const count = (seen.get(key) ?? 0) + 1;
                      seen.set(key, count);
                      const filename = count > 1 ? `${base}-${count}.${ext}` : `${base}.${ext}`;
                      out.push({ blob, filename });
                    }
                  }
                  return out;
                }}
              />
            </div>
          </div>
        )
      )}

      {/* TAB 2: Interactive Crop & Rotate */}
      {tab === 'crop' && (
        !singleImg || !singleFile ? (
          <div className="mx-auto max-w-3xl">
            <FileDropArea
              accept="image/*"
              onFiles={(files) => void loadSingleImage(files[0])}
              title={locale === 'zh' ? '拖入图片进行自由/比例裁剪与旋转翻转' : 'Drop an image to crop, rotate, or flip'}
              subtitle={locale === 'zh' ? '支持 1:1 / 4:3 / 16:9 / 9:16 比例锁定 · 拖拽角点实时预览' : 'Supports free & locked aspect ratios (1:1, 4:3, 16:9, 9:16)'}
            />
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            <div className="zd-panel p-4 lg:col-span-8">
              <div className="checkerboard flex min-h-[340px] items-center justify-center rounded-xl border border-slate-900/[0.08] p-2.5 dark:border-white/[0.08]">
                <canvas
                  ref={cropCanvasRef}
                  onPointerDown={handleCropPointerDown}
                  onPointerMove={handleCropPointerMove}
                  onPointerUp={() => {
                    cropDragRef.current = null;
                  }}
                  onPointerCancel={() => {
                    cropDragRef.current = null;
                  }}
                  className="max-h-[520px] max-w-full cursor-crosshair touch-none rounded shadow-sm"
                />
              </div>
            </div>

            <div className="zd-panel space-y-5 p-4 sm:p-5 lg:col-span-4">
              <div>
                <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
                  {locale === 'zh' ? '裁剪比例' : 'Aspect Ratio'}
                </p>
                <div className="grid grid-cols-3 gap-1.5">
                  {(['free', '1:1', '4:3', '3:4', '16:9', '9:16'] as const).map((k) => (
                    <button
                      key={k}
                      type="button"
                      onClick={() => applyAspectPreset(k)}
                      className={`rounded-lg border py-2 font-mono text-xs font-semibold ${
                        aspectKey === k
                          ? 'border-blue-600 bg-blue-600 text-white'
                          : 'border-slate-900/10 bg-well-light text-slate-700 dark:border-white/10 dark:bg-well-dark dark:text-slate-300'
                      }`}
                    >
                      {k === 'free' ? (locale === 'zh' ? '自由' : 'Free') : k}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
                  {locale === 'zh' ? '旋转与翻转' : 'Rotate & Flip'}
                </p>
                <div className="grid grid-cols-3 gap-1.5">
                  <button
                    type="button"
                    onClick={() => {
                      const nextRot = ((rotation + 90) % 360) as 0 | 90 | 180 | 270;
                      setRotation(nextRot);
                      const ratio = aspectValue(aspectKey);
                      if (ratio && singleImg) {
                        const swapped = nextRot === 90 || nextRot === 270;
                        const iw = swapped ? singleImg.naturalHeight : singleImg.naturalWidth;
                        const ih = swapped ? singleImg.naturalWidth : singleImg.naturalHeight;
                        const imgRatio = iw / Math.max(1, ih);
                        let w = 0.8;
                        let h = (w * imgRatio) / ratio;
                        if (h > 0.85) {
                          h = 0.85;
                          w = (h * ratio) / imgRatio;
                        }
                        setCropRect({
                          x: (1 - w) / 2,
                          y: (1 - h) / 2,
                          w: Math.min(1, w),
                          h: Math.min(1, h),
                        });
                      }
                    }}
                    className="inline-flex items-center justify-center gap-1 rounded-xl border border-slate-900/10 bg-well-light py-2 text-xs font-medium text-slate-700 dark:border-white/10 dark:bg-well-dark dark:text-slate-200"
                  >
                    <RotateCw className="h-3.5 w-3.5" />
                    <span>90°</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setFlipH((v) => !v)}
                    className={`inline-flex items-center justify-center gap-1 rounded-xl border py-2 text-xs font-medium ${
                      flipH
                        ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:text-blue-300'
                        : 'border-slate-900/10 bg-well-light text-slate-700 dark:border-white/10 dark:bg-well-dark dark:text-slate-200'
                    }`}
                  >
                    <FlipHorizontal className="h-3.5 w-3.5" />
                    <span>{locale === 'zh' ? '水平' : 'Flip H'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => setFlipV((v) => !v)}
                    className={`inline-flex items-center justify-center gap-1 rounded-xl border py-2 text-xs font-medium ${
                      flipV
                        ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:text-blue-300'
                        : 'border-slate-900/10 bg-well-light text-slate-700 dark:border-white/10 dark:bg-well-dark dark:text-slate-200'
                    }`}
                  >
                    <FlipVertical className="h-3.5 w-3.5" />
                    <span>{locale === 'zh' ? '垂直' : 'Flip V'}</span>
                  </button>
                </div>
              </div>

              <div className="space-y-2 border-t border-slate-900/[0.07] pt-4 dark:border-white/[0.07]">
                <button
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    if (busy) return;
                    setBusy(true);
                    try {
                      const blob = await exportCroppedBlob();
                      if (blob) downloadBlob(blob, `${getBaseName(singleFile.name)}-cropped.png`);
                    } finally {
                      setBusy(false);
                    }
                  }}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
                  <span>{locale === 'zh' ? '导出裁剪高清 PNG' : 'Export Cropped PNG'}</span>
                </button>
                <MobileSaveToVaultButton
                  sourceToolId="image-studio"
                  disabled={busy}
                  resetKey={`crop-${singleFile.name}-${rotation}-${flipH}-${flipV}-${cropRect.x.toFixed(3)}-${cropRect.y.toFixed(3)}-${cropRect.w.toFixed(3)}-${cropRect.h.toFixed(3)}`}
                  className="w-full"
                  getFiles={async () => {
                    const blob = await exportCroppedBlob();
                    return blob ? [{ blob, filename: `${getBaseName(singleFile.name)}-cropped.png` }] : [];
                  }}
                />
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={async () => {
                      if (busy) return;
                      setBusy(true);
                      try {
                        const blob = await exportCroppedBlob();
                        if (blob && (await copyImageBlobToClipboard(blob))) {
                          setCopied(true);
                          setTimeout(() => setCopied(false), 1600);
                        }
                      } finally {
                        setBusy(false);
                      }
                    }}
                    className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-900/10 bg-well-light py-2 text-xs font-medium text-slate-700 disabled:opacity-50 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                  >
                    {copied ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                    <span>{copied ? (locale === 'zh' ? '已复制' : 'Copied') : locale === 'zh' ? '复制' : 'Copy'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSingleFile(null);
                      setSingleImg(null);
                    }}
                    className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-900/10 bg-well-light py-2 text-xs font-medium text-slate-700 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    <span>{locale === 'zh' ? '换图' : 'Reset'}</span>
                  </button>
                </div>

                <div className="pt-1">
                  <NextToolHandoff
                    targetToolIds={['privacy-blur', 'image-compressor', 'screenshot-beautifier', 'id-photo']}
                    getFiles={async () => {
                      const blob = await exportCroppedBlob();
                      return blob
                        ? [new File([blob], `${getBaseName(singleFile.name)}-cropped.png`, { type: 'image/png' })]
                        : [];
                    }}
                    onHandoffToTool={onHandoffToTool}
                  />
                </div>
              </div>
            </div>
          </div>
        )
      )}

      {/* TAB 3: Stitch Long Image & 9-Grid Split */}
      {tab === 'stitch' && (
        <div className="space-y-4">
          <div className="inline-flex rounded-xl border border-slate-900/10 bg-well-light p-1 dark:border-white/10 dark:bg-well-dark">
            <button
              type="button"
              onClick={() => setStitchSubMode('stitch')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold ${
                stitchSubMode === 'stitch'
                  ? 'bg-white text-slate-900 shadow-sm dark:bg-[#1E222D] dark:text-white'
                  : 'text-slate-500'
              }`}
            >
              <Layers className="h-3.5 w-3.5" />
              <span>{locale === 'zh' ? '多图无缝拼长图' : 'Long Image Stitch'}</span>
            </button>
            <button
              type="button"
              onClick={() => setStitchSubMode('grid')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-3 py-1.5 text-xs font-semibold ${
                stitchSubMode === 'grid'
                  ? 'bg-white text-slate-900 shadow-sm dark:bg-[#1E222D] dark:text-white'
                  : 'text-slate-500'
              }`}
            >
              <Grid3x3 className="h-3.5 w-3.5" />
              <span>{locale === 'zh' ? '朋友圈九宫格切图' : '9-Grid Split'}</span>
            </button>
          </div>

          {stitchSubMode === 'stitch' ? (
            items.length === 0 ? (
              <div className="mx-auto max-w-3xl">
                <FileDropArea
                  accept="image/*"
                  multiple
                  onFiles={(files) => void addBatchFiles(files)}
                  title={locale === 'zh' ? '拖入多张聊天截图或照片，一键纵向/横向无缝拼接' : 'Drop multiple screenshots to stitch into one long image'}
                  subtitle={locale === 'zh' ? '自动等宽对齐 · 支持上下排序、间距与底色自定义' : 'Auto width-matching · Custom order, gap & background color'}
                />
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
                <div className="zd-panel p-4 lg:col-span-7">
                  <p className="mb-2.5 text-xs font-semibold text-slate-600 dark:text-slate-300">
                    {locale === 'zh' ? '拼接实时预览（可滚动查看）' : 'Live Stitch Preview'}
                  </p>
                  <div className="checkerboard flex max-h-[540px] justify-center overflow-auto rounded-xl border border-slate-900/[0.08] p-3 dark:border-white/[0.08]">
                    <canvas ref={stitchCanvasRef} className="h-auto max-w-full rounded shadow-sm" />
                  </div>
                </div>

                <div className="zd-panel space-y-4 p-4 sm:p-5 lg:col-span-5">
                  <div className="flex items-center justify-between">
                    <span className="text-xs font-bold text-slate-900 dark:text-white">
                      {locale === 'zh' ? `拼接顺序 (${items.length} 张)` : `Order (${items.length})`}
                    </span>
                    <button
                      type="button"
                      onClick={() => addMoreRef.current?.click()}
                      className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-2.5 py-1 text-xs font-semibold text-white"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>{locale === 'zh' ? '加图' : 'Add'}</span>
                    </button>
                  </div>

                  <div className="max-h-48 space-y-1.5 overflow-y-auto pr-1">
                    {items.map((it, idx) => (
                      <div
                        key={it.id}
                        className="flex items-center justify-between gap-2 rounded-xl border border-slate-900/[0.08] bg-well-light/60 px-2.5 py-1.5 dark:border-white/[0.08] dark:bg-well-dark"
                      >
                        <div className="flex min-w-0 items-center gap-2">
                          <img src={it.thumbUrl} alt="" className="h-8 w-8 rounded object-cover" />
                          <span className="truncate text-xs font-medium text-slate-800 dark:text-slate-200">
                            #{idx + 1} {it.file.name}
                          </span>
                        </div>
                        <div className="flex shrink-0 items-center gap-0.5">
                          <button
                            type="button"
                            disabled={idx === 0}
                            onClick={() => moveItem(idx, -1)}
                            className="rounded p-1 text-slate-500 hover:bg-slate-200 disabled:opacity-25 dark:hover:bg-white/10"
                          >
                            <ArrowUp className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            disabled={idx === items.length - 1}
                            onClick={() => moveItem(idx, 1)}
                            className="rounded p-1 text-slate-500 hover:bg-slate-200 disabled:opacity-25 dark:hover:bg-white/10"
                          >
                            <ArrowDown className="h-3 w-3" />
                          </button>
                          <button
                            type="button"
                            onClick={() => removeBatchItem(it.id)}
                            className="rounded p-1 text-slate-400 hover:text-rose-500"
                          >
                            <Trash2 className="h-3 w-3" />
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>

                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      type="button"
                      onClick={() => setStitchDir('vertical')}
                      className={`rounded-xl border py-2 text-xs font-semibold ${
                        stitchDir === 'vertical'
                          ? 'border-blue-600 bg-blue-600 text-white'
                          : 'border-slate-900/10 bg-well-light text-slate-700 dark:border-white/10 dark:bg-well-dark dark:text-slate-300'
                      }`}
                    >
                      {locale === 'zh' ? '纵向拼长图 ↓' : 'Vertical ↓'}
                    </button>
                    <button
                      type="button"
                      onClick={() => setStitchDir('horizontal')}
                      className={`rounded-xl border py-2 text-xs font-semibold ${
                        stitchDir === 'horizontal'
                          ? 'border-blue-600 bg-blue-600 text-white'
                          : 'border-slate-900/10 bg-well-light text-slate-700 dark:border-white/10 dark:bg-well-dark dark:text-slate-300'
                      }`}
                    >
                      {locale === 'zh' ? '横向拼接 →' : 'Horizontal →'}
                    </button>
                  </div>

                  <div>
                    <div className="mb-1 flex justify-between text-xs text-slate-500">
                      <span>{locale === 'zh' ? '图片间距' : 'Gap'}</span>
                      <span className="font-mono">{stitchGap}px</span>
                    </div>
                    <input
                      type="range"
                      min={0}
                      max={40}
                      step={2}
                      value={stitchGap}
                      onChange={(e) => setStitchGap(Number(e.target.value))}
                      className="zd-range"
                    />
                  </div>

                  <div className="flex items-center gap-2 text-xs">
                    <span className="text-slate-500">{locale === 'zh' ? '缝隙底色：' : 'Bg:'}</span>
                    {(
                      [
                        { id: '#FFFFFF', label: locale === 'zh' ? '白' : 'White' },
                        { id: '#0F1115', label: locale === 'zh' ? '黑' : 'Dark' },
                        { id: 'transparent', label: locale === 'zh' ? '透明' : 'Clear' },
                      ] as const
                    ).map((b) => (
                      <button
                        key={b.id}
                        type="button"
                        onClick={() => setStitchBg(b.id)}
                        className={`rounded-lg border px-2.5 py-1 text-[11px] font-medium ${
                          stitchBg === b.id
                            ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:text-blue-300'
                            : 'border-slate-900/10 text-slate-600 dark:border-white/10 dark:text-slate-300'
                        }`}
                      >
                        {b.label}
                      </button>
                    ))}
                  </div>

                  <button
                    type="button"
                    disabled={busy}
                    onClick={async () => {
                      setBusy(true);
                      try {
                        const full = await buildStitchedCanvas(2400);
                        if (!full) return;
                        try {
                          const blob = await new Promise<Blob | null>((r) => full.toBlob((b) => r(b), 'image/png'));
                          if (blob) downloadBlob(blob, `ZeroDrop-LongStitch-${items.length}imgs.png`);
                        } finally {
                          full.width = 0;
                          full.height = 0;
                        }
                      } finally {
                        setBusy(false);
                      }
                    }}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                  >
                    {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
                    <span>{locale === 'zh' ? '导出高清长图 (.png)' : 'Export Stitched PNG'}</span>
                  </button>
                  <MobileSaveToVaultButton
                    sourceToolId="image-studio"
                    resetKey={`stitch-${items.map((i) => i.id).join(',')}-${stitchDir}-${stitchGap}-${stitchBg}`}
                    disabled={busy}
                    className="w-full"
                    getFiles={async () => {
                      const full = await buildStitchedCanvas(2400);
                      if (!full) return [];
                      try {
                        const blob = await new Promise<Blob | null>((r) => full.toBlob((b) => r(b), 'image/png'));
                        return blob ? [{ blob, filename: `ZeroDrop-LongStitch-${items.length}imgs.png` }] : [];
                      } finally {
                        full.width = 0;
                        full.height = 0;
                      }
                    }}
                  />

                  <NextToolHandoff
                    targetToolIds={['privacy-blur', 'image-compressor', 'images-to-pdf']}
                    getFiles={async () => {
                      const full = await buildStitchedCanvas(2200);
                      if (!full) return [];
                      try {
                        const blob = await new Promise<Blob | null>((r) => full.toBlob((b) => r(b), 'image/png'));
                        return blob ? [new File([blob], 'stitched-long.png', { type: 'image/png' })] : [];
                      } finally {
                        full.width = 0;
                        full.height = 0;
                      }
                    }}
                    onHandoffToTool={onHandoffToTool}
                  />
                </div>
              </div>
            )
          ) : !singleImg || !singleFile ? (
            <div className="mx-auto max-w-3xl">
              <FileDropArea
                accept="image/*"
                onFiles={(files) => void loadSingleImage(files[0])}
                title={locale === 'zh' ? '上传一张图片，一键切出朋友圈 / 小红书九宫格' : 'Drop an image to slice into 3×3 / 2×2 social grid tiles'}
              />
            </div>
          ) : (
            <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
              <div className="zd-panel flex items-center justify-center p-4 lg:col-span-8">
                <canvas ref={gridCanvasRef} className="max-h-[480px] max-w-full rounded-xl shadow-md" />
              </div>
              <div className="zd-panel space-y-4 p-5 lg:col-span-4">
                <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                  {locale === 'zh' ? '切图布局' : 'Grid Layout'}
                </p>
                <div className="grid grid-cols-2 gap-2">
                  {(
                    [
                      { id: '3x3', zh: '3×3 九宫格 (9张)', en: '3×3 Grid (9)' },
                      { id: '2x2', zh: '2×2 四宫格 (4张)', en: '2×2 Grid (4)' },
                      { id: '1x3', zh: '1×3 横三格 (3张)', en: '1×3 Row (3)' },
                      { id: '3x1', zh: '3×1 竖三格 (3张)', en: '3×1 Col (3)' },
                    ] as const
                  ).map((g) => (
                    <button
                      key={g.id}
                      type="button"
                      onClick={() => setGridPreset(g.id)}
                      className={`rounded-xl border px-3 py-2.5 text-xs font-semibold ${
                        gridPreset === g.id
                          ? 'border-blue-600 bg-blue-600 text-white'
                          : 'border-slate-900/10 bg-well-light text-slate-700 dark:border-white/10 dark:bg-well-dark dark:text-slate-300'
                      }`}
                    >
                      {locale === 'zh' ? g.zh : g.en}
                    </button>
                  ))}
                </div>
                {gridError && (
                  <p className="rounded-xl border border-rose-500/25 bg-rose-500/10 px-3 py-2 text-[11px] font-medium text-rose-700 dark:text-rose-300">
                    {gridError}
                  </p>
                )}
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => void exportGridZip()}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Archive className="h-4 w-4" />}
                  <span>{locale === 'zh' ? '一键切图并打包下载 (.zip)' : 'Slice & Download ZIP'}</span>
                </button>
                <MobileSaveToVaultButton
                  sourceToolId="image-studio"
                  resetKey={`grid-${singleFile.name}-${gridPreset}`}
                  disabled={busy}
                  labelZh="切图并保存本地"
                  labelEn="Slice & Save Local"
                  className="w-full"
                  getFiles={async () => {
                    if (!singleImg || !singleFile) return [];
                    const { cols, rows } = getGridDims(gridPreset);
                    const iw = singleImg.naturalWidth || singleImg.width;
                    const ih = singleImg.naturalHeight || singleImg.height;
                    const tileW = Math.floor(iw / cols);
                    const tileH = Math.floor(ih / rows);
                    if (tileW < 1 || tileH < 1) {
                      setGridError(
                        locale === 'zh'
                          ? `图片尺寸（${iw}×${ih}px）过小，无法切分为 ${cols}×${rows} 网格。`
                          : `Image (${iw}×${ih}px) is too small to split into a ${cols}×${rows} grid.`
                      );
                      return [];
                    }
                    setGridError(null);
                    const out: Array<{ blob: Blob; filename: string }> = [];
                    let idx = 1;
                    for (let r = 0; r < rows; r++) {
                      for (let c = 0; c < cols; c++) {
                        const tc = document.createElement('canvas');
                        tc.width = tileW;
                        tc.height = tileH;
                        try {
                          const tCtx = tc.getContext('2d', { willReadFrequently: true });
                          if (tCtx) {
                            tCtx.drawImage(singleImg, c * tileW, r * tileH, tileW, tileH, 0, 0, tileW, tileH);
                          }
                          const blob = await new Promise<Blob | null>((res) => tc.toBlob((b) => res(b), 'image/png'));
                          if (blob) {
                            out.push({
                              blob,
                              filename: `${getBaseName(singleFile.name)}-grid-${String(idx++).padStart(2, '0')}.png`,
                            });
                          }
                        } finally {
                          tc.width = 0;
                          tc.height = 0;
                        }
                      }
                    }
                    return out;
                  }}
                />
                <button
                  type="button"
                  onClick={() => {
                    setSingleFile(null);
                    setSingleImg(null);
                  }}
                  className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-slate-900/10 bg-well-light py-2 text-xs font-medium text-slate-700 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                >
                  <ImageIcon className="h-3.5 w-3.5" />
                  <span>{locale === 'zh' ? '换一张图片' : 'Change Image'}</span>
                </button>
              </div>
            </div>
          )}
        </div>
      )}

      {/* TAB 4: ID Card / Document Anti-Theft Watermark */}
      {tab === 'watermark' && (
        !singleImg || !singleFile ? (
          <div className="mx-auto max-w-3xl">
            <FileDropArea
              accept="image/*"
              onFiles={(files) => void loadSingleImage(files[0])}
              title={locale === 'zh' ? '上传身份证、营业执照或证明照片，离线铺满防盗水印' : 'Drop an ID card or photo to apply tiled anti-theft watermarks'}
              subtitle={locale === 'zh' ? '100% 本地浏览器/客户端绘制，照片绝不上传云端' : '100% local canvas rendering — sensitive documents never leave your device'}
            />
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            <div className="zd-panel flex items-center justify-center p-4 lg:col-span-8">
              <canvas ref={wmCanvasRef} className="max-h-[540px] max-w-full rounded-xl shadow-md" />
            </div>

            <div className="zd-panel space-y-4 p-4 sm:p-5 lg:col-span-4">
              <div>
                <p className="mb-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200">
                  {locale === 'zh' ? '水印文字内容' : 'Watermark Text'}
                </p>
                <input
                  type="text"
                  value={wmText}
                  onChange={(e) => setWmText(e.target.value)}
                  className="w-full rounded-xl border border-slate-900/15 bg-white px-3 py-2 text-xs text-slate-900 outline-none focus:border-blue-500 dark:border-white/15 dark:bg-[#0F1116] dark:text-white"
                />
                <div className="mt-2 flex flex-wrap gap-1.5">
                  {(locale === 'zh' ? WATERMARK_PRESETS_ZH : WATERMARK_PRESETS_EN).map((preset) => (
                    <button
                      key={preset}
                      type="button"
                      onClick={() => setWmText(preset)}
                      className="rounded-lg border border-slate-900/[0.08] bg-well-light px-2 py-1 text-[10px] text-slate-600 hover:border-blue-500/40 dark:border-white/10 dark:bg-well-dark dark:text-slate-300"
                    >
                      {preset}
                    </button>
                  ))}
                </div>
              </div>

              <div>
                <p className="mb-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200">
                  {locale === 'zh' ? '水印颜色' : 'Color'}
                </p>
                <div className="flex items-center gap-2">
                  {WATERMARK_COLORS.map((c) => (
                    <button
                      key={c.id}
                      type="button"
                      onClick={() => setWmColor(c.hex)}
                      className={`h-7 w-7 rounded-full border-2 transition-transform ${
                        wmColor === c.hex
                          ? 'scale-110 border-blue-500 ring-2 ring-blue-500/30'
                          : 'border-slate-300 dark:border-white/20'
                      }`}
                      style={{ backgroundColor: c.hex }}
                      title={locale === 'zh' ? c.zh : c.en}
                    />
                  ))}
                </div>
              </div>

              <div className="space-y-2.5">
                <div>
                  <div className="mb-1 flex justify-between text-xs text-slate-500">
                    <span>{locale === 'zh' ? '透明度' : 'Opacity'}</span>
                    <span className="font-mono">{wmOpacity}%</span>
                  </div>
                  <input
                    type="range"
                    min={8}
                    max={70}
                    value={wmOpacity}
                    onChange={(e) => setWmOpacity(Number(e.target.value))}
                    className="zd-range"
                  />
                </div>
                <div>
                  <div className="mb-1 flex justify-between text-xs text-slate-500">
                    <span>{locale === 'zh' ? '字号大小' : 'Font Size'}</span>
                    <span className="font-mono">{wmSize}px</span>
                  </div>
                  <input
                    type="range"
                    min={14}
                    max={64}
                    value={wmSize}
                    onChange={(e) => setWmSize(Number(e.target.value))}
                    className="zd-range"
                  />
                </div>
                <div>
                  <div className="mb-1 flex justify-between text-xs text-slate-500">
                    <span>{locale === 'zh' ? '倾斜角度' : 'Angle'}</span>
                    <span className="font-mono">{wmAngle}°</span>
                  </div>
                  <input
                    type="range"
                    min={-60}
                    max={60}
                    value={wmAngle}
                    onChange={(e) => setWmAngle(Number(e.target.value))}
                    className="zd-range"
                  />
                </div>
                <div>
                  <div className="mb-1 flex justify-between text-xs text-slate-500">
                    <span>{locale === 'zh' ? '排布间距' : 'Spacing'}</span>
                    <span className="font-mono">{wmDensity}</span>
                  </div>
                  <input
                    type="range"
                    min={90}
                    max={300}
                    value={wmDensity}
                    onChange={(e) => setWmDensity(Number(e.target.value))}
                    className="zd-range"
                  />
                </div>
              </div>

              <div className="space-y-2 border-t border-slate-900/[0.07] pt-3 dark:border-white/[0.07]">
                <button
                  type="button"
                  disabled={busy}
                  onClick={async () => {
                    if (busy) return;
                    setBusy(true);
                    try {
                      const blob = await exportWatermarkedBlob();
                      if (blob) downloadBlob(blob, `${getBaseName(singleFile.name)}-watermarked.png`);
                    } finally {
                      setBusy(false);
                    }
                  }}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-sm font-semibold text-white hover:bg-emerald-700 disabled:opacity-50"
                >
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
                  <span>{locale === 'zh' ? '导出防盗水印图 (.png)' : 'Export Watermarked PNG'}</span>
                </button>
                <MobileSaveToVaultButton
                  sourceToolId="image-studio"
                  disabled={busy}
                  resetKey={`wm-${singleFile.name}-${wmText}-${wmColor}-${wmOpacity}-${wmSize}-${wmAngle}-${wmDensity}`}
                  className="w-full"
                  getFiles={async () => {
                    const blob = await exportWatermarkedBlob();
                    return blob ? [{ blob, filename: `${getBaseName(singleFile.name)}-watermarked.png` }] : [];
                  }}
                />
                <div className="grid grid-cols-2 gap-2">
                  <button
                    type="button"
                    disabled={busy}
                    onClick={async () => {
                      if (busy) return;
                      setBusy(true);
                      try {
                        const blob = await exportWatermarkedBlob();
                        if (blob && (await copyImageBlobToClipboard(blob))) {
                          setCopied(true);
                          setTimeout(() => setCopied(false), 1600);
                        }
                      } finally {
                        setBusy(false);
                      }
                    }}
                    className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-900/10 bg-well-light py-2 text-xs font-medium text-slate-700 disabled:opacity-50 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                  >
                    {copied ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                    <span>{copied ? (locale === 'zh' ? '已复制' : 'Copied') : locale === 'zh' ? '复制' : 'Copy'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setSingleFile(null);
                      setSingleImg(null);
                    }}
                    className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-900/10 bg-well-light py-2 text-xs font-medium text-slate-700 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    <span>{locale === 'zh' ? '换图' : 'Reset'}</span>
                  </button>
                </div>

                <NextToolHandoff
                  targetToolIds={['privacy-blur', 'image-compressor', 'images-to-pdf']}
                  getFiles={async () => {
                    const blob = await exportWatermarkedBlob();
                    return blob
                      ? [new File([blob], `${getBaseName(singleFile.name)}-watermarked.png`, { type: 'image/png' })]
                      : [];
                  }}
                  onHandoffToTool={onHandoffToTool}
                />
              </div>
            </div>
          </div>
        )
      )}
    </div>
  );
}
