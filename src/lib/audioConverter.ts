/**
 * 100% Local, Zero-Upload Batch Audio Format Converter Engine.
 * Supports reading: MP3, WAV, FLAC, M4A, OGG, OPUS, AAC, WMA, AIFF, AMR, WEBM, MP4/MOV/MKV video tracks.
 * Supports exporting: MP3, WAV, FLAC, M4A (AAC), OGG (Vorbis), OPUS, AAC (ADTS).
 *
 * Dual-Engine Fast Path:
 *  - On Desktop (Electron): routes to Native Multi-Core FFmpeg for blazing speed.
 *  - On Web / Android: when exporting WAV from browser-decodable audio with original sample rate
 *    & channels, uses zero-download WebAudio PCM -> WAV encoding (~30ms, works even before FFmpeg
 *    WASM is cached!); automatically uses FFmpeg WASM for MP3/FLAC/M4A/OGG/OPUS/AAC and exotic inputs.
 */

import { isFFmpegLoaded, isNativeFFmpegAvailable, runFFmpegTask } from './ffmpeg';
import { getFileExtension } from './format';

export type AudioOutputFormat = 'mp3' | 'wav' | 'flac' | 'm4a' | 'ogg' | 'opus' | 'aac';
export type AudioBitrate = '96k' | '128k' | '192k' | '256k' | '320k';
export type AudioSampleRate = 'keep' | 48000 | 44100 | 22050;
export type AudioChannels = 'keep' | 2 | 1;

export interface AudioFormatMeta {
  id: AudioOutputFormat;
  label: string;
  ext: string;
  mime: string;
  lossy: boolean;
  badgeZh: string;
  badgeEn: string;
}

export const AUDIO_FORMAT_META: Record<AudioOutputFormat, AudioFormatMeta> = {
  mp3: {
    id: 'mp3',
    label: 'MP3',
    ext: 'mp3',
    mime: 'audio/mpeg',
    lossy: true,
    badgeZh: '全设备通用',
    badgeEn: 'Universal',
  },
  wav: {
    id: 'wav',
    label: 'WAV',
    ext: 'wav',
    mime: 'audio/wav',
    lossy: false,
    badgeZh: '无损 PCM',
    badgeEn: 'Lossless PCM',
  },
  flac: {
    id: 'flac',
    label: 'FLAC',
    ext: 'flac',
    mime: 'audio/flac',
    lossy: false,
    badgeZh: '无损压缩',
    badgeEn: 'Lossless',
  },
  m4a: {
    id: 'm4a',
    label: 'M4A',
    ext: 'm4a',
    mime: 'audio/mp4',
    lossy: true,
    badgeZh: '苹果 / 微信',
    badgeEn: 'Apple / AAC',
  },
  ogg: {
    id: 'ogg',
    label: 'OGG',
    ext: 'ogg',
    mime: 'audio/ogg',
    lossy: true,
    badgeZh: '网页 / 游戏',
    badgeEn: 'Vorbis',
  },
  opus: {
    id: 'opus',
    label: 'OPUS',
    ext: 'opus',
    mime: 'audio/ogg',
    lossy: true,
    badgeZh: '极小高清语音',
    badgeEn: 'Ultra-Compact',
  },
  aac: {
    id: 'aac',
    label: 'AAC',
    ext: 'aac',
    mime: 'audio/aac',
    lossy: true,
    badgeZh: '高清音频流',
    badgeEn: 'ADTS Stream',
  },
};

export interface AudioConvertOptions {
  format: AudioOutputFormat;
  bitrate: AudioBitrate;
  sampleRate: AudioSampleRate;
  channels: AudioChannels;
}

/**
 * Pure-TS RIFF WAVE 16-bit signed PCM binary encoder from a decoded WebAudio AudioBuffer.
 */
