import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  AlertTriangle,
  Columns2,
  Cpu,
  Crop,
  Download,
  Eye,
  EyeOff,
  Film,
  KeyRound,
  Loader2,
  Pause,
  Play,
  Plus,
  RefreshCw,
  ScanSearch,
  SkipBack,
  SkipForward,
  Sparkles,
  Target,
  Trash2,
  VolumeX,
  Wand2,
  XCircle,
  Zap,
} from 'lucide-react';
import { useLanguage } from '../../i18n/LanguageContext';
import { useIsMobilePlatform } from '../../lib/mobilePlatform';
import { useUnmountCleanup } from '../../hooks/useInitialFiles';
import { formatBytes, formatDuration, getBaseName } from '../../lib/format';
import {
  getDesktopFFmpegCapabilities,
  isNativeFFmpegAvailable,
  VIDEO_LARGE_FILE_THRESHOLD,
  type DesktopFFmpegCapabilities,
  type DesktopFFmpegProgressStats,
  type DesktopHardwareEncoder,
  type FFmpegMediaResult,
} from '../../lib/ffmpeg';
import {
  analyzeVideoRegionMatte,
  buildRegionMatteSignature,
  detectVideoWatermarkJumps,
  exportCleanedVideo,
  renderSingleFrameBeforeAfter,
  trackVideoWatermarkDrift,
  type CachedRegionMatte,
  type VideoCropRect,
  type VideoExportQuality,
  type VideoWatermarkRegion,
} from '../../lib/videoWatermark';
import {
  getSortedKeyframes,
  interpolateRegionPosition,
  type VideoWatermarkMode,
} from '../../lib/videoWatermarkCore';
import { FileDropArea } from '../../components/FileDropArea';
import { BeforeAfterSlider } from '../../components/BeforeAfterSlider';
import { ProgressBar } from '../../components/ProgressBar';
import { MobileSaveToVaultButton } from '../../components/MobileSaveToVaultButton';
import { NextToolHandoff } from '../../components/NextToolHandoff';

interface VideoWatermarkPanelProps {
  initialVideoFile?: File | null;
  onConsumeInitialVideo?: () => void;
  onHandoffToTool?: (toolId: string, files: File[]) => void;
  onSwitchToImage?: (file?: File) => void;
}

type EncoderChoice = 'cpu' | DesktopHardwareEncoder['id'];

type DragAction =
  | { kind: 'create'; startX: number; startY: number; curX: number; curY: number }
  | {
      kind: 'move';
      regionId: string;
      startClientX: number;
      startClientY: number;
      origX: number;
      origY: number;
    }
  | {
      kind: 'resize';
      regionId: string;
      corner: 'nw' | 'ne' | 'sw' | 'se';
      startClientX: number;
      startClientY: number;
      origX: number;
      origY: number;
      origW: number;
      origH: number;
    }
  | {
      kind: 'crop';
      handle: 'move' | 'nw' | 'ne' | 'sw' | 'se';
      startClientX: number;
      startClientY: number;
      orig: VideoCropRect;
    };

const REGION_COLORS = [
  { border: '#f43f5e', fill: 'rgba(244, 63, 94, 0.22)', badge: 'bg-rose-500' },
  { border: '#3b82f6', fill: 'rgba(59, 130, 246, 0.22)', badge: 'bg-blue-500' },
  { border: '#10b981', fill: 'rgba(16, 185, 129, 0.22)', badge: 'bg-emerald-500' },
  { border: '#f59e0b', fill: 'rgba(245, 158, 11, 0.22)', badge: 'bg-amber-500' },
  { border: '#8b5cf6', fill: 'rgba(139, 92, 246, 0.22)', badge: 'bg-violet-500' },
];

