import { useCallback, useRef, useState } from 'react';
import {
  AlertTriangle,
  Download,
  Film,
  Play,
  RefreshCw,
  VolumeX,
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
  calcSavingsPercent,
  downloadBlob,
  formatBytes,
  formatSavingsLabel,
  getBaseName,
  getFileExtension,
  replaceTemplate,
} from '../../lib/format';
import { FileDropArea } from '../../components/FileDropArea';
import { ProgressBar } from '../../components/ProgressBar';
import { MobileSaveToVaultButton } from '../../components/MobileSaveToVaultButton';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';

type PresetId = 'small' | 'balanced' | 'high';
type ResolutionOpt = 0 | 1080 | 720 | 480;

const PRESET_CRF: Record<PresetId, number> = {
  small: 30,
  balanced: 25,
  high: 20,
};

export default function VideoCompressorTool({
  initialFiles,
  onConsumeInitialFiles,
}: ToolComponentProps) {
  const { t, locale } = useLanguage();
  const [file, setFile] = useState<File | null>(null);
  const [sourceUrl, setSourceUrl] = useState<string | null>(null);
  const [outputBlob, setOutputBlob] = useState<Blob | null>(null);
  const [outputUrl, setOutputUrl] = useState<string | null>(null);

  const [preset, setPreset] = useState<PresetId>('balanced');
  const [crf, setCrf] = useState<number>(25);
  const [resolution, setResolution] = useState<ResolutionOpt>(0);
  const [stripAudio, setStripAudio] = useState<boolean>(false);

  const [phase, setPhase] = useState<'idle' | 'loading-core' | 'encoding'>('idle');
  const [progress, setProgress] = useState<number>(0);
  const [error, setError] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const urlsRef = useRef<{ src: string | null; out: string | null }>({ src: null, out: null });

  useUnmountCleanup(() => {
    abortRef.current?.abort();
    if (urlsRef.current.src) URL.revokeObjectURL(urlsRef.current.src);
    if (urlsRef.current.out) URL.revokeObjectURL(urlsRef.current.out);
  });

  const loadFiles = useCallback((incoming: File[]) => {
    const f = incoming[0];
    if (!f) return;
    if (urlsRef.current.src) URL.revokeObjectURL(urlsRef.current.src);
    if (urlsRef.current.out) URL.revokeObjectURL(urlsRef.current.out);

    const url = URL.createObjectURL(f);
    urlsRef.current = { src: url, out: null };
    setFile(f);
    setSourceUrl(url);
    setOutputBlob(null);
    setOutputUrl(null);
    setError(null);
    setProgress(0);
    setPhase('idle');
  }, []);

  useInitialFiles(initialFiles, onConsumeInitialFiles, loadFiles);

  const applyPreset = (id: PresetId) => {
    setPreset(id);
    setCrf(PRESET_CRF[id]);
  };

  const handleCompress = async () => {
    if (!file) return;
    setError(null);
    setOutputBlob(null);
    if (urlsRef.current.out) {
      URL.revokeObjectURL(urlsRef.current.out);
      urlsRef.current.out = null;
      setOutputUrl(null);
    }

    const controller = new AbortController();
    abortRef.current = controller;

    const ext = getFileExtension(file.name) || 'mp4';
    const inputName = `input.${ext}`;
    const outputName = 'compressed.mp4';

    const args: string[] = ['-i', inputName];

    // Resolution scaling with guaranteed even dimensions for libx264
    if (resolution > 0) {
      args.push(
        '-vf',
        `scale=-2:'min(${resolution},ih)',pad=ceil(iw/2)*2:ceil(ih/2)*2`
      );
    } else {
      args.push('-vf', 'pad=ceil(iw/2)*2:ceil(ih/2)*2');
    }

    args.push(
      '-c:v',
      'libx264',
      '-crf',
      String(crf),
      '-preset',
      'veryfast',
      '-pix_fmt',
      'yuv420p',
      '-movflags',
      '+faststart'
    );

    if (stripAudio) {
      args.push('-an');
    } else {
      args.push('-c:a', 'aac', '-b:a', '128k');
    }

    args.push(outputName);

    setProgress(0);
    setPhase(isFFmpegLoaded() ? 'encoding' : 'loading-core');

    try {
      const result = await runFFmpegTask({
        inputs: [{ name: inputName, file }],
        args,
        outputName,
        outputMime: 'video/mp4',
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

      const outUrl = URL.createObjectURL(result);
      urlsRef.current.out = outUrl;
      setOutputBlob(result);
      setOutputUrl(outUrl);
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

  const handleCancel = () => {
    abortRef.current?.abort();
  };

  const handleReset = () => {
    abortRef.current?.abort();
    if (urlsRef.current.src) URL.revokeObjectURL(urlsRef.current.src);
    if (urlsRef.current.out) URL.revokeObjectURL(urlsRef.current.out);
    urlsRef.current = { src: null, out: null };
    setFile(null);
    setSourceUrl(null);
    setOutputBlob(null);
    setOutputUrl(null);
    setError(null);
    setPhase('idle');
    setProgress(0);
  };

  const handleDownload = () => {
    if (!outputBlob || !file) return;
    downloadBlob(outputBlob, `${getBaseName(file.name)}-compressed.mp4`);
  };

  if (!file || !sourceUrl) {
    return (
      <div className="mx-auto max-w-3xl">
        <FileDropArea
          accept="video/mp4,video/webm,video/quicktime,video/x-matroska,video/*"
          onFiles={loadFiles}
          title={t.common.dropOrClick}
          subtitle={
            locale === 'zh'
              ? '支持 MP4 / WebM / MOV · 基于单线程 FFmpeg.wasm 本地真实编码，文件绝不上传'
              : 'Supports MP4, WebM, MOV · Real local FFmpeg.wasm H.264 encoding, zero server uploads'
          }
        />
      </div>
    );
  }

  const isRunning = phase !== 'idle';
  const nativeDesktopFFmpeg = isNativeFFmpegAvailable();
  const isLargeFile = !nativeDesktopFFmpeg && file.size > VIDEO_LARGE_FILE_THRESHOLD;

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      {/* Left Video Preview & Result */}
      <div className="space-y-4 lg:col-span-8">
        {isLargeFile && (
          <div className="flex items-start gap-2.5 rounded-2xl border border-amber-500/30 bg-amber-500/[0.08] p-4 text-xs leading-relaxed text-amber-800 dark:text-amber-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              {replaceTemplate(t.common.fileTooLargeVideo, {
                size: formatBytes(file.size),
              })}
            </span>
          </div>
        )}

        <div className="zd-panel p-4 sm:p-5">
          <div className="mb-3 flex items-center justify-between gap-3">
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-blue-500/10 text-blue-600 dark:text-blue-400">
                <Film className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-slate-900 dark:text-white">
                  {file.name}
                </p>
                <p className="font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400">
                  {t.common.original}: {formatBytes(file.size)}
                </p>
              </div>
            </div>

            <button
              type="button"
              disabled={isRunning}
              onClick={handleReset}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-900/[0.08] bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-200/70 disabled:opacity-40 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-300"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>{t.common.reset}</span>
            </button>
          </div>

          <div className="overflow-hidden rounded-xl border border-slate-900/[0.08] bg-black dark:border-white/[0.08]">
            <video
              key={outputUrl || sourceUrl}
              src={outputUrl || sourceUrl}
              controls
              playsInline
              className="max-h-[440px] w-full"
            />
          </div>

          {/* Encoding Progress */}
          {isRunning && (
            <div className="mt-4 rounded-xl border border-blue-500/20 bg-blue-500/[0.05] p-4">
              <div className="flex items-start justify-between gap-4">
                <div className="flex-1">
                  <ProgressBar
                    percent={progress}
                    label={
                      phase === 'loading-core'
                        ? t.common.ffmpegLoading
                        : t.tools.videoCompressor.encoding
                    }
                    accent="blue"
                  />
                </div>
                <button
                  type="button"
                  onClick={handleCancel}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-xs font-medium text-rose-600 hover:bg-rose-500/20 dark:text-rose-400"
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

          {/* Compression Result Card */}
          {outputBlob && (
            <div className="mt-4 flex flex-wrap items-center justify-between gap-4 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.07] p-4">
              <div>
                <p className="text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                  {t.tools.videoCompressor.resultReady}
                </p>
                <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-sm tabular-nums">
                  <span className="text-slate-500 dark:text-slate-400">
                    {formatBytes(file.size)}
                  </span>
                  <span className="text-slate-400">→</span>
                  <span className="font-bold text-slate-900 dark:text-white">
                    {formatBytes(outputBlob.size)}
                  </span>
                  <span
                    className={`rounded-md px-2 py-0.5 text-xs font-bold ${
                      calcSavingsPercent(file.size, outputBlob.size) > 0
                        ? 'bg-emerald-600 text-white'
                        : 'bg-slate-600 text-white'
                    }`}
                  >
                    {formatSavingsLabel(file.size, outputBlob.size)}
                  </span>
                </div>
              </div>

              <div className="flex flex-wrap items-center gap-2">
                <button
                  type="button"
                  onClick={handleDownload}
                  className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-emerald-700 dark:bg-emerald-500 dark:hover:bg-emerald-600"
                >
                  <Download className="h-4 w-4" />
                  <span>{t.common.download} MP4</span>
                </button>
                <MobileSaveToVaultButton
                  sourceToolId="video-compressor"
                  blob={outputBlob}
                  filename={`${getBaseName(file.name)}-compressed.mp4`}
                />
              </div>
            </div>
          )}
        </div>
      </div>

      {/* Right Encoding Settings */}
      <div className="space-y-4 lg:col-span-4">
        <div className="zd-panel space-y-5 p-5">
          {/* 3 Presets */}
          <div>
            <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
              {t.tools.videoCompressor.presetLabel}
            </p>
            <div className="space-y-2">
              {(
                [
                  {
                    id: 'small',
                    title: t.tools.videoCompressor.presetSmall,
                    desc: t.tools.videoCompressor.presetSmallDesc,
                  },
                  {
                    id: 'balanced',
                    title: t.tools.videoCompressor.presetBalanced,
                    desc: t.tools.videoCompressor.presetBalancedDesc,
                  },
                  {
                    id: 'high',
                    title: t.tools.videoCompressor.presetHigh,
                    desc: t.tools.videoCompressor.presetHighDesc,
                  },
                ] as const
              ).map((p) => (
                <button
                  key={p.id}
                  type="button"
                  disabled={isRunning}
                  onClick={() => applyPreset(p.id)}
                  className={`flex w-full items-center justify-between rounded-xl border px-3.5 py-2.5 text-left transition-all ${
                    preset === p.id
                      ? 'border-blue-600 bg-blue-600/[0.08] dark:border-blue-400 dark:bg-blue-500/15'
                      : 'border-slate-900/[0.08] bg-well-light/60 hover:border-slate-900/20 dark:border-white/[0.08] dark:bg-well-dark dark:hover:border-white/20'
                  }`}
                >
                  <div>
                    <div className="text-xs font-semibold text-slate-900 dark:text-white">
                      {p.title}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      {p.desc}
                    </div>
                  </div>
                  <div
                    className={`h-3.5 w-3.5 rounded-full border-2 ${
                      preset === p.id
                        ? 'border-blue-600 bg-blue-600 dark:border-blue-400 dark:bg-blue-400'
                        : 'border-slate-300 dark:border-slate-600'
                    }`}
                  />
                </button>
              ))}
            </div>
          </div>

          {/* Custom CRF Slider */}
          <div>
            <div className="mb-1.5 flex items-center justify-between">
              <label
                htmlFor="video-crf"
                className="text-xs font-semibold text-slate-700 dark:text-slate-200"
              >
                {t.tools.videoCompressor.crfLabel}
              </label>
              <span className="rounded-md bg-blue-500/10 px-2 py-0.5 font-mono text-xs font-semibold tabular-nums text-blue-700 dark:text-blue-300">
                CRF {crf}
              </span>
            </div>
            <input
              id="video-crf"
              type="range"
              min={18}
              max={35}
              value={crf}
              disabled={isRunning}
              onChange={(e) => setCrf(Number(e.target.value))}
              className="zd-range"
            />
            <div className="mt-1 flex justify-between font-mono text-[10px] text-slate-400">
              <span>18 (HQ)</span>
              <span>25</span>
              <span>35 (Tiny)</span>
            </div>
          </div>

          {/* Resolution Scaling */}
          <div>
            <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
              {t.tools.videoCompressor.resolutionLabel}
            </p>
            <div className="grid grid-cols-2 gap-1.5">
              {(
                [
                  { value: 0, label: t.tools.videoCompressor.resOriginal },
                  { value: 1080, label: '1080p HD' },
                  { value: 720, label: '720p' },
                  { value: 480, label: '480p' },
                ] as const
              ).map((r) => (
                <button
                  key={r.value}
                  type="button"
                  disabled={isRunning}
                  onClick={() => setResolution(r.value)}
                  className={`rounded-lg border px-2.5 py-2 text-xs font-medium transition-colors ${
                    resolution === r.value
                      ? 'border-blue-600 bg-blue-600 text-white dark:border-blue-500 dark:bg-blue-500'
                      : 'border-slate-900/[0.08] bg-well-light/70 text-slate-700 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                  }`}
                >
                  {r.label}
                </button>
              ))}
            </div>
          </div>

          {/* Strip Audio Toggle */}
          <label className="flex cursor-pointer items-center justify-between gap-3 rounded-xl border border-slate-900/[0.07] bg-well-light/50 p-3 dark:border-white/[0.07] dark:bg-well-dark/70">
            <span className="flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-200">
              <VolumeX className="h-4 w-4 text-slate-500" />
              <span>{t.tools.videoCompressor.stripAudio}</span>
            </span>
            <input
              type="checkbox"
              disabled={isRunning}
              checked={stripAudio}
              onChange={(e) => setStripAudio(e.target.checked)}
              className="h-4 w-4 rounded border-slate-300 text-blue-600 focus:ring-blue-500"
            />
          </label>

          {/* Execute Button */}
          <button
            type="button"
            disabled={isRunning}
            onClick={() => void handleCompress()}
            className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-3 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-blue-700 disabled:opacity-50 dark:bg-blue-500 dark:hover:bg-blue-600"
          >
            <Play className="h-4 w-4 fill-current" />
            <span>{t.tools.videoCompressor.startCompress}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
