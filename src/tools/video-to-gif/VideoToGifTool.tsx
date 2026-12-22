import { useCallback, useRef, useState } from 'react';
import {
  AlertTriangle,
  Download,
  RefreshCw,
  Sparkles,
  XCircle,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import {
  isFFmpegLoaded,
  isNativeFFmpegAvailable,
  runFFmpegTask,
  VIDEO_LARGE_FILE_THRESHOLD,
} from '../../lib/ffmpeg';
import {
  downloadBlob,
  formatBytes,
  getBaseName,
  getFileExtension,
  replaceTemplate,
} from '../../lib/format';
import { FileDropArea } from '../../components/FileDropArea';
import { ProgressBar } from '../../components/ProgressBar';
import { MobileSaveToVaultButton } from '../../components/MobileSaveToVaultButton';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';

const WIDTH_OPTIONS = [
  { value: 320, label: '320px' },
  { value: 480, label: '480px' },
  { value: 640, label: '640px' },
  { value: 800, label: '800px' },
  { value: 0, label: 'Original' },
];

export default function VideoToGifTool({
  initialFiles,
  onConsumeInitialFiles,
}: ToolComponentProps) {
  const { t, locale } = useLanguage();
  const [file, setFile] = useState<File | null>(null);
  const [sourceUrl, setSourceUrl] = useState<string | null>(null);
  const [duration, setDuration] = useState<number>(0);

  const [startSec, setStartSec] = useState<number>(0);
  const [endSec, setEndSec] = useState<number>(5);
  const [fps, setFps] = useState<number>(15);
  const [width, setWidth] = useState<number>(480);

  const [gifBlob, setGifBlob] = useState<Blob | null>(null);
  const [gifUrl, setGifUrl] = useState<string | null>(null);
  const [gifMeta, setGifMeta] = useState<{ fps: number; clipLen: number }>({ fps: 15, clipLen: 5 });
  const [phase, setPhase] = useState<'idle' | 'loading-core' | 'encoding'>('idle');
  const [progress, setProgress] = useState<number>(0);
  const [error, setError] = useState<string | null>(null);

  const videoRef = useRef<HTMLVideoElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const urlsRef = useRef<{ src: string | null; gif: string | null }>({ src: null, gif: null });

  useUnmountCleanup(() => {
    abortRef.current?.abort();
    if (urlsRef.current.src) URL.revokeObjectURL(urlsRef.current.src);
    if (urlsRef.current.gif) URL.revokeObjectURL(urlsRef.current.gif);
  });

  const loadFiles = useCallback((incoming: File[]) => {
    const f = incoming[0];
    if (!f) return;
    if (urlsRef.current.src) URL.revokeObjectURL(urlsRef.current.src);
    if (urlsRef.current.gif) URL.revokeObjectURL(urlsRef.current.gif);

    const url = URL.createObjectURL(f);
    urlsRef.current = { src: url, gif: null };
    setFile(f);
    setSourceUrl(url);
    setDuration(0);
    setStartSec(0);
    setEndSec(5);
    setGifBlob(null);
    setGifUrl(null);
    setError(null);
  }, []);

  useInitialFiles(initialFiles, onConsumeInitialFiles, loadFiles);

  const handleLoadedMetadata = () => {
    const dur = videoRef.current?.duration;
    if (dur && Number.isFinite(dur)) {
      const rounded = Math.round(dur * 10) / 10;
      setDuration(rounded);
      setStartSec(0);
      setEndSec(Math.min(rounded, 6));
    }
  };

  const setStartFromPlayer = () => {
    if (!videoRef.current) return;
    const cur = Math.round(videoRef.current.currentTime * 10) / 10;
    setStartSec(cur);
    if (cur >= endSec) {
      setEndSec(Math.min(duration || cur + 3, Math.round((cur + 3) * 10) / 10));
    }
  };

  const setEndFromPlayer = () => {
    if (!videoRef.current) return;
    const cur = Math.round(videoRef.current.currentTime * 10) / 10;
    if (cur > startSec) {
      setEndSec(cur);
    }
  };

  const clipLen = Math.max(0.2, Math.round((endSec - startSec) * 10) / 10);

  const handleConvert = async () => {
    if (!file) return;
    setError(null);
    setGifBlob(null);
    if (urlsRef.current.gif) {
      URL.revokeObjectURL(urlsRef.current.gif);
      urlsRef.current.gif = null;
      setGifUrl(null);
    }

    const controller = new AbortController();
    abortRef.current = controller;

    const ext = getFileExtension(file.name) || 'mp4';
    const snapFps = fps;
    const snapClipLen = clipLen;
    const inputName = `input.${ext}`;
    const outputName = 'output.gif';

    const scalePart = width > 0 ? `,scale=${width}:-1:flags=lanczos` : '';
    const vf = `fps=${snapFps}${scalePart},split[s0][s1];[s0]palettegen=max_colors=256:stats_mode=diff[p];[s1][p]paletteuse=dither=bayer:bayer_scale=5`;

    const args = [
      '-ss',
      String(Math.max(0, startSec)),
      '-t',
      String(snapClipLen),
      '-i',
      inputName,
      '-vf',
      vf,
      '-loop',
      '0',
      outputName,
    ];

    setProgress(0);
    setPhase(isFFmpegLoaded() ? 'encoding' : 'loading-core');

    try {
      const result = await runFFmpegTask({
        inputs: [{ name: inputName, file }],
        args,
        outputName,
        outputMime: 'image/gif',
        signal: controller.signal,
        onLoadProgress: (pct) => {
          setPhase('loading-core');
          setProgress(pct);
          if (pct >= 100) {
            setPhase('encoding');
            setProgress(0);
          }
        },
        onProgress: (pct) => {
          setPhase('encoding');
          setProgress(pct);
        },
      });

      if (controller.signal.aborted) return;
      const url = URL.createObjectURL(result);
      urlsRef.current.gif = url;
      setGifMeta({ fps: snapFps, clipLen: snapClipLen });
      setGifBlob(result);
      setGifUrl(url);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        setError(null);
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setPhase('idle');
      abortRef.current = null;
    }
  };

  const handleReset = () => {
    abortRef.current?.abort();
    if (urlsRef.current.src) URL.revokeObjectURL(urlsRef.current.src);
    if (urlsRef.current.gif) URL.revokeObjectURL(urlsRef.current.gif);
    urlsRef.current = { src: null, gif: null };
    setFile(null);
    setSourceUrl(null);
    setGifBlob(null);
    setGifUrl(null);
    setError(null);
    setPhase('idle');
  };

  if (!file || !sourceUrl) {
    return (
      <div className="mx-auto max-w-3xl">
        <FileDropArea
          accept="video/mp4,video/webm,video/quicktime,video/*"
          onFiles={loadFiles}
          title={t.common.dropOrClick}
          subtitle={t.tools.videoToGif.paletteNote}
        />
      </div>
    );
  }

  const isRunning = phase !== 'idle';

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      {/* Left Video Source + Generated GIF */}
      <div className="space-y-5 lg:col-span-8">
        {!isNativeFFmpegAvailable() && file.size > VIDEO_LARGE_FILE_THRESHOLD && (
          <div className="flex items-start gap-2.5 rounded-2xl border border-amber-500/30 bg-amber-500/[0.08] p-4 text-xs text-amber-800 dark:text-amber-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              {replaceTemplate(t.common.fileTooLargeVideo, {
                size: formatBytes(file.size),
              })}
            </span>
          </div>
        )}

        <div className="zd-panel p-4 sm:p-5">
          <div className="mb-3 flex items-center justify-between">
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold text-slate-900 dark:text-white">
                {file.name}
              </p>
              <p className="font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400">
                {formatBytes(file.size)}
                {duration > 0 ? ` · ${duration.toFixed(1)}s` : ''}
              </p>
            </div>
            <button
              type="button"
              disabled={isRunning}
              onClick={handleReset}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-900/[0.08] bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-300"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>{t.common.reset}</span>
            </button>
          </div>

          <div className="overflow-hidden rounded-xl border border-slate-900/[0.08] bg-black dark:border-white/[0.08]">
            <video
              ref={videoRef}
              src={sourceUrl}
              controls
              playsInline
              onLoadedMetadata={handleLoadedMetadata}
              className="max-h-[380px] w-full"
            />
          </div>

          {isRunning && (
            <div className="mt-4 rounded-xl border border-blue-500/20 bg-blue-500/[0.05] p-4">
              <div className="flex items-start justify-between gap-4">
                <div className="flex-1">
                  <ProgressBar
                    percent={progress}
                    label={
                      phase === 'loading-core'
                        ? t.common.ffmpegLoading
                        : t.tools.videoToGif.converting
                    }
                  />
                </div>
                <button
                  type="button"
                  onClick={() => abortRef.current?.abort()}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-xs font-medium text-rose-600 dark:text-rose-400"
                >
                  <XCircle className="h-3.5 w-3.5" />
                  <span>{t.common.cancel}</span>
                </button>
              </div>
            </div>
          )}

          {error && (
            <div className="mt-4 rounded-xl border border-rose-500/30 bg-rose-500/[0.07] p-3.5 text-xs text-rose-700 dark:text-rose-300">
              {t.common.errorPrefix}: {error}
            </div>
          )}
        </div>

        {/* Result GIF Preview */}
        {gifUrl && gifBlob && (
          <div className="zd-panel p-4 sm:p-5">
            <div className="mb-3 flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-sm font-semibold text-slate-900 dark:text-white">
                  {locale === 'zh' ? '生成的 GIF 预览' : 'Generated GIF Preview'}
                </h2>
                <p className="font-mono text-xs tabular-nums text-emerald-600 dark:text-emerald-400">
                  {formatBytes(gifBlob.size)} · {gifMeta.fps} FPS · {gifMeta.clipLen}s
                </p>
              </div>
              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={() => downloadBlob(gifBlob, `${getBaseName(file.name)}.gif`)}
                  className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-emerald-700 dark:bg-emerald-500 dark:hover:bg-emerald-600"
                >
                  <Download className="h-4 w-4" />
                  <span>{t.common.download} GIF</span>
                </button>
                <MobileSaveToVaultButton
                  sourceToolId="video-to-gif"
                  blob={gifBlob}
                  filename={`${getBaseName(file.name)}.gif`}
                />
              </div>
            </div>
            <div className="checkerboard flex items-center justify-center overflow-hidden rounded-xl border border-slate-900/[0.08] p-3 dark:border-white/[0.08]">
              <img
                src={gifUrl}
                alt="Generated animated GIF"
                className="max-h-[400px] rounded-lg object-contain shadow-sm"
              />
            </div>
          </div>
        )}
      </div>

      {/* Right GIF Trim & Palette Controls */}
      <div className="space-y-4 lg:col-span-4">
        <div className="zd-panel space-y-5 p-5">
          {/* Start & End Trim */}
          <div className="space-y-3">
            <div className="grid grid-cols-2 gap-3">
              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                    {t.tools.videoToGif.startTime}
                  </label>
                  <button
                    type="button"
                    disabled={isRunning}
                    onClick={setStartFromPlayer}
                    className="text-[10px] font-medium text-blue-600 hover:underline disabled:opacity-40 dark:text-blue-400"
                  >
                    {t.tools.videoToGif.setFromPlayer}
                  </button>
                </div>
                <input
                  type="number"
                  min={0}
                  max={Math.max(0, endSec - 0.2)}
                  step={0.1}
                  value={startSec}
                  disabled={isRunning}
                  onChange={(e) => {
                    const val = Number(e.target.value);
                    if (!Number.isFinite(val)) return;
                    const maxStart = Math.max(0, endSec - 0.2);
                    setStartSec(Math.max(0, Math.min(maxStart, val)));
                  }}
                  className="w-full rounded-xl border border-slate-900/10 bg-well-light px-3 py-2 font-mono text-xs text-slate-900 dark:border-white/10 dark:bg-well-dark dark:text-white"
                />
              </div>

              <div>
                <div className="mb-1 flex items-center justify-between">
                  <label className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                    {t.tools.videoToGif.endTime}
                  </label>
                  <button
                    type="button"
                    disabled={isRunning}
                    onClick={setEndFromPlayer}
                    className="text-[10px] font-medium text-blue-600 hover:underline disabled:opacity-40 dark:text-blue-400"
                  >
                    {t.tools.videoToGif.setFromPlayer}
                  </button>
                </div>
                <input
                  type="number"
                  min={startSec + 0.2}
                  max={duration || 600}
                  step={0.1}
                  value={endSec}
                  disabled={isRunning}
                  onChange={(e) => {
                    const val = Number(e.target.value);
                    if (!Number.isFinite(val)) return;
                    const maxEnd = duration > 0 ? duration : 600;
                    setEndSec(Math.min(maxEnd, Math.max(startSec + 0.2, val)));
                  }}
                  className="w-full rounded-xl border border-slate-900/10 bg-well-light px-3 py-2 font-mono text-xs text-slate-900 dark:border-white/10 dark:bg-well-dark dark:text-white"
                />
              </div>
            </div>

            <div className="flex items-center justify-between text-xs text-slate-500 dark:text-slate-400">
              <span className="font-mono tabular-nums">
                {replaceTemplate(t.tools.videoToGif.clipDuration, { sec: clipLen })}
              </span>
              {duration > 0 && (
                <span className="font-mono text-[11px]">/ {duration.toFixed(1)}s</span>
              )}
            </div>

            {clipLen > 15 && (
              <p className="rounded-lg bg-amber-500/10 px-2.5 py-2 text-[11px] text-amber-700 dark:text-amber-300">
                {t.tools.videoToGif.longClipWarn}
              </p>
            )}
          </div>

          {/* FPS Slider */}
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                {t.tools.videoToGif.fpsLabel}
              </span>
              <span className="rounded-md bg-blue-500/10 px-2 py-0.5 font-mono text-xs font-semibold tabular-nums text-blue-700 dark:text-blue-300">
                {fps} FPS
              </span>
            </div>
            <input
              type="range"
              min={8}
              max={24}
              value={fps}
              disabled={isRunning}
              onChange={(e) => setFps(Number(e.target.value))}
              className="zd-range"
            />
            <div className="mt-1 flex justify-between font-mono text-[10px] text-slate-400">
              <span>8</span>
              <span>15</span>
              <span>24</span>
            </div>
          </div>

          {/* Width Selector */}
          <div>
            <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
              {t.tools.videoToGif.widthLabel}
            </p>
            <div className="grid grid-cols-3 gap-1.5">
              {WIDTH_OPTIONS.map((opt) => (
                <button
                  key={opt.value}
                  type="button"
                  disabled={isRunning}
                  onClick={() => setWidth(opt.value)}
                  className={`rounded-lg border px-2 py-1.5 font-mono text-[11px] font-medium transition-colors ${
                    width === opt.value
                      ? 'border-blue-600 bg-blue-600 text-white dark:border-blue-500 dark:bg-blue-500'
                      : 'border-slate-900/[0.08] bg-well-light/70 text-slate-700 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                  }`}
                >
                  {opt.value === 0 ? (locale === 'zh' ? '原宽' : 'Original') : opt.label}
                </button>
              ))}
            </div>
          </div>

          <p className="text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
            {t.tools.videoToGif.paletteNote}
          </p>

          <button
            type="button"
            disabled={isRunning}
            onClick={() => void handleConvert()}
            className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-3 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-blue-700 disabled:opacity-50 dark:bg-blue-500 dark:hover:bg-blue-600"
          >
            <Sparkles className="h-4 w-4" />
            <span>{t.tools.videoToGif.convertBtn}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
