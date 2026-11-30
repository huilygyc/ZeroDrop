import { FFmpeg } from '@ffmpeg/ffmpeg';
import { fetchFile } from '@ffmpeg/util';
import { Capacitor } from '@capacitor/core';

const CORE_VERSION = '0.12.10';
const CDN_BASES = [
  `https://cdn.jsdelivr.net/npm/@ffmpeg/core@${CORE_VERSION}/dist/esm`,
  `https://unpkg.com/@ffmpeg/core@${CORE_VERSION}/dist/esm`,
];
const CACHE_NAME = `zerodrop-ffmpeg-core-${CORE_VERSION}`;

let ffmpegInstance: FFmpeg | null = null;
let loadPromise: Promise<FFmpeg> | null = null;
let taskQueue: Promise<unknown> = Promise.resolve();

export const VIDEO_LARGE_FILE_THRESHOLD = 300 * 1024 * 1024; // 300 MB

export function isFFmpegLoaded(): boolean {
  return Boolean(ffmpegInstance?.loaded);
}

async function fetchWithProgressAndCache(
  filename: string,
  mimeType: string,
  onFraction?: (fraction: number) => void
): Promise<string> {
  const overrideBase = (import.meta.env.VITE_FFMPEG_CORE_BASE_URL as string | undefined)?.replace(
    /\/$/,
    ''
  );
  // In packaged Electron desktop (.exe / .dmg) or native Android (.apk), serve bundled local /ffmpeg/ first
  const hasLocalBundled =
    typeof window !== 'undefined' &&
    (Boolean(window.zeroDropDesktop?.hasBundledFFmpeg) || Capacitor.isNativePlatform());
  const localBundledBase = hasLocalBundled ? `${window.location.origin}/ffmpeg` : null;

  const bases = [
    ...(localBundledBase ? [localBundledBase] : []),
    ...(overrideBase ? [overrideBase] : []),
    ...CDN_BASES,
  ];

  // 1. Check Cache Storage first for instant & offline loads
  const cacheSupported = typeof caches !== 'undefined';
  const cacheKey = `https://zerodrop.local/ffmpeg-core/${CORE_VERSION}/${filename}`;
  if (cacheSupported) {
    try {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(cacheKey);
      if (cached) {
        const blob = await cached.blob();
        onFraction?.(1);
        return URL.createObjectURL(new Blob([blob], { type: mimeType }));
      }
    } catch {
      // Cache storage unavailable (e.g. private browsing)
    }
  }

  // 2. Fetch across CDNs with real streaming download progress
  let lastError: unknown = null;
  for (const base of bases) {
    const url = `${base}/${filename}`;
    try {
      const response = await fetch(url, { mode: 'cors' });
      if (!response.ok) {
        throw new Error(`HTTP ${response.status} for ${url}`);
      }

      const contentLength = Number(response.headers.get('content-length') || 0);
      let buffer: Uint8Array;

      if (response.body && contentLength > 0) {
        const reader = response.body.getReader();
        const chunks: Uint8Array[] = [];
        let received = 0;

        while (true) {
          const { done, value } = await reader.read();
          if (done) break;
          if (value) {
            chunks.push(value);
            received += value.byteLength;
            onFraction?.(Math.min(1, received / contentLength));
          }
        }

        buffer = new Uint8Array(received);
        let offset = 0;
        for (const chunk of chunks) {
          buffer.set(chunk, offset);
          offset += chunk.byteLength;
        }
      } else {
        buffer = new Uint8Array(await response.arrayBuffer());
        onFraction?.(1);
      }

      const blob = new Blob([buffer as BlobPart], { type: mimeType });

      if (cacheSupported) {
        try {
          const cache = await caches.open(CACHE_NAME);
          await cache.put(
            cacheKey,
            new Response(blob, {
              headers: { 'Content-Type': mimeType },
            })
          );
        } catch {
          // Ignore cache write errors
        }
      }

      return URL.createObjectURL(blob);
    } catch (err) {
      lastError = err;
    }
  }

  throw new Error(
    `Failed to load FFmpeg core (${filename}). Check your internet connection on first use. Details: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`
  );
}

/**
 * Lazily loads the singleton single-threaded @ffmpeg/core WebAssembly engine.
 * Single-threaded core avoids SharedArrayBuffer / COOP+COEP requirements so
 * ZeroDrop runs smoothly on GitHub Pages, Cloudflare Pages, and Vercel.
 */