function encodeAudioBufferToWav(audioBuf: AudioBuffer, targetChannels: AudioChannels): Blob {
  const srcCh = audioBuf.numberOfChannels;
  const outCh = targetChannels === 'keep' ? Math.min(2, Math.max(1, srcCh)) : targetChannels;
  const length = audioBuf.length;
  const sampleRate = audioBuf.sampleRate;
  const bytesPerSample = 2;
  const blockAlign = outCh * bytesPerSample;
  const dataBytes = length * blockAlign;

  const buf = new ArrayBuffer(44 + dataBytes);
  const view = new DataView(buf);

  const writeStr = (offset: number, s: string) => {
    for (let i = 0; i < s.length; i++) view.setUint8(offset + i, s.charCodeAt(i));
  };

  writeStr(0, 'RIFF');
  view.setUint32(4, 36 + dataBytes, true);
  writeStr(8, 'WAVE');
  writeStr(12, 'fmt ');
  view.setUint32(16, 16, true); // PCM chunk size
  view.setUint16(20, 1, true); // PCM format
  view.setUint16(22, outCh, true);
  view.setUint32(24, sampleRate, true);
  view.setUint32(28, sampleRate * blockAlign, true);
  view.setUint16(32, blockAlign, true);
  view.setUint16(34, 16, true); // 16-bit
  writeStr(36, 'data');
  view.setUint32(40, dataBytes, true);

  const ch0 = audioBuf.getChannelData(0);
  const ch1 = srcCh > 1 ? audioBuf.getChannelData(1) : ch0;

  let offset = 44;
  if (outCh === 1) {
    for (let i = 0; i < length; i++) {
      const sample = srcCh > 1 ? (ch0[i] + ch1[i]) * 0.5 : ch0[i];
      const clamped = sample < -1 ? -1 : sample > 1 ? 1 : sample;
      view.setInt16(offset, clamped < 0 ? clamped * 0x8000 : clamped * 0x7fff, true);
      offset += 2;
    }
  } else {
    for (let i = 0; i < length; i++) {
      const s0 = ch0[i] < -1 ? -1 : ch0[i] > 1 ? 1 : ch0[i];
      const s1 = ch1[i] < -1 ? -1 : ch1[i] > 1 ? 1 : ch1[i];
      view.setInt16(offset, s0 < 0 ? s0 * 0x8000 : s0 * 0x7fff, true);
      view.setInt16(offset + 2, s1 < 0 ? s1 * 0x8000 : s1 * 0x7fff, true);
      offset += 4;
    }
  }

  return new Blob([buf], { type: 'audio/wav' });
}

/**
 * Attempts instant zero-WASM WebAudio WAV conversion (used on Web/Android when exporting WAV
 * without needing to fetch the 31MB FFmpeg WASM core first). Returns null on unsupported codecs.
 */
async function tryFastWebAudioWav(
  file: File,
  options: AudioConvertOptions,
  signal?: AbortSignal
): Promise<Blob | null> {
  if (signal?.aborted) {
    throw new DOMException('Task aborted', 'AbortError');
  }
  if (typeof AudioContext === 'undefined' && typeof (window as unknown as { webkitAudioContext?: typeof AudioContext }).webkitAudioContext === 'undefined') {
    return null;
  }
  // Cap fast WebAudio path at 12 MB (~12 min MP3) to prevent >1 GB float32 PCM OOM spikes on mobile WebViews!
  if (options.sampleRate !== 'keep' || file.size > 12 * 1024 * 1024) {
    return null;
  }
  const ext = getFileExtension(file.name);
  // Let FFmpeg handle containers browsers often fail to decode cleanly
  if (['wma', 'amr', 'aiff', 'aif', 'ac3', 'mkv', 'avi', 'flv', 'ts'].includes(ext)) {
    return null;
  }

  const Ctx = window.AudioContext || (window as unknown as { webkitAudioContext: typeof AudioContext }).webkitAudioContext;
  const ctx = new Ctx();
  try {
    const raw = await file.arrayBuffer();
    if (signal?.aborted) {
      throw new DOMException('Task aborted', 'AbortError');
    }
    const decoded = await ctx.decodeAudioData(raw);
    if (signal?.aborted) {
      throw new DOMException('Task aborted', 'AbortError');
    }
    // Preserve surround (>2ch) by falling back to FFmpeg when user chose 'keep'
    if (options.channels === 'keep' && decoded.numberOfChannels > 2) {
      return null;
    }
    return encodeAudioBufferToWav(decoded, options.channels);
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') throw err;
    return null;
  } finally {
    void ctx.close().catch(() => {});
  }
}

/**
 * Lightweight duration reader using HTMLAudioElement metadata (zero full-file PCM decode!).
 */
