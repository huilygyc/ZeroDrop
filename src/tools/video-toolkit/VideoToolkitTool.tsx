import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowDown,
  ArrowUp,
  Download,
  Film,
  FlipHorizontal,
  Layers,
  Loader2,
  Plus,
  RefreshCw,
  Repeat,
  RotateCw,
  Scissors,
  Trash2,
  VolumeX,
  XCircle,
  Zap,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import {
  formatBytes,
  formatDuration,
  getBaseName,
  getFileExtension,
} from '../../lib/format';
import {
  isNativeFFmpegAvailable,
  runFFmpegTaskMedia,
  type FFmpegMediaResult,
} from '../../lib/ffmpeg';
import { MobileSaveToVaultButton } from '../../components/MobileSaveToVaultButton';
import { FileDropArea } from '../../components/FileDropArea';
import { ProgressBar } from '../../components/ProgressBar';
import { NextToolHandoff } from '../../components/NextToolHandoff';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';

type ToolkitTab = 'trim' | 'convert' | 'merge';
type ConvertTarget = 'mp4-copy' | 'mp4' | 'mov' | 'webm' | 'mkv';
type ResolutionCap = 'original' | '1080' | '720';

interface MergeClip {
  id: string;
  file: File;
}

function formatTimeInput(sec: number): string {
  const s = Math.max(0, sec);
  const m = Math.floor(s / 60);
  const rem = s - m * 60;
  return `${String(m).padStart(2, '0')}:${rem.toFixed(1).padStart(4, '0')}`;
}

