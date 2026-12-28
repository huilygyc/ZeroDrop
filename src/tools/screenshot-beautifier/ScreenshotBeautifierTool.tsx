import { useCallback, useEffect, useRef, useState } from 'react';
import { Check, Copy, Download, RefreshCw } from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import {
  copyImageBlobToClipboard,
  downloadBlob,
  getBaseName,
} from '../../lib/format';
import { FileDropArea } from '../../components/FileDropArea';
import { MobileSaveToVaultButton } from '../../components/MobileSaveToVaultButton';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';

type FrameStyle = 'none' | 'mac-dark' | 'mac-light' | 'glass';
type AspectPreset = 'auto' | '16:9' | '4:3' | '1:1' | '2:1';

interface BgPreset {
  id: string;
  name: string;
  stops: [string, string, string?];
  angleDeg: number;
}

const STUDIO_BACKGROUNDS: BgPreset[] = [
  { id: 'obsidian', name: 'Obsidian', stops: ['#0F172A', '#1E293B', '#090D16'], angleDeg: 135 },
  { id: 'cobalt', name: 'Cobalt', stops: ['#1D4ED8', '#2563EB', '#0EA5E9'], angleDeg: 135 },
  { id: 'aurora', name: 'Aurora', stops: ['#0F766E', '#10B981', '#0EA5E9'], angleDeg: 135 },
  { id: 'sequoia', name: 'Sequoia', stops: ['#BE123C', '#EA580C', '#F59E0B'], angleDeg: 130 },
  { id: 'iris', name: 'Iris', stops: ['#4F46E5', '#7C3AED', '#EC4899'], angleDeg: 135 },
  { id: 'silver', name: 'Studio Gray', stops: ['#E2E8F0', '#F1F5F9', '#CBD5E1'], angleDeg: 145 },
  { id: 'midnight', name: 'Carbon', stops: ['#111318', '#1F2430'], angleDeg: 160 },
  { id: 'chalk', name: 'Pure Light', stops: ['#FFFFFF', '#F3F4F6'], angleDeg: 180 },
];

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
) {
  const radius = Math.min(r, w / 2, h / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

export default function ScreenshotBeautifierTool({
  initialFiles,
  onConsumeInitialFiles,
}: ToolComponentProps) {
  const { t, locale } = useLanguage();
  const [file, setFile] = useState<File | null>(null);
  const [imageEl, setImageEl] = useState<HTMLImageElement | null>(null);

  const [bgId, setBgId] = useState<string>('cobalt');
  const [padding, setPadding] = useState<number>(72);
  const [radius, setRadius] = useState<number>(16);
  const [shadow, setShadow] = useState<number>(60);
  const [aspect, setAspect] = useState<AspectPreset>('auto');
  const [frameStyle, setFrameStyle] = useState<FrameStyle>('mac-dark');
  const [insetFrame, setInsetFrame] = useState<boolean>(true);
  const [windowTitle, setWindowTitle] = useState<string>('');
  const [copied, setCopied] = useState(false);
  const [exporting, setExporting] = useState(false);
  const [loadError, setLoadError] = useState<string | null>(null);

  const previewCanvasRef = useRef<HTMLCanvasElement>(null);
  const imgUrlRef = useRef<string | null>(null);
  const loadSeqRef = useRef(0);
  const unmountedRef = useRef(false);

  useUnmountCleanup(() => {
    unmountedRef.current = true;
    loadSeqRef.current++;
    if (imgUrlRef.current) URL.revokeObjectURL(imgUrlRef.current);
  });

  const loadFiles = useCallback(
    (incoming: File[]) => {
      const f = incoming.find(
        (cand) =>
          cand.type.startsWith('image/') ||
          /\.(png|jpe?g|webp|bmp|gif|avif|svg)$/i.test(cand.name)
      );
      if (!f) {
        if (incoming.length > 0) {
          setLoadError(
            locale === 'zh'
              ? '请选择有效的图片文件（PNG / JPG / WebP）。'
              : 'Please select a valid image file (PNG / JPG / WebP).'
          );
        }
        return;
      }

      const seq = ++loadSeqRef.current;
      setLoadError(null);
      const url = URL.createObjectURL(f);

      const img = new Image();
      img.onload = () => {
        if (unmountedRef.current || seq !== loadSeqRef.current) {
          URL.revokeObjectURL(url);
          return;
        }
        const prevUrl = imgUrlRef.current;
        imgUrlRef.current = url;
        setFile(f);
        setImageEl(img);
        if (prevUrl) setTimeout(() => URL.revokeObjectURL(prevUrl), 200);
      };
      img.onerror = () => {
        URL.revokeObjectURL(url);
        if (unmountedRef.current || seq !== loadSeqRef.current) return;
        setLoadError(
          locale === 'zh'
            ? '图片加载失败，文件可能已损坏或当前浏览器不支持该格式。'
            : 'Failed to decode image. The file may be corrupted or unsupported.'
        );
      };
      img.src = url;
    },
    [locale]
  );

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

  const renderToCanvas = useCallback(
    (canvas: HTMLCanvasElement, scale = 1) => {
      if (!imageEl) return;
      const imgW = imageEl.naturalWidth;
      const imgH = imageEl.naturalHeight;

      // Normalize baseline padding/titlebar relative to image width so tiny & 4K screenshots both look balanced
      const baseUnit = Math.max(800, Math.min(2200, imgW));
      const factor = (baseUnit / 1200) * scale;

      const pad = Math.round(padding * factor * 1.35);
      const rad = Math.round(radius * factor);
      const titleH = frameStyle === 'none' ? 0 : Math.round(40 * factor);

      const contentW = Math.round(imgW * scale);
      const contentH = Math.round(imgH * scale) + titleH;

      let canvasW = contentW + pad * 2;
      let canvasH = contentH + pad * 2;

      if (aspect !== 'auto') {
        const [aw, ah] = aspect.split(':').map(Number);
        const targetRatio = aw / ah;
        const currentRatio = canvasW / canvasH;
        if (currentRatio > targetRatio) {
          canvasH = Math.round(canvasW / targetRatio);
        } else {
          canvasW = Math.round(canvasH * targetRatio);
        }
      }

      const rw = Math.max(1, canvasW);
      const rh = Math.max(1, canvasH);
      if (canvas.width !== rw || canvas.height !== rh) {
        canvas.width = rw;
        canvas.height = rh;
      }

      const ctx = canvas.getContext('2d');
      if (!ctx) return;

      // 1. Studio Gradient Background
      const preset = STUDIO_BACKGROUNDS.find((b) => b.id === bgId) ?? STUDIO_BACKGROUNDS[0];
      const radAngle = (preset.angleDeg * Math.PI) / 180;
      const cx = canvasW / 2;
      const cy = canvasH / 2;
      const len = Math.hypot(canvasW, canvasH) / 2;
      const grad = ctx.createLinearGradient(
        cx - Math.cos(radAngle) * len,
        cy - Math.sin(radAngle) * len,
        cx + Math.cos(radAngle) * len,
        cy + Math.sin(radAngle) * len
      );
      if (preset.stops[2]) {
        grad.addColorStop(0, preset.stops[0]);
        grad.addColorStop(0.52, preset.stops[1]);
        grad.addColorStop(1, preset.stops[2]);
      } else {
        grad.addColorStop(0, preset.stops[0]);
        grad.addColorStop(1, preset.stops[1]);
      }
      ctx.fillStyle = grad;
      ctx.fillRect(0, 0, canvasW, canvasH);

      // Subtle optical highlight bloom
      const radial = ctx.createRadialGradient(
        canvasW * 0.2,
        canvasH * 0.15,
        0,
        canvasW * 0.2,
        canvasH * 0.15,
        Math.max(canvasW, canvasH) * 0.75
      );
      radial.addColorStop(0, 'rgba(255,255,255,0.16)');
      radial.addColorStop(1, 'rgba(255,255,255,0)');
      ctx.fillStyle = radial;
      ctx.fillRect(0, 0, canvasW, canvasH);

      const boxX = Math.round((canvasW - contentW) / 2);
      const boxY = Math.round((canvasH - contentH) / 2);

      // Optional Glass Inset Bezel behind card
      if (insetFrame && pad > 8) {
        const bezel = Math.round(10 * factor);
        ctx.save();
        drawRoundedRectPath(
          ctx,
          boxX - bezel,
          boxY - bezel,
          contentW + bezel * 2,
          contentH + bezel * 2,
          rad + bezel * 0.65
        );
        ctx.fillStyle = 'rgba(255, 255, 255, 0.16)';
        ctx.fill();
        ctx.lineWidth = Math.max(1, 1.5 * factor);
        ctx.strokeStyle = 'rgba(255, 255, 255, 0.28)';
        ctx.stroke();
        ctx.restore();
      }

      // 2. Drop Shadow
      if (shadow > 0) {
        ctx.save();
        drawRoundedRectPath(ctx, boxX, boxY, contentW, contentH, rad);
        ctx.shadowColor = `rgba(0, 0, 0, ${(shadow / 100) * 0.55})`;
        ctx.shadowBlur = Math.round((shadow / 100) * 85 * factor);
        ctx.shadowOffsetY = Math.round((shadow / 100) * 32 * factor);
        ctx.fillStyle = frameStyle === 'mac-light' ? '#F3F4F6' : '#0F1115';
        ctx.fill();
        ctx.restore();
      }

      // 3. Clipped Card Container (Titlebar + Screenshot)
      ctx.save();
      drawRoundedRectPath(ctx, boxX, boxY, contentW, contentH, rad);
      ctx.clip();

      if (frameStyle !== 'none') {
        if (frameStyle === 'mac-dark') {
          ctx.fillStyle = '#1B1E26';
        } else if (frameStyle === 'mac-light') {
          ctx.fillStyle = '#F3F4F6';
        } else {
          ctx.fillStyle = 'rgba(15, 17, 21, 0.72)';
        }
        ctx.fillRect(boxX, boxY, contentW, titleH);

        // macOS traffic lights
        const dotR = Math.max(3, Math.round(6 * factor));
        const dotY = boxY + Math.round(titleH / 2);
        const startX = boxX + Math.round(18 * factor);
        const gap = Math.round(20 * factor);
        const dotColors = ['#FF5F56', '#FFBD2E', '#27C93F'];
        dotColors.forEach((col, i) => {
          ctx.beginPath();
          ctx.arc(startX + i * gap, dotY, dotR, 0, Math.PI * 2);
          ctx.fillStyle = col;
          ctx.fill();
        });

        // Optional Window Title
        if (windowTitle.trim()) {
          ctx.fillStyle =
            frameStyle === 'mac-light' ? 'rgba(15, 23, 42, 0.65)' : 'rgba(255, 255, 255, 0.68)';
          ctx.font = `500 ${Math.round(13 * factor)}px "Inter", system-ui, sans-serif`;
          ctx.textAlign = 'center';
          ctx.textBaseline = 'middle';
          ctx.fillText(windowTitle.trim(), boxX + contentW / 2, dotY);
        }

        // Hairline separator below titlebar
        ctx.fillStyle =
          frameStyle === 'mac-light' ? 'rgba(15, 23, 42, 0.08)' : 'rgba(255, 255, 255, 0.08)';
        ctx.fillRect(boxX, boxY + titleH - 1, contentW, Math.max(1, factor));
      }

      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      ctx.drawImage(imageEl, boxX, boxY + titleH, contentW, Math.round(imgH * scale));
      ctx.restore();

      // Subtle hairline outer border on screenshot frame
      ctx.save();
      drawRoundedRectPath(ctx, boxX, boxY, contentW, contentH, rad);
      ctx.lineWidth = Math.max(1, 1.2 * factor);
      ctx.strokeStyle =
        frameStyle === 'mac-light' ? 'rgba(15, 23, 42, 0.12)' : 'rgba(255, 255, 255, 0.14)';
      ctx.stroke();
      ctx.restore();
    },
    [aspect, bgId, frameStyle, imageEl, insetFrame, padding, radius, shadow, windowTitle]
  );

  // Live preview render (capped at <= 1000px & rAF-coalesced for 60 FPS slider response; export stays full/2x!)
  useEffect(() => {
    if (!previewCanvasRef.current || !imageEl) return;
    const rafId = requestAnimationFrame(() => {
      const c = previewCanvasRef.current;
      if (!c || !imageEl) return;
      const previewScale = Math.min(1, 1000 / Math.max(1, imageEl.naturalWidth, imageEl.naturalHeight));
      renderToCanvas(c, previewScale);
    });
    return () => cancelAnimationFrame(rafId);
  }, [imageEl, renderToCanvas]);

  const exportHighResBlob = async (): Promise<Blob | null> => {
    if (!imageEl) return null;
    const exportCanvas = document.createElement('canvas');
    try {
      const imgW = imageEl.naturalWidth;
      const imgH = imageEl.naturalHeight;
      // Keep crisp native resolution (or upscale small screenshots 2x), while capping
      // total dimensions safely under 8192px & 33MP so tall mobile screenshots never OOM
      let scale = imgW < 900 && imgH < 3000 ? 2 : 1;

      const baseUnit = Math.max(800, Math.min(2200, imgW));
      const baseFactor = baseUnit / 1200;
      const estPad = Math.round(padding * baseFactor * 1.35);
      const estTitleH = frameStyle === 'none' ? 0 : Math.round(40 * baseFactor);
      let estW = imgW + estPad * 2;
      let estH = imgH + estTitleH + estPad * 2;
      if (aspect !== 'auto') {
        const [aw, ah] = aspect.split(':').map(Number);
        const targetRatio = aw / ah;
        if (estW / estH > targetRatio) estH = Math.round(estW / targetRatio);
        else estW = Math.round(estH * targetRatio);
      }
      const maxSideScale = 8192 / Math.max(1, estW, estH);
      const maxAreaScale = Math.sqrt(33_000_000 / Math.max(1, estW * estH));
      scale = Math.min(scale, maxSideScale, maxAreaScale);

      renderToCanvas(exportCanvas, scale);
      return await new Promise<Blob | null>((resolve) => {
        exportCanvas.toBlob((blob) => resolve(blob), 'image/png');
      });
    } finally {
      exportCanvas.width = 0;
      exportCanvas.height = 0;
    }
  };

  const handleDownload = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const blob = await exportHighResBlob();
      if (!blob || !file) return;
      downloadBlob(blob, `${getBaseName(file.name)}-beautified.png`);
    } finally {
      if (!unmountedRef.current) setExporting(false);
    }
  };

  const handleCopy = async () => {
    if (exporting) return;
    setExporting(true);
    try {
      const blob = await exportHighResBlob();
      if (!blob) return;
      const ok = await copyImageBlobToClipboard(blob);
      if (ok && !unmountedRef.current) {
        setCopied(true);
        setTimeout(() => setCopied(false), 1800);
      }
    } finally {
      if (!unmountedRef.current) setExporting(false);
    }
  };

  const handleReset = () => {
    loadSeqRef.current++;
    if (imgUrlRef.current) URL.revokeObjectURL(imgUrlRef.current);
    imgUrlRef.current = null;
    setFile(null);
    setImageEl(null);
    setLoadError(null);
  };

  if (!file || !imageEl) {
    return (
      <div className="mx-auto max-w-3xl space-y-3">
        <FileDropArea
          accept="image/png,image/jpeg,image/webp"
          onFiles={loadFiles}
          title={t.tools.screenshotBeautifier.pasteHint}
          subtitle={
            locale === 'zh'
              ? '自动套上高质感渐变背景、圆角、阴影与 macOS 窗口栏，一键复制或导出高清 PNG'
              : 'Wrap any screenshot in a studio gradient, rounded corners, realistic shadow, and optional macOS chrome'
          }
        />
        {loadError && (
          <div className="rounded-xl border border-rose-500/30 bg-rose-500/[0.08] px-4 py-3 text-xs font-medium text-rose-700 dark:text-rose-300">
            {loadError}
          </div>
        )}
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      {/* Live Canvas Preview */}
      <div className="lg:col-span-8">
        <div className="zd-panel flex flex-col p-4 sm:p-5">
          <div className="mb-3 flex items-center justify-between">
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold text-slate-900 dark:text-white">
                {file.name}
              </p>
              <p className="font-mono text-xs text-slate-500 dark:text-slate-400">
                {imageEl.naturalWidth}×{imageEl.naturalHeight} px
              </p>
            </div>
            <button
              type="button"
              onClick={handleReset}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-900/[0.08] bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-300"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>{t.common.reset}</span>
            </button>
          </div>

          <div className="checkerboard flex min-h-[340px] w-full items-center justify-center overflow-hidden rounded-xl border border-slate-900/[0.08] p-4 dark:border-white/[0.08]">
            <canvas
              ref={previewCanvasRef}
              className="max-h-[560px] max-w-full rounded-lg object-contain shadow-md"
            />
          </div>
        </div>
      </div>

      {/* Controls Inspector */}
      <div className="space-y-4 lg:col-span-4">
        <div className="zd-panel space-y-5 p-5">
          {/* Studio Background Swatches */}
          <div>
            <p className="mb-2.5 text-xs font-semibold text-slate-700 dark:text-slate-200">
              {t.tools.screenshotBeautifier.background}
            </p>
            <div className="grid grid-cols-4 gap-2">
              {STUDIO_BACKGROUNDS.map((bg) => (
                <button
                  key={bg.id}
                  type="button"
                  onClick={() => setBgId(bg.id)}
                  title={bg.name}
                  style={{
                    backgroundImage: bg.stops[2]
                      ? `linear-gradient(${bg.angleDeg}deg, ${bg.stops[0]}, ${bg.stops[1]}, ${bg.stops[2]})`
                      : `linear-gradient(${bg.angleDeg}deg, ${bg.stops[0]}, ${bg.stops[1]})`,
                  }}
                  className={`h-9 rounded-xl border transition-transform ${
                    bgId === bg.id
                      ? 'scale-105 border-white ring-2 ring-blue-500'
                      : 'border-slate-900/15 hover:scale-[1.03] dark:border-white/15'
                  }`}
                />
              ))}
            </div>
          </div>

          {/* Window Chrome Style */}
          <div>
            <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
              {t.tools.screenshotBeautifier.windowFrame}
            </p>
            <div className="grid grid-cols-2 gap-1.5">
              {(
                [
                  { id: 'mac-dark', label: t.tools.screenshotBeautifier.frameMacDark },
                  { id: 'mac-light', label: t.tools.screenshotBeautifier.frameMacLight },
                  { id: 'glass', label: t.tools.screenshotBeautifier.frameGlass },
                  { id: 'none', label: t.tools.screenshotBeautifier.frameNone },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setFrameStyle(opt.id)}
                  className={`rounded-lg border px-2.5 py-1.5 text-xs font-medium transition-colors ${
                    frameStyle === opt.id
                      ? 'border-blue-600 bg-blue-600 text-white dark:border-blue-500 dark:bg-blue-500'
                      : 'border-slate-900/[0.08] bg-well-light/70 text-slate-700 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>

            {frameStyle !== 'none' && (
              <input
                type="text"
                value={windowTitle}
                onChange={(e) => setWindowTitle(e.target.value)}
                placeholder={t.tools.screenshotBeautifier.windowTitlePlaceholder}
                className="mt-2.5 w-full rounded-xl border border-slate-900/[0.09] bg-well-light px-3 py-2 text-xs text-slate-900 placeholder:text-slate-400 focus:border-blue-500 focus:outline-none dark:border-white/10 dark:bg-well-dark dark:text-white"
              />
            )}
          </div>

          {/* Aspect Ratio */}
          <div>
            <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
              {t.tools.screenshotBeautifier.aspectRatio}
            </p>
            <div className="grid grid-cols-5 gap-1.5">
              {(
                [
                  { id: 'auto', label: t.tools.screenshotBeautifier.auto },
                  { id: '16:9', label: '16:9' },
                  { id: '4:3', label: '4:3' },
                  { id: '1:1', label: '1:1' },
                  { id: '2:1', label: '2:1' },
                ] as const
              ).map((opt) => (
                <button
                  key={opt.id}
                  type="button"
                  onClick={() => setAspect(opt.id)}
                  className={`rounded-lg border px-1.5 py-1.5 font-mono text-[11px] font-medium transition-colors ${
                    aspect === opt.id
                      ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:border-blue-400 dark:bg-blue-500/20 dark:text-blue-300'
                      : 'border-slate-900/[0.08] bg-well-light/60 text-slate-600 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-400'
                  }`}
                >
                  {opt.label}
                </button>
              ))}
            </div>
          </div>

          {/* Sliders: Padding, Radius, Shadow */}
          <div className="space-y-3.5">
            <div>
              <div className="mb-1 flex justify-between text-xs">
                <span className="font-medium text-slate-600 dark:text-slate-300">
                  {t.tools.screenshotBeautifier.padding}
                </span>
                <span className="font-mono tabular-nums text-slate-500">{padding}px</span>
              </div>
              <input
                type="range"
                min={0}
                max={140}
                value={padding}
                onChange={(e) => setPadding(Number(e.target.value))}
                className="zd-range"
              />
            </div>

            <div>
              <div className="mb-1 flex justify-between text-xs">
                <span className="font-medium text-slate-600 dark:text-slate-300">
                  {t.tools.screenshotBeautifier.radius}
                </span>
                <span className="font-mono tabular-nums text-slate-500">{radius}px</span>
              </div>
              <input
                type="range"
                min={0}
                max={32}
                value={radius}
                onChange={(e) => setRadius(Number(e.target.value))}
                className="zd-range"
              />
            </div>

            <div>
              <div className="mb-1 flex justify-between text-xs">
                <span className="font-medium text-slate-600 dark:text-slate-300">
                  {t.tools.screenshotBeautifier.shadow}
                </span>
                <span className="font-mono tabular-nums text-slate-500">{shadow}%</span>
              </div>
              <input
                type="range"
                min={0}
                max={100}
                value={shadow}
                onChange={(e) => setShadow(Number(e.target.value))}
                className="zd-range"
              />
            </div>

            <label className="flex cursor-pointer items-center justify-between pt-1">
              <span className="text-xs font-medium text-slate-700 dark:text-slate-200">
                {t.tools.screenshotBeautifier.inset}
              </span>
              <input
                type="checkbox"
                checked={insetFrame}
                onChange={(e) => setInsetFrame(e.target.checked)}
                className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
              />
            </label>
          </div>

          {/* Export Buttons */}
          <div className="space-y-2 border-t border-slate-900/[0.07] pt-4 dark:border-white/[0.07]">
            <button
              type="button"
              disabled={exporting}
              onClick={() => void handleCopy()}
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-blue-700 disabled:opacity-50 dark:bg-blue-500 dark:hover:bg-blue-600"
            >
              {copied ? <Check className="h-4 w-4" /> : <Copy className="h-4 w-4" />}
              <span>{copied ? t.common.copied : t.common.copy}</span>
            </button>
            <button
              type="button"
              disabled={exporting}
              onClick={() => void handleDownload()}
              className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-emerald-700 disabled:opacity-50 dark:bg-emerald-500 dark:hover:bg-emerald-600"
            >
              <Download className="h-4 w-4" />
              <span>{t.common.exportPng}</span>
            </button>
            <MobileSaveToVaultButton
              sourceToolId="screenshot-beautifier"
              resetKey={`${file.name}-${file.size}-${bgId}-${padding}-${radius}-${shadow}-${aspect}-${frameStyle}-${insetFrame}-${windowTitle}`}
              className="w-full"
              getFiles={async () => {
                const blob = await exportHighResBlob();
                if (!blob || !file) return [];
                return [{ blob, filename: `${getBaseName(file.name)}-beautified.png` }];
              }}
            />
          </div>
        </div>
      </div>
    </div>
  );
}
