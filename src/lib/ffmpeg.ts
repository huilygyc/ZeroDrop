import { FFmpeg } from '@ffmpeg/ffmpeg';
import { fetchFile } from '@ffmpeg/util';
import { Capacitor } from '@capacitor/core';

const CORE_VERSION = '0.12.10';
const CDN_BASES_ESM = [
  `https://cdn.jsdelivr.net/npm/@ffmpeg/core@${CORE_VERSION}/dist/esm`,
  `https://unpkg.com/@ffmpeg/core@${CORE_VERSION}/dist/esm`,
];
const CDN_BASES_UMD = [
  `https://cdn.jsdelivr.net/npm/@ffmpeg/core@${CORE_VERSION}/dist/umd`,
  `https://unpkg.com/@ffmpeg/core@${CORE_VERSION}/dist/umd`,
];
const CACHE_NAME = `zerodrop-ffmpeg-core-${CORE_VERSION}`;

interface FFmpegProgressEvent {
  progress: number;
  time: number;
}
interface FFmpegLogEvent {
  message: string;
}

interface FFmpegLike {
  loaded: boolean;
  on(event: 'progress', cb: (e: FFmpegProgressEvent) => void): void;
  on(event: 'log', cb: (e: FFmpegLogEvent) => void): void;
  off(event: 'progress', cb: (e: FFmpegProgressEvent) => void): void;
  off(event: 'log', cb: (e: FFmpegLogEvent) => void): void;
  load(config: { coreURL: string; wasmURL: string }): Promise<unknown>;
  writeFile(path: string, data: Uint8Array | string): Promise<unknown>;
  exec(args: string[]): Promise<number>;
  readFile(path: string): Promise<Uint8Array | string>;
  deleteFile(path: string): Promise<unknown>;
  terminate(): void;
}

let cachedModuleWorkerSupport: boolean | null = null;

/**
 * Detects whether the current WebView/browser supports `{ type: 'module' }` DedicatedWorkers
 * (Chrome 80+ / Android 10+). Android 7–9 WebViews (Chrome 66–79) return false.
 */
export function supportsModuleWorker(): boolean {
  if (cachedModuleWorkerSupport !== null) return cachedModuleWorkerSupport;
  if (typeof Worker === 'undefined' || typeof URL === 'undefined' || typeof Blob === 'undefined') {
    cachedModuleWorkerSupport = false;
    return false;
  }
  let url = '';
  let w: Worker | null = null;
  try {
    url = URL.createObjectURL(new Blob([''], { type: 'text/javascript' }));
    w = new Worker(url, { type: 'module' });
    cachedModuleWorkerSupport = true;
  } catch {
    cachedModuleWorkerSupport = false;
  } finally {
    try {
      w?.terminate();
    } catch {
      // ignore
    }
    if (url) URL.revokeObjectURL(url);
  }
  return cachedModuleWorkerSupport;
}

const CLASSIC_FFMPEG_WORKER_SCRIPT = `
var ffmpeg = null;
self.onmessage = async function (ev) {
  var msg = ev.data || {};
  var id = msg.id;
  var type = msg.type;
  var payload = msg.data || {};
  var trans = [];
  var out = null;
  try {
    if (type === 'LOAD') {
      var first = !ffmpeg;
      importScripts(payload.coreURL);
      if (typeof self.createFFmpegCore !== 'function') {
        throw new Error('Failed to load classic UMD createFFmpegCore');
      }
      var encoded = btoa(JSON.stringify({ wasmURL: payload.wasmURL }));
      ffmpeg = await self.createFFmpegCore({
        mainScriptUrlOrBlob: payload.coreURL + '#' + encoded,
      });
      ffmpeg.setLogger(function (d) {
        self.postMessage({ type: 'LOG', data: d });
      });
      ffmpeg.setProgress(function (d) {
        self.postMessage({ type: 'PROGRESS', data: d });
      });
      out = first;
    } else {
      if (!ffmpeg) throw new Error('FFmpeg core not loaded');
      if (type === 'EXEC') {
        ffmpeg.setTimeout(typeof payload.timeout === 'number' ? payload.timeout : -1);
        ffmpeg.exec.apply(ffmpeg, payload.args || []);
        out = ffmpeg.ret;
        ffmpeg.reset();
      } else if (type === 'WRITE_FILE') {
        ffmpeg.FS.writeFile(payload.path, payload.data);
        out = true;
      } else if (type === 'READ_FILE') {
        out = ffmpeg.FS.readFile(payload.path);
        if (out instanceof Uint8Array) trans.push(out.buffer);
      } else if (type === 'DELETE_FILE') {
        ffmpeg.FS.unlink(payload.path);
        out = true;
      } else {
        throw new Error('Unknown FFmpeg worker command: ' + type);
      }
    }
    self.postMessage({ id: id, type: type, data: out }, trans);
  } catch (err) {
    self.postMessage({
      id: id,
      type: 'ERROR',
      data: err && err.message ? err.message : String(err),
    });
  }
};
`;

