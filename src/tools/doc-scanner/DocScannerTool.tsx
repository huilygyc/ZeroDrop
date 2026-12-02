import React, { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { PDFDocument } from 'pdf-lib';
import JSZip from 'jszip';
import {
  Archive,
  ArrowLeft,
  Camera,
  Check,
  ChevronLeft,
  ChevronRight,
  Contrast,
  Copy,
  Crop,
  Download,
  Edit3,
  FileDown,
  Flashlight,
  FolderOpen,
  HardDrive,
  Layers,
  Loader2,
  Maximize2,
  Plus,
  RotateCw,
  ScanLine,
  ScanText,
  Sparkles,
  Trash2,
  Upload,
  X,
  Zap,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import {
  applyScanFilter,
  computeThumbMotion,
  detectDocumentCorners,
  detectDocumentCornersDetailed,
  FULL_FRAME_CORNERS,
  rotateCanvas90,
  rotateCorners90CW,
  warpPerspectiveDocument,
  type QuadCorners,
  type ScanFilterId,
} from '../../lib/documentScanner';
import {
  deleteVaultDocument,
  listVaultDocuments,
  saveVaultDocument,
  type VaultDocument,
  type VaultPageRecord,
} from '../../lib/docVault';
import { registerBackHandler } from '../../lib/backHandler';
import { runPaddleOcrOnCanvas } from '../../lib/ocr';
import { downloadBlob } from '../../lib/format';
import { ProgressBar } from '../../components/ProgressBar';
import { NextToolHandoff } from '../../components/NextToolHandoff';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';

interface ScannedPage {
  id: string;
  name: string;
  rawCanvas: HTMLCanvasElement;
  corners: QuadCorners;
  flatCanvas: HTMLCanvasElement;
  filter: ScanFilterId;
  strength: number;
  enhancedCanvas: HTMLCanvasElement;
  previewUrl: string;
}

type CameraStatus = 'searching' | 'tracking' | 'locking' | 'wait-turn';

const FILTER_LIST: Array<{ id: ScanFilterId; en: string; zh: string; badge?: string }> = [
  { id: 'magic', en: 'Magic Color', zh: '增亮锐化' },
  { id: 'bw', en: 'Crisp B&W', zh: '超清黑白', badge: '白底黑字' },
  { id: 'photocopy', en: 'Super Contrast', zh: '强对比试卷' },
  { id: 'gray', en: 'Grayscale', zh: '灰度扫描' },
  { id: 'lighten', en: 'Lighten', zh: '柔和提亮' },
  { id: 'original', en: 'Original', zh: '原图矫正' },
];

async function blobOrFileToCanvas(source: Blob, maxDim = 2200): Promise<HTMLCanvasElement> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bitmap = await createImageBitmap(source);
      try {
        const scale = Math.min(1, maxDim / Math.max(1, bitmap.width, bitmap.height));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(bitmap.width * scale));
        canvas.height = Math.max(1, Math.round(bitmap.height * scale));
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (ctx) {
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(bitmap, 0, 0, canvas.width, canvas.height);
        }
        return canvas;
      } finally {
        bitmap.close();
      }
    } catch {
      // fallback below
    }
  }

  return new Promise((resolve, reject) => {
    const url = URL.createObjectURL(source);
    const img = new Image();
    img.onload = () => {
      try {
        const w = img.naturalWidth || img.width;
        const h = img.naturalHeight || img.height;
        const scale = Math.min(1, maxDim / Math.max(1, w, h));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(w * scale));
        canvas.height = Math.max(1, Math.round(h * scale));
        const ctx = canvas.getContext('2d', { willReadFrequently: true });
        if (ctx) {
          ctx.imageSmoothingEnabled = true;
          ctx.imageSmoothingQuality = 'high';
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
        }
        resolve(canvas);
      } finally {
        URL.revokeObjectURL(url);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(url);
      reject(new Error('Failed to decode image'));
    };
    img.src = url;
  });
}

function canvasToJpegBlob(canvas: HTMLCanvasElement, quality = 0.88): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (b) => (b ? resolve(b) : reject(new Error('Canvas encode failed'))),
      'image/jpeg',
      quality
    );
  });
}

function canvasToJpegUrl(canvas: HTMLCanvasElement, quality = 0.88): string {
  return canvas.toDataURL('image/jpeg', quality);
}