export function probeAudioDuration(url: string): Promise<number | null> {
  return new Promise((resolve) => {
    const audio = new Audio();
    audio.preload = 'metadata';
    const done = (val: number | null) => {
      audio.onloadedmetadata = null;
      audio.onerror = null;
      audio.src = '';
      resolve(val);
    };
    const timer = window.setTimeout(() => done(null), 3500);
    audio.onloadedmetadata = () => {
      window.clearTimeout(timer);
      done(Number.isFinite(audio.duration) && audio.duration > 0 ? audio.duration : null);
    };
    audio.onerror = () => {
      window.clearTimeout(timer);
      done(null);
    };
    audio.src = url;
  });
}

/**
 * Converts an audio (or video's audio track) file to the chosen target format locally.
 */
export async function convertAudioFile(
  file: File,
  options: AudioConvertOptions,
  callbacks?: {
    onLoadProgress?: (percent: number) => void;
    onProgress?: (percent: number) => void;
    signal?: AbortSignal;
  }
): Promise<{ blob: Blob; ext: string; mime: string }> {
  const meta = AUDIO_FORMAT_META[options.format];

  // Instant 0-WASM fast path for WAV on Web/Android when FFmpeg isn't already loaded
  if (
    options.format === 'wav' &&
    !isNativeFFmpegAvailable() &&
    !isFFmpegLoaded()
  ) {
    const fastWav = await tryFastWebAudioWav(file, options, callbacks?.signal);
    if (fastWav) {
      callbacks?.onProgress?.(100);
      return { blob: fastWav, ext: meta.ext, mime: meta.mime };
    }
  }

  const inExt = getFileExtension(file.name) || 'mp3';
  const inputName = `conv_in.${inExt}`;
  const outputName = `conv_out.${meta.ext}`;

  // Strip video, subtitle, and data streams (-vn -sn -dn) so MKV/MOV subtitle/timecode streams never break audio muxing
  const args: string[] = ['-i', inputName, '-vn', '-sn', '-dn', '-map_metadata', '0'];

  const nativeDesktop = isNativeFFmpegAvailable();
  // Sample rate:
  // - Native Desktop libopus supports 48000 / 24000 / 16000 / 12000 / 8000 Hz
  // - WASM built-in pure-C `opus` encoder ONLY supports 48000 Hz and <= 2 channels (otherwise crashes EXIT=-22!)
  if (options.format === 'opus') {
    const opusRate = nativeDesktop ? (options.sampleRate === 22050 ? 24000 : 48000) : 48000;
    args.push('-ar', String(opusRate));
    if (!nativeDesktop && options.channels === 'keep') {
      args.push('-ac', '2');
    }
  } else if (options.sampleRate !== 'keep') {
    args.push('-ar', String(options.sampleRate));
  }

  if (options.channels !== 'keep') {
    args.push('-ac', String(options.channels));
  }

  switch (options.format) {
    case 'mp3':
      args.push('-c:a', 'libmp3lame', '-b:a', options.bitrate);
      break;
    case 'wav':
      args.push('-c:a', 'pcm_s16le');
      break;
    case 'flac':
      args.push('-c:a', 'flac');
      break;
    case 'm4a':
      args.push('-c:a', 'aac', '-b:a', options.bitrate, '-movflags', '+faststart');
      break;
    case 'ogg':
      args.push('-c:a', 'libvorbis', '-b:a', options.bitrate);
      break;
    case 'opus':
      // Native desktop uses libopus; @ffmpeg/core WASM uses FFmpeg's built-in pure-C opus encoder
      // to avoid an upstream Emscripten libopus memory trap while producing standard Ogg/Opus files.
      if (isNativeFFmpegAvailable()) {
        args.push('-c:a', 'libopus', '-b:a', options.bitrate);
      } else {
        args.push('-c:a', 'opus', '-strict', '-2', '-b:a', options.bitrate);
      }
      break;
    case 'aac':
      args.push('-c:a', 'aac', '-b:a', options.bitrate, '-f', 'adts');
      break;
  }

  args.push(outputName);

  const blob = await runFFmpegTask({
    inputs: [{ name: inputName, file }],
    args,
    outputName,
    outputMime: meta.mime,
    onLoadProgress: callbacks?.onLoadProgress,
    onProgress: callbacks?.onProgress,
    signal: callbacks?.signal,
  });

  return { blob, ext: meta.ext, mime: meta.mime };
}