/**
 * Classic (non-module) DedicatedWorker FFmpeg client for Android 7–9 WebViews (Chrome 66–79)
 * that throw `Module scripts are not supported on DedicatedWorker yet`.
 */
class ClassicFFmpegClient implements FFmpegLike {
  loaded = false;
  private worker: Worker | null = null;
  private workerBlobUrl: string | null = null;
  private nextId = 1;
  private pending = new Map<number, { resolve: (v: unknown) => void; reject: (e: Error) => void }>();
  private progressCbs: Array<(e: FFmpegProgressEvent) => void> = [];
  private logCbs: Array<(e: FFmpegLogEvent) => void> = [];

  private ensureWorker(): Worker {
    if (this.worker) return this.worker;
    this.workerBlobUrl = URL.createObjectURL(
      new Blob([CLASSIC_FFMPEG_WORKER_SCRIPT], { type: 'text/javascript' })
    );
    const w = new Worker(this.workerBlobUrl);
    w.onmessage = (ev: MessageEvent) => {
      const msg = ev.data || {};
      if (msg.type === 'PROGRESS') {
        this.progressCbs.forEach((cb) => cb(msg.data));
        return;
      }
      if (msg.type === 'LOG') {
        this.logCbs.forEach((cb) => cb(msg.data));
        return;
      }
      const p = this.pending.get(msg.id);
      if (!p) return;
      this.pending.delete(msg.id);
      if (msg.type === 'ERROR') {
        p.reject(new Error(String(msg.data || 'FFmpeg worker error')));
      } else {
        if (msg.type === 'LOAD') this.loaded = true;
        p.resolve(msg.data);
      }
    };
    w.onerror = (err) => {
      const e = new Error(err.message || 'Classic FFmpeg worker crashed');
      for (const [, p] of this.pending) p.reject(e);
      this.pending.clear();
    };
    this.worker = w;
    return w;
  }

  private send<T>(type: string, data: Record<string, unknown>, transfer: Transferable[] = []): Promise<T> {
    const w = this.ensureWorker();
    const id = this.nextId++;
    return new Promise<T>((resolve, reject) => {
      this.pending.set(id, { resolve: resolve as (v: unknown) => void, reject });
      w.postMessage({ id, type, data }, transfer);
    });
  }

  on(event: 'progress', cb: (e: FFmpegProgressEvent) => void): void;
  on(event: 'log', cb: (e: FFmpegLogEvent) => void): void;
  on(event: 'progress' | 'log', cb: ((e: FFmpegProgressEvent) => void) | ((e: FFmpegLogEvent) => void)): void {
    if (event === 'progress') this.progressCbs.push(cb as (e: FFmpegProgressEvent) => void);
    else this.logCbs.push(cb as (e: FFmpegLogEvent) => void);
  }

  off(event: 'progress', cb: (e: FFmpegProgressEvent) => void): void;
  off(event: 'log', cb: (e: FFmpegLogEvent) => void): void;
  off(event: 'progress' | 'log', cb: ((e: FFmpegProgressEvent) => void) | ((e: FFmpegLogEvent) => void)): void {
    if (event === 'progress') this.progressCbs = this.progressCbs.filter((f) => f !== cb);
    else this.logCbs = this.logCbs.filter((f) => f !== cb);
  }

  load(config: { coreURL: string; wasmURL: string }): Promise<unknown> {
    return this.send('LOAD', config);
  }

  writeFile(path: string, data: Uint8Array | string): Promise<unknown> {
    if (data instanceof Uint8Array) {
      const copy = data.slice();
      return this.send('WRITE_FILE', { path, data: copy }, [copy.buffer]);
    }
    return this.send('WRITE_FILE', { path, data });
  }

  exec(args: string[]): Promise<number> {
    return this.send<number>('EXEC', { args, timeout: -1 });
  }

  readFile(path: string): Promise<Uint8Array | string> {
    return this.send<Uint8Array | string>('READ_FILE', { path });
  }

  deleteFile(path: string): Promise<unknown> {
    return this.send('DELETE_FILE', { path });
  }

  terminate(): void {
    this.loaded = false;
    if (this.worker) {
      try {
        this.worker.terminate();
      } catch {
        // ignore
      }
      this.worker = null;
    }
    if (this.workerBlobUrl) {
      URL.revokeObjectURL(this.workerBlobUrl);
      this.workerBlobUrl = null;
    }
    for (const [, p] of this.pending) p.reject(new Error('FFmpeg terminated'));
    this.pending.clear();
  }
}