function fmtTimeShort(sec: number): string {
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const rem = s - m * 60;
  return `${String(m).padStart(2, '0')}:${rem < 10 ? '0' : ''}${rem.toFixed(1)}`;
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function computeFittedVideoRect(
  boxW: number,
  boxH: number,
  videoW: number,
  videoH: number
): { left: number; top: number; width: number; height: number } | null {
  if (boxW <= 0 || boxH <= 0 || videoW <= 0 || videoH <= 0) return null;
  const videoAspect = videoW / videoH;
  const boxAspect = boxW / boxH;
  let width = boxW;
  let height = boxH;
  if (boxAspect > videoAspect) {
    height = boxH;
    width = height * videoAspect;
  } else {
    width = boxW;
    height = width / videoAspect;
  }
  return {
    left: (boxW - width) * 0.5,
    top: (boxH - height) * 0.5,
    width,
    height,
  };
}

let nextRegionSeq = 1;
function makeRegionId(): string {
  return `vr-${Date.now().toString(36)}-${nextRegionSeq++}`;
}

export default function VideoWatermarkPanel({
  initialVideoFile,
  onConsumeInitialVideo,
  onHandoffToTool,
  onSwitchToImage,
}: VideoWatermarkPanelProps) {
  const { locale } = useLanguage();
  const isMobile = useIsMobilePlatform();
  const isNative = isNativeFFmpegAvailable();

  const [file, setFile] = useState<File | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [videoMeta, setVideoMeta] = useState<{ w: number; h: number; duration: number } | null>(null);
  const [currentTime, setCurrentTime] = useState(0);
  const [playing, setPlaying] = useState(false);

  const [regions, setRegions] = useState<VideoWatermarkRegion[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [cropRect, setCropRect] = useState<VideoCropRect>({
    enabled: false,
    x: 0,
    y: 0,
    w: 0,
    h: 0,
  });

  // Preview state
  const [previewMode, setPreviewMode] = useState(false);
  const [previewBusy, setPreviewBusy] = useState(false);
  const [previewUrls, setPreviewUrls] = useState<{
    beforeUrl: string;
    afterUrl: string;
    width: number;
    height: number;
  } | null>(null);
  const [matteSummaries, setMatteSummaries] = useState<
    Record<
      string,
      {
        strategy: 'unblend' | 'hybrid' | 'inpaint' | 'silhouette' | 'delogo';
        strokeCoverage: number;
        translucentFraction: number;
        meanAlpha: number;
        warningLowCoverage?: boolean;
        activeFrameRatio?: number;
      }
    >
  >({});

  // Smart tracking (Auto-Jump / Auto-Track Drift)
  const [detectingLabel, setDetectingLabel] = useState<string | null>(null);
  const [detectProgress, setDetectProgress] = useState(0);

  // Export state
  const [quality, setQuality] = useState<VideoExportQuality>('high');
  const [stripAudio, setStripAudio] = useState(false);
  const [desktopCaps, setDesktopCaps] = useState<DesktopFFmpegCapabilities | null>(null);
  const [encoderChoice, setEncoderChoice] = useState<EncoderChoice>('cpu');
  const [exporting, setExporting] = useState(false);
  const [exportStage, setExportStage] = useState<
    'analyzing' | 'inpainting' | 'loading-ffmpeg' | 'encoding'
  >('analyzing');
  const [exportProgress, setExportProgress] = useState(0);
  const [exportStats, setExportStats] = useState<DesktopFFmpegProgressStats | null>(null);
  const [resultMedia, setResultMedia] = useState<FFmpegMediaResult | null>(null);
  const [resultEncoderLabel, setResultEncoderLabel] = useState<string>('');
  const [resultCompareOriginal, setResultCompareOriginal] = useState(false);
  const [statusNotice, setStatusNotice] = useState<string | null>(null);
  const [error, setError] = useState<string | null>(null);

  // Interactive draft box while drawing + exact object-contain content rect for overlay alignment
  const [draftBox, setDraftBox] = useState<{ x: number; y: number; w: number; h: number } | null>(null);
  const [videoContentRect, setVideoContentRect] = useState<{
    left: number;
    top: number;
    width: number;
    height: number;
  } | null>(null);

  const videoRef = useRef<HTMLVideoElement | null>(null);
  const stageOverlayRef = useRef<HTMLDivElement | null>(null);
  const dragRef = useRef<DragAction | null>(null);
  const matteCacheRef = useRef<Map<string, CachedRegionMatte>>(new Map());
  const abortRef = useRef<AbortController | null>(null);
  const videoUrlRef = useRef<string | null>(null);
  const previewUrlsRef = useRef<{ beforeUrl: string; afterUrl: string } | null>(null);
  const resultMediaRef = useRef<FFmpegMediaResult | null>(null);

  videoUrlRef.current = videoUrl;
  previewUrlsRef.current = previewUrls;
  resultMediaRef.current = resultMedia;

  const selectedRegion = useMemo(
    () => regions.find((r) => r.id === selectedId) ?? null,
    [regions, selectedId]
  );

  // Measure exact rendered `object-contain` content rect of <video> so interactive boxes stay 100% pixel-aligned
  useEffect(() => {
    const v = videoRef.current;
    if (!v || !videoMeta || previewMode) {
      setVideoContentRect(null);
      return;
    }
    const updateRect = () => {
      const fitted = computeFittedVideoRect(v.clientWidth, v.clientHeight, videoMeta.w, videoMeta.h);
      setVideoContentRect(fitted);
    };
    updateRect();
    if (typeof ResizeObserver !== 'undefined') {
      const ro = new ResizeObserver(updateRect);
      ro.observe(v);
      return () => ro.disconnect();
    }
    window.addEventListener('resize', updateRect);
    return () => window.removeEventListener('resize', updateRect);
  }, [videoMeta, previewMode]);

  // Detect Desktop GPU hardware encoders once
  useEffect(() => {
    if (!isNative) return;
    let alive = true;
    getDesktopFFmpegCapabilities()
      .then((caps) => {
        if (!alive || !caps) return;
        setDesktopCaps(caps);
        if (caps.recommended) {
          setEncoderChoice(caps.recommended);
        }
      })
      .catch(() => {});
    return () => {
      alive = false;
    };
  }, [isNative]);

  const clearPreviewUrls = useCallback(() => {
    const prev = previewUrlsRef.current;
    if (prev) {
      URL.revokeObjectURL(prev.beforeUrl);
      URL.revokeObjectURL(prev.afterUrl);
      previewUrlsRef.current = null;
    }
    setPreviewUrls(null);
    setPreviewMode(false);
  }, []);

  const clearResultMedia = useCallback(() => {
    if (resultMediaRef.current) {
      resultMediaRef.current.release();
      resultMediaRef.current = null;
    }
    setResultMedia(null);
    setResultCompareOriginal(false);
  }, []);

  const cancelOngoing = useCallback(() => {
    if (abortRef.current) {
      abortRef.current.abort();
      abortRef.current = null;
    }
  }, []);

  useUnmountCleanup(() => {
    cancelOngoing();
    clearPreviewUrls();
    clearResultMedia();
    if (videoUrlRef.current) {
      URL.revokeObjectURL(videoUrlRef.current);
      videoUrlRef.current = null;
    }
    matteCacheRef.current.clear();
  });

  const loadVideoFile = useCallback(
    (incoming: File[]) => {
      const vid = incoming.find(
        (f) => f.type.startsWith('video/') || /\.(mp4|mov|webm|mkv|m4v|avi|ts|flv)$/i.test(f.name)
      );
      if (!vid) {
        const img = incoming.find(
          (f) => f.type.startsWith('image/') || /\.(png|jpe?g|webp|bmp|avif)$/i.test(f.name)
        );
        if (img && onSwitchToImage) {
          onSwitchToImage(img);
        }
        return;
      }

      cancelOngoing();
      clearPreviewUrls();
      clearResultMedia();
      if (videoUrlRef.current) {
        URL.revokeObjectURL(videoUrlRef.current);
        videoUrlRef.current = null;
      }
      matteCacheRef.current.clear();

      const url = URL.createObjectURL(vid);
      videoUrlRef.current = url;
      setFile(vid);
      setVideoUrl(url);
      setVideoMeta(null);
      setCurrentTime(0);
      setPlaying(false);
      setRegions([]);
      setSelectedId(null);
      setCropRect({ enabled: false, x: 0, y: 0, w: 0, h: 0 });
      setMatteSummaries({});
      setError(null);
      setStatusNotice(null);
    },
    [cancelOngoing, clearPreviewUrls, clearResultMedia, onSwitchToImage]
  );

  // Consume handed-off video file if passed from parent WatermarkRemoverTool
  useEffect(() => {
    if (initialVideoFile) {
      loadVideoFile([initialVideoFile]);
      onConsumeInitialVideo?.();
    }
  }, [initialVideoFile, loadVideoFile, onConsumeInitialVideo]);

  const handleReset = useCallback(() => {
    cancelOngoing();
    clearPreviewUrls();
    clearResultMedia();
    if (videoUrlRef.current) {
      URL.revokeObjectURL(videoUrlRef.current);
      videoUrlRef.current = null;
    }
    matteCacheRef.current.clear();
    setFile(null);
    setVideoUrl(null);
    setVideoMeta(null);
    setRegions([]);
    setSelectedId(null);
    setMatteSummaries({});
    setError(null);
    setStatusNotice(null);
  }, [cancelOngoing, clearPreviewUrls, clearResultMedia]);

  // Convert client pointer coordinates -> source video pixel coordinates
  const clientToVideoCoords = useCallback(
    (clientX: number, clientY: number): { x: number; y: number } | null => {
      const overlay = stageOverlayRef.current;
      if (!overlay || !videoMeta) return null;
      const rect = overlay.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return null;
      const nx = clamp((clientX - rect.left) / rect.width, 0, 1);
      const ny = clamp((clientY - rect.top) / rect.height, 0, 1);
      return {
        x: Math.round(nx * videoMeta.w),
        y: Math.round(ny * videoMeta.h),
      };
    },
    [videoMeta]
  );

  const updateRegion = useCallback(
    (id: string, updater: (prev: VideoWatermarkRegion) => VideoWatermarkRegion) => {
      setRegions((list) => list.map((r) => (r.id === id ? updater(r) : r)));
      if (previewMode) clearPreviewUrls();
    },
    [clearPreviewUrls, previewMode]
  );

  // Stage pointer handlers (draw new box / move / resize / crop handles)
  const handleStagePointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      if (!videoMeta || exporting || Boolean(detectingLabel)) return;
      if (e.button !== 0) return;
      const pt = clientToVideoCoords(e.clientX, e.clientY);
      if (!pt) return;

      // If crop mode is active, clicking outside existing handles starts a new crop drag or moves crop
      if (cropRect.enabled) {
        return;
      }

      e.currentTarget.setPointerCapture(e.pointerId);
      dragRef.current = {
        kind: 'create',
        startX: pt.x,
        startY: pt.y,
        curX: pt.x,
        curY: pt.y,
      };
      setDraftBox({ x: pt.x, y: pt.y, w: 0, h: 0 });
    },
    [clientToVideoCoords, cropRect.enabled, detectingLabel, exporting, videoMeta]
  );

  const handleRegionPointerDown = useCallback(
    (
      e: React.PointerEvent<HTMLDivElement>,
      region: VideoWatermarkRegion,
      corner?: 'nw' | 'ne' | 'sw' | 'se'
    ) => {
      e.stopPropagation();
      if (!videoMeta || exporting || Boolean(detectingLabel)) return;
      setSelectedId(region.id);
      const pos = interpolateRegionPosition(region, currentTime, videoMeta.w, videoMeta.h);
      stageOverlayRef.current?.setPointerCapture(e.pointerId);
      if (corner) {
        dragRef.current = {
          kind: 'resize',
          regionId: region.id,
          corner,
          startClientX: e.clientX,
          startClientY: e.clientY,
          origX: pos.x,
          origY: pos.y,
          origW: region.w,
          origH: region.h,
        };
      } else {
        dragRef.current = {
          kind: 'move',
          regionId: region.id,
          startClientX: e.clientX,
          startClientY: e.clientY,
          origX: pos.x,
          origY: pos.y,
        };
      }
    },
    [currentTime, detectingLabel, exporting, videoMeta]
  );

  const handleCropPointerDown = useCallback(
    (e: React.PointerEvent<HTMLDivElement>, handle: 'move' | 'nw' | 'ne' | 'sw' | 'se') => {
      e.stopPropagation();
      if (!videoMeta || exporting) return;
      stageOverlayRef.current?.setPointerCapture(e.pointerId);
      dragRef.current = {
        kind: 'crop',
        handle,
        startClientX: e.clientX,
        startClientY: e.clientY,
        orig: { ...cropRect },
      };
    },
    [cropRect, exporting, videoMeta]
  );

  const handleStagePointerMove = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      const overlay = stageOverlayRef.current;
      if (!drag || !overlay || !videoMeta) return;
      const rect = overlay.getBoundingClientRect();
      if (rect.width <= 0 || rect.height <= 0) return;

      if (drag.kind === 'create') {
        const pt = clientToVideoCoords(e.clientX, e.clientY);
        if (!pt) return;
        drag.curX = pt.x;
        drag.curY = pt.y;
        const rx = Math.min(drag.startX, drag.curX);
        const ry = Math.min(drag.startY, drag.curY);
        const rw = Math.abs(drag.curX - drag.startX);
        const rh = Math.abs(drag.curY - drag.startY);
        setDraftBox({ x: rx, y: ry, w: rw, h: rh });
        return;
      }

      const scaleX = videoMeta.w / rect.width;
      const scaleY = videoMeta.h / rect.height;
      const dx = Math.round((e.clientX - drag.startClientX) * scaleX);
      const dy = Math.round((e.clientY - drag.startClientY) * scaleY);

      if (drag.kind === 'move') {
        updateRegion(drag.regionId, (r) => {
          const nx = clamp(drag.origX + dx, 0, Math.max(0, videoMeta.w - r.w));
          const ny = clamp(drag.origY + dy, 0, Math.max(0, videoMeta.h - r.h));
          if (r.keyframes.length >= 1) {
            // Update or insert keyframe at current playhead time!
            const tNow = Math.round(currentTime * 100) / 100;
            const filtered = r.keyframes.filter((k) => Math.abs(k.t - tNow) >= 0.08);
            const nextKfs = [...filtered, { t: tNow, x: nx, y: ny }].sort((a, b) => a.t - b.t);
            return { ...r, x: nx, y: ny, keyframes: nextKfs };
          }
          return { ...r, x: nx, y: ny };
        });
        return;
      }

      if (drag.kind === 'resize') {
        updateRegion(drag.regionId, (r) => {
          let nx = drag.origX;
          let ny = drag.origY;
          let nw = drag.origW;
          let nh = drag.origH;
          if (drag.corner === 'se') {
            nw = clamp(drag.origW + dx, 16, videoMeta.w - nx);
            nh = clamp(drag.origH + dy, 12, videoMeta.h - ny);
          } else if (drag.corner === 'sw') {
            const right = drag.origX + drag.origW;
            nx = clamp(drag.origX + dx, 0, right - 16);
            nw = right - nx;
            nh = clamp(drag.origH + dy, 12, videoMeta.h - ny);
          } else if (drag.corner === 'ne') {
            const bottom = drag.origY + drag.origH;
            nw = clamp(drag.origW + dx, 16, videoMeta.w - nx);
            ny = clamp(drag.origY + dy, 0, bottom - 12);
            nh = bottom - ny;
          } else {
            const right = drag.origX + drag.origW;
            const bottom = drag.origY + drag.origH;
            nx = clamp(drag.origX + dx, 0, right - 16);
            ny = clamp(drag.origY + dy, 0, bottom - 12);
            nw = right - nx;
            nh = bottom - ny;
          }
          // Keep drift keyframes aligned when resizing shifts the box origin or dimensions (#96 P2 #8)
          if (r.keyframes.length >= 1) {
            const shiftX = nx - drag.origX;
            const shiftY = ny - drag.origY;
            const maxKfX = Math.max(0, videoMeta.w - nw);
            const maxKfY = Math.max(0, videoMeta.h - nh);
            const nextKfs = r.keyframes.map((k) => ({
              ...k,
              x: clamp(k.x + shiftX, 0, maxKfX),
              y: clamp(k.y + shiftY, 0, maxKfY),
            }));
            return { ...r, x: nx, y: ny, w: nw, h: nh, keyframes: nextKfs };
          }
          return { ...r, x: nx, y: ny, w: nw, h: nh };
        });
        return;
      }

      if (drag.kind === 'crop') {
        const o = drag.orig;
        let nx = o.x;
        let ny = o.y;
        let nw = o.w;
        let nh = o.h;
        const minW = Math.min(videoMeta.w, 64);
        const minH = Math.min(videoMeta.h, 64);
        if (drag.handle === 'move') {
          nx = clamp(o.x + dx, 0, videoMeta.w - o.w);
          ny = clamp(o.y + dy, 0, videoMeta.h - o.h);
        } else if (drag.handle === 'se') {
          nw = clamp(o.w + dx, minW, videoMeta.w - o.x);
          nh = clamp(o.h + dy, minH, videoMeta.h - o.y);
        } else if (drag.handle === 'sw') {
          const right = o.x + o.w;
          nx = clamp(o.x + dx, 0, right - minW);
          nw = right - nx;
          nh = clamp(o.h + dy, minH, videoMeta.h - o.y);
        } else if (drag.handle === 'ne') {
          const bottom = o.y + o.h;
          nw = clamp(o.w + dx, minW, videoMeta.w - o.x);
          ny = clamp(o.y + dy, 0, bottom - minH);
          nh = bottom - ny;
        } else {
          const right = o.x + o.w;
          const bottom = o.y + o.h;
          nx = clamp(o.x + dx, 0, right - minW);
          ny = clamp(o.y + dy, 0, bottom - minH);
          nw = right - nx;
          nh = bottom - ny;
        }
        setCropRect({ enabled: true, x: nx, y: ny, w: nw, h: nh });
      }
    },
    [clientToVideoCoords, currentTime, updateRegion, videoMeta]
  );

  const handleStagePointerUp = useCallback(
    (e: React.PointerEvent<HTMLDivElement>) => {
      const drag = dragRef.current;
      dragRef.current = null;
      if (stageOverlayRef.current?.hasPointerCapture(e.pointerId)) {
        stageOverlayRef.current.releasePointerCapture(e.pointerId);
      }
      if (!drag || !videoMeta) return;

      if (drag.kind === 'create') {
        const rx = Math.min(drag.startX, drag.curX);
        const ry = Math.min(drag.startY, drag.curY);
        const rw = Math.abs(drag.curX - drag.startX);
        const rh = Math.abs(drag.curY - drag.startY);
        setDraftBox(null);
        if (rw >= 14 && rh >= 10) {
          const newReg: VideoWatermarkRegion = {
            id: makeRegionId(),
            mode: 'auto',
            x: rx,
            y: ry,
            w: rw,
            h: rh,
            startSec: 0,
            endSec: Math.max(0.1, Math.round(videoMeta.duration * 100) / 100),
            keyframes: [],
            sensitivity: 0.65,
            blurStrength: 14,
            enabled: true,
          };
          setRegions((prev) => [...prev, newReg]);
          setSelectedId(newReg.id);
          setStatusNotice(null);
          if (previewMode) clearPreviewUrls();
        }
      }
    },
    [clearPreviewUrls, previewMode, videoMeta]
  );

  // Transport controls
  const togglePlay = () => {
    const v = videoRef.current;
    if (!v) return;
    if (previewMode) clearPreviewUrls();
    if (v.paused) {
      void v.play();
    } else {
      v.pause();
    }
  };

  const seekBy = (deltaSec: number) => {
    const v = videoRef.current;
    if (!v || !videoMeta) return;
    const next = clamp(v.currentTime + deltaSec, 0, Math.max(0, videoMeta.duration - 0.02));
    v.currentTime = next;
    setCurrentTime(next);
    if (previewMode) clearPreviewUrls();
  };

  const seekTo = (tSec: number) => {
    const v = videoRef.current;
    if (!v || !videoMeta) return;
    const next = clamp(tSec, 0, Math.max(0, videoMeta.duration - 0.02));
    v.currentTime = next;
    setCurrentTime(next);
    if (previewMode) clearPreviewUrls();
  };

  // Add keyframe for drifting watermark at current playhead
  const handleAddKeyframe = () => {
    if (!selectedRegion || !videoMeta) return;
    const tNow = Math.round(currentTime * 100) / 100;
    const pos = interpolateRegionPosition(selectedRegion, tNow, videoMeta.w, videoMeta.h);
    updateRegion(selectedRegion.id, (r) => {
      const existing = r.keyframes.filter((k) => Math.abs(k.t - tNow) >= 0.08);
      // If this is the first keyframe and playhead isn't at startSec, also pin startSec anchor
      const base =
        r.keyframes.length === 0 && Math.abs(tNow - r.startSec) > 0.2
          ? [{ t: r.startSec, x: r.x, y: r.y }]
          : existing;
      const nextKfs = [...base, { t: tNow, x: pos.x, y: pos.y }].sort((a, b) => a.t - b.t);
      return { ...r, keyframes: nextKfs };
    });
    setStatusNotice(
      locale === 'zh'
        ? `已在 ${fmtTimeShort(tNow)} 打上关键帧，拖动画面上的水印框即可定位新位置`
        : `Keyframe added at ${fmtTimeShort(tNow)} — drag the box to its new position`
    );
  };

  // 1-click Auto-Detect Jumping Watermark (Douyin / TikTok / Kuaishou)
  const handleAutoDetectJumps = async () => {
    if (!selectedRegion || !videoUrl || !videoMeta || exporting || Boolean(detectingLabel)) return;
    cancelOngoing();
    const ac = new AbortController();
    abortRef.current = ac;
    setError(null);
    setStatusNotice(null);
    setDetectingLabel(
      locale === 'zh'
        ? '正在全片扫描跳动水印位置（抖音/快手多时段自动分段）...'
        : 'Scanning video timeline for jumping watermark positions...'
    );
    setDetectProgress(5);

    try {
      const anchorPos = interpolateRegionPosition(
        selectedRegion,
        currentTime,
        videoMeta.w,
        videoMeta.h
      );
      const segs = await detectVideoWatermarkJumps({
        videoUrl,
        videoW: videoMeta.w,
        videoH: videoMeta.h,
        duration: videoMeta.duration,
        anchorBox: {
          x: anchorPos.x,
          y: anchorPos.y,
          w: selectedRegion.w,
          h: selectedRegion.h,
          anchorTime: currentTime,
        },
        signal: ac.signal,
        onProgress: setDetectProgress,
      });

      if (segs.length <= 1) {
        setStatusNotice(
          locale === 'zh'
            ? '未检测到明显角落跳动，该水印看起来全程固定在同一位置。'
            : 'No corner jumps detected — this watermark appears stationary throughout the clip.'
        );
      } else {
        const baseMode = selectedRegion.mode;
        const baseSens = selectedRegion.sensitivity;
        const baseBlur = selectedRegion.blurStrength;
        const newRegions: VideoWatermarkRegion[] = segs.map((seg, idx) => ({
          id: idx === 0 ? selectedRegion.id : makeRegionId(),
          label: locale === 'zh' ? `跳动段 ${idx + 1}` : `Jump ${idx + 1}`,
          mode: baseMode,
          x: seg.x,
          y: seg.y,
          w: selectedRegion.w,
          h: selectedRegion.h,
          startSec: seg.startSec,
          endSec: seg.endSec,
          keyframes: [],
          sensitivity: baseSens,
          blurStrength: baseBlur,
          enabled: true,
        }));
        setRegions((prev) => [
          ...prev.filter((r) => r.id !== selectedRegion.id),
          ...newRegions,
        ]);
        setSelectedId(newRegions[0].id);
        setStatusNotice(
          locale === 'zh'
            ? `已自动识别出 ${segs.length} 个跳动时间段并生成对应选区，可拖动进度条核对或点击「预览当前帧效果」。`
            : `Detected ${segs.length} jump segments and created timed regions automatically.`
        );
      }
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setDetectingLabel(null);
      setDetectProgress(0);
    }
  };

  // 1-click Auto-Track Drifting Watermark
  const handleAutoTrackDrift = async () => {
    if (!selectedRegion || !videoUrl || !videoMeta || exporting || Boolean(detectingLabel)) return;
    cancelOngoing();
    const ac = new AbortController();
    abortRef.current = ac;
    setError(null);
    setStatusNotice(null);
    setDetectingLabel(
      locale === 'zh'
        ? '正在追踪漂移水印轨迹并生成平滑关键帧...'
        : 'Tracking drifting watermark trajectory across frames...'
    );
    setDetectProgress(5);

    try {
      const anchorPos = interpolateRegionPosition(
        selectedRegion,
        currentTime,
        videoMeta.w,
        videoMeta.h
      );
      const kfs = await trackVideoWatermarkDrift({
        videoUrl,
        videoW: videoMeta.w,
        videoH: videoMeta.h,
        duration: videoMeta.duration,
        anchorBox: {
          x: anchorPos.x,
          y: anchorPos.y,
          w: selectedRegion.w,
          h: selectedRegion.h,
          anchorTime: currentTime,
        },
        signal: ac.signal,
        onProgress: setDetectProgress,
      });

      if (kfs.length < 2) {
        setStatusNotice(
          locale === 'zh'
            ? '未能追踪到连续漂移轨迹，建议在起点和终点手动点击「+ 关键帧」定位。'
            : 'Could not lock a continuous drift path — use "+ Keyframe" at start & end manually.'
        );
      } else {
        updateRegion(selectedRegion.id, (r) => ({
          ...r,
          x: kfs[0].x,
          y: kfs[0].y,
          keyframes: kfs.map((k) => ({ t: k.t, x: k.x, y: k.y })),
        }));
        setStatusNotice(
          locale === 'zh'
            ? `已自动生成 ${kfs.length} 个平滑追踪关键帧！点播放键可实时查看框选跟随效果，随时可拖动微调。`
            : `Generated ${kfs.length} smooth drift keyframes — press Play to verify alignment.`
        );
      }
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setDetectingLabel(null);
      setDetectProgress(0);
    }
  };

  // Instant single-frame Before/After preview!
  const handlePreviewFrame = async () => {
    const videoEl = videoRef.current;
    if (!videoEl || !videoUrl || !videoMeta || previewBusy || exporting) return;
    const activeRegions = regions.filter((r) => r.enabled);
    if (activeRegions.length === 0 && !cropRect.enabled) {
      setError(
        locale === 'zh'
          ? '请先在视频画面上拖拽框选水印区域，或开启无损裁边。'
          : 'Draw at least one watermark box on the video or enable crop first.'
      );
      return;
    }

    videoEl.pause();
    cancelOngoing();
    const ac = new AbortController();
    abortRef.current = ac;
    setError(null);
    setPreviewBusy(true);

    try {
      const nextSummaries = { ...matteSummaries };
      for (let i = 0; i < activeRegions.length; i++) {
        const reg = activeRegions[i];
        const sig = buildRegionMatteSignature(reg, videoMeta.w, videoMeta.h);
        const existing = matteCacheRef.current.get(reg.id);
        if (!existing || existing.signature !== sig) {
          const analyzed = await analyzeVideoRegionMatte({
            file,
            videoUrl,
            region: reg,
            videoW: videoMeta.w,
            videoH: videoMeta.h,
            duration: videoMeta.duration,
            sampleCount: isMobile ? 16 : 36,
            signal: ac.signal,
          });
          matteCacheRef.current.set(reg.id, analyzed);
          nextSummaries[reg.id] = {
            strategy: analyzed.matte.effectiveStrategy,
            strokeCoverage: analyzed.matte.strokeCoverage,
            translucentFraction: analyzed.matte.translucentFraction,
            meanAlpha: analyzed.matte.meanAlpha,
            warningLowCoverage: analyzed.matte.warningLowCoverage,
            activeFrameRatio: analyzed.matte.activeFrameRatio,
          };
        }
      }
      setMatteSummaries(nextSummaries);

      const hasLowCoverage = activeRegions.some((r) => {
        const s = nextSummaries[r.id];
        return Boolean(s && (s.warningLowCoverage || s.strokeCoverage < 0.005));
      });
      if (hasLowCoverage) {
        setStatusNotice(
          locale === 'zh'
            ? '提示：部分选区未检测到明显静止水印（可能仅在局部时段出现、存在跳动或过于淡弱），请核对选区位置与生效时段，或尝试「一键自动寻跳」/ 调高检测灵敏度。'
            : 'Notice: Little or no stationary watermark detected in one or more boxes (it may be intermittent, jumping, or very faint). Verify box position/time span, or try Auto-Detect Jumps / higher sensitivity.'
        );
      }

      const pair = await renderSingleFrameBeforeAfter({
        videoEl,
        currentTime: videoEl.currentTime,
        videoW: videoMeta.w,
        videoH: videoMeta.h,
        regions: activeRegions,
        matteCache: matteCacheRef.current,
        cropRect: cropRect.enabled ? cropRect : null,
      });

      clearPreviewUrls();
      previewUrlsRef.current = { beforeUrl: pair.beforeUrl, afterUrl: pair.afterUrl };
      setPreviewUrls(pair);
      setPreviewMode(true);
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setPreviewBusy(false);
    }
  };

  // Full video export!
  const handleExport = async () => {
    if (!file || !videoUrl || !videoMeta || exporting) return;
    const activeRegions = regions.filter((r) => r.enabled);
    if (activeRegions.length === 0 && !cropRect.enabled) {
      setError(
        locale === 'zh'
          ? '请先在视频画面上拖拽框选水印区域，或开启无损裁边。'
          : 'Draw at least one watermark box or enable crop before exporting.'
      );
      return;
    }

    cancelOngoing();
    clearResultMedia();
    const ac = new AbortController();
    abortRef.current = ac;
    setError(null);
    setStatusNotice(null);
    setExporting(true);
    setExportStage('analyzing');
    setExportProgress(2);
    setExportStats(null);

    const hwEncoder = desktopCaps?.encoders.find((e) => e.id === encoderChoice);

    try {
      const res = await exportCleanedVideo({
        file,
        videoUrl,
        videoW: videoMeta.w,
        videoH: videoMeta.h,
        duration: videoMeta.duration,
        regions: activeRegions,
        existingMattes: matteCacheRef.current,
        cropRect: cropRect.enabled ? cropRect : null,
        quality,
        stripAudio,
        encoderChoice,
        hwEncoder,
        isMobile,
        signal: ac.signal,
        onStage: setExportStage,
        onProgress: setExportProgress,
        onStats: setExportStats,
      });

      matteCacheRef.current = res.mattes;
      const nextSummaries: typeof matteSummaries = {};
      res.mattes.forEach((val, key) => {
        nextSummaries[key] = {
          strategy: val.matte.effectiveStrategy,
          strokeCoverage: val.matte.strokeCoverage,
          translucentFraction: val.matte.translucentFraction,
          meanAlpha: val.matte.meanAlpha,
          warningLowCoverage: val.matte.warningLowCoverage,
          activeFrameRatio: val.matte.activeFrameRatio,
        };
      });
      setMatteSummaries(nextSummaries);

      const attemptIdx = res.media.attemptIndex ?? 0;
      const label =
        locale === 'zh'
          ? res.attemptLabelsZh[attemptIdx] || res.attemptLabelsZh[0]
          : res.attemptLabelsEn[attemptIdx] || res.attemptLabelsEn[0];
      setResultEncoderLabel(label);
      resultMediaRef.current = res.media;
      setResultMedia(res.media);
    } catch (err) {
      if (!(err instanceof DOMException && err.name === 'AbortError')) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setExporting(false);
    }
  };

  const toggleCropMode = () => {
    if (!videoMeta) return;
    if (cropRect.enabled) {
      setCropRect((c) => ({ ...c, enabled: false }));
    } else {
      const marginY = Math.round(videoMeta.h * 0.08);
      setCropRect({
        enabled: true,
        x: 0,
        y: marginY,
        w: videoMeta.w,
        h: Math.max(64, videoMeta.h - marginY * 2),
      });
    }
    if (previewMode) clearPreviewUrls();
  };

  const exportFileName = file ? `${getBaseName(file.name)}-clean.mp4` : 'zerodrop-clean.mp4';

  const modeOptions: Array<{
    id: VideoWatermarkMode;
    zh: string;
    en: string;
    hintZh: string;
    hintEn: string;
  }> = [
    {
      id: 'auto',
      zh: '智能无痕（推荐）',
      en: 'Smart Seamless (Recommended)',
      hintZh: '多帧反推半透明水印 + 残影精修，实心标自动走笔画轮廓，背景零损伤',
      hintEn: 'Multi-frame inverse matte + residual polish; auto stroke silhouette on opaque/drift',
    },
    {
      id: 'translucent',
      zh: '半透明无损反推',
      en: 'Translucent Inverse Matte',
      hintZh: '专精豆包 / Gemini Veo / B站 / 抖音半透明角标与暗投影',
      hintEn: 'Best for Doubao, Gemini Veo, Bilibili & Douyin translucent logos/shadows',
    },
    {
      id: 'silhouette',
      zh: '精细笔画轮廓',
      en: 'Stroke Silhouette',
      hintZh: '仅修补实心文字笔画本身，周围 75% 背景保持原片锐度',
      hintEn: 'Repairs only logo strokes, keeping ~75% surrounding background razor-sharp',
    },
    {
      id: 'delogo',
      zh: '区域平滑补全',
      en: 'Smooth Box Fill',
      hintZh: '适合大面积完全不透明的纯色矩形贴纸块',
      hintEn: 'Classic interpolation for solid filled opaque rectangular blocks',
    },
    {
      id: 'blur',
      zh: '柔化模糊遮盖',
      en: 'Soft Blur Mask',
      hintZh: '平滑羽化高斯模糊，适合遮挡车牌、头像与隐私信息',
      hintEn: 'Feathered smooth blur for privacy redaction',
    },
    {
      id: 'mosaic',
      zh: '马赛克遮盖',
      en: 'Mosaic Mask',
      hintZh: '羽化边缘像素马赛克打码，支持跟随漂移轨迹',
      hintEn: 'Feathered pixel mosaic with full keyframe drift support',
    },
  ];

  // Empty state dropzone
  if (!file || !videoUrl) {
    return (
      <div className="mx-auto max-w-3xl space-y-4">
        <FileDropArea
          accept="video/mp4,video/webm,video/quicktime,video/x-matroska,.mp4,.mov,.webm,.mkv,.m4v,.avi,.ts,.flv"
          multiple={false}
          onFiles={loadVideoFile}
          title={
            locale === 'zh'
              ? '拖入需要去水印的视频，或点击选择'
              : 'Drop a video to remove watermarks'
          }
          subtitle={
            locale === 'zh'
              ? '支持抖音跳动水印（自动寻跳）、B站彩色标、豆包/即梦、Gemini/Veo 光星角标、漂移水印追踪与无损裁边 · 100% 本地零上传'
              : 'Multi-frame inverse matte for Douyin (auto-jump), Bilibili, Doubao, Gemini/Veo, drifting keyframe tracking & lossless edge crop · 100% local'
          }
        />
        <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-3">
          <div className="rounded-xl border border-slate-200/80 bg-white/80 p-3 dark:border-slate-800 dark:bg-slate-900/70">
            <div className="mb-1 flex items-center gap-1.5 text-xs font-semibold text-rose-600 dark:text-rose-400">
              <Sparkles className="h-3.5 w-3.5" />
              {locale === 'zh' ? '多帧反推 · 零补丁感' : 'Multi-Frame Matte Recovery'}
            </div>
            <p className="text-[11px] leading-relaxed text-slate-600 dark:text-slate-400">
              {locale === 'zh'
                ? '自动分离半透明水印与底层视频纹理，框内 75% 干净背景 100% 保持原片清晰度。'
                : 'Separates translucent watermarks mathematically while keeping ~75% clean background untouched.'}
            </p>
          </div>
          <div className="rounded-xl border border-slate-200/80 bg-white/80 p-3 dark:border-slate-800 dark:bg-slate-900/70">
            <div className="mb-1 flex items-center gap-1.5 text-xs font-semibold text-blue-600 dark:text-blue-400">
              <ScanSearch className="h-3.5 w-3.5" />
              {locale === 'zh' ? '跳动 & 漂移自动追踪' : 'Auto-Jump & Drift Tracking'}
            </div>
            <p className="text-[11px] leading-relaxed text-slate-600 dark:text-slate-400">
              {locale === 'zh'
                ? '一键找出抖音/快手多时段跳变位置，支持漂移水印自动关键帧轨迹跟踪。'
                : 'One-click corner-jump detection for Douyin/TikTok plus smooth keyframe drift tracking.'}
            </p>
          </div>
          <div className="rounded-xl border border-slate-200/80 bg-white/80 p-3 dark:border-slate-800 dark:bg-slate-900/70">
            <div className="mb-1 flex items-center gap-1.5 text-xs font-semibold text-emerald-600 dark:text-emerald-400">
              <Zap className="h-3.5 w-3.5" />
              {locale === 'zh' ? '单帧对比 + GPU 极速导出' : 'Instant Preview + GPU Export'}
            </div>
            <p className="text-[11px] leading-relaxed text-slate-600 dark:text-slate-400">
              {locale === 'zh'
                ? '导出前 1 秒滑块对比去水印画质，满意再一键导出，桌面端自动启用显卡硬编。'
                : 'Compare Before/After on any frame in <1s before exporting with native GPU acceleration.'}
            </p>
          </div>
        </div>
        {error && (
          <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-3 text-xs text-rose-700 dark:text-rose-300">
            {error}
          </div>
        )}
      </div>
    );
  }

  const stageStageText =
    exportStage === 'analyzing'
      ? locale === 'zh'
        ? '多帧分析水印透明层与精细轮廓...'
        : 'Analyzing multi-frame watermark matte...'
      : exportStage === 'inpainting'
        ? locale === 'zh'
          ? '正在时空重建水印遮挡区域背景纹理...'
          : 'Reconstructing background textures spatio-temporally...'
        : exportStage === 'loading-ffmpeg'
          ? locale === 'zh'
            ? '正在初始化本地 FFmpeg 视频引擎...'
            : 'Loading local FFmpeg engine...'
          : locale === 'zh'
            ? '正在本地无痕去水印并渲染视频...'
            : 'Removing watermarks and rendering video...';

  return (
    <div className="space-y-4">
      {/* Large file notice on Web/Mobile */}
      {!isNative && file.size > VIDEO_LARGE_FILE_THRESHOLD && (
        <div className="flex items-start gap-2.5 rounded-xl border border-amber-500/30 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-200">
          <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>
            {locale === 'zh'
              ? `当前视频较大（${formatBytes(file.size)}）。网页/手机端 WebAssembly 编码大视频较慢且占用内存较高，建议处理 150 MB 以内短视频，或使用 ZeroDrop 桌面版享受多核 GPU 秒级导出。`
              : `Large video detected (${formatBytes(file.size)}). Browser/mobile WASM is best for clips under 150 MB; use ZeroDrop Desktop for multi-core GPU acceleration.`}
          </span>
        </div>
      )}

      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        {/* Left Interactive Video Stage & Timeline */}
        <div className="space-y-3.5 lg:col-span-8">
          <div className="zd-panel p-3.5 sm:p-4">
            {/* Top Stage Toolbar */}
            <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
              <div className="flex min-w-0 items-center gap-2">
                <Film className="h-4 w-4 shrink-0 text-rose-500" />
                <span className="truncate text-xs font-semibold text-slate-800 dark:text-slate-100">
                  {file.name}
                </span>
                {videoMeta && (
                  <span className="shrink-0 rounded-md bg-slate-100 px-1.5 py-0.5 text-[11px] font-medium text-slate-600 dark:bg-slate-800 dark:text-slate-300">
                    {videoMeta.w}×{videoMeta.h} · {formatDuration(videoMeta.duration)}
                  </span>
                )}
              </div>

              <div className="flex flex-wrap items-center gap-1.5">
                {previewMode ? (
                  <button
                    type="button"
                    onClick={clearPreviewUrls}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-slate-900 px-2.5 py-1.5 text-xs font-semibold text-white transition hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900"
                  >
                    <Film className="h-3.5 w-3.5" />
                    {locale === 'zh' ? '返回视频框选' : 'Back to Editor'}
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={handlePreviewFrame}
                    disabled={previewBusy || exporting || !videoMeta || (regions.filter((r) => r.enabled).length === 0 && !cropRect.enabled)}
                    className="inline-flex items-center gap-1.5 rounded-lg bg-rose-500 px-2.5 py-1.5 text-xs font-semibold text-white shadow-sm transition hover:bg-rose-600 disabled:cursor-not-allowed disabled:opacity-50"
                  >
                    {previewBusy ? (
                      <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    ) : (
                      <Columns2 className="h-3.5 w-3.5" />
                    )}
                    {locale === 'zh' ? '预览当前帧效果' : 'Preview Frame'}
                  </button>
                )}

                <button
                  type="button"
                  onClick={toggleCropMode}
                  disabled={!videoMeta || exporting}
                  className={`inline-flex items-center gap-1.5 rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                    cropRect.enabled
                      ? 'border-emerald-500 bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                      : 'border-slate-200 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200'
                  }`}
                >
                  <Crop className="h-3.5 w-3.5" />
                  {locale === 'zh' ? '无损裁边' : 'Crop Edge'}
                </button>

                <button
                  type="button"
                  onClick={handleReset}
                  disabled={exporting}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 transition hover:bg-slate-50 disabled:opacity-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-300"
                >
                  <RefreshCw className="h-3.5 w-3.5" />
                  {locale === 'zh' ? '换视频' : 'Change'}
                </button>
              </div>
            </div>

            {/* Main Viewport: Before/After Preview OR Live Interactive Video Box Stage */}
            {previewMode && previewUrls ? (
              <div className="space-y-2.5">
                <BeforeAfterSlider
                  beforeSrc={previewUrls.beforeUrl}
                  afterSrc={previewUrls.afterUrl}
                  beforeLabel={locale === 'zh' ? '原视频帧' : 'Original Frame'}
                  afterLabel={locale === 'zh' ? '去水印效果' : 'Cleaned Result'}
                  checkerboard={false}
                />
                {selectedRegion && matteSummaries[selectedRegion.id] && (
                  <div
                    className={`flex flex-wrap items-center justify-between gap-2 rounded-xl border px-3 py-2 text-xs ${
                      matteSummaries[selectedRegion.id].warningLowCoverage ||
                      matteSummaries[selectedRegion.id].strokeCoverage < 0.005
                        ? 'border-amber-500/30 bg-amber-500/10 text-amber-800 dark:text-amber-200'
                        : 'border-emerald-500/25 bg-emerald-500/10 text-emerald-800 dark:text-emerald-200'
                    }`}
                  >
                    <span>
                      {matteSummaries[selectedRegion.id].warningLowCoverage ||
                      matteSummaries[selectedRegion.id].strokeCoverage < 0.005
                        ? locale === 'zh'
                          ? '未检测到明显静止水印（覆盖率 < 0.5%），请核对选区位置/生效时段，或尝试「一键自动寻跳」/ 调高灵敏度。'
                          : 'No clear stationary watermark detected (<0.5% coverage). Check box bounds/time span, or try Auto-Detect Jumps / higher sensitivity.'
                        : locale === 'zh'
                          ? `当前策略：${
                              matteSummaries[selectedRegion.id].strategy === 'unblend'
                                ? '多帧精确反推无损还原'
                                : matteSummaries[selectedRegion.id].strategy === 'hybrid'
                                  ? '多帧反推 + 实心核心时空精修'
                                  : matteSummaries[selectedRegion.id].strategy === 'inpaint'
                                    ? '时空纹理智能修复'
                                    : matteSummaries[selectedRegion.id].strategy === 'silhouette'
                                      ? '精准笔画轮廓擦除'
                                      : '区域平滑补全'
                            } · 仅修改框内 ${Math.round(matteSummaries[selectedRegion.id].strokeCoverage * 100)}% 笔画像素，其余 ${Math.max(0, 100 - Math.round(matteSummaries[selectedRegion.id].strokeCoverage * 100))}% 背景保持原片锐度`
                          : `Strategy: ${
                              matteSummaries[selectedRegion.id].strategy === 'inpaint'
                                ? 'Spatio-Temporal Inpaint'
                                : matteSummaries[selectedRegion.id].strategy
                            } · ${Math.round(matteSummaries[selectedRegion.id].strokeCoverage * 100)}% stroke area · ${Math.max(0, 100 - Math.round(matteSummaries[selectedRegion.id].strokeCoverage * 100))}% untouched original background`}
                    </span>
                  </div>
                )}
              </div>
            ) : (
              <div className="relative flex justify-center overflow-hidden rounded-xl bg-slate-950/95 p-1">
                <div className="relative inline-block max-h-[58vh] max-w-full select-none">
                  <video
                    ref={videoRef}
                    src={videoUrl}
                    playsInline
                    preload="auto"
                    onLoadedMetadata={(e) => {
                      const v = e.currentTarget;
                      if (v.videoWidth > 0 && v.videoHeight > 0) {
                        setVideoMeta({
                          w: v.videoWidth,
                          h: v.videoHeight,
                          duration: Number.isFinite(v.duration) && v.duration > 0 ? v.duration : 1,
                        });
                      }
                    }}
                    onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime)}
                    onPlay={() => setPlaying(true)}
                    onPause={() => setPlaying(false)}
                    onEnded={() => setPlaying(false)}
                    className="block max-h-[56vh] max-w-full rounded-lg object-contain"
                  />

                  {/* Pixel-Exact Interactive Overlay Matched to Rendered `object-contain` Video Content Rect */}
                  {videoMeta && (
                    <div
                      ref={stageOverlayRef}
                      onPointerDown={handleStagePointerDown}
                      onPointerMove={handleStagePointerMove}
                      onPointerUp={handleStagePointerUp}
                      style={
                        videoContentRect
                          ? {
                              left: `${videoContentRect.left}px`,
                              top: `${videoContentRect.top}px`,
                              width: `${videoContentRect.width}px`,
                              height: `${videoContentRect.height}px`,
                              touchAction: 'none',
                            }
                          : { inset: 0, touchAction: 'none' }
                      }
                      className={`absolute ${cropRect.enabled ? 'cursor-default' : 'cursor-crosshair'}`}
                    >
                      {/* Existing Watermark Region Boxes */}
                      {regions.map((reg, idx) => {
                        if (!reg.enabled) return null;
                        const activeNow =
                          currentTime >= reg.startSec - 0.06 && currentTime <= reg.endSec + 0.06;
                        const palette = REGION_COLORS[idx % REGION_COLORS.length];
                        const pos = interpolateRegionPosition(
                          reg,
                          currentTime,
                          videoMeta.w,
                          videoMeta.h
                        );
                        const leftPct = (pos.x / videoMeta.w) * 100;
                        const topPct = (pos.y / videoMeta.h) * 100;
                        const widthPct = (reg.w / videoMeta.w) * 100;
                        const heightPct = (reg.h / videoMeta.h) * 100;
                        const isSel = reg.id === selectedId;

                        return (
                          <div
                            key={reg.id}
                            onPointerDown={(e) => handleRegionPointerDown(e, reg)}
                            style={{
                              left: `${leftPct}%`,
                              top: `${topPct}%`,
                              width: `${widthPct}%`,
                              height: `${heightPct}%`,
                              borderColor: palette.border,
                              backgroundColor: activeNow ? palette.fill : 'rgba(148,163,184,0.12)',
                              opacity: activeNow ? 1 : 0.4,
                            }}
                            className={`absolute cursor-move border-2 transition-opacity ${
                              isSel ? 'z-20 ring-2 ring-white/80' : 'z-10'
                            }`}
                          >
                            <div
                              className={`pointer-events-none absolute -top-5 left-0 flex items-center gap-1 whitespace-nowrap rounded px-1.5 py-0.5 text-[10px] font-bold text-white shadow ${palette.badge}`}
                            >
                              <span>#{idx + 1}</span>
                              {reg.keyframes.length >= 2 && (
                                <span>{locale === 'zh' ? '漂移' : 'Drift'}</span>
                              )}
                              {!activeNow && (
                                <span className="opacity-80">
                                  ({locale === 'zh' ? '未生效时段' : 'inactive'})
                                </span>
                              )}
                            </div>

                            {isSel &&
                              (['nw', 'ne', 'sw', 'se'] as const).map((corner) => (
                                <div
                                  key={corner}
                                  onPointerDown={(e) => handleRegionPointerDown(e, reg, corner)}
                                  className={`absolute h-3 w-3 rounded-full border-2 border-white bg-rose-500 shadow ${
                                    corner === 'nw'
                                      ? '-left-1.5 -top-1.5 cursor-nwse-resize'
                                      : corner === 'ne'
                                        ? '-right-1.5 -top-1.5 cursor-nesw-resize'
                                        : corner === 'sw'
                                          ? '-bottom-1.5 -left-1.5 cursor-nesw-resize'
                                          : '-bottom-1.5 -right-1.5 cursor-nwse-resize'
                                  }`}
                                />
                              ))}
                          </div>
                        );
                      })}

                      {/* Draft Box Being Drawn */}
                      {draftBox && draftBox.w > 2 && draftBox.h > 2 && (
                        <div
                          style={{
                            left: `${(draftBox.x / videoMeta.w) * 100}%`,
                            top: `${(draftBox.y / videoMeta.h) * 100}%`,
                            width: `${(draftBox.w / videoMeta.w) * 100}%`,
                            height: `${(draftBox.h / videoMeta.h) * 100}%`,
                          }}
                          className="pointer-events-none absolute z-30 border-2 border-dashed border-rose-400 bg-rose-500/25"
                        />
                      )}

                      {/* Lossless Crop Frame Overlay */}
                      {cropRect.enabled && (
                        <div
                          onPointerDown={(e) => handleCropPointerDown(e, 'move')}
                          style={{
                            left: `${(cropRect.x / videoMeta.w) * 100}%`,
                            top: `${(cropRect.y / videoMeta.h) * 100}%`,
                            width: `${(cropRect.w / videoMeta.w) * 100}%`,
                            height: `${(cropRect.h / videoMeta.h) * 100}%`,
                            boxShadow: '0 0 0 9999px rgba(2, 6, 23, 0.58)',
                          }}
                          className="absolute z-30 cursor-move border-2 border-emerald-400"
                        >
                          <div className="pointer-events-none absolute left-2 top-1.5 rounded bg-emerald-600/90 px-1.5 py-0.5 text-[10px] font-semibold text-white">
                            {locale === 'zh' ? '保留画面' : 'Keep'} {Math.round(cropRect.w)}×
                            {Math.round(cropRect.h)}
                          </div>
                          {(['nw', 'ne', 'sw', 'se'] as const).map((corner) => (
                            <div
                              key={corner}
                              onPointerDown={(e) => handleCropPointerDown(e, corner)}
                              className={`absolute h-3.5 w-3.5 rounded-sm border-2 border-white bg-emerald-500 shadow ${
                                corner === 'nw'
                                  ? '-left-1.5 -top-1.5 cursor-nwse-resize'
                                  : corner === 'ne'
                                    ? '-right-1.5 -top-1.5 cursor-nesw-resize'
                                    : corner === 'sw'
                                      ? '-bottom-1.5 -left-1.5 cursor-nesw-resize'
                                      : '-bottom-1.5 -right-1.5 cursor-nwse-resize'
                              }`}
                            />
                          ))}
                        </div>
                      )}

                      {/* Empty Hint Overlay */}
                      {regions.length === 0 && !cropRect.enabled && !draftBox && (
                        <div className="pointer-events-none absolute inset-x-3 bottom-3 flex justify-center">
                          <span className="rounded-full bg-slate-900/80 px-3 py-1 text-[11px] font-medium text-white backdrop-blur">
                            {locale === 'zh'
                              ? '直接在视频画面上拖拽框选水印区域（可框选多个，支持跳动与漂移）'
                              : 'Drag directly on the video to box watermarks (supports multiple, jumping & drifting)'}
                          </span>
                        </div>
                      )}
                    </div>
                  )}
                </div>
              </div>
            )}

            {/* Transport + Multi-Segment Timeline */}
            {videoMeta && (
              <div className="mt-3 space-y-2.5 rounded-xl border border-slate-200/80 bg-slate-50/70 p-3 dark:border-slate-800 dark:bg-slate-900/50">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      onClick={togglePlay}
                      className="inline-flex h-8 w-8 items-center justify-center rounded-lg bg-slate-900 text-white transition hover:bg-slate-800 dark:bg-slate-100 dark:text-slate-900"
                      title={playing ? 'Pause' : 'Play'}
                    >
                      {playing ? <Pause className="h-3.5 w-3.5" /> : <Play className="h-3.5 w-3.5" />}
                    </button>
                    <button
                      type="button"
                      onClick={() => seekBy(-1)}
                      className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                    >
                      -1s
                    </button>
                    <button
                      type="button"
                      onClick={() => seekBy(-0.04)}
                      className="inline-flex items-center gap-0.5 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                      title={locale === 'zh' ? '上一帧' : 'Previous frame'}
                    >
                      <SkipBack className="h-3 w-3" />
                      {locale === 'zh' ? '上帧' : '-1f'}
                    </button>
                    <button
                      type="button"
                      onClick={() => seekBy(0.04)}
                      className="inline-flex items-center gap-0.5 rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                      title={locale === 'zh' ? '下一帧' : 'Next frame'}
                    >
                      {locale === 'zh' ? '下帧' : '+1f'}
                      <SkipForward className="h-3 w-3" />
                    </button>
                    <button
                      type="button"
                      onClick={() => seekBy(1)}
                      className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-100 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                    >
                      +1s
                    </button>
                  </div>

                  <span className="font-mono text-xs font-semibold text-slate-700 dark:text-slate-200">
                    {fmtTimeShort(currentTime)} / {fmtTimeShort(videoMeta.duration)}
                  </span>
                </div>

                {/* Scrubber */}
                <input
                  type="range"
                  min={0}
                  max={videoMeta.duration}
                  step={0.02}
                  value={Math.min(currentTime, videoMeta.duration)}
                  onChange={(e) => seekTo(Number(e.target.value))}
                  className="h-1.5 w-full cursor-pointer accent-rose-500"
                />

                {/* Visual Region Timeline Tracks + Keyframe Diamonds */}
                {regions.length > 0 && (
                  <div className="space-y-1.5 pt-0.5">
                    {regions.map((reg, idx) => {
                      const palette = REGION_COLORS[idx % REGION_COLORS.length];
                      const leftPct = (clamp(reg.startSec, 0, videoMeta.duration) / videoMeta.duration) * 100;
                      const rightPct =
                        (clamp(reg.endSec, reg.startSec, videoMeta.duration) / videoMeta.duration) * 100;
                      const widthPct = Math.max(2, rightPct - leftPct);
                      const isSel = reg.id === selectedId;
                      const kfs = getSortedKeyframes(reg);

                      return (
                        <div
                          key={reg.id}
                          onClick={() => setSelectedId(reg.id)}
                          className={`relative h-5 cursor-pointer rounded-md border transition ${
                            isSel
                              ? 'border-rose-400 bg-white dark:bg-slate-800'
                              : 'border-slate-200/70 bg-slate-100/70 dark:border-slate-800 dark:bg-slate-900/60'
                          }`}
                        >
                          <div
                            style={{
                              left: `${leftPct}%`,
                              width: `${widthPct}%`,
                              backgroundColor: palette.border,
                              opacity: reg.enabled ? 0.85 : 0.25,
                            }}
                            className="absolute inset-y-0.5 flex items-center overflow-hidden rounded px-1.5 text-[10px] font-semibold text-white"
                          >
                            <span className="truncate">
                              #{idx + 1} {fmtTimeShort(reg.startSec)}–{fmtTimeShort(reg.endSec)}
                            </span>
                          </div>
                          {kfs.map((kf, ki) => (
                            <button
                              key={ki}
                              type="button"
                              onClick={(ev) => {
                                ev.stopPropagation();
                                setSelectedId(reg.id);
                                seekTo(kf.t);
                              }}
                              style={{ left: `${(clamp(kf.t, 0, videoMeta.duration) / videoMeta.duration) * 100}%` }}
                              title={`${locale === 'zh' ? '关键帧' : 'Keyframe'} ${fmtTimeShort(kf.t)}`}
                              className="absolute top-1/2 z-10 h-2.5 w-2.5 -translate-x-1/2 -translate-y-1/2 rotate-45 border border-white bg-amber-400 shadow"
                            />
                          ))}
                        </div>
                      );
                    })}
                  </div>
                )}
              </div>
            )}
          </div>

          {/* Detection Progress / Notices / Errors */}
          {detectingLabel && (
            <div className="zd-panel space-y-2 p-3.5">
              <div className="flex items-center justify-between gap-2 text-xs font-medium text-blue-700 dark:text-blue-300">
                <span className="flex items-center gap-2">
                  <Loader2 className="h-3.5 w-3.5 animate-spin" />
                  {detectingLabel}
                </span>
                <button
                  type="button"
                  onClick={cancelOngoing}
                  className="text-xs font-semibold text-rose-500 hover:underline"
                >
                  {locale === 'zh' ? '取消' : 'Cancel'}
                </button>
              </div>
              <ProgressBar percent={detectProgress} />
            </div>
          )}

          {statusNotice && !error && (
            <div className="rounded-xl border border-blue-500/25 bg-blue-500/10 px-3.5 py-2.5 text-xs text-blue-800 dark:text-blue-200">
              {statusNotice}
            </div>
          )}

          {error && (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/10 px-3.5 py-2.5 text-xs text-rose-700 dark:text-rose-300">
              {error}
            </div>
          )}

          {/* Exported Cleaned Video Result Card */}
          {resultMedia && (
            <div className="zd-panel space-y-3 border-emerald-500/30 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <span className="inline-flex h-6 w-6 items-center justify-center rounded-full bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
                    <Sparkles className="h-3.5 w-3.5" />
                  </span>
                  <div>
                    <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                      {locale === 'zh' ? '去水印视频已生成' : 'Cleaned Video Ready'}
                    </h3>
                    <p className="text-[11px] text-slate-500 dark:text-slate-400">
                      {formatBytes(resultMedia.size)}
                      {resultEncoderLabel ? ` · ${resultEncoderLabel}` : ''}
                    </p>
                  </div>
                </div>

                <button
                  type="button"
                  onClick={() => setResultCompareOriginal((v) => !v)}
                  className="inline-flex items-center gap-1.5 rounded-lg border border-slate-200 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                >
                  <Columns2 className="h-3.5 w-3.5" />
                  {resultCompareOriginal
                    ? locale === 'zh'
                      ? '只看去水印成片'
                      : 'Show Cleaned Only'
                    : locale === 'zh'
                      ? '并排对比原片'
                      : 'Compare Side-by-Side'}
                </button>
              </div>

              <div
                className={`grid gap-3 ${resultCompareOriginal ? 'grid-cols-1 sm:grid-cols-2' : 'grid-cols-1'}`}
              >
                {resultCompareOriginal && (
                  <div className="space-y-1">
                    <div className="text-[11px] font-semibold text-slate-500">
                      {locale === 'zh' ? '原视频' : 'Original'}
                    </div>
                    <video
                      src={videoUrl}
                      controls
                      playsInline
                      className="max-h-72 w-full rounded-lg bg-black"
                    />
                  </div>
                )}
                <div className="space-y-1">
                  {resultCompareOriginal && (
                    <div className="text-[11px] font-semibold text-emerald-600 dark:text-emerald-400">
                      {locale === 'zh' ? '去水印成片' : 'Cleaned Output'}
                    </div>
                  )}
                  <video
                    src={resultMedia.url}
                    controls
                    playsInline
                    className="max-h-72 w-full rounded-lg bg-black"
                  />
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => void resultMedia.save(exportFileName)}
                  className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-semibold text-white shadow-sm transition hover:bg-emerald-700"
                >
                  <Download className="h-3.5 w-3.5" />
                  {locale === 'zh' ? '下载 MP4' : 'Download MP4'}
                </button>

                <MobileSaveToVaultButton
                  sourceToolId="watermark-remover"
                  filename={exportFileName}
                  blob={resultMedia.blob}
                  nativeToken={resultMedia.nativeToken}
                  getFiles={async () => {
                    if (resultMedia.blob) return [{ blob: resultMedia.blob, filename: exportFileName }];
                    const resp = await fetch(resultMedia.url);
                    return [{ blob: await resp.blob(), filename: exportFileName }];
                  }}
                />
              </div>

              {onHandoffToTool && (
                <NextToolHandoff
                  targetToolIds={['video-compressor', 'video-toolkit', 'video-to-gif', 'extract-audio']}
                  getFiles={async () => [await resultMedia.toFile(exportFileName)]}
                  onHandoffToTool={onHandoffToTool}
                />
              )}
            </div>
          )}
        </div>

        {/* Right Studio Inspector */}
        <div className="space-y-3.5 lg:col-span-4">
          {/* 1. Watermark Regions Card */}
          <div className="zd-panel space-y-3 p-4">
            <div className="flex items-center justify-between gap-2">
              <h3 className="text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300">
                {locale === 'zh' ? `水印选区 (${regions.length})` : `Watermark Regions (${regions.length})`}
              </h3>
              {videoMeta && (
                <button
                  type="button"
                  onClick={() => {
                    const bw = Math.max(40, Math.round(videoMeta.w * 0.22));
                    const bh = Math.max(24, Math.round(videoMeta.h * 0.1));
                    const newReg: VideoWatermarkRegion = {
                      id: makeRegionId(),
                      mode: 'auto',
                      x: Math.max(0, videoMeta.w - bw - Math.round(videoMeta.w * 0.03)),
                      y: Math.max(0, videoMeta.h - bh - Math.round(videoMeta.h * 0.04)),
                      w: bw,
                      h: bh,
                      startSec: 0,
                      endSec: Math.round(videoMeta.duration * 100) / 100,
                      keyframes: [],
                      sensitivity: 0.65,
                      blurStrength: 14,
                      enabled: true,
                    };
                    setRegions((prev) => [...prev, newReg]);
                    setSelectedId(newReg.id);
                  }}
                  className="inline-flex items-center gap-1 rounded-lg bg-slate-100 px-2 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-200 dark:bg-slate-800 dark:text-slate-200"
                >
                  <Plus className="h-3 w-3" />
                  {locale === 'zh' ? '添加角标框' : 'Add Box'}
                </button>
              )}
            </div>

            {regions.length === 0 ? (
              <p className="rounded-lg border border-dashed border-slate-200 px-3 py-3 text-center text-xs text-slate-500 dark:border-slate-700 dark:text-slate-400">
                {locale === 'zh'
                  ? '在左侧视频上直接按住拖拽框出水印，支持同时添加多个区域。'
                  : 'Drag on the video frame to box a watermark, or click Add Box.'}
              </p>
            ) : (
              <div className="max-h-40 space-y-1.5 overflow-y-auto pr-0.5">
                {regions.map((reg, idx) => {
                  const palette = REGION_COLORS[idx % REGION_COLORS.length];
                  const isSel = reg.id === selectedId;
                  return (
                    <div
                      key={reg.id}
                      onClick={() => setSelectedId(reg.id)}
                      className={`flex cursor-pointer items-center justify-between gap-2 rounded-lg border px-2.5 py-2 text-xs transition ${
                        isSel
                          ? 'border-rose-400 bg-rose-50/70 dark:border-rose-500/60 dark:bg-rose-500/10'
                          : 'border-slate-200/80 bg-white hover:bg-slate-50 dark:border-slate-800 dark:bg-slate-900/50'
                      }`}
                    >
                      <div className="flex min-w-0 items-center gap-2">
                        <span
                          className={`inline-flex h-5 w-5 shrink-0 items-center justify-center rounded text-[10px] font-bold text-white ${palette.badge}`}
                        >
                          {idx + 1}
                        </span>
                        <div className="min-w-0">
                          <div className="truncate font-semibold text-slate-800 dark:text-slate-100">
                            {reg.label || (locale === 'zh' ? `水印区 #${idx + 1}` : `Region #${idx + 1}`)}
                            {reg.keyframes.length >= 2 && (
                              <span className="ml-1.5 rounded bg-amber-500/15 px-1 py-0.5 text-[10px] font-medium text-amber-700 dark:text-amber-300">
                                {locale === 'zh'
                                  ? `${reg.keyframes.length}关键帧`
                                  : `${reg.keyframes.length} KFs`}
                              </span>
                            )}
                          </div>
                          <div className="text-[10px] text-slate-500 dark:text-slate-400">
                            {fmtTimeShort(reg.startSec)}–{fmtTimeShort(reg.endSec)} · {Math.round(reg.w)}×
                            {Math.round(reg.h)}
                          </div>
                        </div>
                      </div>
                      <div className="flex shrink-0 items-center gap-1">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            updateRegion(reg.id, (r) => ({ ...r, enabled: !r.enabled }));
                          }}
                          className="rounded p-1 text-slate-500 hover:bg-slate-200/70 dark:hover:bg-slate-700"
                          title={reg.enabled ? 'Disable' : 'Enable'}
                        >
                          {reg.enabled ? <Eye className="h-3.5 w-3.5" /> : <EyeOff className="h-3.5 w-3.5" />}
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            setRegions((prev) => prev.filter((r) => r.id !== reg.id));
                            if (selectedId === reg.id) setSelectedId(null);
                            matteCacheRef.current.delete(reg.id);
                            if (previewMode) clearPreviewUrls();
                          }}
                          className="rounded p-1 text-slate-400 hover:bg-rose-100 hover:text-rose-600 dark:hover:bg-rose-500/20"
                          title="Delete"
                        >
                          <Trash2 className="h-3.5 w-3.5" />
                        </button>
                      </div>
                    </div>
                  );
                })}
              </div>
            )}

            {/* Selected Region Fine Controls */}
            {selectedRegion && videoMeta && (
              <div className="space-y-3 border-t border-slate-200/80 pt-3 dark:border-slate-800">
                {/* Smart Dynamic Tracking Actions */}
                <div className="space-y-1.5">
                  <div className="text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                    {locale === 'zh' ? '动态水印智能辅助' : 'Dynamic Watermark Assist'}
                  </div>
                  <div className="grid grid-cols-2 gap-1.5">
                    <button
                      type="button"
                      onClick={handleAutoDetectJumps}
                      disabled={exporting || Boolean(detectingLabel)}
                      className="inline-flex items-center justify-center gap-1 rounded-lg border border-blue-500/30 bg-blue-500/10 px-2 py-1.5 text-[11px] font-semibold text-blue-700 transition hover:bg-blue-500/15 disabled:opacity-50 dark:text-blue-300"
                    >
                      <ScanSearch className="h-3.5 w-3.5 shrink-0" />
                      {locale === 'zh' ? '一键自动寻跳' : 'Auto-Detect Jumps'}
                    </button>
                    <button
                      type="button"
                      onClick={handleAutoTrackDrift}
                      disabled={exporting || Boolean(detectingLabel)}
                      className="inline-flex items-center justify-center gap-1 rounded-lg border border-violet-500/30 bg-violet-500/10 px-2 py-1.5 text-[11px] font-semibold text-violet-700 transition hover:bg-violet-500/15 disabled:opacity-50 dark:text-violet-300"
                    >
                      <Target className="h-3.5 w-3.5 shrink-0" />
                      {locale === 'zh' ? '自动追踪漂移' : 'Auto-Track Drift'}
                    </button>
                  </div>
                </div>

                {/* Time Segment & Keyframes */}
                <div className="space-y-1.5">
                  <div className="flex items-center justify-between text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                    <span>{locale === 'zh' ? '生效时段 & 漂移关键帧' : 'Active Span & Keyframes'}</span>
                    <span className="font-mono text-[10px] text-slate-500">
                      {fmtTimeShort(selectedRegion.startSec)} – {fmtTimeShort(selectedRegion.endSec)}
                    </span>
                  </div>
                  <div className="flex flex-wrap gap-1.5">
                    <button
                      type="button"
                      onClick={() =>
                        updateRegion(selectedRegion.id, (r) => ({
                          ...r,
                          startSec: Math.min(currentTime, Math.max(0, r.endSec - 0.1)),
                        }))
                      }
                      className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                    >
                      {locale === 'zh' ? '当前设为起点' : 'Set Start'}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        updateRegion(selectedRegion.id, (r) => ({
                          ...r,
                          endSec: Math.max(currentTime, Math.min(videoMeta.duration, r.startSec + 0.1)),
                        }))
                      }
                      className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                    >
                      {locale === 'zh' ? '当前设为终点' : 'Set End'}
                    </button>
                    <button
                      type="button"
                      onClick={() =>
                        updateRegion(selectedRegion.id, (r) => ({
                          ...r,
                          startSec: 0,
                          endSec: Math.round(videoMeta.duration * 100) / 100,
                        }))
                      }
                      className="rounded-lg border border-slate-200 bg-white px-2 py-1 text-[11px] font-medium text-slate-700 hover:bg-slate-50 dark:border-slate-700 dark:bg-slate-800 dark:text-slate-200"
                    >
                      {locale === 'zh' ? '全程' : 'Full'}
                    </button>
                    <button
                      type="button"
                      onClick={handleAddKeyframe}
                      className="inline-flex items-center gap-1 rounded-lg border border-amber-500/40 bg-amber-500/10 px-2 py-1 text-[11px] font-semibold text-amber-700 hover:bg-amber-500/20 dark:text-amber-300"
                    >
                      <KeyRound className="h-3 w-3" />
                      {locale === 'zh' ? '+ 关键帧' : '+ Keyframe'}
                    </button>
                    {selectedRegion.keyframes.length > 0 && (
                      <button
                        type="button"
                        onClick={() => updateRegion(selectedRegion.id, (r) => ({ ...r, keyframes: [] }))}
                        className="rounded-lg px-2 py-1 text-[11px] text-rose-500 hover:bg-rose-500/10"
                      >
                        {locale === 'zh' ? '清空轨迹' : 'Clear KFs'}
                      </button>
                    )}
                  </div>
                </div>

                {/* Removal Mode Selector */}
                <div className="space-y-1.5">
                  <label className="block text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                    {locale === 'zh' ? '去水印算法模式' : 'Removal Algorithm'}
                  </label>
                  <div className="grid grid-cols-2 gap-1.5">
                    {modeOptions.map((opt) => {
                      const active = selectedRegion.mode === opt.id;
                      return (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => updateRegion(selectedRegion.id, (r) => ({ ...r, mode: opt.id }))}
                          className={`rounded-lg border px-2 py-1.5 text-left text-[11px] font-semibold transition ${
                            active
                              ? 'border-rose-500 bg-rose-500/10 text-rose-700 dark:text-rose-300'
                              : 'border-slate-200/80 bg-white text-slate-700 hover:bg-slate-50 dark:border-slate-800 dark:bg-slate-900/50 dark:text-slate-200'
                          }`}
                        >
                          {locale === 'zh' ? opt.zh : opt.en}
                        </button>
                      );
                    })}
                  </div>
                  <p className="text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                    {locale === 'zh'
                      ? modeOptions.find((m) => m.id === selectedRegion.mode)?.hintZh
                      : modeOptions.find((m) => m.id === selectedRegion.mode)?.hintEn}
                  </p>
                </div>

                {/* Sensitivity or Blur Strength */}
                {selectedRegion.mode === 'blur' || selectedRegion.mode === 'mosaic' ? (
                  <div className="space-y-1">
                    <div className="flex justify-between text-[11px] font-medium text-slate-600 dark:text-slate-300">
                      <span>{locale === 'zh' ? '遮盖强度' : 'Mask Strength'}</span>
                      <span>{selectedRegion.blurStrength}px</span>
                    </div>
                    <input
                      type="range"
                      min={4}
                      max={32}
                      step={2}
                      value={selectedRegion.blurStrength}
                      onChange={(e) =>
                        updateRegion(selectedRegion.id, (r) => ({
                          ...r,
                          blurStrength: Number(e.target.value),
                        }))
                      }
                      className="h-1.5 w-full cursor-pointer accent-rose-500"
                    />
                  </div>
                ) : (
                  selectedRegion.mode !== 'delogo' && (
                    <div className="space-y-1">
                      <div className="flex justify-between text-[11px] font-medium text-slate-600 dark:text-slate-300">
                        <span>{locale === 'zh' ? '水印检测灵敏度' : 'Detection Sensitivity'}</span>
                        <span>{Math.round(selectedRegion.sensitivity * 100)}%</span>
                      </div>
                      <input
                        type="range"
                        min={30}
                        max={95}
                        step={5}
                        value={Math.round(selectedRegion.sensitivity * 100)}
                        onChange={(e) =>
                          updateRegion(selectedRegion.id, (r) => ({
                            ...r,
                            sensitivity: Number(e.target.value) / 100,
                          }))
                        }
                        className="h-1.5 w-full cursor-pointer accent-rose-500"
                      />
                    </div>
                  )
                )}
              </div>
            )}
          </div>

          {/* 2. Export & Hardware Acceleration Card */}
          <div className="zd-panel space-y-3 p-4">
            <h3 className="text-xs font-bold uppercase tracking-wider text-slate-600 dark:text-slate-300">
              {locale === 'zh' ? '画质与加速导出' : 'Quality & Export'}
            </h3>

            {/* Quality Preset */}
            <div className="grid grid-cols-2 gap-1.5">
              <button
                type="button"
                onClick={() => setQuality('high')}
                className={`rounded-lg border px-2.5 py-2 text-left transition ${
                  quality === 'high'
                    ? 'border-blue-500 bg-blue-500/10 text-blue-700 dark:text-blue-300'
                    : 'border-slate-200 bg-white text-slate-700 dark:border-slate-800 dark:bg-slate-900/50 dark:text-slate-300'
                }`}
              >
                <div className="text-xs font-bold">{locale === 'zh' ? '原画质精致' : 'Ultra Quality'}</div>
                <div className="text-[10px] opacity-80">CRF 17 · {locale === 'zh' ? '推荐' : 'Best'}</div>
              </button>
              <button
                type="button"
                onClick={() => setQuality('balanced')}
                className={`rounded-lg border px-2.5 py-2 text-left transition ${
                  quality === 'balanced'
                    ? 'border-blue-500 bg-blue-500/10 text-blue-700 dark:text-blue-300'
                    : 'border-slate-200 bg-white text-slate-700 dark:border-slate-800 dark:bg-slate-900/50 dark:text-slate-300'
                }`}
              >
                <div className="text-xs font-bold">{locale === 'zh' ? '均衡极速' : 'Balanced Fast'}</div>
                <div className="text-[10px] opacity-80">CRF 20 · {locale === 'zh' ? '体积更小' : 'Smaller'}</div>
              </button>
            </div>

            {/* Desktop GPU Hardware Encoder Selector */}
            {isNative && desktopCaps && desktopCaps.encoders.length > 0 && (
              <div className="space-y-1.5">
                <div className="flex items-center justify-between text-[11px] font-semibold text-slate-600 dark:text-slate-300">
                  <span className="flex items-center gap-1">
                    <Zap className="h-3.5 w-3.5 text-amber-500" />
                    {locale === 'zh' ? '编码加速引擎' : 'Hardware Acceleration'}
                  </span>
                </div>
                <div className="space-y-1">
                  {desktopCaps.encoders.map((enc) => (
                    <button
                      key={enc.id}
                      type="button"
                      onClick={() => setEncoderChoice(enc.id)}
                      className={`flex w-full items-center justify-between rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                        encoderChoice === enc.id
                          ? 'border-emerald-500 bg-emerald-500/10 text-emerald-700 dark:text-emerald-300'
                          : 'border-slate-200 bg-white text-slate-700 dark:border-slate-800 dark:bg-slate-900/50 dark:text-slate-300'
                      }`}
                    >
                      <span className="flex items-center gap-1.5">
                        <Zap className="h-3.5 w-3.5 text-amber-500" />
                        {locale === 'zh' ? enc.labelZh : enc.label}
                      </span>
                      {desktopCaps.recommended === enc.id && (
                        <span className="rounded bg-emerald-500/20 px-1.5 py-0.5 text-[10px] font-semibold">
                          {locale === 'zh' ? '推荐' : 'Best'}
                        </span>
                      )}
                    </button>
                  ))}
                  <button
                    type="button"
                    onClick={() => setEncoderChoice('cpu')}
                    className={`flex w-full items-center justify-between rounded-lg border px-2.5 py-1.5 text-xs font-medium transition ${
                      encoderChoice === 'cpu'
                        ? 'border-blue-500 bg-blue-500/10 text-blue-700 dark:text-blue-300'
                        : 'border-slate-200 bg-white text-slate-700 dark:border-slate-800 dark:bg-slate-900/50 dark:text-slate-300'
                    }`}
                  >
                    <span className="flex items-center gap-1.5">
                      <Cpu className="h-3.5 w-3.5 text-blue-500" />
                      {locale === 'zh'
                        ? `CPU 多核高清 (${desktopCaps.cpuThreads} 线程)`
                        : `CPU Multi-Core HQ (${desktopCaps.cpuThreads}T)`}
                    </span>
                  </button>
                </div>
              </div>
            )}

            {/* Mute Audio Toggle */}
            <label className="flex cursor-pointer items-center justify-between rounded-lg border border-slate-200/80 px-2.5 py-2 text-xs text-slate-700 dark:border-slate-800 dark:text-slate-200">
              <span className="flex items-center gap-1.5 font-medium">
                <VolumeX className="h-3.5 w-3.5 text-slate-400" />
                {locale === 'zh' ? '导出时移除音频（默认无损保留原声）' : 'Mute audio (default: lossless copy)'}
              </span>
              <input
                type="checkbox"
                checked={stripAudio}
                onChange={(e) => setStripAudio(e.target.checked)}
                className="h-4 w-4 rounded accent-rose-500"
              />
            </label>

            {/* Primary Export Action / Progress */}
            {exporting ? (
              <div className="space-y-2.5 rounded-xl border border-rose-500/30 bg-rose-500/5 p-3">
                <div className="flex items-center justify-between text-xs font-semibold text-rose-700 dark:text-rose-300">
                  <span className="flex items-center gap-1.5">
                    <Loader2 className="h-3.5 w-3.5 animate-spin" />
                    {stageStageText}
                  </span>
                  <span>{exportProgress}%</span>
                </div>
                <ProgressBar percent={exportProgress} accent="emerald" />
                <div className="flex items-center justify-between text-[11px] text-slate-500 dark:text-slate-400">
                  <span>
                    {exportStats?.speed
                      ? `${exportStats.speed.toFixed(1)}x${exportStats.etaSec ? ` · ETA ${exportStats.etaSec}s` : ''}`
                      : locale === 'zh'
                        ? '100% 本地运算中...'
                        : 'Processing 100% locally...'}
                  </span>
                  <button
                    type="button"
                    onClick={cancelOngoing}
                    className="inline-flex items-center gap-1 font-semibold text-rose-600 hover:underline dark:text-rose-400"
                  >
                    <XCircle className="h-3.5 w-3.5" />
                    {locale === 'zh' ? '取消' : 'Cancel'}
                  </button>
                </div>
              </div>
            ) : (
              <button
                type="button"
                onClick={handleExport}
                disabled={
                  !videoMeta ||
                  Boolean(detectingLabel) ||
                  (regions.filter((r) => r.enabled).length === 0 && !cropRect.enabled)
                }
                className="flex w-full items-center justify-center gap-2 rounded-xl bg-gradient-to-r from-rose-500 to-pink-600 px-4 py-3 text-sm font-bold text-white shadow-md shadow-rose-500/20 transition hover:from-rose-600 hover:to-pink-700 disabled:cursor-not-allowed disabled:opacity-50"
              >
                <Wand2 className="h-4 w-4" />
                {locale === 'zh' ? '开始无痕去水印并导出' : 'Remove Watermarks & Export MP4'}
              </button>
            )}
          </div>
        </div>
      </div>
    </div>
  );
}
