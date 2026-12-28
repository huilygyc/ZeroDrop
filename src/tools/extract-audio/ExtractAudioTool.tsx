import { useCallback, useRef, useState } from 'react';
import {
  AlertTriangle,
  Download,
  Music,
  RefreshCw,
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

type AudioFormat = 'mp3' | 'wav' | 'm4a';
type Mp3Bitrate = '128k' | '192k' | '320k';

export default function ExtractAudioTool({
  initialFiles,
  onConsumeInitialFiles,
}: ToolComponentProps) {
  const { t, locale } = useLanguage();
  const [file, setFile] = useState<File | null>(null);
  const [sourceUrl, setSourceUrl] = useState<string | null>(null);

  const [audioFormat, setAudioFormat] = useState<AudioFormat>('mp3');
  const [bitrate, setBitrate] = useState<Mp3Bitrate>('192k');

  const [audioBlob, setAudioBlob] = useState<Blob | null>(null);
  const [audioUrl, setAudioUrl] = useState<string | null>(null);
  const [outputFormat, setOutputFormat] = useState<AudioFormat>('mp3');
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
    setAudioBlob(null);
    setAudioUrl(null);
    setError(null);
  }, []);

  useInitialFiles(initialFiles, onConsumeInitialFiles, loadFiles);

  const handleExtract = async () => {
    if (!file) return;
    setError(null);
    setAudioBlob(null);
    if (urlsRef.current.out) {
      URL.revokeObjectURL(urlsRef.current.out);
      urlsRef.current.out = null;
      setAudioUrl(null);
    }

    const controller = new AbortController();
    abortRef.current = controller;

    const ext = getFileExtension(file.name) || 'mp4';
    const snapFormat = audioFormat;
    const inputName = `input.${ext}`;
    const outputName = `audio.${snapFormat}`;

    let outputMime = 'audio/mpeg';
    const args: string[] = ['-i', inputName, '-vn', '-sn', '-dn'];

    if (snapFormat === 'mp3') {
      outputMime = 'audio/mpeg';
      args.push('-c:a', 'libmp3lame', '-b:a', bitrate, outputName);
    } else if (snapFormat === 'wav') {
      outputMime = 'audio/wav';
      args.push('-c:a', 'pcm_s16le', outputName);
    } else {
      outputMime = 'audio/mp4';
      args.push('-c:a', 'aac', '-b:a', '192k', '-movflags', '+faststart', outputName);
    }

    setProgress(0);
    setPhase(isFFmpegLoaded() ? 'encoding' : 'loading-core');

    try {
      const result = await runFFmpegTask({
        inputs: [{ name: inputName, file }],
        args,
        outputName,
        outputMime,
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
      setAudioBlob(result);
      setAudioUrl(url);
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
    if (urlsRef.current.out) URL.revokeObjectURL(urlsRef.current.out);
    urlsRef.current = { src: null, out: null };
    setFile(null);
    setSourceUrl(null);
    setAudioBlob(null);
    setAudioUrl(null);
    setError(null);
    setPhase('idle');
  };

  if (!file || !sourceUrl) {
    return (
      <div className="mx-auto max-w-3xl">
        <FileDropArea
          accept="video/mp4,video/webm,video/quicktime,video/*,audio/*"
          onFiles={loadFiles}
          title={t.common.dropOrClick}
          subtitle={
            locale === 'zh'
              ? '从 MP4 / MOV / WebM 快速提取高音质 MP3、无损 WAV 或 M4A，支持页面直接试听'
              : 'Extract crisp MP3, lossless WAV, or M4A audio from any video directly in your browser'
          }
        />
      </div>
    );
  }

  const isRunning = phase !== 'idle';

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      {/* Left Video & Extracted Audio Player */}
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
            <video src={sourceUrl} controls playsInline className="max-h-[340px] w-full" />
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
                        : t.tools.extractAudio.extracting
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

          {audioUrl && audioBlob && (
            <div className="mt-5 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.06] p-4">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2">
                  <div className="flex h-8 w-8 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
                    <Music className="h-4 w-4" />
                  </div>
                  <div>
                    <p className="text-xs font-semibold text-slate-900 dark:text-white">
                      {t.tools.extractAudio.listenPreview}
                    </p>
                    <p className="font-mono text-[11px] uppercase tabular-nums text-emerald-700 dark:text-emerald-300">
                      {outputFormat} · {formatBytes(audioBlob.size)}
                    </p>
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() =>
                      downloadBlob(audioBlob, `${getBaseName(file.name)}.${outputFormat}`)
                    }
                    className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-4 py-2 text-xs font-semibold text-white shadow-sm hover:bg-emerald-700 dark:bg-emerald-500 dark:hover:bg-emerald-600"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>
                      {t.common.download} .{outputFormat.toUpperCase()}
                    </span>
                  </button>
                  <MobileSaveToVaultButton
                    sourceToolId="extract-audio"
                    blob={audioBlob}
                    filename={`${getBaseName(file.name)}.${outputFormat}`}
                  />
                </div>
              </div>

              <audio src={audioUrl} controls className="w-full" />
            </div>
          )}
        </div>
      </div>

      {/* Right Settings */}
      <div className="space-y-4 lg:col-span-4">
        <div className="zd-panel space-y-5 p-5">
          <div>
            <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
              {t.tools.extractAudio.formatLabel}
            </p>
            <div className="space-y-2">
              {(
                [
                  {
                    id: 'mp3',
                    title: 'MP3',
                    desc: locale === 'zh' ? '兼容性最好，体积小巧' : 'Universal compatibility, compact',
                  },
                  {
                    id: 'wav',
                    title: 'WAV (Lossless PCM)',
                    desc: locale === 'zh' ? '无损 16-bit 音频，适合剪辑' : 'Uncompressed studio audio',
                  },
                  {
                    id: 'm4a',
                    title: 'M4A (AAC)',
                    desc: locale === 'zh' ? 'Apple 生态推荐高质量音频' : 'High efficiency AAC audio',
                  },
                ] as const
              ).map((fmt) => (
                <button
                  key={fmt.id}
                  type="button"
                  disabled={isRunning}
                  onClick={() => setAudioFormat(fmt.id)}
                  className={`flex w-full items-center justify-between rounded-xl border px-3.5 py-2.5 text-left transition-all ${
                    audioFormat === fmt.id
                      ? 'border-blue-600 bg-blue-600/[0.08] dark:border-blue-400 dark:bg-blue-500/15'
                      : 'border-slate-900/[0.08] bg-well-light/60 hover:border-slate-900/20 dark:border-white/[0.08] dark:bg-well-dark'
                  }`}
                >
                  <div>
                    <div className="text-xs font-semibold text-slate-900 dark:text-white">
                      {fmt.title}
                    </div>
                    <div className="text-[11px] text-slate-500 dark:text-slate-400">
                      {fmt.desc}
                    </div>
                  </div>
                  <div
                    className={`h-3.5 w-3.5 rounded-full border-2 ${
                      audioFormat === fmt.id
                        ? 'border-blue-600 bg-blue-600 dark:border-blue-400 dark:bg-blue-400'
                        : 'border-slate-300 dark:border-slate-600'
                    }`}
                  />
                </button>
              ))}
            </div>
          </div>

          {audioFormat === 'mp3' && (
            <div>
              <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
                {t.tools.extractAudio.bitrateLabel}
              </p>
              <div className="grid grid-cols-3 gap-1.5">
                {(['128k', '192k', '320k'] as const).map((br) => (
                  <button
                    key={br}
                    type="button"
                    disabled={isRunning}
                    onClick={() => setBitrate(br)}
                    className={`rounded-lg border px-2 py-2 font-mono text-xs font-medium transition-colors ${
                      bitrate === br
                        ? 'border-blue-600 bg-blue-600 text-white dark:border-blue-500 dark:bg-blue-500'
                        : 'border-slate-900/[0.08] bg-well-light/70 text-slate-700 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                    }`}
                  >
                    {br}
                  </button>
                ))}
              </div>
            </div>
          )}

          <button
            type="button"
            disabled={isRunning}
            onClick={() => void handleExtract()}
            className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-3 text-sm font-semibold text-white shadow-sm transition-colors hover:bg-blue-700 disabled:opacity-50 dark:bg-blue-500 dark:hover:bg-blue-600"
          >
            <Music className="h-4 w-4" />
            <span>{t.tools.extractAudio.extractBtn}</span>
          </button>
        </div>
      </div>
    </div>
  );
}