export async function loadFFmpeg(onLoadProgress?: (percent: number) => void): Promise<FFmpeg> {
  if (ffmpegInstance?.loaded) {
    onLoadProgress?.(100);
    return ffmpegInstance;
  }

  if (loadPromise) {
    return loadPromise;
  }

  loadPromise = (async () => {
    const instance = new FFmpeg();
    let jsFrac = 0;
    let wasmFrac = 0;
    const emit = () => {
      // WASM is ~98% of total payload size
      const combined = jsFrac * 0.05 + wasmFrac * 0.95;
      onLoadProgress?.(Math.min(99, Math.round(combined * 100)));
    };

    const [coreURL, wasmURL] = await Promise.all([
      fetchWithProgressAndCache('ffmpeg-core.js', 'text/javascript', (f) => {
        jsFrac = f;
        emit();
      }),
      fetchWithProgressAndCache('ffmpeg-core.wasm', 'application/wasm', (f) => {
        wasmFrac = f;
        emit();
      }),
    ]);

    try {
      await instance.load({
        coreURL,
        wasmURL,
      });
      ffmpegInstance = instance;
      onLoadProgress?.(100);
      return instance;
    } finally {
      URL.revokeObjectURL(coreURL);
      URL.revokeObjectURL(wasmURL);
    }
  })().catch((err) => {
    loadPromise = null;
    ffmpegInstance = null;
    throw err;
  });

  return loadPromise;
}

export function resetFFmpeg(): void {
  if (ffmpegInstance) {
    try {
      ffmpegInstance.terminate();
    } catch {
      // Ignore termination errors
    }
  }
  ffmpegInstance = null;
  loadPromise = null;
}

export interface FFmpegTaskInput {
  name: string;
  file: File | Blob;
}

export interface FFmpegTaskOptions {
  inputs: FFmpegTaskInput[];
  args: string[];
  outputName: string;
  outputMime: string;
  onLoadProgress?: (percent: number) => void;
  onProgress?: (percent: number) => void;
  onLog?: (message: string) => void;
  signal?: AbortSignal;
}

/**
 * Executes an FFmpeg task sequentially on the singleton WASM instance,
 * streaming 0-100% progress and strictly deleting all virtual FS files afterwards
 * to prevent memory leaks / OOM.
 */
export function runFFmpegTask(options: FFmpegTaskOptions): Promise<Blob> {
  const run = async (): Promise<Blob> => {
    if (options.signal?.aborted) {
      throw new DOMException('Task aborted', 'AbortError');
    }

    const ffmpeg = await loadFFmpeg(options.onLoadProgress);

    if (options.signal?.aborted) {
      throw new DOMException('Task aborted', 'AbortError');
    }

    const progressHandler = ({ progress }: { progress: number; time: number }) => {
      if (Number.isFinite(progress)) {
        const pct = Math.max(0, Math.min(100, Math.round(progress * 100)));
        options.onProgress?.(pct);
      }
    };

    const logHandler = ({ message }: { message: string }) => {
      options.onLog?.(message);
    };

    const abortHandler = () => {
      resetFFmpeg();
    };

    ffmpeg.on('progress', progressHandler);
    if (options.onLog) ffmpeg.on('log', logHandler);
    options.signal?.addEventListener('abort', abortHandler, { once: true });

    const writtenFiles: string[] = [];

    try {
      for (const input of options.inputs) {
        const data = await fetchFile(input.file);
        await ffmpeg.writeFile(input.name, data);
        writtenFiles.push(input.name);
      }

      const exitCode = await ffmpeg.exec(options.args);

      if (options.signal?.aborted) {
        throw new DOMException('Task aborted', 'AbortError');
      }

      if (exitCode !== 0) {
        throw new Error(`FFmpeg exited with status code ${exitCode}`);
      }

      const rawOutput = await ffmpeg.readFile(options.outputName);
      let bytes: Uint8Array;
      if (typeof rawOutput === 'string') {
        bytes = new TextEncoder().encode(rawOutput);
      } else {
        bytes = new Uint8Array(rawOutput);
      }

      options.onProgress?.(100);
      return new Blob([bytes as BlobPart], { type: options.outputMime });
    } finally {
      options.signal?.removeEventListener('abort', abortHandler);
      try {
        ffmpeg.off('progress', progressHandler);
        if (options.onLog) ffmpeg.off('log', logHandler);
      } catch {
        // Instance may have been terminated on abort
      }

      // Strictly clean up virtual FS memory to prevent OOM
      if (ffmpegInstance === ffmpeg && ffmpeg.loaded) {
        const filesToRemove = [...writtenFiles, options.outputName];
        for (const fname of filesToRemove) {
          try {
            await ffmpeg.deleteFile(fname);
          } catch {
            // File may not exist if exec failed early
          }
        }
      }
    }
  };

  const resultPromise = taskQueue.then(run, run);
  taskQueue = resultPromise.catch(() => {});
  return resultPromise;
}
