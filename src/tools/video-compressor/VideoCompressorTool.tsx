import { useCallback, useEffect, useRef, useState } from 'react';
import {
  AlertTriangle,
  Check,
  Cpu,
  Download,
  Film,
  FolderDown,
  Gauge,
  Loader2,
  Play,
  RefreshCw,
  Smartphone,
  Sparkles,
  VolumeX,
  XCircle,
  Zap,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import {
  getDesktopFFmpegCapabilities,
  isFFmpegLoaded,
  isNativeFFmpegAvailable,
  runFFmpegTaskMedia,
  VIDEO_LARGE_FILE_THRESHOLD,
  type DesktopFFmpegCapabilities,
  type DesktopFFmpegProgressStats,
  type DesktopHardwareEncoder,
  type FFmpegMediaResult,
} from '../../lib/ffmpeg';
import {
  compressAndroidNativeVideo,
  isAndroidNativeVideoCompressorAvailable,
  pickAndroidNativeVideo,
  saveAndroidCompressedVideo,
  type AndroidPickedVideo,
} from '../../lib/androidNativeVideo';
import { loadLocalSaveSettings } from '../../lib/localSave';
import {
  calcSavingsPercent,
  formatBytes,
  formatDuration,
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
type FpsOpt = 0 | 30 | 24;
type SpeedMode = 'fast' | 'balanced' | 'quality';
type EncoderChoice = 'cpu' | DesktopHardwareEncoder['id'];

const PRESET_CRF: Record<PresetId, number> = {
  small: 30,
  balanced: 25,
  high: 20,
};

interface CompressionPlan {
  primaryArgs: string[];
  fallbackArgs: string[][];
  attemptLabelsZh: string[];
  attemptLabelsEn: string[];
}

function buildCompressionPlan(params: {
  inputName: string;
  inputExt: string;
  outputName: string;
  crf: number;
  resolution: ResolutionOpt;
  maxFps: FpsOpt;
  speedMode: SpeedMode;
  stripAudio: boolean;
  isNativeDesktop: boolean;
  encoderChoice: EncoderChoice;
  hwEncoder?: DesktopHardwareEncoder;
}): CompressionPlan {
  const {
    inputName,
    inputExt,
    outputName,
    crf,
    resolution,
    maxFps,
    speedMode,
    stripAudio,
    isNativeDesktop,
    encoderChoice,
    hwEncoder,
  } = params;

  // Cap SHORT edge to target resolution so portrait 9:16 videos (e.g. 1080x1920) keep 1080p clarity
  // instead of shrinking to blurry 608x1080, while guaranteeing even dimensions for H.264.
  const scaleFilter =
    resolution > 0
      ? `scale='if(lte(iw,ih),min(${resolution},iw),-2)':'if(lte(iw,ih),-2,min(${resolution},ih))':flags=fast_bilinear,pad=ceil(iw/2)*2:ceil(ih/2)*2`
      : 'pad=ceil(iw/2)*2:ceil(ih/2)*2';

  // Both Desktop ffmpeg-static (5.3) and @ffmpeg/core WASM (5.1.4) support -fpsmax, capping FPS without upsampling <30fps clips
  const fpsArgs = maxFps > 0 ? ['-fpsmax', String(maxFps)] : [];

  const canTryAudioCopy =
    isNativeDesktop && !stripAudio && ['mp4', 'm4v'].includes(inputExt.toLowerCase());
  const audioPrimary = stripAudio
    ? ['-an']
    : canTryAudioCopy
      ? ['-c:a', 'copy']
      : ['-c:a', 'aac', '-b:a', '128k'];
  const audioSafe = stripAudio ? ['-an'] : ['-c:a', 'aac', '-b:a', '128k'];

  const cpuPreset = isNativeDesktop
    ? speedMode === 'fast'
      ? 'superfast'
      : speedMode === 'quality'
        ? 'faster'
        : 'veryfast'
    : speedMode === 'fast'
      ? 'ultrafast'
      : speedMode === 'quality'
        ? 'veryfast'
        : 'superfast';

  const buildCpuArgs = (audioArgs: string[]): string[] => [
    '-i',
    inputName,
    '-vf',
    scaleFilter,
    ...fpsArgs,
    '-c:v',
    'libx264',
    '-crf',
    String(crf),
    '-preset',
    cpuPreset,
    '-pix_fmt',
    'yuv420p',
    '-sn',
    '-dn',
    '-movflags',
    '+faststart',
    ...audioArgs,
    outputName,
  ];

  const cpuSafeArgs = buildCpuArgs(audioSafe);

  // Pure CPU (Web, Android fallback, or user explicitly chose CPU on Desktop)
  if (!isNativeDesktop || encoderChoice === 'cpu' || !hwEncoder) {
    const primary = isNativeDesktop && canTryAudioCopy ? buildCpuArgs(audioPrimary) : cpuSafeArgs;
    const fallbacks = isNativeDesktop && canTryAudioCopy ? [cpuSafeArgs] : [];
    const cpuLabelZh = isNativeDesktop ? 'CPU 多核编码' : 'FFmpeg.wasm 本地编码';
    const cpuLabelEn = isNativeDesktop ? 'Multi-Core CPU' : 'FFmpeg.wasm Local';
    return {
      primaryArgs: primary,
      fallbackArgs: fallbacks,
      attemptLabelsZh: [cpuLabelZh, ...(fallbacks.length > 0 ? [cpuLabelZh] : [])],
      attemptLabelsEn: [cpuLabelEn, ...(fallbacks.length > 0 ? [cpuLabelEn] : [])],
    };
  }

  // Hardware-accelerated GPU paths with seamless multi-stage fallback (never fails on exotic inputs!)
  const fallbackArgs: string[][] = [];
  const attemptLabelsZh: string[] = [];
  const attemptLabelsEn: string[] = [];
  let primaryArgs: string[];

  if (encoderChoice === 'h264_nvenc') {
    const nvPreset = speedMode === 'fast' ? 'p2' : speedMode === 'quality' ? 'p6' : 'p4';
    const nvCq = Math.min(40, crf + 3);
    if (resolution === 0) {
      // 100% VRAM zero-copy CUDA decode -> NVENC encode (4-8x faster!)
      primaryArgs = [
        '-hwaccel',
        'cuda',
        '-hwaccel_output_format',
        'cuda',
        '-i',
        inputName,
        ...fpsArgs,
        '-c:v',
        'h264_nvenc',
        '-preset',
        nvPreset,
        '-rc',
        'vbr',
        '-cq',
        String(nvCq),
        '-spatial-aq',
        '1',
        '-b:v',
        '0',
        '-sn',
        '-dn',
        '-movflags',
        '+faststart',
        ...audioPrimary,
        outputName,
      ];
    } else {
      primaryArgs = [
        '-hwaccel',
        'cuda',
        '-i',
        inputName,
        '-vf',
        scaleFilter,
        ...fpsArgs,
        '-c:v',
        'h264_nvenc',
        '-preset',
        nvPreset,
        '-rc',
        'vbr',
        '-cq',
        String(nvCq),
        '-spatial-aq',
        '1',
        '-b:v',
        '0',
        '-pix_fmt',
        'yuv420p',
        '-sn',
        '-dn',
        '-movflags',
        '+faststart',
        ...audioPrimary,
        outputName,
      ];
    }
    attemptLabelsZh.push(hwEncoder.labelZh);
    attemptLabelsEn.push(hwEncoder.label);

    // Stage 2: CPU decode + NVENC GPU encode + safe AAC (handles 10-bit HDR, odd dimensions, weird containers)
    fallbackArgs.push([
      '-i',
      inputName,
      '-vf',
      scaleFilter,
      ...fpsArgs,
      '-c:v',
      'h264_nvenc',
      '-preset',
      nvPreset,
      '-rc',
      'vbr',
      '-cq',
      String(nvCq),
      '-b:v',
      '0',
      '-pix_fmt',
      'yuv420p',
      '-sn',
      '-dn',
      '-movflags',
      '+faststart',
      ...audioSafe,
      outputName,
    ]);
    attemptLabelsZh.push(`${hwEncoder.labelZh}（兼容解码）`);
    attemptLabelsEn.push(`${hwEncoder.label} (Compat)`);
  } else if (encoderChoice === 'h264_amf') {
    const amfQuality = speedMode === 'fast' ? 'speed' : speedMode === 'quality' ? 'quality' : 'balanced';
    const amfQp = Math.min(40, crf + 2);
    const makeAmf = (audioArgs: string[]) => [
      '-i',
      inputName,
      '-vf',
      scaleFilter,
      ...fpsArgs,
      '-c:v',
      'h264_amf',
      '-quality',
      amfQuality,
      '-rc',
      'cqp',
      '-qp_i',
      String(amfQp),
      '-qp_p',
      String(amfQp),
      '-pix_fmt',
      'yuv420p',
      '-sn',
      '-dn',
      '-movflags',
      '+faststart',
      ...audioArgs,
      outputName,
    ];
    primaryArgs = makeAmf(audioPrimary);
    attemptLabelsZh.push(hwEncoder.labelZh);
    attemptLabelsEn.push(hwEncoder.label);
    if (canTryAudioCopy) {
      fallbackArgs.push(makeAmf(audioSafe));
      attemptLabelsZh.push(hwEncoder.labelZh);
      attemptLabelsEn.push(hwEncoder.label);
    }
  } else if (encoderChoice === 'h264_qsv') {
    const qsvPreset = speedMode === 'fast' ? 'veryfast' : speedMode === 'quality' ? 'medium' : 'faster';
    const qsvQ = Math.min(40, crf + 2);
    const makeQsv = (audioArgs: string[]) => [
      '-i',
      inputName,
      '-vf',
      scaleFilter,
      ...fpsArgs,
      '-c:v',
      'h264_qsv',
      '-preset',
      qsvPreset,
      '-global_quality',
      String(qsvQ),
      '-pix_fmt',
      'nv12',
      '-sn',
      '-dn',
      '-movflags',
      '+faststart',
      ...audioArgs,
      outputName,
    ];
    primaryArgs = makeQsv(audioPrimary);
    attemptLabelsZh.push(hwEncoder.labelZh);
    attemptLabelsEn.push(hwEncoder.label);
    if (canTryAudioCopy) {
      fallbackArgs.push(makeQsv(audioSafe));
      attemptLabelsZh.push(hwEncoder.labelZh);
      attemptLabelsEn.push(hwEncoder.label);
    }
  } else if (encoderChoice === 'h264_mf') {
    const mfQuality = Math.max(35, Math.min(90, 115 - crf * 2));
    const makeMf = (audioArgs: string[]) => [
      '-i',
      inputName,
      '-vf',
      scaleFilter,
      ...fpsArgs,
      '-c:v',
      'h264_mf',
      '-hw_encoding',
      '1',
      '-rate_control',
      'quality',
      '-quality',
      String(mfQuality),
      '-pix_fmt',
      'nv12',
      '-sn',
      '-dn',
      '-movflags',
      '+faststart',
      ...audioArgs,
      outputName,
    ];
    primaryArgs = makeMf(audioPrimary);
    attemptLabelsZh.push(hwEncoder.labelZh);
    attemptLabelsEn.push(hwEncoder.label);
    if (canTryAudioCopy) {
      fallbackArgs.push(makeMf(audioSafe));
      attemptLabelsZh.push(hwEncoder.labelZh);
      attemptLabelsEn.push(hwEncoder.label);
    }
  } else if (encoderChoice === 'h264_videotoolbox') {
    const vtQ = Math.max(35, Math.min(82, Math.round(108 - crf * 1.8)));
    const makeVt = (audioArgs: string[]) => [
      '-i',
      inputName,
      '-vf',
      scaleFilter,
      ...fpsArgs,
      '-c:v',
      'h264_videotoolbox',
      '-q:v',
      String(vtQ),
      '-allow_sw',
      '1',
      '-pix_fmt',
      'yuv420p',
      '-sn',
      '-dn',
      '-movflags',
      '+faststart',
      ...audioArgs,
      outputName,
    ];
    primaryArgs = makeVt(audioPrimary);
    attemptLabelsZh.push(hwEncoder.labelZh);
    attemptLabelsEn.push(hwEncoder.label);
    if (canTryAudioCopy) {
      fallbackArgs.push(makeVt(audioSafe));
      attemptLabelsZh.push(hwEncoder.labelZh);
      attemptLabelsEn.push(hwEncoder.label);
    }
  } else {
    // Linux h264_vaapi
    const vaQp = Math.min(40, crf + 2);
    const makeVaapi = (audioArgs: string[]) => [
      '-vaapi_device',
      '/dev/dri/renderD128',
      '-i',
      inputName,
      '-vf',
      `${scaleFilter},format=nv12,hwupload`,
      ...fpsArgs,
      '-c:v',
      'h264_vaapi',
      '-qp',
      String(vaQp),
      '-sn',
      '-dn',
      '-movflags',
      '+faststart',
      ...audioArgs,
      outputName,
    ];
    primaryArgs = makeVaapi(audioPrimary);
    attemptLabelsZh.push(hwEncoder.labelZh);
    attemptLabelsEn.push(hwEncoder.label);
    if (canTryAudioCopy) {
      fallbackArgs.push(makeVaapi(audioSafe));
      attemptLabelsZh.push(hwEncoder.labelZh);
      attemptLabelsEn.push(hwEncoder.label);
    }
  }

  // Final guaranteed safety net: universal CPU libx264 + AAC
  fallbackArgs.push(cpuSafeArgs);
  attemptLabelsZh.push('CPU 多核兼容回退');
  attemptLabelsEn.push('Multi-Core CPU Fallback');

  return { primaryArgs, fallbackArgs, attemptLabelsZh, attemptLabelsEn };
}

function formatEta(sec: number, locale: 'zh' | 'en'): string {
  const s = Math.max(1, Math.round(sec));
  if (s < 60) return locale === 'zh' ? `${s} 秒` : `${s}s`;
  const m = Math.floor(s / 60);
  const rem = s % 60;
  return locale === 'zh' ? `${m} 分 ${rem} 秒` : `${m}m ${rem}s`;
}

interface UnifiedOutput {
  url: string;
  size: number;
  blob: Blob | null;
  nativeToken?: string;
  engineLabel: string;
  elapsedSec: number;
  save: (filename: string) => Promise<string | null>;
  saveLocalZeroCopy?: (filename: string) => Promise<{
    savedName: string;
    relativeFolder: string;
    shared?: boolean;
  }>;
  getBlobForVault: () => Promise<Blob>;
  release: () => void;
}

export default function VideoCompressorTool({
  initialFiles,
  onConsumeInitialFiles,
}: ToolComponentProps) {
  const { t, locale } = useLanguage();
  const nativeDesktopFFmpeg = isNativeFFmpegAvailable();
  const androidNativeHardware = isAndroidNativeVideoCompressorAvailable();

  const [file, setFile] = useState<File | null>(null);
  const [sourceUrl, setSourceUrl] = useState<string | null>(null);
  const [androidVideo, setAndroidVideo] = useState<AndroidPickedVideo | null>(null);
  const [output, setOutput] = useState<UnifiedOutput | null>(null);
  const [saving, setSaving] = useState<boolean>(false);
  const [savingLocal, setSavingLocal] = useState<boolean>(false);
  const [savedLocal, setSavedLocal] = useState<boolean>(false);
  const [savedNotice, setSavedNotice] = useState<string | null>(null);

  const [hwCaps, setHwCaps] = useState<DesktopFFmpegCapabilities | null>(null);
  const [encoderChoice, setEncoderChoice] = useState<EncoderChoice>('cpu');

  const [preset, setPreset] = useState<PresetId>('balanced');
  const [crf, setCrf] = useState<number>(25);
  const [resolution, setResolution] = useState<ResolutionOpt>(0);
  const [maxFps, setMaxFps] = useState<FpsOpt>(0);
  const [speedMode, setSpeedMode] = useState<SpeedMode>(
    nativeDesktopFFmpeg ? 'balanced' : 'fast'
  );
  const [stripAudio, setStripAudio] = useState<boolean>(false);

  const [phase, setPhase] = useState<'idle' | 'loading-core' | 'encoding'>('idle');
  const [progress, setProgress] = useState<number>(0);
  const [liveStats, setLiveStats] = useState<{
    speed: number | null;
    etaSec: number | null;
    engineLabel: string | null;
  }>({ speed: null, etaSec: null, engineLabel: null });
  const [error, setError] = useState<string | null>(null);

  const abortRef = useRef<AbortController | null>(null);
  const sourceUrlRef = useRef<string | null>(null);
  const outputRef = useRef<UnifiedOutput | null>(null);

  // Detect Desktop GPU hardware encoders once on mount (already pre-warmed in Electron main)
  useEffect(() => {
    if (!nativeDesktopFFmpeg) return;
    let active = true;
    void getDesktopFFmpegCapabilities().then((caps) => {
      if (!active || !caps) return;
      setHwCaps(caps);
      if (caps.recommended) {
        setEncoderChoice(caps.recommended);
      } else {
        setEncoderChoice('cpu');
      }
    });
    return () => {
      active = false;
    };
  }, [nativeDesktopFFmpeg]);

  const clearOutput = useCallback(() => {
    if (outputRef.current) {
      outputRef.current.release();
      outputRef.current = null;
    }
    setOutput(null);
    setSavedLocal(false);
    setSavedNotice(null);
  }, []);

  useUnmountCleanup(() => {
    abortRef.current?.abort();
    if (sourceUrlRef.current) URL.revokeObjectURL(sourceUrlRef.current);
    if (outputRef.current) outputRef.current.release();
  });

  const loadFiles = useCallback(
    (incoming: File[]) => {
      const f = incoming[0];
      if (!f) return;
      if (sourceUrlRef.current) URL.revokeObjectURL(sourceUrlRef.current);
      clearOutput();

      const url = URL.createObjectURL(f);
      sourceUrlRef.current = url;
      setAndroidVideo(null);
      setFile(f);
      setSourceUrl(url);
      setError(null);
      setProgress(0);
      setPhase('idle');
    },
    [clearOutput]
  );

  useInitialFiles(initialFiles, onConsumeInitialFiles, loadFiles);

  const handleAndroidPick = async () => {
    setError(null);
    try {
      const picked = await pickAndroidNativeVideo();
      if (picked.canceled || !picked.uri) return;
      if (sourceUrlRef.current) {
        URL.revokeObjectURL(sourceUrlRef.current);
        sourceUrlRef.current = null;
      }
      clearOutput();
      setFile(null);
      setSourceUrl(null);
      setAndroidVideo(picked);
      setProgress(0);
      setPhase('idle');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  };

  const applyPreset = (id: PresetId) => {
    setPreset(id);
    setCrf(PRESET_CRF[id]);
  };

  const applyFastOptimizePreset = () => {
    if (nativeDesktopFFmpeg) {
      setResolution(1080);
      setMaxFps(30);
      setSpeedMode('fast');
    } else {
      setResolution(720);
      setMaxFps(30);
      setSpeedMode('fast');
    }
  };

  const activeHwEncoder =
    hwCaps?.encoders.find((e) => e.id === encoderChoice) || undefined;

  const handleCompress = async () => {
    if (!file && !androidVideo?.uri) return;
    setError(null);
    clearOutput();

    const controller = new AbortController();
    abortRef.current = controller;
    const startMs = Date.now();

    // Fast Path 1: Android Native Media3 Hardware Codec (15-30x faster, 0 WebView RAM copy!)
    if (androidVideo?.uri) {
      setProgress(0);
      setPhase('encoding');
      setLiveStats({
        speed: null,
        etaSec: null,
        engineLabel: locale === 'zh' ? 'Android 芯片硬编' : 'Android Hardware MediaCodec',
      });

      try {
        const res = await compressAndroidNativeVideo(
          {
            uri: androidVideo.uri,
            crf,
            maxHeight: resolution,
            maxFps,
            stripAudio,
            width: androidVideo.width,
            height: androidVideo.height,
            bitrate: androidVideo.bitrate,
            fps: androidVideo.fps,
          },
          {
            signal: controller.signal,
            onProgress: (pct, etaSec) => {
              setPhase('encoding');
              setProgress(pct);
              setLiveStats({
                speed: null,
                etaSec: typeof etaSec === 'number' && etaSec > 0 ? etaSec : null,
                engineLabel: locale === 'zh' ? 'Android 芯片硬编' : 'Android Hardware MediaCodec',
              });
            },
          }
        );

        if (controller.signal.aborted) {
          res.release();
          return;
        }
        const elapsedSec = Math.max(0.1, (Date.now() - startMs) / 1000);
        const unified: UnifiedOutput = {
          url: res.url,
          size: res.size,
          blob: null,
          engineLabel: locale === 'zh' ? 'Android 芯片硬件加速' : 'Android Hardware MediaCodec',
          elapsedSec,
          save: async (filename: string) => {
            const settings = await loadLocalSaveSettings();
            const subfolder = settings.androidSubfolder || 'ZeroDrop';
            const saved = await saveAndroidCompressedVideo({
              outputPath: res.outputPath,
              filename,
              subfolder,
              directory: 'movies',
            });
            if (saved.shared) {
              return locale === 'zh'
                ? '已打开系统分享 / 保存菜单'
                : 'Opened system Share / Save sheet';
            }
            const folder = saved.relativeFolder || `Movies/${subfolder}`;
            return locale === 'zh'
              ? `已保存到 ${folder}/${saved.savedName}`
              : `Saved to ${folder}/${saved.savedName}`;
          },
          saveLocalZeroCopy: async (filename: string) => {
            const settings = await loadLocalSaveSettings();
            const subfolder = settings.androidSubfolder || 'ZeroDrop';
            const saved = await saveAndroidCompressedVideo({
              outputPath: res.outputPath,
              filename,
              subfolder,
              directory: 'documents',
            });
            return {
              savedName: saved.savedName,
              relativeFolder: saved.relativeFolder || `Documents/${subfolder}`,
              shared: saved.shared,
            };
          },
          getBlobForVault: () => res.toBlob(),
          release: () => res.release(),
        };
        outputRef.current = unified;
        setOutput(unified);
      } catch (err) {
        if (err instanceof DOMException && err.name === 'AbortError') {
          setError(null);
        } else {
          setError(err instanceof Error ? err.message : String(err));
        }
      } finally {
        setPhase('idle');
        setLiveStats({ speed: null, etaSec: null, engineLabel: null });
        abortRef.current = null;
      }
      return;
    }

    // Fast Path 2: Desktop Native FFmpeg (GPU Hardware or Multi-Core CPU) / Web FFmpeg.wasm
    if (!file) return;
    const ext = getFileExtension(file.name) || 'mp4';
    const inputName = `input.${ext}`;
    const outputName = 'compressed.mp4';

    const plan = buildCompressionPlan({
      inputName,
      inputExt: ext,
      outputName,
      crf,
      resolution,
      maxFps,
      speedMode,
      stripAudio,
      isNativeDesktop: nativeDesktopFFmpeg,
      encoderChoice,
      hwEncoder: activeHwEncoder,
    });

    setProgress(0);
    setPhase(isFFmpegLoaded() ? 'encoding' : 'loading-core');
    setLiveStats({
      speed: null,
      etaSec: null,
      engineLabel: locale === 'zh' ? plan.attemptLabelsZh[0] : plan.attemptLabelsEn[0],
    });

    try {
      const result: FFmpegMediaResult = await runFFmpegTaskMedia({
        inputs: [{ name: inputName, file }],
        args: plan.primaryArgs,
        fallbackArgs: plan.fallbackArgs.length > 0 ? plan.fallbackArgs : undefined,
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
        onStats: (stats: DesktopFFmpegProgressStats) => {
          const labels = locale === 'zh' ? plan.attemptLabelsZh : plan.attemptLabelsEn;
          const activeLabel = labels[stats.attemptIndex] || labels[0];
          setLiveStats({
            speed: stats.speed,
            etaSec: stats.etaSec,
            engineLabel: activeLabel,
          });
        },
      });

      if (controller.signal.aborted) {
        result.release();
        return;
      }
      const elapsedSec = Math.max(0.1, (Date.now() - startMs) / 1000);
      const labels = locale === 'zh' ? plan.attemptLabelsZh : plan.attemptLabelsEn;
      const usedIdx = typeof result.attemptIndex === 'number' ? result.attemptIndex : 0;
      const usedEngine = labels[usedIdx] || labels[0];

      const unified: UnifiedOutput = {
        url: result.url,
        size: result.size,
        blob: result.blob,
        nativeToken: result.nativeToken,
        engineLabel: usedEngine,
        elapsedSec,
        save: async (filename: string) => {
          await result.save(filename);
          return null;
        },
        getBlobForVault: async () => {
          if (result.blob) return result.blob;
          const resp = await fetch(result.url);
          if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
          return resp.blob();
        },
        release: () => result.release(),
      };

      outputRef.current = unified;
      setOutput(unified);
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        setError(null);
      } else {
        setError(err instanceof Error ? err.message : String(err));
      }
    } finally {
      setPhase('idle');
      setLiveStats({ speed: null, etaSec: null, engineLabel: null });
      abortRef.current = null;
    }
  };

  const handleCancel = () => {
    abortRef.current?.abort();
  };

  const handleReset = () => {
    abortRef.current?.abort();
    if (sourceUrlRef.current) {
      URL.revokeObjectURL(sourceUrlRef.current);
      sourceUrlRef.current = null;
    }
    clearOutput();
    setFile(null);
    setSourceUrl(null);
    setAndroidVideo(null);
    setError(null);
    setPhase('idle');
    setProgress(0);
    setLiveStats({ speed: null, etaSec: null, engineLabel: null });
  };

  const sourceName = file?.name || androidVideo?.name || 'video.mp4';
  const sourceSize = file?.size ?? androidVideo?.size ?? 0;

  const handleDownload = async () => {
    if (!output || saving) return;
    setSaving(true);
    setSavedNotice(null);
    try {
      const notice = await output.save(`${getBaseName(sourceName)}-compressed.mp4`);
      if (notice) setSavedNotice(notice);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSaving(false);
    }
  };

  const handleSaveLocalZeroCopy = async () => {
    if (!output?.saveLocalZeroCopy || savingLocal) return;
    setSavingLocal(true);
    setError(null);
    setSavedNotice(null);
    try {
      const saved = await output.saveLocalZeroCopy(`${getBaseName(sourceName)}-compressed.mp4`);
      setSavedLocal(true);
      if (saved.shared) {
        setSavedNotice(
          locale === 'zh'
            ? '已打开系统分享 / 保存菜单'
            : 'Opened system Share / Save sheet'
        );
      } else {
        setSavedNotice(
          locale === 'zh'
            ? `已保存到 ${saved.relativeFolder}/${saved.savedName}`
            : `Saved to ${saved.relativeFolder}/${saved.savedName}`
        );
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setSavingLocal(false);
    }
  };

  // Empty State
  if (!file && !androidVideo) {
    if (androidNativeHardware) {
      return (
        <div className="mx-auto max-w-3xl space-y-4">
          <div className="zd-panel flex flex-col items-center justify-center gap-4 p-6 text-center sm:p-8">
            <div className="flex h-14 w-14 items-center justify-center rounded-2xl bg-blue-600/10 text-blue-600 dark:bg-blue-500/15 dark:text-blue-400">
              <Smartphone className="h-7 w-7" />
            </div>
            <div className="space-y-1.5">
              <div className="inline-flex items-center gap-1.5 rounded-full border border-emerald-500/25 bg-emerald-500/10 px-3 py-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                <Zap className="h-3.5 w-3.5 text-amber-500" />
                <span>
                  {locale === 'zh'
                    ? 'Android 芯片硬件加速（支持 1GB+ 超大视频）'
                    : 'Android Hardware MediaCodec (1GB+ Safe)'}
                </span>
              </div>
              <h3 className="text-base font-bold text-slate-900 dark:text-white">
                {locale === 'zh' ? '选择要压缩的本地视频' : 'Pick a Video to Compress'}
              </h3>
              <p className="mx-auto max-w-md text-xs leading-relaxed text-slate-500 dark:text-slate-400">
                {locale === 'zh'
                  ? '直接调用手机芯片硬件编解码与零拷贝文件流，速度比网页版快 15~30 倍，压 1GB 以上视频也不卡不闪退。'
                  : 'Uses native hardware MediaCodec & zero-copy file streams — 15–30× faster with zero OOM even on 1GB+ videos.'}
              </p>
            </div>
            <button
              type="button"
              onClick={() => void handleAndroidPick()}
              className="inline-flex items-center gap-2 rounded-xl bg-blue-600 px-6 py-3 text-sm font-semibold text-white shadow-sm hover:bg-blue-700 active:scale-[0.99] dark:bg-blue-500 dark:hover:bg-blue-600"
            >
              <Film className="h-4 w-4" />
              <span>{locale === 'zh' ? '从相册 / 文件选择视频' : 'Select Video from Device'}</span>
            </button>
            {error && (
              <p className="text-xs text-rose-600 dark:text-rose-400">
                {t.common.errorPrefix}: {error}
              </p>
            )}
          </div>
        </div>
      );
    }

    const bestGpu = hwCaps?.encoders.find((e) => e.id === hwCaps.recommended) || hwCaps?.encoders[0];
    return (
      <div className="mx-auto max-w-3xl">
        <FileDropArea
          accept="video/mp4,video/webm,video/quicktime,video/x-matroska,video/*"
          onFiles={loadFiles}
          title={t.common.dropOrClick}
          subtitle={
            nativeDesktopFFmpeg
              ? locale === 'zh'
                ? bestGpu
                  ? `支持 MP4 / WebM / MOV / MKV · 桌面版原生零拷贝直读 + ${bestGpu.labelZh}，超大视频极速本地压缩`
                  : '支持 MP4 / WebM / MOV / MKV · 桌面版原生多核 FFmpeg 零拷贝直读，超大视频极速本地压缩'
                : bestGpu
                  ? `Supports MP4, WebM, MOV, MKV · Zero-copy Desktop FFmpeg + ${bestGpu.label}`
                  : 'Supports MP4, WebM, MOV, MKV · Desktop native multi-core zero-copy FFmpeg for large videos'
              : locale === 'zh'
                ? '支持 MP4 / WebM / MOV · 本地 FFmpeg.wasm 编码，文件绝不上传'
                : 'Supports MP4, WebM, MOV · Local FFmpeg.wasm H.264 encoding, zero server uploads'
          }
        />
      </div>
    );
  }

  const isRunning = phase !== 'idle';
  const isLargeWebFile = !nativeDesktopFFmpeg && !androidVideo && sourceSize > VIDEO_LARGE_FILE_THRESHOLD;
  const showSpeedTipBanner =
    sourceSize >= 150 * 1024 * 1024 &&
    resolution === 0 &&
    maxFps === 0 &&
    (encoderChoice === 'cpu' || !nativeDesktopFFmpeg) &&
    !androidVideo;
  const outputUrl = output?.url || null;
  const hasGpuEncoders = Boolean(hwCaps && hwCaps.encoders.length > 0);

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      {/* Left Video Preview & Result */}
      <div className="space-y-4 lg:col-span-8">
        {/* On Android APK, if user arrived via homepage SmartDropzone / Vault (JS File), offer 1-tap switch to Hardware MediaCodec */}
        {androidNativeHardware && file && !androidVideo && !isRunning && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-emerald-500/30 bg-emerald-500/[0.08] p-4 text-xs text-emerald-900 dark:text-emerald-200">
            <div className="flex items-start gap-2">
              <Zap className="mt-0.5 h-4 w-4 shrink-0 text-amber-500" />
              <span>
                {locale === 'zh'
                  ? '当前视频通过网页通道传入，将使用较慢的软件编码；改用手机芯片硬件加速通道重选可提速 15~30 倍且支持 1GB+ 视频！'
                  : 'This file was passed via web picker (slow software WASM). Re-pick via Android Hardware MediaCodec for 15–30× speed & 1GB+ support!'}
              </span>
            </div>
            <button
              type="button"
              onClick={() => void handleAndroidPick()}
              className="shrink-0 rounded-lg bg-emerald-600 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-emerald-700"
            >
              {locale === 'zh' ? '改用芯片硬件加速重选' : 'Switch to Hardware Picker'}
            </button>
          </div>
        )}

        {isLargeWebFile && (
          <div className="flex items-start gap-2.5 rounded-2xl border border-amber-500/30 bg-amber-500/[0.08] p-4 text-xs leading-relaxed text-amber-800 dark:text-amber-200">
            <AlertTriangle className="mt-0.5 h-4 w-4 shrink-0" />
            <span>
              {replaceTemplate(t.common.fileTooLargeVideo, {
                size: formatBytes(sourceSize),
              })}
            </span>
          </div>
        )}

        {showSpeedTipBanner && !isRunning && !output && (
          <div className="flex flex-wrap items-center justify-between gap-3 rounded-2xl border border-blue-500/25 bg-blue-500/[0.06] px-4 py-3 text-xs text-blue-800 dark:text-blue-200">
            <div className="flex items-center gap-2">
              <Sparkles className="h-4 w-4 shrink-0 text-blue-600 dark:text-blue-400" />
              <span>
                {locale === 'zh'
                  ? `检测到较大视频（${formatBytes(sourceSize)}），开启「${nativeDesktopFFmpeg ? '1080p' : '720p'} + 30fps + 极速档」可提速 2~4 倍`
                  : `Large video (${formatBytes(sourceSize)}): use ${nativeDesktopFFmpeg ? '1080p' : '720p'} + 30fps + Fast mode for 2–4× speedup`}
              </span>
            </div>
            <button
              type="button"
              onClick={applyFastOptimizePreset}
              className="shrink-0 rounded-lg bg-blue-600 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-blue-700"
            >
              {locale === 'zh' ? '一键提速配置' : 'Apply Fast Preset'}
            </button>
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
                  {sourceName}
                </p>
                <p className="font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400">
                  {t.common.original}: {formatBytes(sourceSize)}
                  {androidVideo && androidVideo.width && androidVideo.height
                    ? ` · ${androidVideo.width}×${androidVideo.height}`
                    : ''}
                  {androidVideo && androidVideo.durationMs
                    ? ` · ${formatDuration(androidVideo.durationMs / 1000)}`
                    : ''}
                </p>
              </div>
            </div>

            <button
              type="button"
              disabled={isRunning}
              onClick={handleReset}
              className="inline-flex shrink-0 items-center gap-1.5 rounded-lg border border-slate-900/[0.08] bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-200/70 disabled:opacity-40 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-300"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>{t.common.reset}</span>
            </button>
          </div>

          <div className="overflow-hidden rounded-xl border border-slate-900/[0.08] bg-black dark:border-white/[0.08]">
            {outputUrl || sourceUrl ? (
              <video
                key={outputUrl || sourceUrl}
                src={outputUrl || sourceUrl || undefined}
                controls
                playsInline
                className="max-h-[440px] w-full"
              />
            ) : androidVideo?.posterDataUrl ? (
              <div className="relative flex max-h-[380px] items-center justify-center bg-black">
                <img
                  src={androidVideo.posterDataUrl}
                  alt={sourceName}
                  className="max-h-[380px] w-full object-contain"
                />
                <span className="absolute bottom-2.5 right-2.5 rounded-lg bg-black/70 px-2.5 py-1 font-mono text-[11px] font-medium text-white backdrop-blur-sm">
                  {locale === 'zh' ? '零拷贝直读预览帧' : 'Zero-copy source preview'}
                </span>
              </div>
            ) : (
              <div className="flex h-48 items-center justify-center text-xs text-slate-400">
                {sourceName}
              </div>
            )}
          </div>

          {/* Encoding Progress with Live Speed & ETA */}
          {isRunning && (
            <div className="mt-4 rounded-xl border border-blue-500/20 bg-blue-500/[0.05] p-4">
              <div className="flex items-start justify-between gap-4">
                <div className="min-w-0 flex-1 space-y-2">
                  <ProgressBar
                    percent={progress}
                    label={
                      phase === 'loading-core'
                        ? t.common.ffmpegLoading
                        : liveStats.engineLabel
                          ? locale === 'zh'
                            ? `正在编码（${liveStats.engineLabel}）...`
                            : `Encoding (${liveStats.engineLabel})...`
                          : t.tools.videoCompressor.encoding
                    }
                    accent="blue"
                  />
                  {(liveStats.speed !== null || liveStats.etaSec !== null) && (
                    <div className="flex flex-wrap items-center gap-3 font-mono text-[11px] tabular-nums text-blue-700 dark:text-blue-300">
                      {liveStats.speed !== null && (
                        <span>
                          ⚡ {liveStats.speed.toFixed(1)}x
                        </span>
                      )}
                      {liveStats.etaSec !== null && (
                        <span>
                          {locale === 'zh'
                            ? `预计剩余 ${formatEta(liveStats.etaSec, 'zh')}`
                            : `ETA ${formatEta(liveStats.etaSec, 'en')}`}
                        </span>
                      )}
                    </div>
                  )}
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
          {output && (
            <div className="mt-4 space-y-3 rounded-xl border border-emerald-500/25 bg-emerald-500/[0.07] p-4">
              <div className="flex flex-wrap items-center justify-between gap-4">
                <div>
                  <div className="flex flex-wrap items-center gap-2">
                    <p className="text-xs font-semibold text-emerald-700 dark:text-emerald-300">
                      {t.tools.videoCompressor.resultReady}
                    </p>
                    <span className="rounded-md bg-emerald-600/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                      {output.engineLabel} · {output.elapsedSec.toFixed(1)}s
                    </span>
                  </div>
                  <div className="mt-1 flex flex-wrap items-center gap-2 font-mono text-sm tabular-nums">
                    <span className="text-slate-500 dark:text-slate-400">
                      {formatBytes(sourceSize)}
                    </span>
                    <span className="text-slate-400">→</span>
                    <span className="font-bold text-slate-900 dark:text-white">
                      {formatBytes(output.size)}
                    </span>
                    {sourceSize > 0 && (
                      <span
                        className={`rounded-md px-2 py-0.5 text-xs font-bold ${
                          calcSavingsPercent(sourceSize, output.size) > 0
                            ? 'bg-emerald-600 text-white'
                            : 'bg-slate-600 text-white'
                        }`}
                      >
                        {formatSavingsLabel(sourceSize, output.size)}
                      </span>
                    )}
                  </div>
                </div>

                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={saving}
                    onClick={() => void handleDownload()}
                    className="inline-flex items-center gap-2 rounded-xl bg-emerald-600 px-4 py-2.5 text-sm font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:opacity-60 dark:bg-emerald-500 dark:hover:bg-emerald-600"
                  >
                    <Download className="h-4 w-4" />
                    <span>
                      {androidVideo
                        ? locale === 'zh'
                          ? '保存到相册 / 下载'
                          : 'Save to Gallery'
                        : `${t.common.download} MP4`}
                    </span>
                  </button>
                  {output.saveLocalZeroCopy ? (
                    <button
                      type="button"
                      disabled={savingLocal}
                      onClick={() => void handleSaveLocalZeroCopy()}
                      className={
                        savedLocal
                          ? 'inline-flex items-center justify-center gap-1.5 rounded-xl border border-emerald-500/35 bg-emerald-500/12 px-3.5 py-2.5 text-xs font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/20 disabled:opacity-60 dark:text-emerald-300'
                          : 'inline-flex items-center justify-center gap-1.5 rounded-xl border border-indigo-500/30 bg-indigo-500/[0.08] px-3.5 py-2.5 text-xs font-semibold text-indigo-700 transition-colors hover:bg-indigo-500/15 disabled:opacity-45 dark:border-indigo-400/30 dark:bg-indigo-500/15 dark:text-indigo-200'
                      }
                    >
                      {savingLocal ? (
                        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
                      ) : savedLocal ? (
                        <Check className="h-3.5 w-3.5 shrink-0" />
                      ) : (
                        <FolderDown className="h-3.5 w-3.5 shrink-0" />
                      )}
                      <span>
                        {savedLocal
                          ? locale === 'zh'
                            ? '已保存本地'
                            : 'Saved'
                          : locale === 'zh'
                            ? '保存本地'
                            : 'Save Local'}
                      </span>
                    </button>
                  ) : (
                    <MobileSaveToVaultButton
                      sourceToolId="video-compressor"
                      blob={output.blob}
                      nativeToken={output.nativeToken}
                      getFiles={
                        output.blob || output.nativeToken
                          ? undefined
                          : async () => [
                              {
                                blob: await output.getBlobForVault(),
                                filename: `${getBaseName(sourceName)}-compressed.mp4`,
                              },
                            ]
                      }
                      filename={`${getBaseName(sourceName)}-compressed.mp4`}
                    />
                  )}
                </div>
              </div>

              {savedNotice && (
                <div className="flex items-center gap-1.5 text-xs font-medium text-emerald-700 dark:text-emerald-300">
                  <Check className="h-3.5 w-3.5 shrink-0" />
                  <span className="break-all">{savedNotice}</span>
                </div>
              )}
            </div>
          )}
        </div>
      </div>

      {/* Right Encoding Settings */}
      <div className="space-y-4 lg:col-span-4">
        <div className="zd-panel space-y-5 p-5">
          {/* Hardware Acceleration Engine Selector (Desktop GPU / Android Hardware) */}
          {androidVideo ? (
            <div className="rounded-xl border border-emerald-500/25 bg-emerald-500/[0.07] p-3">
              <div className="flex items-center gap-2 text-xs font-bold text-emerald-700 dark:text-emerald-300">
                <Zap className="h-4 w-4 shrink-0 text-amber-500" />
                <span>
                  {locale === 'zh' ? 'Android 芯片硬件加速已开启' : 'Android Hardware Codec Active'}
                </span>
              </div>
              <p className="mt-1 text-[11px] leading-relaxed text-emerald-800/80 dark:text-emerald-200/80">
                {locale === 'zh'
                  ? 'MediaCodec 硬解硬编 + 零拷贝文件流，大视频快 15~30 倍且不占内存。'
                  : 'Native MediaCodec zero-copy stream — 15–30× faster with minimal memory.'}
              </p>
            </div>
          ) : (
            nativeDesktopFFmpeg &&
            hwCaps && (
              <div>
                <div className="mb-2 flex items-center justify-between gap-2">
                  <p className="flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200">
                    <Zap className="h-3.5 w-3.5 text-amber-500" />
                    <span>{locale === 'zh' ? '编码加速引擎' : 'Encoding Engine'}</span>
                  </p>
                  {hasGpuEncoders && encoderChoice !== 'cpu' && (
                    <span className="rounded-md bg-emerald-500/12 px-1.5 py-0.5 font-mono text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                      GPU 4~8×
                    </span>
                  )}
                </div>

                <div className="space-y-1.5">
                  {hwCaps.encoders.map((enc) => (
                    <button
                      key={enc.id}
                      type="button"
                      disabled={isRunning}
                      onClick={() => setEncoderChoice(enc.id)}
                      className={`flex w-full items-center justify-between rounded-xl border px-3 py-2 text-left text-xs transition-all ${
                        encoderChoice === enc.id
                          ? 'border-emerald-600 bg-emerald-600/[0.08] text-emerald-800 dark:border-emerald-400 dark:bg-emerald-500/15 dark:text-emerald-200'
                          : 'border-slate-900/[0.08] bg-well-light/60 text-slate-700 hover:border-slate-900/20 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                      }`}
                    >
                      <span className="flex items-center gap-2 font-semibold">
                        <Zap className="h-3.5 w-3.5 shrink-0 text-amber-500" />
                        <span>{locale === 'zh' ? enc.labelZh : enc.label}</span>
                      </span>
                      {hwCaps.recommended === enc.id && (
                        <span className="rounded bg-emerald-600/15 px-1.5 py-0.5 text-[10px] font-bold text-emerald-700 dark:text-emerald-300">
                          {locale === 'zh' ? '推荐' : 'Best'}
                        </span>
                      )}
                    </button>
                  ))}

                  <button
                    type="button"
                    disabled={isRunning}
                    onClick={() => setEncoderChoice('cpu')}
                    className={`flex w-full items-center justify-between rounded-xl border px-3 py-2 text-left text-xs transition-all ${
                      encoderChoice === 'cpu'
                        ? 'border-blue-600 bg-blue-600/[0.08] text-blue-800 dark:border-blue-400 dark:bg-blue-500/15 dark:text-blue-200'
                        : 'border-slate-900/[0.08] bg-well-light/60 text-slate-700 hover:border-slate-900/20 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                    }`}
                  >
                    <span className="flex items-center gap-2 font-semibold">
                      <Cpu className="h-3.5 w-3.5 shrink-0 text-blue-500" />
                      <span>
                        {locale === 'zh'
                          ? `CPU 多核软编 (${hwCaps.cpuThreads} 线程)`
                          : `Multi-Core CPU (${hwCaps.cpuThreads}T)`}
                      </span>
                    </span>
                    <span className="text-[10px] text-slate-500 dark:text-slate-400">
                      {locale === 'zh' ? '极限压缩率' : 'Max ratio'}
                    </span>
                  </button>
                </div>

                {hasGpuEncoders && (
                  <p className="mt-1.5 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
                    {locale === 'zh'
                      ? '显卡硬编遇到特殊编码会自动无感回退 CPU，无需担心失败。'
                      : 'Automatically falls back to CPU on exotic formats without failing.'}
                  </p>
                )}
              </div>
            )
          )}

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

          {/* Frame Rate Cap (huge speed + size booster for 60fps recordings) */}
          <div>
            <div className="mb-2 flex items-center justify-between">
              <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                {locale === 'zh' ? '帧率上限（60fps 录屏提速利器）' : 'Max Frame Rate'}
              </p>
            </div>
            <div className="grid grid-cols-3 gap-1.5">
              {(
                [
                  { value: 0, label: locale === 'zh' ? '原帧率' : 'Original' },
                  { value: 30, label: '30 fps' },
                  { value: 24, label: '24 fps' },
                ] as const
              ).map((f) => (
                <button
                  key={f.value}
                  type="button"
                  disabled={isRunning}
                  onClick={() => setMaxFps(f.value)}
                  className={`rounded-lg border px-2 py-2 text-xs font-medium transition-colors ${
                    maxFps === f.value
                      ? 'border-blue-600 bg-blue-600 text-white dark:border-blue-500 dark:bg-blue-500'
                      : 'border-slate-900/[0.08] bg-well-light/70 text-slate-700 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                  }`}
                >
                  {f.label}
                </button>
              ))}
            </div>
          </div>

          {/* Speed Strategy (Desktop & Web FFmpeg) */}
          {!androidVideo && (
            <div>
              <p className="mb-2 flex items-center gap-1.5 text-xs font-semibold text-slate-700 dark:text-slate-200">
                <Gauge className="h-3.5 w-3.5 text-slate-500" />
                <span>{locale === 'zh' ? '编码速度策略' : 'Encoding Speed'}</span>
              </p>
              <div className="grid grid-cols-3 gap-1.5">
                {(
                  [
                    { value: 'fast', label: locale === 'zh' ? '极速优先' : 'Fastest' },
                    { value: 'balanced', label: locale === 'zh' ? '均衡' : 'Balanced' },
                    { value: 'quality', label: locale === 'zh' ? '极致压缩' : 'Compact' },
                  ] as const
                ).map((s) => (
                  <button
                    key={s.value}
                    type="button"
                    disabled={isRunning}
                    onClick={() => setSpeedMode(s.value)}
                    className={`rounded-lg border px-2 py-2 text-xs font-medium transition-colors ${
                      speedMode === s.value
                        ? 'border-blue-600 bg-blue-600 text-white dark:border-blue-500 dark:bg-blue-500'
                        : 'border-slate-900/[0.08] bg-well-light/70 text-slate-700 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                    }`}
                  >
                    {s.label}
                  </button>
                ))}
              </div>
            </div>
          )}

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
