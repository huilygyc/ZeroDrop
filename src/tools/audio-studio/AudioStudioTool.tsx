import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AudioLines,
  Download,
  RefreshCw,
  Sliders,
  Volume2,
  XCircle,
  Zap,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import {
  isFFmpegLoaded,
  isNativeFFmpegAvailable,
  runFFmpegTask,
} from '../../lib/ffmpeg';
import {
  downloadBlob,
  formatBytes,
  getBaseName,
  getFileExtension,
} from '../../lib/format';
import { FileDropArea } from '../../components/FileDropArea';
import { ProgressBar } from '../../components/ProgressBar';
import { MobileSaveToVaultButton } from '../../components/MobileSaveToVaultButton';
import { useIsMobilePlatform } from '../../lib/mobilePlatform';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';

type OutAudioFmt = 'mp3' | 'wav' | 'flac' | 'm4a' | 'ogg';

const FORMAT_META: Record<OutAudioFmt, { label: string; mime: string; lossy: boolean }> = {
  mp3: { label: 'MP3', mime: 'audio/mpeg', lossy: true },
  wav: { label: 'WAV (PCM)', mime: 'audio/wav', lossy: false },
  flac: { label: 'FLAC', mime: 'audio/flac', lossy: false },
  m4a: { label: 'M4A (AAC)', mime: 'audio/mp4', lossy: true },
  ogg: { label: 'OGG', mime: 'audio/ogg', lossy: true },
};

