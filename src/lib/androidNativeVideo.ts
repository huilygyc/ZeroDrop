import { Capacitor, registerPlugin, type PluginListenerHandle } from '@capacitor/core';

export interface AndroidPickedVideo {
  canceled: boolean;
  uri?: string;
  name?: string;
  size?: number;
  width?: number;
  height?: number;
  durationMs?: number;
  bitrate?: number;
  fps?: number;
  mimeType?: string;
  posterDataUrl?: string;
}

export interface AndroidCompressOptions {
  uri: string;
  crf: number;
  maxHeight: number;
  maxFps: number;
  stripAudio: boolean;
  width?: number;
  height?: number;
  bitrate?: number;
  fps?: number;
}

export interface AndroidCompressResult {
  outputPath: string;
  size: number;
  durationMs: number;
  width: number;
  height: number;
}

interface ZeroDropVideoCompressorPlugin {
  isAvailable(): Promise<{ available: boolean; engine: string; sdkInt: number }>;
  pickVideo(): Promise<AndroidPickedVideo>;
  compressVideo(options: AndroidCompressOptions): Promise<AndroidCompressResult>;
  cancelCompression(): Promise<void>;
  saveToDownloads(options: { outputPath: string; filename: string }): Promise<{ savedName: string; uri: string; shared?: boolean }>;
  cleanup(options: { outputPath: string }): Promise<void>;
  addListener(
    eventName: 'progress',
    listenerFunc: (data: { percent: number; etaSec?: number }) => void
  ): Promise<PluginListenerHandle>;
}

const NativeAndroidVideoCompressor = registerPlugin<ZeroDropVideoCompressorPlugin>(
  'ZeroDropVideoCompressor'
);

export function isAndroidNativeVideoCompressorAvailable(): boolean {
  return (
    Capacitor.isNativePlatform() &&
    Capacitor.getPlatform() === 'android' &&
    Capacitor.isPluginAvailable('ZeroDropVideoCompressor')
  );
}

export async function pickAndroidNativeVideo(): Promise<AndroidPickedVideo> {
  return NativeAndroidVideoCompressor.pickVideo();
}

export async function compressAndroidNativeVideo(
  options: AndroidCompressOptions,
  callbacks: {
    onProgress?: (percent: number, etaSec?: number) => void;
    signal?: AbortSignal;
  }
): Promise<{
  outputPath: string;
  url: string;
  size: number;
  durationMs: number;
  saveToGallery: (filename: string) => Promise<{ savedName: string; uri: string; shared?: boolean }>;
  toBlob: () => Promise<Blob>;
  release: () => void;
}> {
  if (callbacks.signal?.aborted) {
    throw new DOMException('Task aborted', 'AbortError');
  }

  let listener: PluginListenerHandle | null = null;
  const onAbort = () => {
    void NativeAndroidVideoCompressor.cancelCompression().catch(() => {});
  };
  callbacks.signal?.addEventListener('abort', onAbort, { once: true });

  try {
    listener = await NativeAndroidVideoCompressor.addListener('progress', (data) => {
      if (typeof data.percent === 'number') {
        callbacks.onProgress?.(data.percent, data.etaSec);
      }
    });

    const result = await NativeAndroidVideoCompressor.compressVideo(options);
    if (callbacks.signal?.aborted) {
      void NativeAndroidVideoCompressor.cleanup({ outputPath: result.outputPath }).catch(() => {});
      throw new DOMException('Task aborted', 'AbortError');
    }
    const url = Capacitor.convertFileSrc(result.outputPath);
    let released = false;

    return {
      outputPath: result.outputPath,
      url,
      size: result.size,
      durationMs: result.durationMs,
      saveToGallery: (filename: string) =>
        NativeAndroidVideoCompressor.saveToDownloads({
          outputPath: result.outputPath,
          filename,
        }),
      toBlob: async () => {
        const resp = await fetch(url);
        if (!resp.ok) throw new Error(`HTTP ${resp.status}`);
        return resp.blob();
      },
      release: () => {
        if (released) return;
        released = true;
        void NativeAndroidVideoCompressor.cleanup({ outputPath: result.outputPath }).catch(() => {});
      },
    };
  } catch (err) {
    if (
      callbacks.signal?.aborted ||
      (err instanceof Error && err.message.includes('ABORTED'))
    ) {
      throw new DOMException('Task aborted', 'AbortError');
    }
    throw err;
  } finally {
    callbacks.signal?.removeEventListener('abort', onAbort);
    if (listener) {
      await listener.remove().catch(() => {});
    }
  }
}