export default function VideoToolkitTool({
  initialFiles,
  onConsumeInitialFiles,
  onHandoffToTool,
}: ToolComponentProps) {
  const { locale } = useLanguage();
  const isNative = isNativeFFmpegAvailable();

  const [tab, setTab] = useState<ToolkitTab>('trim');
  const [file, setFile] = useState<File | null>(null);
  const [videoUrl, setVideoUrl] = useState<string | null>(null);
  const [duration, setDuration] = useState<number>(0);
  const [currentTime, setCurrentTime] = useState<number>(0);

  // Trim & Rotate controls
  const [startSec, setStartSec] = useState<number>(0);
  const [endSec, setEndSec] = useState<number>(0);
  const [trimLossless, setTrimLossless] = useState<boolean>(true);
  const [rotation, setRotation] = useState<0 | 90 | 180 | 270>(0);
  const [flipH, setFlipH] = useState<boolean>(false);
  const [muteAudio, setMuteAudio] = useState<boolean>(false);

  // Convert controls
  const [convertTarget, setConvertTarget] = useState<ConvertTarget>('mp4');
  const [resCap, setResCap] = useState<ResolutionCap>('original');
  const [convertMute, setConvertMute] = useState<boolean>(false);

  // Merge controls
  const [mergeClips, setMergeClips] = useState<MergeClip[]>([]);
  const [mergeMode, setMergeMode] = useState<'lossless' | 'compatible'>('lossless');

  // Execution & Result state
  const [running, setRunning] = useState(false);
  const [saving, setSaving] = useState(false);
  const [progress, setProgress] = useState(0);
  const [stageText, setStageText] = useState('');
  const [error, setError] = useState<string | null>(null);
  const [resultMedia, setResultMedia] = useState<FFmpegMediaResult | null>(null);
  const [resultName, setResultName] = useState<string>('output.mp4');

  const videoRef = useRef<HTMLVideoElement>(null);
  const abortRef = useRef<AbortController | null>(null);
  const mergeAddRef = useRef<HTMLInputElement>(null);
  const videoUrlRef = useRef<string | null>(null);
  const resultMediaRef = useRef<FFmpegMediaResult | null>(null);

  useUnmountCleanup(() => {
    abortRef.current?.abort();
    if (videoUrlRef.current) URL.revokeObjectURL(videoUrlRef.current);
    if (resultMediaRef.current) resultMediaRef.current.release();
  });

  const clearResult = useCallback(() => {
    if (resultMediaRef.current) {
      resultMediaRef.current.release();
      resultMediaRef.current = null;
    }
    setResultMedia(null);
    setError(null);
  }, []);

  const loadSingleVideo = useCallback(
    (f: File) => {
      clearResult();
      if (videoUrlRef.current) URL.revokeObjectURL(videoUrlRef.current);
      const url = URL.createObjectURL(f);
      videoUrlRef.current = url;
      setFile(f);
      setVideoUrl(url);
      setDuration(0);
      setCurrentTime(0);
      setStartSec(0);
      setEndSec(0);
      setRotation(0);
      setFlipH(false);
      setMuteAudio(false);
    },
    [clearResult]
  );

  const handleIncomingFiles = useCallback(
    (incoming: File[]) => {
      if (incoming.length === 0) return;
      if (incoming.length > 1 || tab === 'merge') {
        setTab('merge');
        setMergeClips((prev) => [
          ...prev,
          ...incoming.map((f) => ({
            id: `clip-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`,
            file: f,
          })),
        ]);
        if (!file) loadSingleVideo(incoming[0]);
      } else {
        loadSingleVideo(incoming[0]);
      }
    },
    [file, loadSingleVideo, tab]
  );

  useInitialFiles(initialFiles, onConsumeInitialFiles, handleIncomingFiles);

  // If user adds rotation or horizontal flip, re-encode is required
  useEffect(() => {
    if ((rotation !== 0 || flipH) && trimLossless) {
      setTrimLossless(false);
    }
  }, [rotation, flipH, trimLossless]);

  const setResult = (media: FFmpegMediaResult, name: string) => {
    if (resultMediaRef.current) resultMediaRef.current.release();
    resultMediaRef.current = media;
    setResultMedia(media);
    setResultName(name);
  };

  const handleCancel = () => {
    abortRef.current?.abort();
  };

  const runTrim = async () => {
    if (!file || running) return;
    const hasKnownDuration = duration > 0 || endSec > startSec;
    const dur = hasKnownDuration
      ? Math.max(0.2, (endSec > startSec ? endSec : duration) - startSec)
      : 0;
    const ext = getFileExtension(file.name) || 'mp4';
    const inputName = `input.${ext}`;
    const needsFilter = rotation !== 0 || flipH;
    const useCopy = trimLossless && !needsFilter;
    const outExt = useCopy && ['mp4', 'mov', 'mkv', 'webm'].includes(ext) ? ext : 'mp4';
    const outName = `trimmed.${outExt}`;
    const outMime =
      outExt === 'webm' ? 'video/webm' : outExt === 'mov' ? 'video/quicktime' : 'video/mp4';

    // When browser <video> cannot decode MKV/AVI/FLV (duration === 0 && endSec === 0), omit -t
    // so we NEVER silently truncate the entire movie down to 0.2s!
    const args: string[] = [];
    if (startSec > 0) args.push('-ss', startSec.toFixed(2));
    args.push('-i', inputName);
    if (dur > 0) args.push('-t', dur.toFixed(2));

    if (useCopy) {
      args.push('-c', 'copy');
      if (muteAudio) args.push('-an');
      args.push('-avoid_negative_ts', 'make_zero');
      if (outExt === 'mp4' || outExt === 'mov') args.push('-movflags', '+faststart');
    } else {
      const filters: string[] = [];
      if (rotation === 90) filters.push('transpose=1');
      else if (rotation === 180) filters.push('transpose=1,transpose=1');
      else if (rotation === 270) filters.push('transpose=2');
      if (flipH) filters.push('hflip');
      // Always guarantee even dimensions for libx264 yuv420p (prevents crash on odd-dimension screen recordings!)
      filters.push('pad=ceil(iw/2)*2:ceil(ih/2)*2');
      args.push('-vf', filters.join(','));
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p');
      if (muteAudio) args.push('-an');
      else args.push('-c:a', 'aac', '-b:a', '128k');
      args.push('-movflags', '+faststart');
    }
    args.push(outName);

    await executeFFmpegJob(
      [{ name: inputName, file }],
      args,
      outName,
      outMime,
      `${getBaseName(file.name)}-clip.${outExt}`
    );
  };

  const runConvert = async () => {
    if (!file || running) return;
    const ext = getFileExtension(file.name) || 'mp4';
    const inputName = `input.${ext}`;

    let outExt = 'mp4';
    let outMime = 'video/mp4';
    const args: string[] = ['-i', inputName];

    if (convertTarget === 'mp4-copy') {
      outExt = 'mp4';
      outMime = 'video/mp4';
      args.push('-c', 'copy');
      if (convertMute) args.push('-an');
      args.push('-movflags', '+faststart');
    } else if (convertTarget === 'webm') {
      outExt = 'webm';
      outMime = 'video/webm';
      const scaleFilter =
        resCap !== 'original'
          ? `scale='if(lte(iw,ih),min(${resCap},iw),-2)':'if(lte(iw,ih),-2,min(${resCap},ih))',pad=ceil(iw/2)*2:ceil(ih/2)*2`
          : 'pad=ceil(iw/2)*2:ceil(ih/2)*2';
      args.push('-vf', scaleFilter);
      args.push('-c:v', 'libvpx', '-b:v', '1.8M', '-crf', '28');
      if (convertMute) args.push('-an');
      else args.push('-c:a', 'libvorbis', '-b:a', '128k');
    } else {
      outExt = convertTarget === 'mov' ? 'mov' : convertTarget === 'mkv' ? 'mkv' : 'mp4';
      outMime = outExt === 'mov' ? 'video/quicktime' : outExt === 'mkv' ? 'video/x-matroska' : 'video/mp4';
      const scaleFilter =
        resCap !== 'original'
          ? `scale='if(lte(iw,ih),min(${resCap},iw),-2)':'if(lte(iw,ih),-2,min(${resCap},ih))',pad=ceil(iw/2)*2:ceil(ih/2)*2`
          : 'pad=ceil(iw/2)*2:ceil(ih/2)*2';
      args.push('-vf', scaleFilter);
      args.push('-c:v', 'libx264', '-preset', 'veryfast', '-crf', '22', '-pix_fmt', 'yuv420p');
      if (convertMute) args.push('-an');
      else args.push('-c:a', 'aac', '-b:a', '128k');
      if (outExt === 'mp4' || outExt === 'mov') args.push('-movflags', '+faststart');
    }

    const outName = `converted.${outExt}`;
    args.push(outName);

    await executeFFmpegJob(
      [{ name: inputName, file }],
      args,
      outName,
      outMime,
      `${getBaseName(file.name)}-converted.${outExt}`
    );
  };

  const runMerge = async () => {
    if (mergeClips.length < 2 || running) return;
    const inputs: Array<{ name: string; file: File | Blob }> = [];
    const listLines: string[] = [];

    mergeClips.forEach((clip, idx) => {
      const ext = getFileExtension(clip.file.name) || 'mp4';
      const safeName = `clip_${idx}.${ext}`;
      inputs.push({ name: safeName, file: clip.file });
      listLines.push(`file '${safeName}'`);
    });

    const outName = 'merged.mp4';
    let args: string[];
    let fallbackArgs: string[][] | undefined;

    if (mergeMode === 'lossless') {
      const listBlob = new Blob([listLines.join('\n') + '\n'], { type: 'text/plain' });
      inputs.push({ name: 'concat_list.txt', file: listBlob });
      args = ['-f', 'concat', '-safe', '0', '-i', 'concat_list.txt', '-c', 'copy', '-movflags', '+faststart', outName];
    } else {
      // Compatible re-encode normalizing every clip to 1280x720 30fps + stereo 44.1kHz AAC so audio is PRESERVED!
      // Includes automatic fallback to video-only concat if one or more clips contain no audio track.
      const inputArgs: string[] = [];
      const videoFilterParts: string[] = [];
      const audioFilterParts: string[] = [];
      const concatWithAudio: string[] = [];
      const concatVideoOnly: string[] = [];
      mergeClips.forEach((_c, idx) => {
        inputArgs.push('-i', inputs[idx].name);
        videoFilterParts.push(
          `[${idx}:v]scale=1280:720:force_original_aspect_ratio=decrease,pad=1280:720:(ow-iw)/2:(oh-ih)/2:black,setsar=1,fps=30,format=yuv420p[v${idx}]`
        );
        audioFilterParts.push(
          `[${idx}:a]aresample=44100,aformat=sample_fmts=fltp:channel_layouts=stereo[a${idx}]`
        );
        concatWithAudio.push(`[v${idx}][a${idx}]`);
        concatVideoOnly.push(`[v${idx}]`);
      });

      const filterWithAudio = `${videoFilterParts.join(';')};${audioFilterParts.join(';')};${concatWithAudio.join('')}concat=n=${mergeClips.length}:v=1:a=1[vout][aout]`;
      const filterVideoOnly = `${videoFilterParts.join(';')};${concatVideoOnly.join('')}concat=n=${mergeClips.length}:v=1:a=0[vout]`;

      args = [
        ...inputArgs,
        '-filter_complex',
        filterWithAudio,
        '-map',
        '[vout]',
        '-map',
        '[aout]',
        '-c:v',
        'libx264',
        '-preset',
        'veryfast',
        '-crf',
        '23',
        '-c:a',
        'aac',
        '-b:a',
        '128k',
        '-movflags',
        '+faststart',
        outName,
      ];
      fallbackArgs = [
        [
          ...inputArgs,
          '-filter_complex',
          filterVideoOnly,
          '-map',
          '[vout]',
          '-c:v',
          'libx264',
          '-preset',
          'veryfast',
          '-crf',
          '23',
          '-movflags',
          '+faststart',
          outName,
        ],
      ];
    }

    await executeFFmpegJob(
      inputs,
      args,
      outName,
      'video/mp4',
      `ZeroDrop-Merged-${mergeClips.length}clips.mp4`,
      fallbackArgs
    );
  };

  const executeFFmpegJob = async (
    inputs: Array<{ name: string; file: File | Blob }>,
    args: string[],
    outName: string,
    outMime: string,
    downloadFilename: string,
    fallbackArgs?: string[][]
  ) => {
    clearResult();
    setRunning(true);
    setProgress(4);
    setStageText(
      isNative
        ? locale === 'zh'
          ? '正在调用原生多核 FFmpeg 极速处理...'
          : 'Processing with native multi-core FFmpeg...'
        : locale === 'zh'
          ? '正在加载本地 FFmpeg.wasm 引擎...'
          : 'Loading local FFmpeg.wasm engine...'
    );

    const controller = new AbortController();
    abortRef.current = controller;

    try {
      const runWithArgs = (cmdArgs: string[], fbArgs?: string[][]) =>
        runFFmpegTaskMedia({
          inputs,
          args: cmdArgs,
          fallbackArgs: fbArgs,
          outputName: outName,
          outputMime: outMime,
          signal: controller.signal,
          onLoadProgress: (pct) => {
            if (pct < 100) {
              setProgress(Math.round(pct * 0.25));
            }
          },
          onProgress: (pct) => {
            setStageText(
              locale === 'zh'
                ? `本地处理中 (${pct}%)...`
                : `Processing locally (${pct}%)...`
            );
            setProgress(Math.max(15, pct));
          },
        });

      let media: FFmpegMediaResult;
      try {
        media = await runWithArgs(args, isNative ? fallbackArgs : undefined);
      } catch (primaryErr) {
        // On Web/Android WASM (where Electron fallbackArgs isn't active), retry video-only fallback when a clip lacks audio
        if (
          !isNative &&
          fallbackArgs &&
          fallbackArgs.length > 0 &&
          !(primaryErr instanceof DOMException && primaryErr.name === 'AbortError')
        ) {
          media = await runWithArgs(fallbackArgs[0]);
        } else {
          throw primaryErr;
        }
      }
      setResult(media, downloadFilename);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        setError(locale === 'zh' ? '已取消当前视频处理任务。' : 'Video processing canceled.');
      } else {
        const msg = err instanceof Error ? err.message : String(err);
        setError(
          locale === 'zh'
            ? `处理失败：${msg}${tab === 'convert' && convertTarget === 'mp4-copy' ? '（源编码不兼容 MP4 直接换壳，请改选「通用 MP4 重编码」）' : tab === 'merge' && mergeMode === 'lossless' ? '（片段编码/分辨率不一致，请切换「兼容统一模式」重试）' : ''}`
            : `Processing failed: ${msg}`
        );
      }
    } finally {
      abortRef.current = null;
      setRunning(false);
    }
  };

  const moveClip = (idx: number, delta: -1 | 1) => {
    const target = idx + delta;
    setMergeClips((prev) => {
      if (target < 0 || target >= prev.length) return prev;
      const next = [...prev];
      const [item] = next.splice(idx, 1);
      next.splice(target, 0, item);
      return next;
    });
  };

  return (
    <div className="space-y-5">
      {/* Mode Switcher Tabs + Engine Badge */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex rounded-2xl border border-slate-900/[0.08] bg-white p-1 shadow-sm dark:border-white/[0.08] dark:bg-[#13151A]">
          {(
            [
              { id: 'trim', icon: Scissors, zh: '无损快剪 / 旋转', en: 'Trim & Rotate' },
              { id: 'convert', icon: Repeat, zh: '万能格式转换', en: 'Format Convert' },
              { id: 'merge', icon: Layers, zh: '多段拼接合并', en: 'Merge Clips' },
            ] as const
          ).map((item) => {
            const Icon = item.icon;
            return (
              <button
                key={item.id}
                type="button"
                disabled={running}
                onClick={() => {
                  setTab(item.id);
                  clearResult();
                }}
                className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-2 text-xs font-semibold transition-colors disabled:opacity-45 ${
                  tab === item.id
                    ? 'bg-blue-600 text-white shadow-sm'
                    : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                }`}
              >
                <Icon className="h-3.5 w-3.5" />
                <span>{locale === 'zh' ? item.zh : item.en}</span>
              </button>
            );
          })}
        </div>

        <span className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/20 bg-emerald-500/10 px-3 py-1 font-mono text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
          <Zap className="h-3.5 w-3.5 text-amber-500" />
          <span>
            {isNative
              ? locale === 'zh'
                ? '原生多核 FFmpeg 加速'
                : 'Native Multi-Core FFmpeg'
              : 'FFmpeg.wasm Local'}
          </span>
        </span>
      </div>

      {/* Merge Tab */}
      {tab === 'merge' ? (
        <div className="mx-auto max-w-4xl space-y-4">
          <input
            ref={mergeAddRef}
            type="file"
            accept="video/*,.mp4,.mov,.mkv,.webm,.avi,.flv"
            multiple
            onChange={(e) => {
              const files = Array.from(e.target.files || []);
              if (files.length > 0) handleIncomingFiles(files);
              e.target.value = '';
            }}
            className="hidden"
          />

          {mergeClips.length === 0 ? (
            <FileDropArea
              accept="video/*,.mp4,.mov,.mkv,.webm,.avi,.flv"
              multiple
              onFiles={handleIncomingFiles}
              title={locale === 'zh' ? '拖入或选择 2 个及以上视频片段进行合并' : 'Drop 2 or more video clips to merge'}
              subtitle={
                locale === 'zh'
                  ? '支持 MP4 / MOV / MKV / WebM · 同规格视频可秒级无损拼接，异规格支持自动统一合并'
                  : 'Supports MP4 / MOV / MKV / WebM · Instant lossless concat or compatible auto-normalized merge'
              }
            />
          ) : (
            <div className="zd-panel space-y-4 p-5">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                  {locale === 'zh'
                    ? `待合并视频队列 (${mergeClips.length} 段)`
                    : `Merge Queue (${mergeClips.length} clips)`}
                </h3>
                <div className="flex items-center gap-2">
                  <button
                    type="button"
                    onClick={() => mergeAddRef.current?.click()}
                    className="inline-flex items-center gap-1 rounded-xl bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-blue-700"
                  >
                    <Plus className="h-3.5 w-3.5" />
                    <span>{locale === 'zh' ? '添加片段' : 'Add Clips'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => {
                      setMergeClips([]);
                      clearResult();
                    }}
                    className="rounded-xl border border-slate-900/10 px-2.5 py-1.5 text-xs text-slate-500 hover:text-rose-500 dark:border-white/10"
                  >
                    {locale === 'zh' ? '清空' : 'Clear'}
                  </button>
                </div>
              </div>

              <div className="space-y-2">
                {mergeClips.map((clip, idx) => (
                  <div
                    key={clip.id}
                    className="flex items-center justify-between gap-3 rounded-xl border border-slate-900/[0.08] bg-well-light/60 px-3.5 py-2.5 dark:border-white/[0.08] dark:bg-well-dark"
                  >
                    <div className="flex min-w-0 items-center gap-2.5">
                      <span className="flex h-6 w-6 shrink-0 items-center justify-center rounded-lg bg-blue-600/12 font-mono text-xs font-bold text-blue-600 dark:text-blue-400">
                        {idx + 1}
                      </span>
                      <div className="min-w-0">
                        <p className="truncate text-xs font-semibold text-slate-900 dark:text-white">
                          {clip.file.name}
                        </p>
                        <p className="font-mono text-[10px] text-slate-500">
                          {formatBytes(clip.file.size)}
                        </p>
                      </div>
                    </div>
                    <div className="flex shrink-0 items-center gap-1">
                      <button
                        type="button"
                        disabled={idx === 0}
                        onClick={() => moveClip(idx, -1)}
                        className="rounded-lg p-1 text-slate-500 hover:bg-slate-200 disabled:opacity-30 dark:hover:bg-white/10"
                      >
                        <ArrowUp className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        disabled={idx === mergeClips.length - 1}
                        onClick={() => moveClip(idx, 1)}
                        className="rounded-lg p-1 text-slate-500 hover:bg-slate-200 disabled:opacity-30 dark:hover:bg-white/10"
                      >
                        <ArrowDown className="h-3.5 w-3.5" />
                      </button>
                      <button
                        type="button"
                        onClick={() =>
                          setMergeClips((prev) => prev.filter((c) => c.id !== clip.id))
                        }
                        className="rounded-lg p-1 text-slate-400 hover:text-rose-500"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                      </button>
                    </div>
                  </div>
                ))}
              </div>

              <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
                <button
                  type="button"
                  onClick={() => setMergeMode('lossless')}
                  className={`rounded-xl border p-3 text-left text-xs transition-colors ${
                    mergeMode === 'lossless'
                      ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:border-blue-400 dark:text-blue-200'
                      : 'border-slate-900/10 bg-well-light/70 text-slate-700 dark:border-white/10 dark:bg-well-dark dark:text-slate-300'
                  }`}
                >
                  <div className="font-bold">
                    {locale === 'zh' ? '⚡ 无损极速拼接（推荐同设备拍摄）' : '⚡ Instant Lossless Concat'}
                  </div>
                  <div className="mt-0.5 text-[11px] opacity-75">
                    {locale === 'zh' ? '零重编码秒级完成，完整保留原画质与音轨' : 'Zero re-encoding, preserves original quality & audio'}
                  </div>
                </button>
                <button
                  type="button"
                  onClick={() => setMergeMode('compatible')}
                  className={`rounded-xl border p-3 text-left text-xs transition-colors ${
                    mergeMode === 'compatible'
                      ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:border-blue-400 dark:text-blue-200'
                      : 'border-slate-900/10 bg-well-light/70 text-slate-700 dark:border-white/10 dark:bg-well-dark dark:text-slate-300'
                  }`}
                >
                  <div className="font-bold">
                    {locale === 'zh' ? '🎯 兼容统一重编码（不同尺寸/格式）' : '🎯 Compatible Normalized Merge'}
                  </div>
                  <div className="mt-0.5 text-[11px] opacity-75">
                    {locale === 'zh' ? '自动统一为 720p 30fps MP4，不同来源片段也能无缝合并' : 'Auto-normalizes mismatched resolutions/codecs to 720p MP4'}
                  </div>
                </button>
              </div>

              <button
                type="button"
                disabled={mergeClips.length < 2 || running}
                onClick={() => void runMerge()}
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-3 text-sm font-semibold text-white shadow-sm hover:bg-blue-700 disabled:opacity-50"
              >
                {running ? <Loader2 className="h-4 w-4 animate-spin" /> : <Layers className="h-4 w-4" />}
                <span>
                  {locale === 'zh'
                    ? `合并这 ${mergeClips.length} 段视频`
                    : `Merge ${mergeClips.length} Clips`}
                </span>
              </button>
            </div>
          )}
        </div>
      ) : !file || !videoUrl ? (
        /* Empty Upload State for Trim & Convert */
        <div className="mx-auto max-w-3xl">
          <FileDropArea
            accept="video/*,.mp4,.mov,.mkv,.webm,.avi,.flv,.m4v,.ts"
            onFiles={handleIncomingFiles}
            title={
              tab === 'trim'
                ? locale === 'zh'
                  ? '拖入视频，开始无损秒级裁剪或旋转画面'
                  : 'Drop a video for instant lossless trim or rotation'
                : locale === 'zh'
                  ? '拖入 MKV / MOV / FLV / WebM / AVI，本地转通用 MP4'
                  : 'Drop MKV / MOV / FLV / WebM / AVI to convert locally'
            }
            subtitle={
              locale === 'zh'
                ? '支持大体积视频本地处理 · 桌面版原生多核 FFmpeg 加速，无损裁剪 1GB 视频仅需数秒'
                : '100% local processing · Desktop runs native multi-core FFmpeg for near-instant lossless cuts'
            }
          />
        </div>
      ) : (
        /* Trim or Convert Workbench */
        <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
          {/* Left Video Preview */}
          <div className="space-y-4 lg:col-span-7">
            <div className="zd-panel p-4 sm:p-5">
              <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
                <div className="flex min-w-0 items-center gap-2">
                  <Film className="h-4 w-4 shrink-0 text-blue-500" />
                  <span className="truncate text-xs font-bold text-slate-900 dark:text-white">
                    {file.name}
                  </span>
                  <span className="shrink-0 rounded bg-slate-500/10 px-1.5 py-0.5 font-mono text-[10px] text-slate-600 dark:text-slate-400">
                    {formatBytes(file.size)}
                  </span>
                </div>
                <button
                  type="button"
                  disabled={running}
                  onClick={() => {
                    clearResult();
                    if (videoUrlRef.current) {
                      URL.revokeObjectURL(videoUrlRef.current);
                      videoUrlRef.current = null;
                    }
                    setFile(null);
                    setVideoUrl(null);
                  }}
                  className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 px-2.5 py-1 text-[11px] font-medium text-slate-600 hover:bg-slate-100 disabled:opacity-40 dark:border-white/10 dark:text-slate-300 dark:hover:bg-white/10"
                >
                  <RefreshCw className="h-3 w-3" />
                  <span>{locale === 'zh' ? '换视频' : 'Change'}</span>
                </button>
              </div>

              <div className="overflow-hidden rounded-xl bg-black">
                <video
                  ref={videoRef}
                  src={videoUrl}
                  controls
                  playsInline
                  onLoadedMetadata={(e) => {
                    const dur = e.currentTarget.duration || 0;
                    setDuration(dur);
                    setStartSec(0);
                    setEndSec(dur);
                  }}
                  onTimeUpdate={(e) => setCurrentTime(e.currentTarget.currentTime || 0)}
                  style={{
                    transform:
                      tab === 'trim'
                        ? `rotate(${rotation}deg) scaleX(${flipH ? -1 : 1})`
                        : undefined,
                  }}
                  className="mx-auto max-h-[380px] w-full transition-transform"
                />
              </div>

              {tab === 'trim' && duration > 0 && (
                <div className="mt-4 space-y-3 rounded-xl border border-slate-900/[0.07] bg-well-light/70 p-3.5 dark:border-white/[0.07] dark:bg-well-dark">
                  <div className="flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="font-mono text-slate-600 dark:text-slate-300">
                      {locale === 'zh' ? '已选片段：' : 'Selected: '}
                      <b>
                        {formatTimeInput(startSec)} → {formatTimeInput(endSec)}
                      </b>{' '}
                      ({formatDuration(Math.max(0, endSec - startSec))})
                    </span>
                    <div className="flex items-center gap-1.5">
                      <button
                        type="button"
                        onClick={() => {
                          const s = Math.min(currentTime, Math.max(0, endSec - 0.5));
                          setStartSec(Number(s.toFixed(1)));
                        }}
                        className="rounded-lg bg-blue-600/12 px-2.5 py-1 text-[11px] font-semibold text-blue-700 hover:bg-blue-600/20 dark:text-blue-300"
                      >
                        {locale === 'zh' ? '设为起点' : 'Set Start'}
                      </button>
                      <button
                        type="button"
                        onClick={() => {
                          const en = Math.max(currentTime, Math.min(duration, startSec + 0.5));
                          setEndSec(Number(en.toFixed(1)));
                        }}
                        className="rounded-lg bg-emerald-600/12 px-2.5 py-1 text-[11px] font-semibold text-emerald-700 hover:bg-emerald-600/20 dark:text-emerald-300"
                      >
                        {locale === 'zh' ? '设为终点' : 'Set End'}
                      </button>
                    </div>
                  </div>

                  <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                    <div>
                      <div className="mb-1 flex justify-between text-[11px] text-slate-500">
                        <span>{locale === 'zh' ? '起始时间' : 'Start Time'}</span>
                        <span className="font-mono">{formatTimeInput(startSec)}</span>
                      </div>
                      <input
                        type="range"
                        min={0}
                        max={Math.max(0.5, endSec - 0.2)}
                        step={0.1}
                        value={startSec}
                        onChange={(e) => {
                          const val = Number(e.target.value);
                          setStartSec(val);
                          if (videoRef.current) videoRef.current.currentTime = val;
                        }}
                        className="zd-range"
                      />
                    </div>
                    <div>
                      <div className="mb-1 flex justify-between text-[11px] text-slate-500">
                        <span>{locale === 'zh' ? '结束时间' : 'End Time'}</span>
                        <span className="font-mono">{formatTimeInput(endSec)}</span>
                      </div>
                      <input
                        type="range"
                        min={Math.min(duration, startSec + 0.2)}
                        max={duration}
                        step={0.1}
                        value={endSec}
                        onChange={(e) => {
                          const val = Number(e.target.value);
                          setEndSec(val);
                          if (videoRef.current) videoRef.current.currentTime = val;
                        }}
                        className="zd-range"
                      />
                    </div>
                  </div>
                </div>
              )}
            </div>
          </div>

          {/* Right Controls */}
          <div className="space-y-4 lg:col-span-5">
            <div className="zd-panel space-y-5 p-4 sm:p-5">
              {tab === 'trim' ? (
                <>
                  {/* Trim Speed Mode */}
                  <div>
                    <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
                      {locale === 'zh' ? '裁剪模式' : 'Trim Engine Mode'}
                    </p>
                    <div className="grid grid-cols-2 gap-2">
                      <button
                        type="button"
                        disabled={rotation !== 0 || flipH}
                        onClick={() => setTrimLossless(true)}
                        className={`rounded-xl border p-2.5 text-left text-xs transition-colors disabled:opacity-40 ${
                          trimLossless
                            ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:border-blue-400 dark:text-blue-200'
                            : 'border-slate-900/10 bg-well-light text-slate-700 dark:border-white/10 dark:bg-well-dark dark:text-slate-300'
                        }`}
                      >
                        <div className="font-bold">⚡ {locale === 'zh' ? '无损秒剪' : 'Lossless Copy'}</div>
                        <div className="mt-0.5 text-[10px] opacity-75">
                          {locale === 'zh' ? '原画质零损、1秒出片' : 'Instant stream copy'}
                        </div>
                      </button>
                      <button
                        type="button"
                        onClick={() => setTrimLossless(false)}
                        className={`rounded-xl border p-2.5 text-left text-xs transition-colors ${
                          !trimLossless
                            ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:border-blue-400 dark:text-blue-200'
                            : 'border-slate-900/10 bg-well-light text-slate-700 dark:border-white/10 dark:bg-well-dark dark:text-slate-300'
                        }`}
                      >
                        <div className="font-bold">🎯 {locale === 'zh' ? '帧精确重编' : 'Frame Accurate'}</div>
                        <div className="mt-0.5 text-[10px] opacity-75">
                          {locale === 'zh' ? '精确到单帧/支持旋转' : 'Exact cut + rotate/flip'}
                        </div>
                      </button>
                    </div>
                  </div>

                  {/* Rotation / Flip / Mute */}
                  <div>
                    <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
                      {locale === 'zh' ? '画面纠正与音轨' : 'Transform & Audio'}
                    </p>
                    <div className="flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => setRotation(((rotation + 90) % 360) as 0 | 90 | 180 | 270)}
                        className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium ${
                          rotation !== 0
                            ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:text-blue-300'
                            : 'border-slate-900/10 bg-well-light text-slate-700 dark:border-white/10 dark:bg-well-dark dark:text-slate-300'
                        }`}
                      >
                        <RotateCw className="h-3.5 w-3.5" />
                        <span>{locale === 'zh' ? `顺时针 ${rotation}°` : `Rotate ${rotation}°`}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setFlipH((v) => !v)}
                        className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium ${
                          flipH
                            ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:text-blue-300'
                            : 'border-slate-900/10 bg-well-light text-slate-700 dark:border-white/10 dark:bg-well-dark dark:text-slate-300'
                        }`}
                      >
                        <FlipHorizontal className="h-3.5 w-3.5" />
                        <span>{locale === 'zh' ? '水平镜像' : 'Mirror'}</span>
                      </button>
                      <button
                        type="button"
                        onClick={() => setMuteAudio((v) => !v)}
                        className={`inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-medium ${
                          muteAudio
                            ? 'border-rose-500 bg-rose-500/10 text-rose-600 dark:text-rose-300'
                            : 'border-slate-900/10 bg-well-light text-slate-700 dark:border-white/10 dark:bg-well-dark dark:text-slate-300'
                        }`}
                      >
                        <VolumeX className="h-3.5 w-3.5" />
                        <span>{locale === 'zh' ? '去除原声' : 'Mute'}</span>
                      </button>
                    </div>
                  </div>

                  <button
                    type="button"
                    disabled={running}
                    onClick={() => void runTrim()}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-3 text-sm font-semibold text-white shadow-sm hover:bg-blue-700 disabled:opacity-50"
                  >
                    {running ? <Loader2 className="h-4 w-4 animate-spin" /> : <Scissors className="h-4 w-4" />}
                    <span>
                      {trimLossless
                        ? locale === 'zh'
                          ? '开始无损秒级裁剪'
                          : 'Start Lossless Trim'
                        : locale === 'zh'
                          ? '开始精确裁剪并导出'
                          : 'Trim & Export Video'}
                    </span>
                  </button>
                </>
              ) : (
                <>
                  {/* Convert Target Format */}
                  <div>
                    <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
                      {locale === 'zh' ? '目标输出格式' : 'Target Output Format'}
                    </p>
                    <div className="space-y-1.5">
                      {(
                        [
                          {
                            id: 'mp4',
                            zh: 'MP4（H.264 通用兼容，微信/PPT/剪映通吃）',
                            en: 'MP4 (Universal H.264 + AAC)',
                          },
                          {
                            id: 'mp4-copy',
                            zh: '⚡ MP4 秒速换壳（MKV/MOV 零重编码瞬转）',
                            en: '⚡ Instant MP4 Remux (Stream Copy)',
                          },
                          { id: 'mov', zh: 'MOV（Apple QuickTime / Final Cut）', en: 'MOV (Apple QuickTime)' },
                          { id: 'webm', zh: 'WebM（网页嵌入式轻量格式）', en: 'WebM (Web Optimized)' },
                          { id: 'mkv', zh: 'MKV（开源全能封装格式）', en: 'MKV (Matroska)' },
                        ] as const
                      ).map((opt) => (
                        <button
                          key={opt.id}
                          type="button"
                          onClick={() => setConvertTarget(opt.id)}
                          className={`w-full rounded-xl border px-3 py-2 text-left text-xs font-medium transition-colors ${
                            convertTarget === opt.id
                              ? 'border-blue-600 bg-blue-600/10 text-blue-700 dark:border-blue-400 dark:text-blue-200'
                              : 'border-slate-900/[0.08] bg-well-light/70 text-slate-700 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                          }`}
                        >
                          {locale === 'zh' ? opt.zh : opt.en}
                        </button>
                      ))}
                    </div>
                  </div>

                  {convertTarget !== 'mp4-copy' && (
                    <div>
                      <p className="mb-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200">
                        {locale === 'zh' ? '输出分辨率上限' : 'Max Output Resolution'}
                      </p>
                      <div className="grid grid-cols-3 gap-1.5">
                        {(
                          [
                            { id: 'original', label: locale === 'zh' ? '保持原画' : 'Original' },
                            { id: '1080', label: '1080p' },
                            { id: '720', label: '720p' },
                          ] as const
                        ).map((r) => (
                          <button
                            key={r.id}
                            type="button"
                            onClick={() => setResCap(r.id)}
                            className={`rounded-lg border py-1.5 text-xs font-semibold ${
                              resCap === r.id
                                ? 'border-blue-600 bg-blue-600 text-white'
                                : 'border-slate-900/10 bg-well-light text-slate-700 dark:border-white/10 dark:bg-well-dark dark:text-slate-300'
                            }`}
                          >
                            {r.label}
                          </button>
                        ))}
                      </div>
                    </div>
                  )}

                  <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
                    <input
                      type="checkbox"
                      checked={convertMute}
                      onChange={(e) => setConvertMute(e.target.checked)}
                      className="rounded text-blue-600"
                    />
                    <span>{locale === 'zh' ? '同时去除音频轨（静音导出）' : 'Strip audio track (mute)'}</span>
                  </label>

                  <button
                    type="button"
                    disabled={running}
                    onClick={() => void runConvert()}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-3 text-sm font-semibold text-white shadow-sm hover:bg-blue-700 disabled:opacity-50"
                  >
                    {running ? <Loader2 className="h-4 w-4 animate-spin" /> : <Repeat className="h-4 w-4" />}
                    <span>{locale === 'zh' ? '开始本地格式转换' : 'Convert Format Locally'}</span>
                  </button>
                </>
              )}
            </div>
          </div>
        </div>
      )}

      {/* Active Progress Bar */}
      {running && (
        <div className="zd-panel mx-auto max-w-3xl space-y-3 p-4">
          <ProgressBar percent={progress} label={stageText} />
          <div className="flex justify-end">
            <button
              type="button"
              onClick={handleCancel}
              className="inline-flex items-center gap-1 rounded-lg bg-rose-500/10 px-3 py-1 text-xs font-semibold text-rose-600 hover:bg-rose-500/20 dark:text-rose-400"
            >
              <XCircle className="h-3.5 w-3.5" />
              <span>{locale === 'zh' ? '取消任务' : 'Cancel'}</span>
            </button>
          </div>
        </div>
      )}

      {/* Error Banner */}
      {error && (
        <div className="mx-auto flex max-w-3xl items-start gap-2.5 rounded-xl border border-rose-500/25 bg-rose-500/10 px-4 py-3 text-xs text-rose-700 dark:text-rose-300">
          <AlertCircle className="mt-0.5 h-4 w-4 shrink-0" />
          <span>{error}</span>
        </div>
      )}

      {/* Result Playback, Download & Next-Tool Handoff */}
      {resultMedia && (
        <div className="zd-panel mx-auto max-w-3xl space-y-4 border-emerald-500/30 p-5">
          <div className="flex flex-wrap items-center justify-between gap-2">
            <div>
              <h3 className="text-sm font-bold text-emerald-700 dark:text-emerald-300">
                {locale === 'zh' ? '视频处理完成！' : 'Video Ready!'}
              </h3>
              <p className="font-mono text-xs text-slate-500">
                {resultName} · {formatBytes(resultMedia.size)}
              </p>
            </div>
            <div className="flex flex-wrap items-center gap-2">
              <button
                type="button"
                disabled={saving}
                onClick={async () => {
                  if (saving) return;
                  setSaving(true);
                  try {
                    await resultMedia.save(resultName);
                  } catch (err) {
                    setError(err instanceof Error ? err.message : String(err));
                  } finally {
                    setSaving(false);
                  }
                }}
                className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-xs font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:opacity-60"
              >
                <Download className="h-4 w-4" />
                <span>{locale === 'zh' ? '导出视频' : 'Download Video'}</span>
              </button>
              <MobileSaveToVaultButton
                sourceToolId="video-toolkit"
                blob={resultMedia.blob}
                nativeToken={resultMedia.nativeToken}
                getFiles={
                  resultMedia.blob || resultMedia.nativeToken
                    ? undefined
                    : async () => [{ blob: await resultMedia.toFile(resultName), filename: resultName }]
                }
                filename={resultName}
              />
            </div>
          </div>

          <video
            key={resultMedia.url}
            src={resultMedia.url}
            controls
            playsInline
            className="mx-auto max-h-[340px] w-full rounded-xl bg-black"
          />

          <NextToolHandoff
            targetToolIds={['video-compressor', 'video-to-gif', 'extract-audio']}
            getFiles={async () => [await resultMedia.toFile(resultName)]}
            onHandoffToTool={onHandoffToTool}
          />
        </div>
      )}
    </div>
  );
}