export default function AudioStudioTool({
  initialFiles,
  onConsumeInitialFiles,
}: ToolComponentProps) {
  const { locale, t } = useLanguage();
  const isMobile = useIsMobilePlatform();
  const [file, setFile] = useState<File | null>(null);
  const [sourceUrl, setSourceUrl] = useState<string | null>(null);
  const [duration, setDuration] = useState(0);
  const [peaks, setPeaks] = useState<number[]>([]);

  const [startSec, setStartSec] = useState(0);
  const [endSec, setEndSec] = useState(0);
  const [format, setFormat] = useState<OutAudioFmt>('mp3');
  const [bitrate, setBitrate] = useState<'128k' | '192k' | '320k'>('192k');
  const [speed, setSpeed] = useState(1);
  const [volumeDb, setVolumeDb] = useState(0);
  const [normalize, setNormalize] = useState(false);

  const [outBlob, setOutBlob] = useState<Blob | null>(null);
  const [outUrl, setOutUrl] = useState<string | null>(null);
  const [outputFormat, setOutputFormat] = useState<OutAudioFmt>('mp3');
  const [phase, setPhase] = useState<'idle' | 'loading-core' | 'encoding'>('idle');
  const [progress, setProgress] = useState(0);
  const [error, setError] = useState<string | null>(null);

  const audioRef = useRef<HTMLAudioElement>(null);
  const waveCanvasRef = useRef<HTMLCanvasElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const urlsRef = useRef<{ src: string | null; out: string | null }>({ src: null, out: null });
  const decodeSeqRef = useRef(0);

  useUnmountCleanup(() => {
    decodeSeqRef.current += 1;
    abortRef.current?.abort();
    if (urlsRef.current.src) URL.revokeObjectURL(urlsRef.current.src);
    if (urlsRef.current.out) URL.revokeObjectURL(urlsRef.current.out);
  });

  const decodeWaveform = useCallback(async (f: File, seq: number) => {
    // Guard against OOM crashes on mobile WebViews & desktop: decoding large audio into float32 PCM explodes RAM!
    // <audio> metadata still provides accurate duration via zero-copy ObjectURL.
    const maxDecodeBytes = isMobile ? 12 * 1024 * 1024 : 25 * 1024 * 1024;
    if (f.size > maxDecodeBytes) {
      setPeaks([]);
      return;
    }
    const AudioCtx =
      window.AudioContext ||
      (window as Window & { webkitAudioContext?: typeof AudioContext }).webkitAudioContext;
    if (!AudioCtx) {
      setPeaks([]);
      return;
    }
    const ctx = new AudioCtx();
    try {
      const rawBuf = await f.arrayBuffer();
      if (seq !== decodeSeqRef.current) return;
      const buf = await ctx.decodeAudioData(rawBuf);
      if (seq !== decodeSeqRef.current) return;
      const channel = buf.getChannelData(0);
      const bars = 120;
      const step = Math.max(1, Math.floor(channel.length / bars));
      const sampled: number[] = [];
      let maxVal = 0.01;
      for (let i = 0; i < bars; i++) {
        let sum = 0;
        const start = i * step;
        const end = Math.min(channel.length, start + step);
        for (let j = start; j < end; j += Math.max(1, Math.floor(step / 64))) {
          sum = Math.max(sum, Math.abs(channel[j]));
        }
        sampled.push(sum);
        if (sum > maxVal) maxVal = sum;
      }
      setPeaks(sampled.map((v) => v / maxVal));
      const dur = Math.round(buf.duration * 10) / 10;
      setDuration(dur);
      setStartSec(0);
      setEndSec(dur);
    } catch {
      if (seq === decodeSeqRef.current) setPeaks([]);
    } finally {
      await ctx.close().catch(() => {});
    }
  }, [isMobile]);

  const loadFiles = useCallback((incoming: File[]) => {
    const f = incoming[0];
    if (!f) return;
    const seq = ++decodeSeqRef.current;
    if (urlsRef.current.src) URL.revokeObjectURL(urlsRef.current.src);
    if (urlsRef.current.out) URL.revokeObjectURL(urlsRef.current.out);

    const url = URL.createObjectURL(f);
    urlsRef.current = { src: url, out: null };
    setFile(f);
    setSourceUrl(url);
    setOutBlob(null);
    setOutUrl(null);
    setError(null);
    setPeaks([]);
    setDuration(0);
    setStartSec(0);
    setEndSec(0);
    void decodeWaveform(f, seq);
  }, [decodeWaveform]);

  useInitialFiles(initialFiles, onConsumeInitialFiles, loadFiles);

  // Paint interactive waveform canvas
  useEffect(() => {
    const canvas = waveCanvasRef.current;
    if (!canvas || peaks.length === 0) return;
    const ctx = canvas.getContext('2d');
    if (!ctx) return;

    const w = canvas.width;
    const h = canvas.height;
    ctx.clearRect(0, 0, w, h);

    const startFrac = duration > 0 ? startSec / duration : 0;
    const endFrac = duration > 0 ? endSec / duration : 1;

    // Selected trim region highlight
    ctx.fillStyle = 'rgba(37, 99, 235, 0.14)';
    ctx.fillRect(startFrac * w, 0, Math.max(2, (endFrac - startFrac) * w), h);

    const barW = w / peaks.length;
    peaks.forEach((amp, i) => {
      const frac = i / peaks.length;
      const inRange = frac >= startFrac && frac <= endFrac;
      const barH = Math.max(4, amp * (h * 0.82));
      const x = i * barW + 1;
      const y = (h - barH) / 2;
      ctx.fillStyle = inRange ? '#3B82F6' : 'rgba(148, 163, 184, 0.45)';
      ctx.fillRect(x, y, Math.max(1.5, barW - 2), barH);
    });

    // Trim markers
    ctx.fillStyle = '#10B981';
    ctx.fillRect(Math.max(0, startFrac * w - 1), 0, 2, h);
    ctx.fillRect(Math.min(w - 2, endFrac * w - 1), 0, 2, h);
  }, [peaks, startSec, endSec, duration]);

  const handleProcess = async () => {
    if (!file) return;
    setError(null);
    setOutBlob(null);
    if (urlsRef.current.out) {
      URL.revokeObjectURL(urlsRef.current.out);
      urlsRef.current.out = null;
      setOutUrl(null);
    }

    const controller = new AbortController();
    abortRef.current = controller;

    const ext = getFileExtension(file.name) || 'mp3';
    const snapFormat = format;
    const inputName = `input.${ext}`;
    const outputName = `output.${snapFormat}`;

    const args: string[] = [];
    const useTrim = duration > 0 && (startSec > 0 || (endSec > 0 && endSec < duration - 0.1));
    if (useTrim) {
      args.push('-ss', String(Math.max(0, startSec)));
      if (endSec > startSec) {
        args.push('-t', String(Math.max(0.2, Math.round((endSec - startSec) * 10) / 10)));
      }
    }
    args.push('-i', inputName, '-vn', '-sn', '-dn');

    const filters: string[] = [];
    if (Math.abs(speed - 1) > 0.01) {
      filters.push(`atempo=${speed.toFixed(2)}`);
    }
    if (normalize) {
      filters.push('loudnorm');
    } else if (volumeDb !== 0) {
      filters.push(`volume=${volumeDb}dB`);
    }
    if (filters.length > 0) {
      args.push('-af', filters.join(','));
    }

    if (snapFormat === 'mp3') {
      args.push('-c:a', 'libmp3lame', '-b:a', bitrate);
    } else if (snapFormat === 'wav') {
      args.push('-c:a', 'pcm_s16le');
    } else if (snapFormat === 'flac') {
      args.push('-c:a', 'flac');
    } else if (snapFormat === 'm4a') {
      args.push('-c:a', 'aac', '-b:a', bitrate, '-movflags', '+faststart');
    } else {
      args.push('-c:a', 'libvorbis', '-b:a', bitrate);
    }

    args.push(outputName);

    setProgress(0);
    setPhase(isFFmpegLoaded() ? 'encoding' : 'loading-core');

    try {
      const result = await runFFmpegTask({
        inputs: [{ name: inputName, file }],
        args,
        outputName,
        outputMime: FORMAT_META[snapFormat].mime,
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
      urlsRef.current.out = url;
      setOutputFormat(snapFormat);
      setOutBlob(result);
      setOutUrl(url);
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
    decodeSeqRef.current += 1;
    abortRef.current?.abort();
    if (urlsRef.current.src) URL.revokeObjectURL(urlsRef.current.src);
    if (urlsRef.current.out) URL.revokeObjectURL(urlsRef.current.out);
    urlsRef.current = { src: null, out: null };
    setFile(null);
    setSourceUrl(null);
    setOutBlob(null);
    setOutUrl(null);
    setPeaks([]);
    setError(null);
  };

  if (!file || !sourceUrl) {
    return (
      <div className="mx-auto max-w-3xl">
        <FileDropArea
          accept="audio/*,video/*"
          onFiles={loadFiles}
          title={t.common.dropOrClick}
          subtitle={
            locale === 'zh'
              ? '支持 MP3 / WAV / FLAC / M4A / OGG 波形裁剪、格式无损互转、变速与响度均衡增强'
              : 'Trim audio visually on a waveform, convert between MP3 / WAV / FLAC / M4A / OGG, adjust speed & normalize loudness'
          }
        />
      </div>
    );
  }

  const isRunning = phase !== 'idle';

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      {/* Left Waveform & Players */}
      <div className="space-y-4 lg:col-span-8">
        <div className="zd-panel space-y-4 p-5">
          <div className="flex items-center justify-between gap-2">
            <div className="flex min-w-0 items-center gap-2.5">
              <div className="flex h-9 w-9 shrink-0 items-center justify-center rounded-xl bg-blue-500/10 text-blue-600 dark:text-blue-400">
                <AudioLines className="h-4 w-4" />
              </div>
              <div className="min-w-0">
                <p className="truncate text-sm font-semibold text-slate-900 dark:text-white">
                  {file.name}
                </p>
                <p className="font-mono text-xs text-slate-500">
                  {formatBytes(file.size)}
                  {duration > 0 ? ` · ${duration.toFixed(1)}s` : ''}
                  {isNativeFFmpegAvailable()
                    ? locale === 'zh'
                      ? ' · 桌面原生多核 FFmpeg'
                      : ' · Native Multi-Core FFmpeg'
                    : ''}
                </p>
              </div>
            </div>
            <button
              type="button"
              disabled={isRunning}
              onClick={handleReset}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-900/[0.08] bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-600 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-300"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>{t.common.reset}</span>
            </button>
          </div>

          {/* Visual Waveform Canvas */}
          {peaks.length > 0 && (
            <div className="rounded-xl border border-slate-900/[0.07] bg-well-light p-3 dark:border-white/[0.07] dark:bg-well-dark">
              <canvas ref={waveCanvasRef} width={720} height={110} className="h-24 w-full rounded" />
            </div>
          )}

          <audio
            ref={audioRef}
            src={sourceUrl}
            controls
            onLoadedMetadata={() => {
              const d = audioRef.current?.duration;
              if (d && Number.isFinite(d) && duration === 0) {
                const rounded = Math.round(d * 10) / 10;
                setDuration(rounded);
                setEndSec(rounded);
              }
            }}
            className="w-full"
          />

          {/* Trim Range Inputs */}
          {duration > 0 && (
            <div className="grid grid-cols-2 gap-3">
              <div>
                <div className="mb-1 flex items-center justify-between text-xs">
                  <span className="font-semibold text-slate-700 dark:text-slate-200">
                    {locale === 'zh' ? '开始时间 (秒)' : 'Start (s)'}
                  </span>
                  <button
                    type="button"
                    disabled={isRunning}
                    onClick={() => {
                      const cur = Math.round((audioRef.current?.currentTime || 0) * 10) / 10;
                      setStartSec(Math.min(cur, Math.max(0, endSec - 0.2)));
                    }}
                    className="text-[10px] font-medium text-blue-600 hover:underline disabled:opacity-40 dark:text-blue-400"
                  >
                    {locale === 'zh' ? '取当前位置' : 'Set current'}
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
                  className="w-full rounded-xl border border-slate-900/10 bg-well-light px-3 py-2 font-mono text-xs text-slate-900 disabled:opacity-50 dark:border-white/10 dark:bg-well-dark dark:text-white"
                />
              </div>

              <div>
                <div className="mb-1 flex items-center justify-between text-xs">
                  <span className="font-semibold text-slate-700 dark:text-slate-200">
                    {locale === 'zh' ? '结束时间 (秒)' : 'End (s)'}
                  </span>
                  <button
                    type="button"
                    disabled={isRunning}
                    onClick={() => {
                      const cur = Math.round((audioRef.current?.currentTime || 0) * 10) / 10;
                      if (cur > startSec + 0.2) setEndSec(cur);
                    }}
                    className="text-[10px] font-medium text-blue-600 hover:underline disabled:opacity-40 dark:text-blue-400"
                  >
                    {locale === 'zh' ? '取当前位置' : 'Set current'}
                  </button>
                </div>
                <input
                  type="number"
                  min={startSec + 0.2}
                  max={duration}
                  step={0.1}
                  value={endSec}
                  disabled={isRunning}
                  onChange={(e) => {
                    const val = Number(e.target.value);
                    if (!Number.isFinite(val)) return;
                    setEndSec(Math.min(duration, Math.max(startSec + 0.2, val)));
                  }}
                  className="w-full rounded-xl border border-slate-900/10 bg-well-light px-3 py-2 font-mono text-xs text-slate-900 disabled:opacity-50 dark:border-white/10 dark:bg-well-dark dark:text-white"
                />
              </div>
            </div>
          )}

          {isRunning && (
            <div className="rounded-xl border border-blue-500/20 bg-blue-500/[0.05] p-4">
              <div className="flex items-start justify-between gap-3">
                <div className="flex-1">
                  <ProgressBar
                    percent={progress}
                    label={
                      phase === 'loading-core'
                        ? t.common.ffmpegLoading
                        : locale === 'zh'
                          ? '正在处理音频...'
                          : 'Processing audio...'
                    }
                  />
                </div>
                <button
                  type="button"
                  onClick={() => abortRef.current?.abort()}
                  className="inline-flex shrink-0 items-center gap-1 rounded-lg border border-rose-500/30 bg-rose-500/10 px-2.5 py-1.5 text-xs font-medium text-rose-600"
                >
                  <XCircle className="h-3.5 w-3.5" />
                  <span>{t.common.cancel}</span>
                </button>
              </div>
            </div>
          )}

          {error && (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/[0.07] p-3.5 text-xs text-rose-700 dark:text-rose-300">
              {error}
            </div>
          )}

          {outUrl && outBlob && (
            <div className="space-y-3 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.07] p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div>
                  <p className="text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                    {locale === 'zh' ? '处理完成 — 试听与下载' : 'Ready — Preview & Download'}
                  </p>
                  <p className="font-mono text-xs text-slate-600 dark:text-slate-300">
                    {outputFormat.toUpperCase()} · {formatBytes(outBlob.size)}
                  </p>
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => downloadBlob(outBlob, `${getBaseName(file.name)}-edited.${outputFormat}`)}
                    className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-700"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>
                      {t.common.download} .{outputFormat.toUpperCase()}
                    </span>
                  </button>
                  <MobileSaveToVaultButton
                    sourceToolId="audio-studio"
                    blob={outBlob}
                    filename={`${getBaseName(file.name)}-edited.${outputFormat}`}
                  />
                </div>
              </div>
              <audio src={outUrl} controls className="w-full" />
            </div>
          )}
        </div>
      </div>

      {/* Right Audio Controls */}
      <div className="lg:col-span-4">
        <div className="zd-panel space-y-5 p-5">
          {isNativeFFmpegAvailable() && (
            <div className="flex items-center gap-2 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.08] px-3 py-2 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
              <Zap className="h-3.5 w-3.5" />
              <span>
                {locale === 'zh' ? '桌面原生多核 FFmpeg 加速已启用' : 'Native Multi-Core FFmpeg Active'}
              </span>
            </div>
          )}

          {/* Output Format */}
          <div>
            <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
              {locale === 'zh' ? '输出格式' : 'Output Format'}
            </p>
            <div className="grid grid-cols-3 gap-1.5">
              {(Object.keys(FORMAT_META) as OutAudioFmt[]).map((fmt) => (
                <button
                  key={fmt}
                  type="button"
                  disabled={isRunning}
                  onClick={() => setFormat(fmt)}
                  className={`rounded-lg border px-2 py-2 font-mono text-[11px] font-semibold transition-colors ${
                    format === fmt
                      ? 'border-blue-600 bg-blue-600 text-white'
                      : 'border-slate-900/[0.08] bg-well-light text-slate-700 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                  }`}
                >
                  {FORMAT_META[fmt].label}
                </button>
              ))}
            </div>
          </div>

          {/* Bitrate */}
          {FORMAT_META[format].lossy && (
            <div>
              <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
                {locale === 'zh' ? '音频码率' : 'Bitrate'}
              </p>
              <div className="grid grid-cols-3 gap-1.5">
                {(['128k', '192k', '320k'] as const).map((br) => (
                  <button
                    key={br}
                    type="button"
                    disabled={isRunning}
                    onClick={() => setBitrate(br)}
                    className={`rounded-lg border px-2 py-1.5 font-mono text-xs font-medium ${
                      bitrate === br
                        ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:border-blue-400 dark:bg-blue-500/20 dark:text-blue-300'
                        : 'border-slate-900/[0.08] bg-well-light text-slate-600 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-400'
                    }`}
                  >
                    {br}
                  </button>
                ))}
              </div>
            </div>
          )}

          {/* Speed Slider */}
          <div>
            <div className="mb-1 flex justify-between text-xs">
              <span className="font-medium text-slate-600 dark:text-slate-300">
                {locale === 'zh' ? '播放倍速' : 'Playback Speed'}
              </span>
              <span className="font-mono text-slate-500">{speed.toFixed(2)}×</span>
            </div>
            <input
              type="range"
              min={0.5}
              max={2}
              step={0.05}
              value={speed}
              disabled={isRunning}
              onChange={(e) => setSpeed(Number(e.target.value))}
              className="zd-range"
            />
          </div>

          {/* Volume / Loudness */}
          <div className="space-y-3">
            <label className="flex cursor-pointer items-center justify-between rounded-xl border border-slate-900/[0.07] bg-well-light/60 p-3 dark:border-white/[0.07] dark:bg-well-dark">
              <span className="flex items-center gap-2 text-xs font-medium text-slate-700 dark:text-slate-200">
                <Volume2 className="h-4 w-4 text-blue-500" />
                <span>{locale === 'zh' ? '智能响度标准化 (Loudnorm)' : 'Auto Loudness Normalize'}</span>
              </span>
              <input
                type="checkbox"
                checked={normalize}
                disabled={isRunning}
                onChange={(e) => setNormalize(e.target.checked)}
                className="h-4 w-4 rounded text-blue-600"
              />
            </label>

            {!normalize && (
              <div>
                <div className="mb-1 flex justify-between text-xs">
                  <span className="font-medium text-slate-600 dark:text-slate-300">
                    {locale === 'zh' ? '手动音量增益' : 'Volume Gain'}
                  </span>
                  <span className="font-mono text-slate-500">
                    {volumeDb > 0 ? `+${volumeDb}` : volumeDb} dB
                  </span>
                </div>
                <input
                  type="range"
                  min={-12}
                  max={12}
                  step={1}
                  value={volumeDb}
                  disabled={isRunning}
                  onChange={(e) => setVolumeDb(Number(e.target.value))}
                  className="zd-range"
                />
              </div>
            )}
          </div>

          <button
            type="button"
            disabled={isRunning}
            onClick={() => void handleProcess()}
            className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-3 text-sm font-semibold text-white shadow-sm hover:bg-blue-700 disabled:opacity-50"
          >
            <Sliders className="h-4 w-4" />
            <span>{locale === 'zh' ? '导出处理后的音频' : 'Export Processed Audio'}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
