import React, { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  Paintbrush,
  Redo2,
  RefreshCw,
  Square,
  Trash2,
  Undo2,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import {
  copyImageBlobToClipboard,
  downloadBlob,
  getBaseName,
  replaceTemplate,
} from '../../lib/format';
import { FileDropArea } from '../../components/FileDropArea';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';

type DrawMode = 'rect' | 'brush';
type RedactEffect = 'mosaic' | 'blur' | 'solid';

interface Point {
  x: number;
  y: number;
}

type RedactAction =
  | {
      kind: 'rect';
      effect: RedactEffect;
      strength: number;
      x: number;
      y: number;
      w: number;
      h: number;
    }
  | {
      kind: 'brush';
      effect: RedactEffect;
      strength: number;
      radius: number;
      points: Point[];
    };

function buildFilteredCanvas(
  sourceImg: HTMLImageElement,
  effect: RedactEffect,
  strength: number
): HTMLCanvasElement {
  const w = sourceImg.naturalWidth;
  const h = sourceImg.naturalHeight;
  const out = document.createElement('canvas');
  out.width = w;
  out.height = h;
  const ctx = out.getContext('2d');
  if (!ctx) return out;

  if (effect === 'solid') {
    ctx.fillStyle = '#0F1115';
    ctx.fillRect(0, 0, w, h);
    return out;
  }

  if (effect === 'mosaic') {
    // Scale block size proportionally to image size so it works consistently on 500px and 4K photos
    const scaleNorm = Math.max(1, Math.min(w, h) / 700);
    const blockSize = Math.max(4, Math.round(strength * scaleNorm));
    const smallW = Math.max(1, Math.ceil(w / blockSize));
    const smallH = Math.max(1, Math.ceil(h / blockSize));

    const temp = document.createElement('canvas');
    temp.width = smallW;
    temp.height = smallH;
    const tCtx = temp.getContext('2d')!;
    tCtx.imageSmoothingEnabled = true;
    tCtx.drawImage(sourceImg, 0, 0, smallW, smallH);

    ctx.imageSmoothingEnabled = false;
    ctx.drawImage(temp, 0, 0, smallW, smallH, 0, 0, w, h);
    return out;
  }

  // Gaussian blur
  const blurPx = Math.max(4, Math.round(strength * Math.max(1, Math.min(w, h) / 750)));
  ctx.filter = `blur(${blurPx}px)`;
  // Slight oversize draw avoids transparent blur fringes at borders
  ctx.drawImage(sourceImg, -blurPx, -blurPx, w + blurPx * 2, h + blurPx * 2);
  ctx.filter = 'none';
  return out;
}

export default function PrivacyBlurTool({
  initialFiles,
  onConsumeInitialFiles,
}: ToolComponentProps) {
  const { t, locale } = useLanguage();
  const [file, setFile] = useState<File | null>(null);
  const [imageEl, setImageEl] = useState<HTMLImageElement | null>(null);

  const [mode, setMode] = useState<DrawMode>('rect');
  const [effect, setEffect] = useState<RedactEffect>('mosaic');
  const [strength, setStrength] = useState<number>(18);
  const [brushSize, setBrushSize] = useState<number>(36);

  const [actions, setActions] = useState<RedactAction[]>([]);
  const [redoStack, setRedoStack] = useState<RedactAction[]>([]);
  const [draftAction, setDraftAction] = useState<RedactAction | null>(null);
  const [copied, setCopied] = useState(false);

  const canvasRef = useRef<HTMLCanvasElement>(null);
  const imgUrlRef = useRef<string | null>(null);
  const isDrawingRef = useRef(false);
  const startPtRef = useRef<Point | null>(null);
  const filteredCacheRef = useRef<Map<string, HTMLCanvasElement>>(new Map());

  useUnmountCleanup(() => {
    if (imgUrlRef.current) URL.revokeObjectURL(imgUrlRef.current);
  });

  const loadFiles = useCallback((incoming: File[]) => {
    const f = incoming[0];
    if (!f) return;
    if (imgUrlRef.current) URL.revokeObjectURL(imgUrlRef.current);
    const url = URL.createObjectURL(f);
    imgUrlRef.current = url;

    const img = new Image();
    img.onload = () => {
      filteredCacheRef.current.clear();
      setFile(f);
      setImageEl(img);
      setActions([]);
      setRedoStack([]);
      setDraftAction(null);
    };
    img.src = url;
  }, []);

  useInitialFiles(initialFiles, onConsumeInitialFiles, loadFiles);

  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      for (const item of Array.from(e.clipboardData?.items || [])) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) {
            loadFiles([f]);
            break;
          }
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [loadFiles]);

  const undo = useCallback(() => {
    setActions((prev) => {
      if (prev.length === 0) return prev;
      const last = prev[prev.length - 1];
      setRedoStack((r) => [...r, last]);
      return prev.slice(0, -1);
    });
  }, []);

  const redo = useCallback(() => {
    setRedoStack((prev) => {
      if (prev.length === 0) return prev;
      const nextAction = prev[prev.length - 1];
      setActions((a) => [...a, nextAction]);
      return prev.slice(0, -1);
    });
  }, []);

  // Keyboard shortcuts for Undo / Redo
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'z') {
        e.preventDefault();
        if (e.shiftKey) redo();
        else undo();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [redo, undo]);

  const getFilteredSource = useCallback(
    (img: HTMLImageElement, eff: RedactEffect, str: number): HTMLCanvasElement => {
      const key = `${eff}-${str}`;
      const existing = filteredCacheRef.current.get(key);
      if (existing) return existing;
      const built = buildFilteredCanvas(img, eff, str);
      // Limit cache size
      if (filteredCacheRef.current.size > 12) {
        const firstKey = filteredCacheRef.current.keys().next().value;
        if (firstKey) filteredCacheRef.current.delete(firstKey);
      }
      filteredCacheRef.current.set(key, built);
      return built;
    },
    []
  );

  // Render full-resolution redacted image onto display canvas
  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas || !imageEl) return;

    const w = imageEl.naturalWidth;
    const h = imageEl.naturalHeight;
    if (canvas.width !== w || canvas.height !== h) {
      canvas.width = w;
      canvas.height = h;
    }

    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    ctx.clearRect(0, 0, w, h);
    ctx.drawImage(imageEl, 0, 0, w, h);

    const allActions = draftAction ? [...actions, draftAction] : actions;

    for (const act of allActions) {
      const filtered = getFilteredSource(imageEl, act.effect, act.strength);

      if (act.kind === 'rect') {
        const rx = act.w < 0 ? act.x + act.w : act.x;
        const ry = act.h < 0 ? act.y + act.h : act.y;
        const rw = Math.abs(act.w);
        const rh = Math.abs(act.h);
        if (rw < 2 || rh < 2) continue;

        ctx.save();
        ctx.beginPath();
        ctx.rect(rx, ry, rw, rh);
        ctx.clip();
        ctx.drawImage(filtered, 0, 0);
        ctx.restore();

        // Draw crisp guide outline while dragging draft rectangle
        if (act === draftAction) {
          ctx.save();
          ctx.strokeStyle = '#3B82F6';
          ctx.lineWidth = Math.max(2, Math.round(Math.max(w, h) / 450));
          ctx.setLineDash([8, 6]);
          ctx.strokeRect(rx, ry, rw, rh);
          ctx.restore();
        }
      } else if (act.kind === 'brush' && act.points.length > 0) {
        // Mask brush stroke using offscreen compositing for smooth continuous strokes
        const maskCanvas = document.createElement('canvas');
        maskCanvas.width = w;
        maskCanvas.height = h;
        const mCtx = maskCanvas.getContext('2d')!;
        mCtx.lineCap = 'round';
        mCtx.lineJoin = 'round';
        mCtx.lineWidth = act.radius * 2;
        mCtx.strokeStyle = '#000';
        mCtx.fillStyle = '#000';

        if (act.points.length === 1) {
          mCtx.beginPath();
          mCtx.arc(act.points[0].x, act.points[0].y, act.radius, 0, Math.PI * 2);
          mCtx.fill();
        } else {
          mCtx.beginPath();
          mCtx.moveTo(act.points[0].x, act.points[0].y);
          for (let i = 1; i < act.points.length; i++) {
            mCtx.lineTo(act.points[i].x, act.points[i].y);
          }
          mCtx.stroke();
        }

        mCtx.globalCompositeOperation = 'source-in';
        mCtx.drawImage(filtered, 0, 0);
        ctx.drawImage(maskCanvas, 0, 0);
      }
    }
  }, [actions, draftAction, getFilteredSource, imageEl]);

  const clientToCanvasPoint = (e: React.PointerEvent<HTMLCanvasElement>): Point => {
    const canvas = canvasRef.current!;
    const rect = canvas.getBoundingClientRect();
    const scaleX = canvas.width / rect.width;
    const scaleY = canvas.height / rect.height;
    return {
      x: (e.clientX - rect.left) * scaleX,
      y: (e.clientY - rect.top) * scaleY,
    };
  };

  const handlePointerDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!imageEl || !canvasRef.current) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    const pt = clientToCanvasPoint(e);
    isDrawingRef.current = true;
    startPtRef.current = pt;

    if (mode === 'rect') {
      setDraftAction({
        kind: 'rect',
        effect,
        strength,
        x: pt.x,
        y: pt.y,
        w: 0,
        h: 0,
      });
    } else {
      const scaledRadius = Math.max(
        6,
        Math.round(brushSize * (canvasRef.current.width / Math.max(1, canvasRef.current.getBoundingClientRect().width)) * 0.5)
      );
      setDraftAction({
        kind: 'brush',
        effect,
        strength,
        radius: scaledRadius,
        points: [pt],
      });
    }
  };

  const handlePointerMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!isDrawingRef.current || !startPtRef.current) return;
    const pt = clientToCanvasPoint(e);

    setDraftAction((prev) => {
      if (!prev) return null;
      if (prev.kind === 'rect') {
        return {
          ...prev,
          w: pt.x - startPtRef.current!.x,
          h: pt.y - startPtRef.current!.y,
        };
      }
      return {
        ...prev,
        points: [...prev.points, pt],
      };
    });
  };

  const finishStroke = () => {
    if (!isDrawingRef.current) return;
    isDrawingRef.current = false;
    startPtRef.current = null;
    setDraftAction((current) => {
      if (!current) return null;
      const isValid =
        current.kind === 'brush'
          ? current.points.length > 0
          : Math.abs(current.w) >= 4 && Math.abs(current.h) >= 4;
      if (isValid) {
        setActions((prev) => [...prev, current]);
        setRedoStack([]);
      }
      return null;
    });
  };

  const exportBlob = async (): Promise<Blob | null> => {
    const canvas = canvasRef.current;
    if (!canvas) return null;
    return new Promise((resolve) => canvas.toBlob((b) => resolve(b), 'image/png'));
  };

  const handleDownload = async () => {
    const blob = await exportBlob();
    if (!blob || !file) return;
    downloadBlob(blob, `${getBaseName(file.name)}-redacted.png`);
  };

  const handleCopy = async () => {
    const blob = await exportBlob();
    if (!blob) return;
    const ok = await copyImageBlobToClipboard(blob);
    if (ok) {
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    }
  };

  const handleReset = () => {
    if (imgUrlRef.current) URL.revokeObjectURL(imgUrlRef.current);
    imgUrlRef.current = null;
    filteredCacheRef.current.clear();
    setFile(null);
    setImageEl(null);
    setActions([]);
    setRedoStack([]);
    setDraftAction(null);
  };

  if (!file || !imageEl) {
    return (
      <div className="mx-auto max-w-3xl">
        <FileDropArea
          accept="image/png,image/jpeg,image/webp"
          onFiles={loadFiles}
          title={t.common.dropOrClick}
          subtitle={
            locale === 'zh'
              ? '适合身份证、聊天记录、订单截图脱敏 · 支持矩形框选与自由涂抹 · 无损导出 PNG'
              : 'Perfect for redacting IDs, chat logs, and receipts · Box select or brush paint · Lossless PNG export'
          }
        />
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      {/* Interactive Redaction Canvas */}
      <div className="lg:col-span-8">
        <div className="zd-panel p-4 sm:p-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <p className="text-xs font-medium text-slate-600 dark:text-slate-300">
                {t.tools.privacyBlur.dragHint}
              </p>
              {actions.length > 0 && (
                <span className="rounded-md bg-blue-500/10 px-2 py-0.5 font-mono text-[11px] font-medium text-blue-700 dark:text-blue-300">
                  {replaceTemplate(t.tools.privacyBlur.regionsCount, { count: actions.length })}
                </span>
              )}
            </div>

            <div className="flex items-center gap-1.5">
              <button
                type="button"
                disabled={actions.length === 0}
                onClick={undo}
                title={`${t.common.undo} (Ctrl+Z)`}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-900/[0.08] bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-200/70 disabled:opacity-40 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
              >
                <Undo2 className="h-3.5 w-3.5" />
                <span>{t.common.undo}</span>
              </button>
              <button
                type="button"
                disabled={redoStack.length === 0}
                onClick={redo}
                title={`${t.common.redo} (Ctrl+Shift+Z)`}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-900/[0.08] bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-200/70 disabled:opacity-40 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
              >
                <Redo2 className="h-3.5 w-3.5" />
              </button>
              <button
                type="button"
                disabled={actions.length === 0}
                onClick={() => {
                  setActions([]);
                  setRedoStack([]);
                }}
                title={t.common.clear}
                className="inline-flex items-center gap-1 rounded-lg border border-slate-900/[0.08] bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-rose-500/10 hover:text-rose-600 disabled:opacity-40 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-300 dark:hover:text-rose-400"
              >
                <Trash2 className="h-3.5 w-3.5" />
              </button>
            </div>
          </div>

          <div className="checkerboard flex min-h-[340px] items-center justify-center overflow-hidden rounded-xl border border-slate-900/[0.08] p-2 dark:border-white/[0.08]">
            <canvas
              ref={canvasRef}
              onPointerDown={handlePointerDown}
              onPointerMove={handlePointerMove}
              onPointerUp={finishStroke}
              onPointerCancel={finishStroke}
              className="max-h-[580px] max-w-full cursor-crosshair touch-none rounded shadow-sm"
            />
          </div>
        </div>
      </div>

      {/* Right Redaction Controls */}
      <div className="space-y-4 lg:col-span-4">
        <div className="zd-panel space-y-5 p-5">
          {/* Mode: Box vs Brush */}
          <div>
            <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
              {t.tools.privacyBlur.toolLabel}
            </p>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => setMode('rect')}
                className={`inline-flex items-center justify-center gap-1.5 rounded-xl border px-3 py-2.5 text-xs font-semibold transition-colors ${
                  mode === 'rect'
                    ? 'border-blue-600 bg-blue-600 text-white dark:border-blue-500 dark:bg-blue-500'
                    : 'border-slate-900/[0.08] bg-well-light/70 text-slate-700 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                }`}
              >
                <Square className="h-3.5 w-3.5" />
                <span>{t.tools.privacyBlur.modeRect}</span>
              </button>
              <button
                type="button"
                onClick={() => setMode('brush')}
                className={`inline-flex items-center justify-center gap-1.5 rounded-xl border px-3 py-2.5 text-xs font-semibold transition-colors ${
                  mode === 'brush'
                    ? 'border-blue-600 bg-blue-600 text-white dark:border-blue-500 dark:bg-blue-500'
                    : 'border-slate-900/[0.08] bg-well-light/70 text-slate-700 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                }`}
              >
                <Paintbrush className="h-3.5 w-3.5" />
                <span>{t.tools.privacyBlur.modeBrush}</span>
              </button>
            </div>
          </div>

          {/* Effect Type */}
          <div>
            <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
              {t.tools.privacyBlur.effectLabel}
            </p>
            <div className="grid grid-cols-3 gap-1.5">
              {(
                [
                  { id: 'mosaic', label: t.tools.privacyBlur.effectMosaic },
                  { id: 'blur', label: t.tools.privacyBlur.effectBlur },
                  { id: 'solid', label: t.tools.privacyBlur.effectSolid },
                ] as const
              ).map((eff) => (
                <button
                  key={eff.id}
                  type="button"
                  onClick={() => setEffect(eff.id)}
                  className={`rounded-lg border px-2 py-2 text-xs font-medium transition-colors ${
                    effect === eff.id
                      ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:border-blue-400 dark:bg-blue-500/20 dark:text-blue-300'
                      : 'border-slate-900/[0.08] bg-well-light/70 text-slate-700 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                  }`}
                >
                  {eff.label}
                </button>
              ))}
            </div>
          </div>

          {/* Sliders */}
          {effect !== 'solid' && (
            <div>
              <div className="mb-1 flex justify-between text-xs">
                <span className="font-medium text-slate-600 dark:text-slate-300">
                  {t.tools.privacyBlur.intensity}
                </span>
                <span className="font-mono tabular-nums text-slate-500">{strength}px</span>
              </div>
              <input
                type="range"
                min={6}
                max={42}
                value={strength}
                onChange={(e) => setStrength(Number(e.target.value))}
                className="zd-range"
              />
            </div>
          )}

          {mode === 'brush' && (
            <div>
              <div className="mb-1 flex justify-between text-xs">
                <span className="font-medium text-slate-600 dark:text-slate-300">
                  {t.tools.privacyBlur.brushSize}
                </span>
                <span className="font-mono tabular-nums text-slate-500">{brushSize}px</span>
              </div>
              <input
                type="range"
                min={12}
                max={90}
                value={brushSize}
                onChange={(e) => setBrushSize(Number(e.target.value))}
                className="zd-range"
              />
            </div>
          )}

          {/* Export Actions */}
          <div className="space-y-2 border-t border-slate-900/[0.07] pt-4 dark:border-white/[0.07]">
            <button
              type="button"
              onClick={() => void handleDownload()}
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-emerald-700 dark:bg-emerald-500 dark:hover:bg-emerald-600"
            >
              <Download className="h-4 w-4" />
              <span>{t.common.exportPng}</span>
            </button>
            <div className="grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={() => void handleCopy()}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-900/[0.08] bg-well-light px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
              >
                {copied ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-500" />
                    <span>{t.common.copied}</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    <span>{t.common.copy}</span>
                  </>
                )}
              </button>
              <button
                type="button"
                onClick={handleReset}
                className="inline-flex items-center justify-center gap-1.5 rounded-xl border border-slate-900/[0.08] bg-well-light px-3 py-2 text-xs font-medium text-slate-700 hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
              >
                <RefreshCw className="h-3.5 w-3.5" />
                <span>{t.common.reset}</span>
              </button>
            </div>
          </div>
        </div>
      </div>
    </div>
  );
}