let ffmpegInstance: FFmpegLike | null = null;
let loadPromise: Promise<FFmpegLike> | null = null;
let taskQueue: Promise<unknown> = Promise.resolve();

export const VIDEO_LARGE_FILE_THRESHOLD = 300 * 1024 * 1024; // 300 MB

export function isNativeFFmpegAvailable(): boolean {
  return typeof window !== 'undefined' && Boolean(window.zeroDropDesktop?.hasNativeFFmpeg);
}

export function isFFmpegLoaded(): boolean {
  return isNativeFFmpegAvailable() || Boolean(ffmpegInstance?.loaded);
}

async function fetchWithProgressAndCache(
  localFilename: string,
  cdnFilename: string,
  cdnBases: string[],
  mimeType: string,
  onFraction?: (fraction: number) => void
): Promise<string> {
  const overrideBase = (import.meta.env.VITE_FFMPEG_CORE_BASE_URL as string | undefined)?.replace(
    /\/$/,
    ''
  );
  const isLocalHost =
    typeof window !== 'undefined' &&
    (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');
  // In packaged Electron desktop (.exe / .dmg), native Android (.apk), or local preview, serve bundled local /ffmpeg/ first
  const hasLocalBundled =
    typeof window !== 'undefined' &&
    (Boolean(window.zeroDropDesktop?.hasBundledFFmpeg) ||
      Capacitor.isNativePlatform() ||
      isLocalHost);
  const localBundledBase = hasLocalBundled ? `${window.location.origin}/ffmpeg` : null;

  const candidates: Array<{ url: string; isSameOrigin: boolean }> = [];
  if (localBundledBase) {
    candidates.push({ url: `${localBundledBase}/${localFilename}`, isSameOrigin: true });
  }
  if (overrideBase) {
    candidates.push({ url: `${overrideBase}/${cdnFilename}`, isSameOrigin: false });
  }
  for (const base of cdnBases) {
    candidates.push({ url: `${base}/${cdnFilename}`, isSameOrigin: false });
  }

  // 1. Check Cache Storage first for instant & offline remote loads (skip slow cache lookup when bundled locally)
  const cacheSupported = typeof caches !== 'undefined';
  const cacheKey = `https://zerodrop.local/ffmpeg-core/${CORE_VERSION}/${localFilename}`;
  if (!localBundledBase && cacheSupported) {
    try {
      const cache = await caches.open(CACHE_NAME);
      const cached = await cache.match(cacheKey);
      if (cached) {
        const blob = await cached.blob();
        onFraction?.(1);
        return URL.createObjectURL(new Blob([blob], { type: mimeType }));
      }
    } catch {
      // Cache storage unavailable
    }
  }

  // 2. Fetch across local/CDN bases with real streaming download progress + connection timeout
  let lastError: unknown = null;
  for (const { url, isSameOrigin } of candidates) {
    const timeoutCtrl = typeof AbortController !== 'undefined' ? new AbortController() : null;
    const connectTimer = timeoutCtrl
      ? window.setTimeout(() => timeoutCtrl.abort(), 20000)
      : undefined;
    try {
      const response = await fetch(url, {
        ...(isSameOrigin ? {} : { mode: 'cors' as RequestMode }),
        signal: timeoutCtrl?.signal,
      });
      if (connectTimer !== undefined) window.clearTimeout(connectTimer);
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

      if (!isSameOrigin && cacheSupported) {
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
      if (connectTimer !== undefined) window.clearTimeout(connectTimer);
      lastError = err;
    }
  }

  throw new Error(
    `Failed to load FFmpeg core (${localFilename}). Check your internet connection on first use. Details: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`
  );
}

/**
 * Lazily loads the singleton single-threaded @ffmpeg/core WebAssembly engine.
 * Automatically uses a Classic non-module Worker + UMD core on Android 7–9 / Chrome < 80!
 */
export async function loadFFmpeg(onLoadProgress?: (percent: number) => void): Promise<FFmpegLike> {
  if (ffmpegInstance?.loaded) {
    onLoadProgress?.(100);
    return ffmpegInstance;
  }

  if (loadPromise) {
    return loadPromise;
  }

  loadPromise = (async () => {
    const loadWithMode = async (useClassic: boolean): Promise<FFmpegLike> => {
      const instance: FFmpegLike = useClassic
        ? new ClassicFFmpegClient()
        : (new FFmpeg() as unknown as FFmpegLike);
      let jsFrac = 0;
      let wasmFrac = 0;
      const emit = () => {
        const combined = jsFrac * 0.05 + wasmFrac * 0.95;
        onLoadProgress?.(Math.min(99, Math.round(combined * 100)));
      };

      const [coreURL, wasmURL] = await Promise.all([
        fetchWithProgressAndCache(
          useClassic ? 'ffmpeg-core-umd.js' : 'ffmpeg-core.js',
          'ffmpeg-core.js',
          useClassic ? CDN_BASES_UMD : CDN_BASES_ESM,
          'text/javascript',
          (f) => {
            jsFrac = f;
            emit();
          }
        ),
        fetchWithProgressAndCache(
          'ffmpeg-core.wasm',
          'ffmpeg-core.wasm',
          useClassic ? CDN_BASES_UMD : CDN_BASES_ESM,
          'application/wasm',
          (f) => {
            wasmFrac = f;
            emit();
          }
        ),
      ]);

      try {
        await instance.load({
          coreURL,
          wasmURL,
        });
        return instance;
      } finally {
        URL.revokeObjectURL(coreURL);
        URL.revokeObjectURL(wasmURL);
      }
    };

    const preferClassic = !supportsModuleWorker();
    let loadedInstance: FFmpegLike;
    try {
      loadedInstance = await loadWithMode(preferClassic);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      // Automatic fallback if an older WebView unexpectedly rejects module workers at runtime
      if (!preferClassic && /Module scripts are not supported|DedicatedWorker/i.test(msg)) {
        cachedModuleWorkerSupport = false;
        loadedInstance = await loadWithMode(true);
      } else {
        throw err;
      }
    }

    ffmpegInstance = loadedInstance;
    onLoadProgress?.(100);
    return loadedInstance;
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
 * Executes an FFmpeg task:
 * - On Desktop (Windows .exe / macOS .dmg), routes to **Native Multi-Core FFmpeg** via Electron IPC
 *   for 5-10x faster encoding and support for large 4K / multi-GB files.
 * - On Web / Android, runs on the singleton single-threaded @ffmpeg/core WASM engine with strict
 *   deleteFile() cleanup to prevent memory leaks.
 */
export function runFFmpegTask(options: FFmpegTaskOptions): Promise<Blob> {
  const run = async (): Promise<Blob> => {
    if (options.signal?.aborted) {
      throw new DOMException('Task aborted', 'AbortError');
    }

    // Fast Path: Native Multi-Core FFmpeg on Electron Desktop
    const bridge = typeof window !== 'undefined' ? window.zeroDropDesktop : undefined;
    if (bridge?.hasNativeFFmpeg && typeof bridge.runNativeFFmpeg === 'function') {
      const taskId = `ff-${Date.now()}-${Math.random().toString(36).slice(2, 8)}`;
      const onAbort = () => {
        void bridge.cancelNativeFFmpeg(taskId);
      };
      options.signal?.addEventListener('abort', onAbort, { once: true });

      try {
        options.onLoadProgress?.(100);
        const packedInputs = await Promise.all(
          options.inputs.map(async (inp) => ({
            name: inp.name,
            data: new Uint8Array(await inp.file.arrayBuffer()),
          }))
        );
        if (options.signal?.aborted) {
          throw new DOMException('Task aborted', 'AbortError');
        }
        const outBytes = await bridge.runNativeFFmpeg(
          {
            taskId,
            inputs: packedInputs,
            args: options.args,
            outputName: options.outputName,
          },
          (pct) => options.onProgress?.(pct)
        );
        options.onProgress?.(100);
        return new Blob([outBytes as BlobPart], { type: options.outputMime });
      } catch (err) {
        if (
          options.signal?.aborted ||
          (err instanceof Error && err.message.includes('ABORTED'))
        ) {
          throw new DOMException('Task aborted', 'AbortError');
        }
        throw err;
      } finally {
        options.signal?.removeEventListener('abort', onAbort);
      }
    }

    // Standard Path: Single-threaded WebAssembly FFmpeg (Web & Android)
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
    } catch (err) {
      // Self-heal if a corrupt input or codec ever triggers a WebAssembly memory trap
      if (
        (typeof WebAssembly !== 'undefined' && err instanceof WebAssembly.RuntimeError) ||
        (err instanceof Error && /memory access out of bounds|unreachable/i.test(err.message))
      ) {
        resetFFmpeg();
      }
      throw err;
    } finally {
      options.signal?.removeEventListener('abort', abortHandler);
      try {
        ffmpeg.off('progress', progressHandler);
        if (options.onLog) ffmpeg.off('log', logHandler);
      } catch {
        // Instance may have been terminated on abort
      }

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