function formatDocDate(ts: number): string {
  const d = new Date(ts);
  const pad = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())} ${pad(d.getHours())}:${pad(d.getMinutes())}`;
}

function defaultDocTitle(locale: 'en' | 'zh'): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  return locale === 'zh' ? `扫描文档 ${stamp}` : `Scan ${stamp}`;
}

function playShutterFeedback(): void {
  try {
    navigator.vibrate?.(45);
  } catch {
    // ignore
  }
  try {
    const AudioCtx =
      window.AudioContext ||
      (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) return;
    const ctx = new AudioCtx();
    const osc = ctx.createOscillator();
    const gain = ctx.createGain();
    osc.type = 'triangle';
    osc.frequency.setValueAtTime(1200, ctx.currentTime);
    osc.frequency.exponentialRampToValueAtTime(320, ctx.currentTime + 0.06);
    gain.gain.setValueAtTime(0.14, ctx.currentTime);
    gain.gain.exponentialRampToValueAtTime(0.001, ctx.currentTime + 0.07);
    osc.connect(gain);
    gain.connect(ctx.destination);
    osc.start();
    osc.stop(ctx.currentTime + 0.075);
    setTimeout(() => {
      void ctx.close().catch(() => {});
    }, 200);
  } catch {
    // ignore audio errors
  }
}

function maxCornerShift(a: QuadCorners, b: QuadCorners): number {
  let m = 0;
  for (let i = 0; i < 4; i++) {
    const d = Math.hypot(a[i].x - b[i].x, a[i].y - b[i].y);
    if (d > m) m = d;
  }
  return m;
}

function lerpCorners(prev: QuadCorners, next: QuadCorners, alpha: number): QuadCorners {
  return [
    { x: prev[0].x + (next[0].x - prev[0].x) * alpha, y: prev[0].y + (next[0].y - prev[0].y) * alpha },
    { x: prev[1].x + (next[1].x - prev[1].x) * alpha, y: prev[1].y + (next[1].y - prev[1].y) * alpha },
    { x: prev[2].x + (next[2].x - prev[2].x) * alpha, y: prev[2].y + (next[2].y - prev[2].y) * alpha },
    { x: prev[3].x + (next[3].x - prev[3].x) * alpha, y: prev[3].y + (next[3].y - prev[3].y) * alpha },
  ];
}

function extractTinyGrayThumb(canvas: HTMLCanvasElement): Uint8Array {
  const tw = 32;
  const th = 32;
  const tmp = document.createElement('canvas');
  tmp.width = tw;
  tmp.height = th;
  const ctx = tmp.getContext('2d', { willReadFrequently: true });
  const out = new Uint8Array(tw * th);
  if (!ctx) return out;
  ctx.drawImage(canvas, 0, 0, tw, th);
  const d = ctx.getImageData(0, 0, tw, th).data;
  tmp.width = 0;
  tmp.height = 0;
  for (let i = 0, p = 0; p < out.length; i += 4, p++) {
    out[p] = Math.round(d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114);
  }
  return out;
}

export default function DocScannerTool({
  initialFiles,
  onConsumeInitialFiles,
  onHandoffToTool,
}: ToolComponentProps) {
  const { locale, t } = useLanguage();

  // Persistent local Document Vault state
  const [vaultDocs, setVaultDocs] = useState<VaultDocument[]>([]);
  const [vaultThumbMap, setVaultThumbMap] = useState<Record<string, string>>({});
  const [loadingVault, setLoadingVault] = useState(true);

  // Active document session
  const [activeDocId, setActiveDocId] = useState<string | null>(null);
  const [activeDocTitle, setActiveDocTitle] = useState('');
  const [editingTitle, setEditingTitle] = useState(false);
  const [activeCreatedAt, setActiveCreatedAt] = useState<number>(Date.now());
  const [savedNotes, setSavedNotes] = useState<Record<string, string>>({});
  const [vaultSaveStatus, setVaultSaveStatus] = useState<'idle' | 'saving' | 'saved'>('idle');
  const [openingDoc, setOpeningDoc] = useState(false);

  // Active pages in current document
  const [pages, setPages] = useState<ScannedPage[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const [mode, setMode] = useState<'view' | 'crop'>('view');
  const [preferredPreset, setPreferredPreset] = useState<ScanFilterId>('magic');

  // 4-corner manual crop state
  const [draftCorners, setDraftCorners] = useState<QuadCorners>(FULL_FRAME_CORNERS);
  const [draggingCorner, setDraggingCorner] = useState<number | null>(null);

  // CamScanner-style Live Auto-Capture Camera state
  const [cameraOpen, setCameraOpen] = useState(false);
  const [cameraError, setCameraError] = useState<string | null>(null);
  const [autoCapture, setAutoCapture] = useState(true);
  const [batchMode, setBatchMode] = useState(true);
  const [cameraStatus, setCameraStatus] = useState<CameraStatus>('searching');
  const [lockProgress, setLockProgress] = useState(0); // 0..100
  const [shutterFlash, setShutterFlash] = useState(false);
  const [sessionShots, setSessionShots] = useState(0);
  const [lastShotThumb, setLastShotThumb] = useState<string | null>(null);
  const [torchSupported, setTorchSupported] = useState(false);
  const [torchOn, setTorchOn] = useState(false);

  // Export & OCR states
  const [exportingPdf, setExportingPdf] = useState(false);
  const [exportingZip, setExportingZip] = useState(false);
  const [ocrRunning, setOcrRunning] = useState(false);
  const [ocrProgress, setOcrProgress] = useState(0);
  const [ocrText, setOcrText] = useState<string | null>(null);
  const [copiedOcr, setCopiedOcr] = useState(false);

  const cameraInputRef = useRef<HTMLInputElement>(null);
  const albumInputRef = useRef<HTMLInputElement>(null);
  const bwQuickInputRef = useRef<HTMLInputElement>(null);
  const cropCanvasRef = useRef<HTMLCanvasElement>(null);
  const videoRef = useRef<HTMLVideoElement>(null);
  const overlayCanvasRef = useRef<HTMLCanvasElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const thumbUrlsRef = useRef<string[]>([]);
  const saveTimerRef = useRef<number | null>(null);

  // Mutable tracking refs for 10fps live auto-capture loop
  const autoCaptureRef = useRef(autoCapture);
  autoCaptureRef.current = autoCapture;
  const batchModeRef = useRef(batchMode);
  batchModeRef.current = batchMode;
  const preferredPresetRef = useRef(preferredPreset);
  preferredPresetRef.current = preferredPreset;
  const pagesLenRef = useRef(pages.length);
  pagesLenRef.current = pages.length;

  const smoothedCornersRef = useRef<QuadCorners | null>(null);
  const lastRawCornersRef = useRef<QuadCorners | null>(null);
  const prevThumbRef = useRef<Uint8Array | null>(null);
  const capturedThumbRef = useRef<Uint8Array | null>(null);
  const stableStartMsRef = useRef<number | null>(null);
  const waitTurnRef = useRef(false);
  const probeCanvasRef = useRef<HTMLCanvasElement | null>(null);

  const refreshVaultList = useCallback(async () => {
    const docs = await listVaultDocuments();
    for (const u of thumbUrlsRef.current) URL.revokeObjectURL(u);
    thumbUrlsRef.current = [];
    const nextThumbs: Record<string, string> = {};
    for (const doc of docs) {
      if (doc.pages[0]?.enhancedBlob) {
        const u = URL.createObjectURL(doc.pages[0].enhancedBlob);
        nextThumbs[doc.id] = u;
        thumbUrlsRef.current.push(u);
      }
    }
    setVaultThumbMap(nextThumbs);
    setVaultDocs(docs);
    setLoadingVault(false);
  }, []);

  useEffect(() => {
    void refreshVaultList();
  }, [refreshVaultList]);

  const stopLiveCamera = useCallback(() => {
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }
    if (probeCanvasRef.current) {
      probeCanvasRef.current.width = 0;
      probeCanvasRef.current.height = 0;
      probeCanvasRef.current = null;
    }
    smoothedCornersRef.current = null;
    lastRawCornersRef.current = null;
    prevThumbRef.current = null;
    capturedThumbRef.current = null;
    stableStartMsRef.current = null;
    waitTurnRef.current = false;
    setTorchOn(false);
    setTorchSupported(false);
    setCameraStatus('searching');
    setLockProgress(0);
    setCameraOpen(false);
  }, []);

  useUnmountCleanup(() => {
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    if (streamRef.current) {
      for (const track of streamRef.current.getTracks()) track.stop();
      streamRef.current = null;
    }
    if (probeCanvasRef.current) {
      probeCanvasRef.current.width = 0;
      probeCanvasRef.current.height = 0;
    }
    for (const u of thumbUrlsRef.current) URL.revokeObjectURL(u);
    thumbUrlsRef.current = [];
  });

  // Auto-persist active document to local IndexedDB Vault
  const persistCurrentDocument = useCallback(
    async (
      docId: string,
      title: string,
      createdAt: number,
      currentPages: ScannedPage[],
      notes: Record<string, string>
    ) => {
      if (currentPages.length === 0) return;
      setVaultSaveStatus('saving');
      try {
        const records: VaultPageRecord[] = await Promise.all(
          currentPages.map(async (p) => ({
            id: p.id,
            name: p.name,
            rawBlob: await canvasToJpegBlob(p.rawCanvas, 0.9),
            enhancedBlob: await canvasToJpegBlob(p.enhancedCanvas, 0.9),
            corners: p.corners,
            filter: p.filter,
            strength: p.strength,
          }))
        );
        const ok = await saveVaultDocument({
          id: docId,
          title: title.trim() || defaultDocTitle(locale),
          createdAt,
          updatedAt: Date.now(),
          pages: records,
          ocrNotes: notes,
        });
        if (ok) {
          setVaultSaveStatus('saved');
          void refreshVaultList();
        }
      } catch {
        setVaultSaveStatus('idle');
      }
    },
    [locale, refreshVaultList]
  );

  useEffect(() => {
    if (!activeDocId || pages.length === 0) return;
    if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    saveTimerRef.current = window.setTimeout(() => {
      void persistCurrentDocument(activeDocId, activeDocTitle, activeCreatedAt, pages, savedNotes);
    }, 450);
    return () => {
      if (saveTimerRef.current) window.clearTimeout(saveTimerRef.current);
    };
  }, [activeDocId, activeDocTitle, activeCreatedAt, pages, savedNotes, persistCurrentDocument]);

  const ensureActiveDocument = useCallback(() => {
    if (activeDocId) return activeDocId;
    const newId = `doc-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setActiveDocId(newId);
    setActiveDocTitle(defaultDocTitle(locale));
    setActiveCreatedAt(Date.now());
    setSavedNotes({});
    return newId;
  }, [activeDocId, locale]);

  const ingestCanvas = useCallback(
    (
      rawCanvas: HTMLCanvasElement,
      name: string,
      openCrop: boolean,
      filterOverride?: ScanFilterId,
      explicitCorners?: QuadCorners
    ): ScannedPage => {
      ensureActiveDocument();
      const detected = explicitCorners ?? detectDocumentCorners(rawCanvas);
      const flatCanvas = warpPerspectiveDocument(rawCanvas, detected);
      const chosenFilter: ScanFilterId = filterOverride || preferredPresetRef.current;
      const defaultStrength = chosenFilter === 'bw' || chosenFilter === 'photocopy' ? 65 : 60;
      const enhancedCanvas = applyScanFilter(flatCanvas, chosenFilter, defaultStrength);
      const previewUrl = canvasToJpegUrl(enhancedCanvas);

      const newPage: ScannedPage = {
        id: `scan-${Date.now()}-${Math.random().toString(36).slice(2, 7)}`,
        name,
        rawCanvas,
        corners: detected,
        flatCanvas,
        filter: chosenFilter,
        strength: defaultStrength,
        enhancedCanvas,
        previewUrl,
      };

      setPages((prev) => [...prev, newPage]);
      setSelectedId(newPage.id);
      setOcrText(null);
      if (openCrop) {
        setDraftCorners(detected);
        setMode('crop');
      } else {
        setMode('view');
      }
      return newPage;
    },
    [ensureActiveDocument]
  );

  const addFiles = useCallback(
    async (incoming: File[], filterOverride?: ScanFilterId, skipCrop = false) => {
      const valid = incoming.filter(
        (f) => f.type.startsWith('image/') || /\.(png|jpe?g|webp|bmp)$/i.test(f.name)
      );
      if (valid.length === 0) return;

      for (let i = 0; i < valid.length; i++) {
        const f = valid[i];
        const rawCanvas = await blobOrFileToCanvas(f);
        ingestCanvas(
          rawCanvas,
          f.name,
          !skipCrop && valid.length === 1,
          filterOverride,
          skipCrop ? FULL_FRAME_CORNERS : undefined
        );
      }
    },
    [ingestCanvas]
  );

  useInitialFiles(initialFiles, onConsumeInitialFiles, (files) => {
    void addFiles(files);
  });

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      for (const item of Array.from(e.clipboardData?.items || [])) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) {
            void addFiles([f]);
            break;
          }
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [addFiles]);

  const closeActiveDocument = useCallback(() => {
    setActiveDocId(null);
    setPages([]);
    setSelectedId(null);
    setMode('view');
    setOcrText(null);
    setEditingTitle(false);
    setVaultSaveStatus('idle');
    void refreshVaultList();
  }, [refreshVaultList]);

  // Register single deterministic hierarchical Android Back-button interceptor:
  // Live Camera -> Crop Mode -> Document Editor -> Vault Library -> (falls through to App Home!)
  useEffect(() => {
    if (!cameraOpen && pages.length === 0) return;
    return registerBackHandler(() => {
      if (cameraOpen) {
        stopLiveCamera();
        return true;
      }
      if (mode === 'crop') {
        setMode('view');
        return true;
      }
      closeActiveDocument();
      return true;
    });
  }, [cameraOpen, pages.length, mode, stopLiveCamera, closeActiveDocument]);

  const openVaultDocument = async (doc: VaultDocument) => {
    setOpeningDoc(true);
    try {
      const restored: ScannedPage[] = [];
      for (const rec of doc.pages) {
        const rawCanvas = await blobOrFileToCanvas(rec.rawBlob);
        const flatCanvas = warpPerspectiveDocument(rawCanvas, rec.corners);
        const enhancedCanvas = await blobOrFileToCanvas(rec.enhancedBlob);
        restored.push({
          id: rec.id,
          name: rec.name,
          rawCanvas,
          corners: rec.corners,
          flatCanvas,
          filter: rec.filter,
          strength: rec.strength,
          enhancedCanvas,
          previewUrl: canvasToJpegUrl(enhancedCanvas),
        });
      }
      setActiveDocId(doc.id);
      setActiveDocTitle(doc.title);
      setActiveCreatedAt(doc.createdAt);
      setSavedNotes(doc.ocrNotes || {});
      setPages(restored);
      setSelectedId(restored[0]?.id ?? null);
      setMode('view');
      setOcrText(restored[0] && doc.ocrNotes?.[restored[0].id] ? doc.ocrNotes[restored[0].id] : null);
      setVaultSaveStatus('saved');
    } finally {
      setOpeningDoc(false);
    }
  };

  const handleDeleteVaultDoc = async (id: string) => {
    await deleteVaultDocument(id);
    if (activeDocId === id) {
      closeActiveDocument();
    } else {
      void refreshVaultList();
    }
  };

  const selectedPage = useMemo(
    () => pages.find((p) => p.id === selectedId) ?? pages[0] ?? null,
    [pages, selectedId]
  );

  useEffect(() => {
    if (!selectedPage) return;
    setOcrText(savedNotes[selectedPage.id] ?? null);
  }, [selectedPage, savedNotes]);

  // Capture a full-resolution photo directly from the live camera stream into the document!
  const captureFrameFromLiveCamera = useCallback(
    (lockedCorners?: QuadCorners, isAuto = false) => {
      const vid = videoRef.current;
      if (!vid || vid.videoWidth === 0 || vid.videoHeight === 0) return;

      const c = document.createElement('canvas');
      c.width = vid.videoWidth;
      c.height = vid.videoHeight;
      const ctx = c.getContext('2d', { willReadFrequently: true });
      if (!ctx) return;
      ctx.drawImage(vid, 0, 0, c.width, c.height);

      // Trigger shutter flash + haptic + audio click
      playShutterFeedback();
      setShutterFlash(true);
      setTimeout(() => setShutterFlash(false), 180);

      // Save thumbnail for page-turn motion detection so batch mode never double-shoots the same page
      capturedThumbRef.current = extractTinyGrayThumb(c);
      stableStartMsRef.current = null;
      setLockProgress(0);

      // If auto-captured with locked corners OR batch mode, flatten directly into document without interrupting flow!
      const useBatch = batchModeRef.current;
      const page = ingestCanvas(
        c,
        `scan-${pagesLenRef.current + 1}.jpg`,
        !useBatch && !isAuto,
        preferredPresetRef.current,
        lockedCorners
      );
      setLastShotThumb(page.previewUrl);
      setSessionShots((n) => n + 1);

      if (!useBatch) {
        stopLiveCamera();
      } else {
        waitTurnRef.current = true;
        setCameraStatus('wait-turn');
      }
    },
    [ingestCanvas, stopLiveCamera]
  );

  // Open Full-Screen CamScanner Live Camera
  const openLiveCamera = async () => {
    setCameraError(null);
    setSessionShots(0);
    setLastShotThumb(null);
    setCameraStatus('searching');
    setLockProgress(0);
    waitTurnRef.current = false;
    smoothedCornersRef.current = null;
    lastRawCornersRef.current = null;
    prevThumbRef.current = null;
    capturedThumbRef.current = null;
    stableStartMsRef.current = null;
    setCameraOpen(true);

    try {
      const stream = await navigator.mediaDevices.getUserMedia({
        video: {
          facingMode: { ideal: 'environment' },
          width: { ideal: 1920 },
          height: { ideal: 1080 },
        },
        audio: false,
      });
      streamRef.current = stream;

      const track = stream.getVideoTracks()[0];
      if (track && typeof track.getCapabilities === 'function') {
        const caps = track.getCapabilities() as MediaTrackCapabilities & { torch?: boolean };
        setTorchSupported(Boolean(caps?.torch));
      }

      if (videoRef.current) {
        videoRef.current.srcObject = stream;
        await videoRef.current.play().catch(() => {});
      } else {
        // If getUserMedia resolved before <video> committed, bind on next animation frame
        requestAnimationFrame(() => {
          if (videoRef.current && streamRef.current === stream) {
            videoRef.current.srcObject = stream;
            void videoRef.current.play().catch(() => {});
          }
        });
      }
    } catch (err) {
      setCameraError(
        err instanceof Error
          ? err.message
          : locale === 'zh'
            ? '无法访问实时摄像头，可改用「系统相机」按钮拍照'
            : 'Live camera unavailable — use System Camera button instead.'
      );
    }
  };

  const toggleTorch = async () => {
    const track = streamRef.current?.getVideoTracks()[0];
    if (!track) return;
    const next = !torchOn;
    try {
      await track.applyConstraints({
        advanced: [{ torch: next } as MediaTrackConstraintSet],
      });
      setTorchOn(next);
    } catch {
      // ignore unsupported torch
    }
  };

  // Real-time ~8 FPS Document Edge Tracking + Steady Auto-Capture + Page-Turn Detection Loop!
  useEffect(() => {
    if (!cameraOpen || cameraError) return;
    let alive = true;
    let timerId: number | null = null;

    const tick = () => {
      if (!alive) return;
      const vid = videoRef.current;
      const overlay = overlayCanvasRef.current;
      if (!vid || !overlay || vid.readyState < 2 || vid.videoWidth === 0) {
        timerId = window.setTimeout(tick, 140);
        return;
      }

      // 1. Grab compact 200px probe frame for fast CV (~12ms)
      let probe = probeCanvasRef.current;
      if (!probe) {
        probe = document.createElement('canvas');
        probeCanvasRef.current = probe;
      }
      const scale = Math.min(1, 200 / Math.max(vid.videoWidth, vid.videoHeight));
      const pw = Math.max(48, Math.round(vid.videoWidth * scale));
      const ph = Math.max(48, Math.round(vid.videoHeight * scale));
      if (probe.width !== pw || probe.height !== ph) {
        probe.width = pw;
        probe.height = ph;
      }
      const pCtx = probe.getContext('2d', { willReadFrequently: true });
      if (!pCtx) {
        timerId = window.setTimeout(tick, 140);
        return;
      }
      pCtx.drawImage(vid, 0, 0, pw, ph);

      const currThumb = extractTinyGrayThumb(probe);
      const frameMotion = computeThumbMotion(prevThumbRef.current, currThumb);
      prevThumbRef.current = currThumb;

      const det = detectDocumentCornersDetailed(probe, 200);
      const now = performance.now();

      // 2. Auto-Capture & Page-Turn State Machine
      let progressPct = 0;

      if (waitTurnRef.current) {
        // Wait until user flips page / moves paper away before arming next auto-shot
        const diffFromCaptured = computeThumbMotion(capturedThumbRef.current, currThumb);
        if (diffFromCaptured > 16 || !det.found) {
          waitTurnRef.current = false;
          stableStartMsRef.current = null;
          setCameraStatus(det.found ? 'tracking' : 'searching');
        } else {
          setCameraStatus('wait-turn');
        }
      } else if (det.found) {
        const smoothed = smoothedCornersRef.current
          ? lerpCorners(smoothedCornersRef.current, det.corners, 0.36)
          : det.corners;
        smoothedCornersRef.current = smoothed;

        const cornerDelta = lastRawCornersRef.current
          ? maxCornerShift(lastRawCornersRef.current, det.corners)
          : 1;
        lastRawCornersRef.current = det.corners;

        if (autoCaptureRef.current && cornerDelta < 0.032 && frameMotion < 14) {
          if (stableStartMsRef.current === null) {
            stableStartMsRef.current = now;
          }
          const elapsed = now - stableStartMsRef.current;
          const holdMs = 800;
          progressPct = Math.min(100, Math.round((elapsed / holdMs) * 100));
          setLockProgress(progressPct);
          setCameraStatus('locking');

          if (elapsed >= holdMs) {
            captureFrameFromLiveCamera(smoothed, true);
            timerId = window.setTimeout(tick, 320);
            return;
          }
        } else {
          stableStartMsRef.current = null;
          setLockProgress(0);
          setCameraStatus('tracking');
        }
      } else {
        smoothedCornersRef.current = null;
        lastRawCornersRef.current = null;
        stableStartMsRef.current = null;
        setLockProgress(0);
        setCameraStatus('searching');
      }

      // 3. Paint crisp real-time quad overlay aligned accurately with video `object-cover`
      const rect = overlay.getBoundingClientRect();
      const cw = Math.max(1, Math.round(rect.width));
      const ch = Math.max(1, Math.round(rect.height));
      if (overlay.width !== cw || overlay.height !== ch) {
        overlay.width = cw;
        overlay.height = ch;
      }
      const oCtx = overlay.getContext('2d');
      if (oCtx) {
        oCtx.clearRect(0, 0, cw, ch);

        const drawQuad = smoothedCornersRef.current;
        if (drawQuad && det.found) {
          // Exact object-contain projection from normalized video coords (0..1) -> overlay canvas pixels
          const containScale = Math.min(cw / vid.videoWidth, ch / vid.videoHeight);
          const dispW = vid.videoWidth * containScale;
          const dispH = vid.videoHeight * containScale;
          const offX = (cw - dispW) * 0.5;
          const offY = (ch - dispH) * 0.5;

          const pts = drawQuad.map((pt) => ({
            x: offX + pt.x * dispW,
            y: offY + pt.y * dispH,
          }));

          const isLocking = progressPct > 0;
          const isWait = waitTurnRef.current;
          const strokeCol = isWait ? '#F59E0B' : isLocking ? '#10B981' : '#3B82F6';
          const fillCol = isWait
            ? 'rgba(245, 158, 11, 0.12)'
            : isLocking
              ? 'rgba(16, 185, 129, 0.18)'
              : 'rgba(59, 130, 246, 0.16)';

          oCtx.save();
          oCtx.beginPath();
          oCtx.moveTo(pts[0].x, pts[0].y);
          oCtx.lineTo(pts[1].x, pts[1].y);
          oCtx.lineTo(pts[2].x, pts[2].y);
          oCtx.lineTo(pts[3].x, pts[3].y);
          oCtx.closePath();
          oCtx.fillStyle = fillCol;
          oCtx.fill();
          oCtx.lineWidth = 3;
          oCtx.strokeStyle = strokeCol;
          oCtx.stroke();

          // Glowing corner dots
          for (const pt of pts) {
            oCtx.beginPath();
            oCtx.arc(pt.x, pt.y, 7, 0, Math.PI * 2);
            oCtx.fillStyle = strokeCol;
            oCtx.fill();
            oCtx.lineWidth = 2.5;
            oCtx.strokeStyle = '#FFFFFF';
            oCtx.stroke();
          }

          // Center auto-capture circular countdown ring while locking
          if (isLocking && progressPct > 5) {
            const cx = (pts[0].x + pts[1].x + pts[2].x + pts[3].x) * 0.25;
            const cy = (pts[0].y + pts[1].y + pts[2].y + pts[3].y) * 0.25;
            oCtx.beginPath();
            oCtx.arc(cx, cy, 26, 0, Math.PI * 2);
            oCtx.fillStyle = 'rgba(0, 0, 0, 0.55)';
            oCtx.fill();
            oCtx.beginPath();
            oCtx.arc(
              cx,
              cy,
              22,
              -Math.PI / 2,
              -Math.PI / 2 + (Math.PI * 2 * progressPct) / 100
            );
            oCtx.strokeStyle = '#10B981';
            oCtx.lineWidth = 4;
            oCtx.lineCap = 'round';
            oCtx.stroke();
          }
          oCtx.restore();
        }
      }

      timerId = window.setTimeout(tick, 115);
    };

    timerId = window.setTimeout(tick, 200);
    return () => {
      alive = false;
      if (timerId !== null) window.clearTimeout(timerId);
    };
  }, [cameraOpen, cameraError, captureFrameFromLiveCamera]);

  // Paint 4-corner manual crop editor + precision 2.4x magnifier loupe
  useEffect(() => {
    if (mode !== 'crop' || !selectedPage || !cropCanvasRef.current) return;
    const canvas = cropCanvasRef.current;
    const raw = selectedPage.rawCanvas;
    canvas.width = raw.width;
    canvas.height = raw.height;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    ctx.drawImage(raw, 0, 0);

    const pts = draftCorners.map((c) => ({ x: c.x * w, y: c.y * h }));
    ctx.save();
    ctx.fillStyle = 'rgba(11, 12, 15, 0.48)';
    ctx.beginPath();
    ctx.rect(0, 0, w, h);
    ctx.moveTo(pts[0].x, pts[0].y);
    ctx.lineTo(pts[3].x, pts[3].y);
    ctx.lineTo(pts[2].x, pts[2].y);
    ctx.lineTo(pts[1].x, pts[1].y);
    ctx.closePath();
    ctx.fill('evenodd');
    ctx.restore();

    const unit = Math.max(2, Math.round(Math.max(w, h) / 320));
    ctx.save();
    ctx.strokeStyle = '#3B82F6';
    ctx.lineWidth = unit * 1.4;
    ctx.beginPath();
    ctx.moveTo(pts[0].x, pts[0].y);
    ctx.lineTo(pts[1].x, pts[1].y);
    ctx.lineTo(pts[2].x, pts[2].y);
    ctx.lineTo(pts[3].x, pts[3].y);
    ctx.closePath();
    ctx.stroke();

    const handleR = Math.max(14, Math.round(Math.max(w, h) / 42));
    pts.forEach((pt, idx) => {
      ctx.beginPath();
      ctx.arc(pt.x, pt.y, handleR, 0, Math.PI * 2);
      ctx.fillStyle = draggingCorner === idx ? '#10B981' : '#2563EB';
      ctx.fill();
      ctx.lineWidth = unit * 1.3;
      ctx.strokeStyle = '#FFFFFF';
      ctx.stroke();
    });

    if (draggingCorner !== null) {
      const pt = pts[draggingCorner];
      const loupeR = Math.max(52, Math.round(Math.min(w, h) * 0.13));
      const loupeX = Math.max(loupeR + 12, Math.min(w - loupeR - 12, pt.x));
      const loupeY = pt.y > loupeR * 2.5 ? pt.y - loupeR * 1.7 : pt.y + loupeR * 1.7;

      ctx.save();
      ctx.beginPath();
      ctx.arc(loupeX, loupeY, loupeR, 0, Math.PI * 2);
      ctx.clip();
      const zoom = 2.4;
      const srcR = loupeR / zoom;
      ctx.drawImage(
        raw,
        pt.x - srcR,
        pt.y - srcR,
        srcR * 2,
        srcR * 2,
        loupeX - loupeR,
        loupeY - loupeR,
        loupeR * 2,
        loupeR * 2
      );
      ctx.strokeStyle = '#10B981';
      ctx.lineWidth = Math.max(1.5, unit * 0.7);
      ctx.beginPath();
      ctx.moveTo(loupeX - 16, loupeY);
      ctx.lineTo(loupeX + 16, loupeY);
      ctx.moveTo(loupeX, loupeY - 16);
      ctx.lineTo(loupeX, loupeY + 16);
      ctx.stroke();
      ctx.restore();

      ctx.beginPath();
      ctx.arc(loupeX, loupeY, loupeR, 0, Math.PI * 2);
      ctx.lineWidth = unit * 1.5;
      ctx.strokeStyle = '#FFFFFF';
      ctx.stroke();
    }

    ctx.restore();
  }, [mode, selectedPage, draftCorners, draggingCorner]);

  const toNormCoords = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const c = cropCanvasRef.current!;
    const rect = c.getBoundingClientRect();
    return {
      x: Math.max(0, Math.min(1, (e.clientX - rect.left) / Math.max(1, rect.width))),
      y: Math.max(0, Math.min(1, (e.clientY - rect.top) / Math.max(1, rect.height))),
    };
  };

  const handleCropPointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!cropCanvasRef.current) return;
    const pt = toNormCoords(e);
    let bestIdx = 0;
    let bestDist = Infinity;
    draftCorners.forEach((c, idx) => {
      const d = Math.hypot(c.x - pt.x, c.y - pt.y);
      if (d < bestDist) {
        bestDist = d;
        bestIdx = idx;
      }
    });
    if (bestDist < 0.2) {
      try {
        e.currentTarget.setPointerCapture(e.pointerId);
      } catch {
        // ignore
      }
      setDraggingCorner(bestIdx);
    }
  };

  const handleCropPointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (draggingCorner === null) return;
    const pt = toNormCoords(e);
    setDraftCorners((prev) => {
      const next = [...prev] as QuadCorners;
      next[draggingCorner] = pt;
      return next;
    });
  };

  const handleCropPointerUp = () => {
    setDraggingCorner(null);
  };

  const applyDraftCrop = () => {
    if (!selectedPage) return;
    const flatCanvas = warpPerspectiveDocument(selectedPage.rawCanvas, draftCorners);
    const enhancedCanvas = applyScanFilter(flatCanvas, selectedPage.filter, selectedPage.strength);
    const previewUrl = canvasToJpegUrl(enhancedCanvas);

    setPages((prev) =>
      prev.map((p) =>
        p.id === selectedPage.id
          ? { ...p, corners: draftCorners, flatCanvas, enhancedCanvas, previewUrl }
          : p
      )
    );
    setMode('view');
  };

  const rotateSelectedPage = () => {
    if (!selectedPage) return;
    const rotatedRaw = rotateCanvas90(selectedPage.rawCanvas, true);
    const activeCorners = mode === 'crop' ? draftCorners : selectedPage.corners;
    const rotatedCorners = rotateCorners90CW(activeCorners);
    const flatCanvas = warpPerspectiveDocument(rotatedRaw, rotatedCorners);
    const enhancedCanvas = applyScanFilter(flatCanvas, selectedPage.filter, selectedPage.strength);
    const previewUrl = canvasToJpegUrl(enhancedCanvas);

    setPages((prev) =>
      prev.map((p) =>
        p.id === selectedPage.id
          ? {
              ...p,
              rawCanvas: rotatedRaw,
              corners: rotatedCorners,
              flatCanvas,
              enhancedCanvas,
              previewUrl,
            }
          : p
      )
    );
    if (mode === 'crop') setDraftCorners(rotatedCorners);
  };

  const updateFilterOrStrength = (
    nextFilter: ScanFilterId,
    nextStrength: number,
    commitCrop = false
  ) => {
    if (!selectedPage) return;
    const activeCorners = commitCrop ? draftCorners : selectedPage.corners;
    const flatCanvas = commitCrop
      ? warpPerspectiveDocument(selectedPage.rawCanvas, activeCorners)
      : selectedPage.flatCanvas;
    const enhancedCanvas = applyScanFilter(flatCanvas, nextFilter, nextStrength);
    const previewUrl = canvasToJpegUrl(enhancedCanvas);
    setPreferredPreset(nextFilter);
    setPages((prev) =>
      prev.map((p) =>
        p.id === selectedPage.id
          ? {
              ...p,
              corners: activeCorners,
              flatCanvas,
              filter: nextFilter,
              strength: nextStrength,
              enhancedCanvas,
              previewUrl,
            }
          : p
      )
    );
    if (commitCrop) {
      setMode('view');
    }
  };

  const movePage = (index: number, delta: -1 | 1) => {
    const target = index + delta;
    setPages((prev) => {
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const [item] = next.splice(index, 1);
      next.splice(target, 0, item);
      return next;
    });
  };

  const removePage = (id: string) => {
    setPages((prev) => {
      const next = prev.filter((p) => p.id !== id);
      if (selectedId === id) setSelectedId(next[0]?.id ?? null);
      if (next.length === 0 && activeDocId) {
        void deleteVaultDocument(activeDocId).then(() => refreshVaultList());
        setActiveDocId(null);
        setMode('view');
      }
      return next;
    });
  };

  const buildPdfFile = async (sourcePages: ScannedPage[], title: string): Promise<File> => {
    const pdfDoc = await PDFDocument.create();
    const A4_W = 595.28;
    const A4_H = 841.89;

    for (const page of sourcePages) {
      const blob = await canvasToJpegBlob(page.enhancedCanvas, 0.9);
      const jpgBytes = new Uint8Array(await blob.arrayBuffer());
      const img = await pdfDoc.embedJpg(jpgBytes);
      const isLandscape = page.enhancedCanvas.width > page.enhancedCanvas.height;
      const pw = isLandscape ? A4_H : A4_W;
      const ph = isLandscape ? A4_W : A4_H;
      const margin = 16;
      const scale = Math.min(
        (pw - margin * 2) / page.enhancedCanvas.width,
        (ph - margin * 2) / page.enhancedCanvas.height
      );
      const dw = page.enhancedCanvas.width * scale;
      const dh = page.enhancedCanvas.height * scale;

      const outPage = pdfDoc.addPage([pw, ph]);
      outPage.drawImage(img, {
        x: (pw - dw) / 2,
        y: (ph - dh) / 2,
        width: dw,
        height: dh,
      });
    }

    const bytes = await pdfDoc.save({ useObjectStreams: true });
    const safeTitle = (title || 'ZeroDrop-Scan').replace(/[\\/:*?"<>|]/g, '_');
    return new File([bytes as BlobPart], `${safeTitle}.pdf`, { type: 'application/pdf' });
  };

  const handleExportPdf = async () => {
    if (pages.length === 0) return;
    setExportingPdf(true);
    try {
      const pdfFile = await buildPdfFile(pages, activeDocTitle);
      downloadBlob(pdfFile, pdfFile.name);
    } finally {
      setExportingPdf(false);
    }
  };

  const handleQuickExportVaultDocPdf = async (doc: VaultDocument) => {
    const pdfDoc = await PDFDocument.create();
    const A4_W = 595.28;
    const A4_H = 841.89;
    for (const p of doc.pages) {
      const jpgBytes = new Uint8Array(await p.enhancedBlob.arrayBuffer());
      const img = await pdfDoc.embedJpg(jpgBytes);
      const isLandscape = img.width > img.height;
      const pw = isLandscape ? A4_H : A4_W;
      const ph = isLandscape ? A4_W : A4_H;
      const margin = 16;
      const scale = Math.min((pw - margin * 2) / img.width, (ph - margin * 2) / img.height);
      const dw = img.width * scale;
      const dh = img.height * scale;
      const outPage = pdfDoc.addPage([pw, ph]);
      outPage.drawImage(img, {
        x: (pw - dw) / 2,
        y: (ph - dh) / 2,
        width: dw,
        height: dh,
      });
    }
    const bytes = await pdfDoc.save({ useObjectStreams: true });
    downloadBlob(
      new Blob([bytes as BlobPart], { type: 'application/pdf' }),
      `${doc.title || 'ZeroDrop-Scan'}.pdf`
    );
  };

  const handleDownloadImages = async () => {
    if (pages.length === 0) return;
    if (pages.length === 1) {
      const blob = await new Promise<Blob | null>((r) =>
        pages[0].enhancedCanvas.toBlob((b) => r(b), 'image/png')
      );
      if (blob) downloadBlob(blob, `${activeDocTitle || 'ZeroDrop-Scan'}.png`);
      return;
    }
    setExportingZip(true);
    try {
      const zip = new JSZip();
      for (let i = 0; i < pages.length; i++) {
        const blob = await new Promise<Blob | null>((r) =>
          pages[i].enhancedCanvas.toBlob((b) => r(b), 'image/png')
        );
        if (blob) zip.file(`scan-page-${String(i + 1).padStart(2, '0')}.png`, blob);
      }
      const zipBlob = await zip.generateAsync({ type: 'blob' });
      downloadBlob(zipBlob, `${activeDocTitle || 'ZeroDrop-Scans'}-${pages.length}p.zip`);
    } finally {
      setExportingZip(false);
    }
  };

  const handleExtractOcr = async () => {
    if (!selectedPage) return;
    setOcrRunning(true);
    setOcrProgress(8);
    setOcrText(null);
    try {
      const res = await runPaddleOcrOnCanvas(selectedPage.enhancedCanvas, 0.45, (pct) => {
        setOcrProgress(pct);
      });
      const text =
        res.text ||
        (locale === 'zh' ? '未检测到清晰文字，可尝试切换「超清黑白」后重试。' : 'No clear text detected.');
      setOcrText(text);
      setSavedNotes((prev) => ({ ...prev, [selectedPage.id]: text }));
    } catch (err) {
      setOcrText(`Error: ${err instanceof Error ? err.message : String(err)}`);
    } finally {
      setOcrRunning(false);
    }
  };

  const cameraHudLabel = useMemo(() => {
    if (cameraStatus === 'wait-turn') {
      return locale === 'zh'
        ? `已自动存入第 ${sessionShots} 页！请翻页继续，或点右下角完成`
        : `Captured #${sessionShots}! Turn page or tap Done`;
    }
    if (cameraStatus === 'locking') {
      return locale === 'zh'
        ? `已锁定纸张边框 · 保持静止自动拍 (${lockProgress}%)`
        : `Hold steady — auto-capturing (${lockProgress}%)`;
    }
    if (cameraStatus === 'tracking') {
      return autoCapture
        ? locale === 'zh'
          ? '已识别文档边框 · 请稳住手机'
          : 'Document detected — hold steady'
        : locale === 'zh'
          ? '已识别边框 · 点击下方快门拍摄'
          : 'Document aligned — tap shutter';
    }
    return locale === 'zh'
      ? '请将纸张完整置于镜头画面内，自动寻边中…'
      : 'Point camera at a document to detect edges…';
  }, [autoCapture, cameraStatus, locale, lockProgress, sessionShots]);

  return (
    <div className="space-y-4 sm:space-y-5">
      {/* Hidden native rear-camera capture + album + 1-click B&W scan inputs */}
      <input
        ref={cameraInputRef}
        type="file"
        accept="image/*"
        capture="environment"
        onChange={(e) => {
          const files = Array.from(e.target.files || []);
          if (files.length > 0) void addFiles(files);
          e.target.value = '';
        }}
        className="hidden"
      />
      <input
        ref={albumInputRef}
        type="file"
        accept="image/*"
        multiple
        onChange={(e) => {
          const files = Array.from(e.target.files || []);
          if (files.length > 0) void addFiles(files);
          e.target.value = '';
        }}
        className="hidden"
      />
      <input
        ref={bwQuickInputRef}
        type="file"
        accept="image/*"
        multiple
        onChange={(e) => {
          const files = Array.from(e.target.files || []);
          if (files.length > 0) void addFiles(files, 'bw', true);
          e.target.value = '';
        }}
        className="hidden"
      />

      {/* Full-Screen CamScanner-Style Auto-Detect & Auto-Capture Live Camera (Portaled to body to escape transform containing blocks) */}
      {cameraOpen &&
        typeof document !== 'undefined' &&
        createPortal(
          <div className="fixed inset-0 z-[100] flex h-[100dvh] w-screen flex-col overflow-hidden bg-black text-white">
            {/* Top Camera Controls */}
            <div className="flex shrink-0 items-center justify-between gap-2 bg-black/90 px-3.5 py-3 backdrop-blur-md">
            <button
              type="button"
              onClick={stopLiveCamera}
              className="flex h-9 w-9 items-center justify-center rounded-full bg-white/10 text-white hover:bg-white/20"
              aria-label="Close camera"
            >
              <X className="h-5 w-5" />
            </button>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                onClick={() => {
                  setAutoCapture((v) => !v);
                  stableStartMsRef.current = null;
                  setLockProgress(0);
                }}
                className={`inline-flex items-center gap-1 rounded-full px-3 py-1.5 text-[11px] font-semibold transition-colors ${
                  autoCapture
                    ? 'bg-emerald-500 text-white'
                    : 'bg-white/15 text-slate-200'
                }`}
              >
                <Zap className="h-3.5 w-3.5" />
                <span>
                  {autoCapture
                    ? locale === 'zh'
                      ? '自动拍: 开'
                      : 'Auto: ON'
                    : locale === 'zh'
                      ? '手动拍'
                      : 'Manual'}
                </span>
              </button>

              <button
                type="button"
                onClick={() => setBatchMode((v) => !v)}
                className={`inline-flex items-center gap-1 rounded-full px-3 py-1.5 text-[11px] font-semibold transition-colors ${
                  batchMode ? 'bg-blue-600 text-white' : 'bg-white/15 text-slate-200'
                }`}
              >
                <Layers className="h-3.5 w-3.5" />
                <span>
                  {batchMode
                    ? locale === 'zh'
                      ? '连续连拍'
                      : 'Batch'
                    : locale === 'zh'
                      ? '单页'
                      : 'Single'}
                </span>
              </button>
            </div>

            {torchSupported ? (
              <button
                type="button"
                onClick={() => void toggleTorch()}
                className={`flex h-9 w-9 items-center justify-center rounded-full transition-colors ${
                  torchOn ? 'bg-amber-500 text-black' : 'bg-white/10 text-white'
                }`}
                aria-label="Toggle flashlight"
              >
                <Flashlight className="h-4 w-4" />
              </button>
            ) : (
              <div className="h-9 w-9" />
            )}
          </div>

          {/* Center Live Video + Real-Time Document Quad Overlay */}
          {cameraError ? (
            <div className="flex flex-1 flex-col items-center justify-center p-8 text-center">
              <p className="max-w-sm text-sm text-rose-300">{cameraError}</p>
              <button
                type="button"
                onClick={() => {
                  stopLiveCamera();
                  cameraInputRef.current?.click();
                }}
                className="mt-5 rounded-2xl bg-blue-600 px-5 py-3 text-sm font-semibold text-white"
              >
                {locale === 'zh' ? '改用系统相机拍照' : 'Use System Camera'}
              </button>
            </div>
          ) : (
            <div className="relative min-h-0 flex-1 overflow-hidden bg-black">
              <video
                ref={videoRef}
                playsInline
                muted
                autoPlay
                className="h-full w-full object-contain"
              />
              {/* Live tracking quadrilateral canvas */}
              <canvas
                ref={overlayCanvasRef}
                className="pointer-events-none absolute inset-0 h-full w-full"
              />
              {/* Shutter Flash Feedback */}
              {shutterFlash && (
                <div className="pointer-events-none absolute inset-0 bg-white/75 transition-opacity" />
              )}
              {/* Top Floating Status Pill */}
              <div className="pointer-events-none absolute inset-x-4 top-3 flex justify-center">
                <div
                  className={`rounded-full px-3.5 py-1.5 text-xs font-semibold shadow-lg backdrop-blur-md ${
                    cameraStatus === 'wait-turn'
                      ? 'bg-amber-500/90 text-black'
                      : cameraStatus === 'locking'
                        ? 'bg-emerald-600/90 text-white'
                        : cameraStatus === 'tracking'
                          ? 'bg-blue-600/85 text-white'
                          : 'bg-black/65 text-slate-100'
                  }`}
                >
                  {cameraHudLabel}
                </div>
              </div>
            </div>
          )}

          {/* Bottom Shutter Bar: Filter Quick-Switch | Manual Shutter | Captured Batch Counter */}
          {!cameraError && (
            <div className="shrink-0 bg-black/90 px-4 pb-5 pt-3 backdrop-blur-md">
              {/* Quick Preset Bar inside Camera */}
              <div className="mb-3 flex justify-center gap-1.5">
                {(
                  [
                    { id: 'magic', zh: '增亮锐化', en: 'Magic' },
                    { id: 'bw', zh: '白底黑字', en: 'B&W' },
                    { id: 'photocopy', zh: '强对比试卷', en: 'Exam' },
                  ] as const
                ).map((preset) => (
                  <button
                    key={preset.id}
                    type="button"
                    onClick={() => setPreferredPreset(preset.id)}
                    className={`rounded-full px-3 py-1 text-[11px] font-semibold transition-colors ${
                      preferredPreset === preset.id
                        ? 'bg-white text-black'
                        : 'bg-white/10 text-slate-300'
                    }`}
                  >
                    {locale === 'zh' ? preset.zh : preset.en}
                  </button>
                ))}
              </div>

              <div className="mx-auto flex max-w-md items-center justify-between">
                {/* Left: Fallback to System Camera / Album */}
                <button
                  type="button"
                  onClick={() => {
                    stopLiveCamera();
                    albumInputRef.current?.click();
                  }}
                  className="flex h-12 w-20 flex-col items-center justify-center rounded-xl bg-white/10 text-[10px] font-medium text-slate-200 hover:bg-white/20"
                >
                  <Upload className="mb-0.5 h-4 w-4" />
                  <span>{locale === 'zh' ? '相册导入' : 'Album'}</span>
                </button>

                {/* Center: Tactile Shutter Button (Manual Trigger Anytime) */}
                <button
                  type="button"
                  onClick={() =>
                    captureFrameFromLiveCamera(smoothedCornersRef.current ?? undefined, false)
                  }
                  className="flex h-16 w-16 items-center justify-center rounded-full border-4 border-white bg-blue-600 text-white shadow-xl transition-transform active:scale-90"
                  aria-label="Manual capture"
                >
                  <Camera className="h-6 w-6" />
                </button>

                {/* Right: Live Captured Counter & Done CTA */}
                {sessionShots > 0 ? (
                  <button
                    type="button"
                    onClick={stopLiveCamera}
                    className="relative flex h-12 min-w-[92px] items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-2.5 text-xs font-bold text-white shadow-lg"
                  >
                    {lastShotThumb && (
                      <img
                        src={lastShotThumb}
                        alt=""
                        className="h-8 w-6 rounded object-cover ring-1 ring-white/50"
                      />
                    )}
                    <span>
                      {locale === 'zh' ? `完成` : 'Done'} ({sessionShots})
                    </span>
                  </button>
                ) : (
                  <button
                    type="button"
                    onClick={() => {
                      stopLiveCamera();
                      cameraInputRef.current?.click();
                    }}
                    className="flex h-12 w-20 flex-col items-center justify-center rounded-xl bg-white/10 text-[10px] font-medium text-slate-200 hover:bg-white/20"
                  >
                    <Camera className="mb-0.5 h-4 w-4" />
                    <span>{locale === 'zh' ? '系统相机' : 'Native'}</span>
                  </button>
                )}
              </div>
            </div>
          )}
        </div>,
          document.body
        )}

      {pages.length === 0 ? (
        /* CamScanner-Style Home: Auto-Scan Camera Launcher + In-App Local Document Library */
        <div className="mx-auto max-w-4xl space-y-5">
          <div className="zd-panel p-5 sm:p-7">
            <div className="flex items-center gap-3">
              <div className="flex h-11 w-11 shrink-0 items-center justify-center rounded-2xl border border-blue-500/20 bg-blue-500/10 text-blue-600 dark:text-blue-400">
                <ScanLine className="h-6 w-6" />
              </div>
              <div>
                <h2 className="font-display text-base font-bold text-slate-900 dark:text-white sm:text-lg">
                  {locale === 'zh'
                    ? '智能巡边自动抓拍 · 扫描件自动存本地文档库'
                    : 'Auto-Edge Live Scanner · Offline Document Vault'}
                </h2>
                <p className="mt-0.5 text-xs text-slate-500 dark:text-slate-400">
                  {locale === 'zh'
                    ? '镜头对准纸张自动框出四边、稳态自动抓拍并翻页连拍；所有扫描件自动归档在本页文档库中。'
                    : 'Real-time paper edge tracking, steady auto-capture & batch page scanning — auto-saved locally.'}
                </p>
              </div>
            </div>

            <div className="mt-5 grid grid-cols-2 gap-2.5 sm:grid-cols-4">
              <button
                type="button"
                onClick={() => void openLiveCamera()}
                className="inline-flex items-center justify-center gap-2 rounded-2xl bg-blue-600 px-3.5 py-3 text-xs font-semibold text-white shadow-md shadow-blue-600/20 transition-colors hover:bg-blue-700 sm:text-sm"
              >
                <ScanLine className="h-4 w-4 shrink-0" />
                <span>{locale === 'zh' ? '智能自动扫描' : 'Auto Scanner'}</span>
              </button>

              <button
                type="button"
                onClick={() => bwQuickInputRef.current?.click()}
                className="inline-flex items-center justify-center gap-2 rounded-2xl border border-emerald-500/25 bg-emerald-500/[0.08] px-3.5 py-3 text-xs font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/15 dark:text-emerald-300 sm:text-sm"
              >
                <Contrast className="h-4 w-4 shrink-0" />
                <span>{locale === 'zh' ? '一键白底黑字' : 'Instant B&W'}</span>
              </button>

              <button
                type="button"
                onClick={() => albumInputRef.current?.click()}
                className="inline-flex items-center justify-center gap-2 rounded-2xl border border-slate-900/10 bg-well-light px-3.5 py-3 text-xs font-semibold text-slate-800 transition-colors hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-100 sm:text-sm"
              >
                <Upload className="h-4 w-4 shrink-0 text-blue-500" />
                <span>{locale === 'zh' ? '相册导入' : 'Import'}</span>
              </button>

              <button
                type="button"
                onClick={() => cameraInputRef.current?.click()}
                className="inline-flex items-center justify-center gap-2 rounded-2xl border border-slate-900/10 bg-well-light px-3.5 py-3 text-xs font-semibold text-slate-800 transition-colors hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-100 sm:text-sm"
              >
                <Camera className="h-4 w-4 shrink-0 text-violet-500" />
                <span>{locale === 'zh' ? '系统相机拍照' : 'System Camera'}</span>
              </button>
            </div>
          </div>

          {/* Local Persistent Document Library */}
          <div className="zd-panel p-4 sm:p-5">
            <div className="mb-3.5 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <FolderOpen className="h-4 w-4 text-blue-600 dark:text-blue-400" />
                <h3 className="font-display text-sm font-bold text-slate-900 dark:text-white">
                  {locale === 'zh'
                    ? `我的本地文档库 (${vaultDocs.length})`
                    : `My Local Scan Library (${vaultDocs.length})`}
                </h3>
              </div>
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                <HardDrive className="h-3 w-3" />
                <span>{locale === 'zh' ? '离线持久保存' : 'Offline Vault'}</span>
              </span>
            </div>

            {loadingVault || openingDoc ? (
              <div className="flex items-center justify-center py-10 text-xs text-slate-500">
                <Loader2 className="mr-2 h-4 w-4 animate-spin text-blue-500" />
                <span>{locale === 'zh' ? '正在加载本地文档库...' : 'Loading local documents...'}</span>
              </div>
            ) : vaultDocs.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-300/80 py-10 text-center dark:border-white/10">
                <p className="text-xs font-medium text-slate-500 dark:text-slate-400">
                  {locale === 'zh'
                    ? '暂无已保存的扫描文档。点击上方「智能自动扫描」即可自动寻边抓拍并归档到此处。'
                    : 'No saved scans yet. Tap Auto Scanner above — every document auto-saves here.'}
                </p>
              </div>
            ) : (
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 lg:grid-cols-3">
                {vaultDocs.map((doc) => (
                  <div
                    key={doc.id}
                    onClick={() => void openVaultDocument(doc)}
                    className="group flex cursor-pointer items-center gap-3 rounded-2xl border border-slate-900/[0.08] bg-well-light/60 p-3 transition-all hover:border-blue-500/40 hover:bg-white dark:border-white/[0.08] dark:bg-well-dark dark:hover:border-blue-400/40 dark:hover:bg-[#161922]"
                  >
                    <div className="relative h-16 w-12 shrink-0 overflow-hidden rounded-lg border border-slate-900/10 bg-white dark:border-white/10">
                      {vaultThumbMap[doc.id] ? (
                        <img
                          src={vaultThumbMap[doc.id]}
                          alt={doc.title}
                          className="h-full w-full object-cover"
                        />
                      ) : (
                        <div className="flex h-full w-full items-center justify-center text-slate-400">
                          <ScanLine className="h-5 w-5" />
                        </div>
                      )}
                      <span className="absolute bottom-0.5 right-0.5 rounded bg-black/70 px-1 py-0.5 font-mono text-[9px] font-bold text-white">
                        {doc.pages.length}P
                      </span>
                    </div>

                    <div className="min-w-0 flex-1">
                      <p className="truncate text-xs font-bold text-slate-900 dark:text-white">
                        {doc.title}
                      </p>
                      <p className="mt-0.5 font-mono text-[10px] text-slate-500 dark:text-slate-400">
                        {formatDocDate(doc.updatedAt)}
                      </p>
                      <div className="mt-2 flex items-center gap-1.5">
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleQuickExportVaultDocPdf(doc);
                          }}
                          className="rounded-md bg-emerald-500/12 px-2 py-0.5 text-[10px] font-semibold text-emerald-700 hover:bg-emerald-500/20 dark:text-emerald-300"
                        >
                          PDF
                        </button>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            void handleDeleteVaultDoc(doc.id);
                          }}
                          className="rounded-md bg-rose-500/10 px-2 py-0.5 text-[10px] font-medium text-rose-600 hover:bg-rose-500/20 dark:text-rose-400"
                        >
                          {locale === 'zh' ? '删除' : 'Delete'}
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
              </div>
            )}
          </div>
        </div>
      ) : (
        /* Active Document Workbench */
        <div className="space-y-4">
          <div className="zd-panel flex flex-wrap items-center justify-between gap-2.5 px-3.5 py-2.5 sm:px-4">
            <div className="flex min-w-0 items-center gap-2">
              <button
                type="button"
                onClick={closeActiveDocument}
                className="inline-flex shrink-0 items-center gap-1 rounded-xl border border-slate-900/10 bg-well-light px-2.5 py-1.5 text-xs font-semibold text-slate-700 hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
              >
                <ArrowLeft className="h-3.5 w-3.5" />
                <span>{locale === 'zh' ? '文档库' : 'Library'}</span>
              </button>

              {editingTitle ? (
                <div className="flex items-center gap-1.5">
                  <input
                    type="text"
                    value={activeDocTitle}
                    onChange={(e) => setActiveDocTitle(e.target.value)}
                    onBlur={() => setEditingTitle(false)}
                    onKeyDown={(e) => {
                      if (e.key === 'Enter') setEditingTitle(false);
                    }}
                    autoFocus
                    className="w-44 rounded-lg border border-blue-500 bg-white px-2 py-1 text-xs font-semibold text-slate-900 outline-none dark:bg-[#0F1116] dark:text-white sm:w-64"
                  />
                  <button
                    type="button"
                    onClick={() => setEditingTitle(false)}
                    className="rounded-lg bg-blue-600 p-1 text-white"
                  >
                    <Check className="h-3.5 w-3.5" />
                  </button>
                </div>
              ) : (
                <button
                  type="button"
                  onClick={() => setEditingTitle(true)}
                  className="inline-flex min-w-0 items-center gap-1.5 rounded-lg px-1.5 py-1 text-left hover:bg-slate-500/10"
                >
                  <span className="truncate text-xs font-bold text-slate-900 dark:text-white sm:text-sm">
                    {activeDocTitle}
                  </span>
                  <Edit3 className="h-3 w-3 shrink-0 text-slate-400" />
                </button>
              )}
            </div>

            <div className="flex items-center gap-2 text-[11px]">
              <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/10 px-2.5 py-0.5 font-medium text-emerald-700 dark:text-emerald-300">
                {vaultSaveStatus === 'saving' ? (
                  <>
                    <Loader2 className="h-3 w-3 animate-spin" />
                    <span>{locale === 'zh' ? '正在存入本地...' : 'Saving...'}</span>
                  </>
                ) : (
                  <>
                    <Check className="h-3 w-3" />
                    <span>{locale === 'zh' ? '已自动存入文档库' : 'Saved in Vault'}</span>
                  </>
                )}
              </span>
            </div>
          </div>

          <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
            {/* Left Main Stage */}
            <div className="space-y-4 lg:col-span-8">
              {selectedPage && (
                <div className="zd-panel p-3.5 sm:p-5">
                  <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                    <span className="rounded-lg bg-blue-500/10 px-2.5 py-1 font-mono text-xs font-bold text-blue-700 dark:text-blue-300">
                      {mode === 'crop'
                        ? locale === 'zh'
                          ? '拖动 4 个角点微调文档边缘'
                          : 'Drag 4 corners to align paper'
                        : `${locale === 'zh' ? '第' : 'Page'} ${pages.findIndex((p) => p.id === selectedPage.id) + 1} / ${pages.length}`}
                    </span>

                    <div className="flex flex-wrap items-center gap-1.5">
                      {mode === 'crop' ? (
                        <>
                          <button
                            type="button"
                            onClick={() => setDraftCorners(detectDocumentCorners(selectedPage.rawCanvas))}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                          >
                            <Sparkles className="h-3.5 w-3.5 text-blue-500" />
                            <span>{locale === 'zh' ? '自动寻边' : 'Auto'}</span>
                          </button>
                          <button
                            type="button"
                            onClick={() => setDraftCorners(FULL_FRAME_CORNERS)}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                          >
                            <Maximize2 className="h-3.5 w-3.5" />
                            <span>{locale === 'zh' ? '全图' : 'Full'}</span>
                          </button>
                          <button
                            type="button"
                            onClick={rotateSelectedPage}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                          >
                            <RotateCw className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={applyDraftCrop}
                            className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white shadow-sm hover:bg-emerald-700"
                          >
                            <Check className="h-3.5 w-3.5" />
                            <span>{locale === 'zh' ? '确认拉平' : 'Flatten'}</span>
                          </button>
                        </>
                      ) : (
                        <>
                          <button
                            type="button"
                            onClick={() => {
                              setDraftCorners(selectedPage.corners);
                              setMode('crop');
                            }}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                          >
                            <Crop className="h-3.5 w-3.5 text-blue-500" />
                            <span>{locale === 'zh' ? '重调四角' : 'Re-crop'}</span>
                          </button>
                          <button
                            type="button"
                            onClick={rotateSelectedPage}
                            className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                          >
                            <RotateCw className="h-3.5 w-3.5" />
                            <span>{locale === 'zh' ? '旋转' : 'Rotate'}</span>
                          </button>
                        </>
                      )}
                    </div>
                  </div>

                  <div className="flex min-h-[300px] items-center justify-center overflow-hidden rounded-xl border border-slate-900/[0.07] bg-well-light p-2.5 dark:border-white/[0.07] dark:bg-well-dark sm:min-h-[360px] sm:p-3">
                    {mode === 'crop' ? (
                      <canvas
                        ref={cropCanvasRef}
                        onPointerDown={handleCropPointerDown}
                        onPointerMove={handleCropPointerMove}
                        onPointerUp={handleCropPointerUp}
                        onPointerCancel={handleCropPointerUp}
                        className="max-h-[520px] max-w-full cursor-crosshair touch-none rounded shadow-md"
                      />
                    ) : (
                      <img
                        src={selectedPage.previewUrl}
                        alt={selectedPage.name}
                        className="max-h-[520px] max-w-full rounded border border-slate-900/10 bg-white object-contain shadow-md"
                      />
                    )}
                  </div>

                  {ocrRunning && (
                    <div className="mt-4 rounded-xl border border-blue-500/20 bg-blue-500/[0.05] p-3.5">
                      <ProgressBar
                        percent={ocrProgress}
                        label={
                          locale === 'zh'
                            ? '正在调用本地 PaddleOCR v4 提取扫描件文字...'
                            : 'Extracting text locally with PaddleOCR v4...'
                        }
                      />
                    </div>
                  )}

                  {ocrText !== null && !ocrRunning && (
                    <div className="mt-4 space-y-2 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.06] p-3.5">
                      <div className="flex items-center justify-between">
                        <span className="text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                          {locale === 'zh' ? '扫描件 OCR 文字（已随文档保存）' : 'Saved Scan OCR Text'}
                        </span>
                        <button
                          type="button"
                          onClick={async () => {
                            await navigator.clipboard.writeText(ocrText);
                            setCopiedOcr(true);
                            setTimeout(() => setCopiedOcr(false), 1600);
                          }}
                          className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-emerald-700"
                        >
                          {copiedOcr ? <Check className="h-3 w-3" /> : <Copy className="h-3 w-3" />}
                          <span>{copiedOcr ? t.common.copied : locale === 'zh' ? '复制' : 'Copy'}</span>
                        </button>
                      </div>
                      <textarea
                        value={ocrText}
                        onChange={(e) => {
                          setOcrText(e.target.value);
                          setSavedNotes((prev) => ({ ...prev, [selectedPage.id]: e.target.value }));
                        }}
                        rows={5}
                        className="w-full rounded-lg border border-slate-900/10 bg-white p-2.5 text-xs text-slate-900 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-100"
                      />
                    </div>
                  )}
                </div>
              )}

              {/* Multi-Page Filmstrip */}
              <div className="zd-panel p-3.5 sm:p-4">
                <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                  <span className="text-xs font-semibold text-slate-600 dark:text-slate-300">
                    {locale === 'zh' ? `全部页面 (${pages.length} 页)` : `Pages (${pages.length})`}
                  </span>
                  <div className="flex flex-wrap items-center gap-1.5">
                    <button
                      type="button"
                      onClick={() => void openLiveCamera()}
                      className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-2.5 py-1.5 text-xs font-semibold text-white hover:bg-blue-700"
                    >
                      <ScanLine className="h-3.5 w-3.5" />
                      <span>{locale === 'zh' ? '继续扫描' : 'Scan More'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => albumInputRef.current?.click()}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                    >
                      <Plus className="h-3.5 w-3.5" />
                      <span>{locale === 'zh' ? '加图' : 'Add'}</span>
                    </button>
                  </div>
                </div>

                <div className="flex gap-2.5 overflow-x-auto pb-1">
                  {pages.map((p, idx) => (
                    <div
                      key={p.id}
                      onClick={() => {
                        setSelectedId(p.id);
                        setMode('view');
                      }}
                      className={`group relative w-24 shrink-0 cursor-pointer rounded-xl border p-1.5 transition-all ${
                        selectedPage?.id === p.id
                          ? 'border-blue-600 bg-blue-500/10 ring-1 ring-blue-500/30'
                          : 'border-slate-900/[0.08] bg-well-light/60 dark:border-white/[0.08] dark:bg-well-dark'
                      }`}
                    >
                      <img
                        src={p.previewUrl}
                        alt={`Scan ${idx + 1}`}
                        className="aspect-[3/4] w-full rounded-lg bg-white object-cover"
                      />
                      <div className="mt-1 flex items-center justify-between gap-0.5 font-mono text-[10px] text-slate-500">
                        <div className="flex items-center">
                          <button
                            type="button"
                            disabled={idx === 0}
                            onClick={(e) => {
                              e.stopPropagation();
                              movePage(idx, -1);
                            }}
                            className="rounded p-0.5 hover:bg-slate-200 disabled:opacity-25 dark:hover:bg-white/10"
                          >
                            <ChevronLeft className="h-3 w-3" />
                          </button>
                          <span>#{idx + 1}</span>
                          <button
                            type="button"
                            disabled={idx === pages.length - 1}
                            onClick={(e) => {
                              e.stopPropagation();
                              movePage(idx, 1);
                            }}
                            className="rounded p-0.5 hover:bg-slate-200 disabled:opacity-25 dark:hover:bg-white/10"
                          >
                            <ChevronRight className="h-3 w-3" />
                          </button>
                        </div>
                        <button
                          type="button"
                          onClick={(e) => {
                            e.stopPropagation();
                            removePage(p.id);
                          }}
                          className="rounded p-0.5 text-slate-400 hover:text-rose-500"
                        >
                          <Trash2 className="h-3 w-3" />
                        </button>
                      </div>
                    </div>
                  ))}
                </div>
              </div>
            </div>

            {/* Right Inspector */}
            <div className="space-y-4 lg:col-span-4">
              {selectedPage && (
                <div className="zd-panel space-y-5 p-4 sm:p-5">
                  <div>
                    <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
                      {locale === 'zh' ? '扫描增强滤镜（锐化 / 白底黑字）' : 'Scan Enhancement Filter'}
                    </p>
                    <div className="grid grid-cols-2 gap-1.5">
                      {FILTER_LIST.map((f) => (
                        <button
                          key={f.id}
                          type="button"
                          onClick={() => {
                            updateFilterOrStrength(f.id, selectedPage.strength, mode === 'crop');
                          }}
                          className={`flex flex-col items-center justify-center rounded-xl border px-2.5 py-2 text-xs font-semibold transition-colors ${
                            selectedPage.filter === f.id
                              ? 'border-blue-600 bg-blue-600 text-white'
                              : 'border-slate-900/[0.08] bg-well-light text-slate-700 hover:bg-slate-200/70 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                          }`}
                        >
                          <span>{locale === 'zh' ? f.zh : f.en}</span>
                          {f.badge && locale === 'zh' && (
                            <span
                              className={`mt-0.5 text-[9px] font-normal ${
                                selectedPage.filter === f.id ? 'text-blue-100' : 'text-slate-400'
                              }`}
                            >
                              {f.badge}
                            </span>
                          )}
                        </button>
                      ))}
                    </div>
                  </div>

                  {selectedPage.filter !== 'original' && (
                    <div>
                      <div className="mb-1 flex justify-between text-xs">
                        <span className="font-medium text-slate-600 dark:text-slate-300">
                          {selectedPage.filter === 'bw' || selectedPage.filter === 'photocopy'
                            ? locale === 'zh'
                              ? '字迹黑度 / 对比度'
                              : 'Ink Darkness & Contrast'
                            : locale === 'zh'
                              ? '锐化增白强度'
                              : 'Sharpness & Whitening'}
                        </span>
                        <span className="font-mono text-slate-500">{selectedPage.strength}%</span>
                      </div>
                      <input
                        type="range"
                        min={15}
                        max={95}
                        step={5}
                        value={selectedPage.strength}
                        onChange={(e) =>
                          updateFilterOrStrength(selectedPage.filter, Number(e.target.value))
                        }
                        className="zd-range"
                      />
                    </div>
                  )}

                  <div className="space-y-2 border-t border-slate-900/[0.07] pt-4 dark:border-white/[0.07]">
                    <button
                      type="button"
                      disabled={exportingPdf}
                      onClick={() => void handleExportPdf()}
                      className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-sm font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:opacity-50"
                    >
                      {exportingPdf ? (
                        <Loader2 className="h-4 w-4 animate-spin" />
                      ) : (
                        <FileDown className="h-4 w-4" />
                      )}
                      <span>
                        {locale === 'zh'
                          ? `导出无水印 PDF（${pages.length} 页）`
                          : `Export Clean A4 PDF (${pages.length}p)`}
                      </span>
                    </button>

                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        disabled={exportingZip}
                        onClick={() => void handleDownloadImages()}
                        className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-900/10 bg-well-light px-3 py-2 text-xs font-semibold text-slate-800 hover:bg-slate-200/70 disabled:opacity-50 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-100"
                      >
                        {exportingZip ? (
                          <Loader2 className="h-3.5 w-3.5 animate-spin" />
                        ) : pages.length > 1 ? (
                          <Archive className="h-3.5 w-3.5" />
                        ) : (
                          <Download className="h-3.5 w-3.5" />
                        )}
                        <span>{pages.length > 1 ? 'ZIP' : 'PNG'}</span>
                      </button>

                      <button
                        type="button"
                        disabled={ocrRunning}
                        onClick={() => void handleExtractOcr()}
                        className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-blue-500/30 bg-blue-500/[0.08] px-3 py-2 text-xs font-semibold text-blue-700 hover:bg-blue-500/15 disabled:opacity-50 dark:text-blue-300"
                      >
                        <ScanText className="h-3.5 w-3.5" />
                        <span>{locale === 'zh' ? '提取文字' : 'OCR Text'}</span>
                      </button>
                    </div>

                    <div className="pt-2">
                      <NextToolHandoff
                        targetToolIds={['pdf-watermark', 'pdf-sign-protect', 'pdf-compressor', 'invoice-layout']}
                        getFiles={async () => [await buildPdfFile(pages, activeDocTitle)]}
                        onHandoffToTool={onHandoffToTool}
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
