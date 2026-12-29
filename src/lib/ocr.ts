import { Capacitor } from '@capacitor/core';

const OCR_MODEL_VERSION = '1.4.2';
const OCR_CDN_BASES = [
  `https://fastly.jsdelivr.net/npm/@gutenye/ocr-models@${OCR_MODEL_VERSION}/assets`,
  `https://cdn.jsdelivr.net/npm/@gutenye/ocr-models@${OCR_MODEL_VERSION}/assets`,
  `https://unpkg.com/@gutenye/ocr-models@${OCR_MODEL_VERSION}/assets`,
];
const OCR_CACHE_PREFIX = 'zerodrop-ppocr-v4-';
const OCR_CACHE_NAME = `${OCR_CACHE_PREFIX}${OCR_MODEL_VERSION}`;
let prunedOldOcrCaches = false;

const DET_FILE = 'ch_PP-OCRv4_det_infer.onnx';
const REC_FILE = 'ch_PP-OCRv4_rec_infer.onnx';
const DIC_FILE = 'ppocr_keys_v1.txt';

const REC_IMG_HEIGHT = 48;
const REC_MAX_WIDTH = 1920;
const REC_BATCH_SIZE = 8;

export interface OcrCharDetail {
  char: string;
  confidence: number; // 0..1
  altChar?: string;
  altConfidence?: number;
}

export interface OcrBoxLine {
  text: string;
  confidence: number; // 0..1
  box: [[number, number], [number, number], [number, number], [number, number]];
  chars?: OcrCharDetail[];
  minCharConfidence?: number;
}

export interface OcrRunResult {
  lines: OcrBoxLine[];
  text: string;
  engine: 'pp-ocrv4' | 'tesseract';
  tiled?: boolean;
  tileCount?: number;
  preprocessed?: boolean;
  sharpness?: number;
}

export type OcrPreprocessMode = 'none' | 'auto' | 'receipt';

export interface CanvasSharpnessReport {
  /** Edge sharpness index (0..255, higher = sharper text edges, whitespace-invariant) */
  score: number;
  /** True when the image appears measurably blurry or out-of-focus */
  isBlurry: boolean;
  /** Dynamic range (p90 - p10 luminance, 0..255) */
  contrast: number;
  /** Median luminance (0..255) */
  medianLum: number;
}

type OrtWasmModule = typeof import('onnxruntime-web/wasm');
type OrtSession = import('onnxruntime-web/wasm').InferenceSession;

interface TurboPaddleOcrEngine {
  ort: OrtWasmModule;
  detSession: OrtSession;
  recSession: OrtSession;
  dic: string[];
  spaceTokenIdx: number; // 1-based CTC index for space " "
  supportsDynamicBatch: boolean;
}

let cachedOcrEngine: TurboPaddleOcrEngine | null = null;
let initPromise: Promise<TurboPaddleOcrEngine> | null = null;
let ocrQueue: Promise<unknown> = Promise.resolve();
let cachedWasmSimdSupport: boolean | null = null;

// Track live progress listeners so callers attaching to an in-flight warmup immediately receive progress ticks
type InitProgressListener = (percent: number, stage: string) => void;
const initProgressListeners = new Set<InitProgressListener>();
let lastInitProgress: { percent: number; stage: string } | null = null;

function emitInitProgress(percent: number, stage: string) {
  lastInitProgress = { percent, stage };
  for (const fn of initProgressListeners) {
    try {
      fn(percent, stage);
    } catch {
      // ignore listener errors
    }
  }
}

// Precomputed 256-entry normalization LUTs (zero per-pixel float division during inference!)
const DET_LUT_B = new Float32Array(256);
const DET_LUT_G = new Float32Array(256);
const DET_LUT_R = new Float32Array(256);
const REC_LUT = new Float32Array(256);
for (let v = 0; v < 256; v++) {
  const f = v / 255;
  DET_LUT_R[v] = (f - 0.485) / 0.229;
  DET_LUT_G[v] = (f - 0.456) / 0.224;
  DET_LUT_B[v] = (f - 0.406) / 0.225;
  REC_LUT[v] = f * 2 - 1;
}

// Minimal valid WebAssembly SIMD module (v128 type + i8x16.splat + i8x16.all_true)
const WASM_SIMD_PROBE_BYTES = new Uint8Array([
  0, 97, 115, 109, 1, 0, 0, 0,
  1, 5, 1, 96, 0, 1, 123,
  3, 2, 1, 0,
  10, 10, 1, 8, 0, 65, 0, 253, 15, 253, 98, 11,
]);

/**
 * Detects whether the current browser / Android WebView supports WebAssembly SIMD (Chrome 91+).
 * Android 7-9 WebViews (Chrome 69-79) return false; onnxruntime-web requires SIMD so we fall back
 * seamlessly to non-SIMD Tesseract.js LSTM WASM.
 */
export function supportsWasmSimd(): boolean {
  if (cachedWasmSimdSupport !== null) return cachedWasmSimdSupport;
  try {
    if (typeof WebAssembly === 'undefined' || typeof WebAssembly.validate !== 'function') {
      cachedWasmSimdSupport = false;
      return false;
    }
    cachedWasmSimdSupport = WebAssembly.validate(WASM_SIMD_PROBE_BYTES);
  } catch {
    cachedWasmSimdSupport = false;
  }
  return cachedWasmSimdSupport;
}

function hasLocalBundledAssets(): boolean {
  if (typeof window === 'undefined') return false;
  const isLocalHost =
    window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
  return Boolean(
    window.zeroDropDesktop?.hasBundledOcr ||
      Capacitor.isNativePlatform() ||
      isLocalHost
  );
}

function hasLocalBundledTesseract(): boolean {
  if (typeof window === 'undefined') return false;
  if (window.zeroDropDesktop?.isDesktop) {
    return Boolean(window.zeroDropDesktop.hasBundledTesseract);
  }
  const isLocalHost =
    window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1';
  return Boolean(Capacitor.isNativePlatform() || isLocalHost);
}

/**
 * Builds Tesseract.js worker options that use classic non-module workers and bundled local
 * non-SIMD LSTM cores on Android 7-9 / offline environments.
 */
export function getTesseractWorkerOptions(forceNonSimd = false): {
  workerPath?: string;
  corePath?: string;
  workerBlobURL?: boolean;
} {
  const useNonSimd = forceNonSimd || !supportsWasmSimd();
  const coreFile = useNonSimd
    ? 'tesseract-core-lstm.wasm.js'
    : 'tesseract-core-simd-lstm.wasm.js';

  if (hasLocalBundledTesseract() && typeof window !== 'undefined') {
    const base = `${window.location.origin}/tesseract`;
    return {
      workerPath: `${base}/worker.min.js`,
      corePath: `${base}/${coreFile}`,
      workerBlobURL: false,
    };
  }

  return {
    corePath: `https://cdn.jsdelivr.net/npm/tesseract.js-core@v7.0.0/${coreFile}`,
    workerBlobURL: true,
  };
}

const CJK_CHAR_RE = /[\u3000-\u303f\u3040-\u30ff\u4e00-\u9fff\uff00-\uffef]/;

function normalizeTesseractText(raw: string): string {
  return raw
    .replace(/\s+/g, ' ')
    .trim()
    .replace(
      /([\u3000-\u303f\u3040-\u30ff\u4e00-\u9fff\uff00-\uffef])\s+(?=[\u3000-\u303f\u3040-\u30ff\u4e00-\u9fff\uff00-\uffef])/g,
      '$1'
    );
}

function joinTesseractWords(words: string[]): string {
  let out = '';
  for (const raw of words) {
    const token = raw.trim();
    if (!token) continue;
    if (!out) {
      out = token;
    } else {
      const prevLast = out[out.length - 1];
      const nextFirst = token[0];
      out += CJK_CHAR_RE.test(prevLast) && CJK_CHAR_RE.test(nextFirst) ? token : ` ${token}`;
    }
  }
  return out;
}

const yieldToUi = (ms = 0) =>
  new Promise<void>((resolve) => {
    setTimeout(resolve, ms);
  });

function isMobileViewport(): boolean {
  if (Capacitor.isNativePlatform()) return true;
  if (typeof window !== 'undefined' && window.innerWidth <= 768) return true;
  return false;
}

async function fetchWithTimeout(
  url: string,
  init: RequestInit | undefined,
  timeoutMs: number
): Promise<Response> {
  if (typeof AbortController === 'undefined') {
    return fetch(url, init);
  }
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    return await fetch(url, { ...init, signal: controller.signal });
  } finally {
    clearTimeout(timer);
  }
}

function isValidModelAssetBytes(filename: string, bytes: Uint8Array): boolean {
  if (bytes.byteLength === 0) return false;
  if (filename.endsWith('.onnx')) {
    if (bytes.byteLength < 100_000) return false;
    const head = new TextDecoder('utf-8').decode(bytes.subarray(0, 64)).trimStart().toLowerCase();
    if (head.startsWith('<!doctype') || head.startsWith('<html') || head.startsWith('<head')) {
      return false;
    }
    return true;
  }
  if (filename.endsWith('.txt')) {
    if (bytes.byteLength < 1_000) return false;
    const sample = new TextDecoder('utf-8').decode(bytes.subarray(0, 512)).trimStart();
    const lower = sample.toLowerCase();
    if (
      sample.startsWith('<') ||
      lower.startsWith('<!doctype') ||
      lower.includes('<html') ||
      lower.includes('<head') ||
      lower.includes('<body') ||
      lower.includes('<script')
    ) {
      return false;
    }
    const lines = sample.split(/\r\n|\r|\n/).filter(Boolean);
    return lines.length >= 10;
  }
  return true;
}

async function pruneStaleOcrCaches(): Promise<void> {
  if (prunedOldOcrCaches || typeof caches === 'undefined') return;
  prunedOldOcrCaches = true;
  try {
    const names = await caches.keys();
    await Promise.all(
      names
        .filter((name) => name.startsWith(OCR_CACHE_PREFIX) && name !== OCR_CACHE_NAME)
        .map((name) => caches.delete(name))
    );
  } catch {
    // ignore cache cleanup failures
  }
}

async function fetchModelAsset(
  filename: string,
  onFraction?: (fraction: number) => void
): Promise<Uint8Array> {
  const localBase =
    hasLocalBundledAssets() && typeof window !== 'undefined'
      ? `${window.location.origin}/ocr`
      : null;

  const bases = [...(localBase ? [localBase] : []), ...OCR_CDN_BASES];

  // Localhost can serve /ocr/ online but a PWA still needs models when its server is offline.
  const bundled = Boolean(window.zeroDropDesktop?.hasBundledOcr || Capacitor.isNativePlatform());
  const cacheSupported = typeof caches !== 'undefined';
  const cacheKey = `https://zerodrop.local/ppocr-v4/${OCR_MODEL_VERSION}/${filename}`;
  if (!bundled && cacheSupported) {
    void pruneStaleOcrCaches();
    try {
      const cache = await caches.open(OCR_CACHE_NAME);
      const cached = await cache.match(cacheKey);
      if (cached) {
        const buf = new Uint8Array(await cached.arrayBuffer());
        if (isValidModelAssetBytes(filename, buf)) {
          onFraction?.(1);
          return buf;
        }
        // Evict corrupted or SPA-HTML-poisoned cache entry and refetch cleanly.
        await cache.delete(cacheKey).catch(() => undefined);
      }
    } catch {
      // Cache API unavailable
    }
  }

  let lastError: unknown = null;
  for (const base of bases) {
    const url = `${base}/${filename}`;
    const isSameOrigin =
      typeof window !== 'undefined' && url.startsWith(window.location.origin);
    try {
      // Keep same-origin probe crisp (4s) so if local server is unavailable we fall back immediately
      const resp = await fetchWithTimeout(
        url,
        isSameOrigin ? undefined : { mode: 'cors' },
        isSameOrigin ? 4000 : 14000
      );
      if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${url}`);

      // Guard against SPA HTML fallback returning text/html 200 for any missing /ocr/ asset (.onnx or .txt)
      const ct = (resp.headers.get('content-type') || '').toLowerCase();
      if (ct.includes('text/html')) {
        throw new Error(`Unexpected HTML response for OCR asset ${url}`);
      }

      const contentLength = Number(resp.headers.get('content-length') || 0);
      let bytes: Uint8Array;

      if (resp.body && contentLength > 0) {
        const reader = resp.body.getReader();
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
        bytes = new Uint8Array(received);
        let offset = 0;
        for (const chunk of chunks) {
          bytes.set(chunk, offset);
          offset += chunk.byteLength;
        }
      } else {
        bytes = new Uint8Array(await resp.arrayBuffer());
        onFraction?.(1);
      }

      if (!isValidModelAssetBytes(filename, bytes)) {
        throw new Error(`Invalid or corrupted OCR asset (${filename}, ${bytes.byteLength} bytes)`);
      }

      // Include local web servers. Native apps already ship the models.
      if (!bundled && cacheSupported) {
        try {
          const cache = await caches.open(OCR_CACHE_NAME);
          const contentType = filename.endsWith('.txt')
            ? 'text/plain; charset=utf-8'
            : 'application/octet-stream';
          await cache.put(
            cacheKey,
            new Response(bytes as BlobPart, { headers: { 'Content-Type': contentType } })
          );
        } catch {
          // ignore cache write failure
        }
      }

      return bytes;
    } catch (err) {
      lastError = err;
    }
  }

  const detail =
    lastError instanceof Error
      ? lastError.name === 'AbortError'
        ? 'Request timed out'
        : lastError.message
      : String(lastError);
  throw new Error(
    `Failed to load OCR model (${filename}). Check network or reload. Details: ${detail}`
  );
}

/**
 * Lazily initializes the Turbo PP-OCRv4 engine directly on lean `onnxruntime-web/wasm`
 * (12.6 MB WASM vs 24 MB JSEP bundle, zero esearch-ocr overhead, batched SVTR inference).
 */
export async function loadPaddleOcr(
  onProgress?: (percent: number, stage: string) => void
): Promise<TurboPaddleOcrEngine> {
  if (cachedOcrEngine) {
    onProgress?.(100, 'ready');
    return cachedOcrEngine;
  }

  if (onProgress) {
    initProgressListeners.add(onProgress);
    if (lastInitProgress) {
      onProgress(lastInitProgress.percent, lastInitProgress.stage);
    }
  }

  if (initPromise) {
    return initPromise.finally(() => {
      if (onProgress) initProgressListeners.delete(onProgress);
    });
  }

  initPromise = (async () => {
    emitInitProgress(5, 'downloading');
    await yieldToUi(16);

    let detFrac = 0;
    let recFrac = 0;
    let dicFrac = 0;
    const emitDl = () => {
      const combined = detFrac * 0.3 + recFrac * 0.69 + dicFrac * 0.01;
      emitInitProgress(Math.max(6, Math.min(62, Math.round(6 + combined * 56))), 'downloading');
    };

    const [detBytes, recBytes, dicBytes, ortMod] = await Promise.all([
      fetchModelAsset(DET_FILE, (f) => {
        detFrac = f;
        emitDl();
      }),
      fetchModelAsset(REC_FILE, (f) => {
        recFrac = f;
        emitDl();
      }),
      fetchModelAsset(DIC_FILE, (f) => {
        dicFrac = f;
        emitDl();
      }),
      import('onnxruntime-web/wasm'),
    ]);

    emitInitProgress(68, 'initializing');
    await yieldToUi(24);

    // Point lean ONNX Runtime WASM to our same-origin /ort/ bundle (12.6 MB, zero external CDN lag!)
    if (typeof window !== 'undefined') {
      const basePath = (import.meta.env.BASE_URL || '/').replace(/\/?$/, '/');
      ortMod.env.wasm.wasmPaths = new URL(`${basePath}ort/`, window.location.origin).href;
    }

    // Use multi-threading automatically if crossOriginIsolated is available; otherwise single-threaded WASM
    const canMultiThread =
      typeof SharedArrayBuffer !== 'undefined' &&
      typeof self !== 'undefined' &&
      Boolean((self as { crossOriginIsolated?: boolean }).crossOriginIsolated);
    ortMod.env.wasm.numThreads = canMultiThread
      ? Math.min(4, Math.max(1, (typeof navigator !== 'undefined' ? navigator.hardwareConcurrency : 2) || 2))
      : 1;
    ortMod.env.wasm.proxy = false;

    const sessionOpts: import('onnxruntime-web/wasm').InferenceSession.SessionOptions = {
      executionProviders: ['wasm'],
      graphOptimizationLevel: 'all',
    };

    // Create det session first, then yield so progress visibly advances (never frozen at 13%!)
    const detSession = await ortMod.InferenceSession.create(detBytes, sessionOpts);
    emitInitProgress(84, 'initializing');
    await yieldToUi(16);

    const recSession = await ortMod.InferenceSession.create(recBytes, sessionOpts);
    emitInitProgress(96, 'initializing');
    await yieldToUi(12);

    const decodeDic = new TextDecoder('utf-8').decode(dicBytes);
    const dic = decodeDic.split(/\r\n|\r|\n/);
    if (dic[dic.length - 1] === '') {
      dic[dic.length - 1] = ' ';
    } else {
      dic.push(' ');
    }
    const spaceIdxZeroBased = dic.lastIndexOf(' ');
    const spaceTokenIdx = spaceIdxZeroBased >= 0 ? spaceIdxZeroBased + 1 : -1;

    const engine: TurboPaddleOcrEngine = {
      ort: ortMod,
      detSession,
      recSession,
      dic,
      spaceTokenIdx,
      supportsDynamicBatch: true,
    };

    cachedOcrEngine = engine;
    emitInitProgress(100, 'ready');
    return engine;
  })()
    .catch((err) => {
      initPromise = null;
      cachedOcrEngine = null;
      lastInitProgress = null;
      throw err;
    })
    .finally(() => {
      initProgressListeners.clear();
    });

  return initPromise.finally(() => {
    if (onProgress) initProgressListeners.delete(onProgress);
  });
}

/**
 * Silently pre-warms PP-OCRv4 models & ONNX sessions in the background when a user drops a file
 * into an OCR/Table tool, making the actual "Recognize" click feel near-instant.
 */
export function warmupPaddleOcr(): void {
  if (cachedOcrEngine || initPromise || !supportsWasmSimd()) return;
  void loadPaddleOcr().catch(() => {
    // Ignore background warmup failures; explicit user click will retry and report if needed
  });
}

/**
 * Computes a fast, whitespace-invariant edge sharpness score (0..255) and luminance contrast
 * for any canvas. Used both to rank multi-image batches ("find blurriest image to trial first")
 * and to decide when automatic blurry-receipt enhancement should kick in.
 */
export function computeCanvasSharpness(sourceCanvas: HTMLCanvasElement): CanvasSharpnessReport {
  const srcW = sourceCanvas.width;
  const srcH = sourceCanvas.height;
  if (srcW < 4 || srcH < 4) {
    return { score: 100, isBlurry: false, contrast: 200, medianLum: 240 };
  }

  const maxSide = 360;
  const scale = Math.max(srcW, srcH) > maxSide ? maxSide / Math.max(srcW, srcH) : 1;
  const w = Math.max(4, Math.round(srcW * scale));
  const h = Math.max(4, Math.round(srcH * scale));

  const tmp = document.createElement('canvas');
  tmp.width = w;
  tmp.height = h;
  let rgba: Uint8ClampedArray;
  try {
    const ctx = tmp.getContext('2d', { willReadFrequently: true });
    if (!ctx) return { score: 100, isBlurry: false, contrast: 200, medianLum: 240 };
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, w, h);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'medium';
    ctx.drawImage(sourceCanvas, 0, 0, w, h);
    rgba = ctx.getImageData(0, 0, w, h).data;
  } finally {
    tmp.width = 0;
    tmp.height = 0;
  }

  const total = w * h;
  const gray = new Uint8Array(total);
  const lumHist = new Uint32Array(256);
  for (let i = 0, p = 0; i < total; i++, p += 4) {
    const lum = (rgba[p] * 77 + rgba[p + 1] * 150 + rgba[p + 2] * 29) >> 8;
    gray[i] = lum;
    lumHist[lum]++;
  }

  const percentile = (frac: number) => {
    const target = Math.floor(total * frac);
    let acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += lumHist[v];
      if (acc >= target) return v;
    }
    return 255;
  };
  const p10 = percentile(0.1);
  const p50 = percentile(0.5);
  const p90 = percentile(0.9);
  const contrast = Math.max(0, p90 - p10);

  // Build 4-neighbor |Laplacian| histogram over interior pixels and average top 4% strongest edges
  const lapHist = new Uint32Array(256);
  let interiorCount = 0;
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const idx = row + x;
      const lap = Math.abs(
        4 * gray[idx] - gray[idx - 1] - gray[idx + 1] - gray[idx - w] - gray[idx + w]
      );
      lapHist[lap > 255 ? 255 : lap]++;
      interiorCount++;
    }
  }

  const topCount = Math.max(16, Math.round(interiorCount * 0.04));
  let remaining = topCount;
  let weightedSum = 0;
  for (let v = 255; v >= 0 && remaining > 0; v--) {
    const take = Math.min(remaining, lapHist[v]);
    weightedSum += take * v;
    remaining -= take;
  }
  const score = Math.round(weightedSum / Math.max(1, topCount - remaining));
  const isBlurry = score < 52;
  return { score, isBlurry, contrast, medianLum: p50 };
}

/**
 * Applies fast pure-TypedArray illumination flattening + gentle unsharp masking + contrast stretch
 * for blurry receipts, uneven smartphone lighting, or low-contrast scans.
 * Returns the original canvas untouched when `mode === 'auto'` and the image is already sharp.
 */
export function createEnhancedOcrCanvas(
  sourceCanvas: HTMLCanvasElement,
  mode: 'auto' | 'receipt' = 'auto'
): { canvas: HTMLCanvasElement; applied: boolean; sharpness: number } {
  const report = computeCanvasSharpness(sourceCanvas);
  if (mode === 'auto' && !report.isBlurry && report.contrast >= 115) {
    return { canvas: sourceCanvas, applied: false, sharpness: report.score };
  }

  const w = sourceCanvas.width;
  const h = sourceCanvas.height;
  const out = document.createElement('canvas');
  out.width = w;
  out.height = h;
  const ctx = out.getContext('2d', { willReadFrequently: true });
  if (!ctx) {
    out.width = 0;
    out.height = 0;
    return { canvas: sourceCanvas, applied: false, sharpness: report.score };
  }

  ctx.fillStyle = '#FFFFFF';
  ctx.fillRect(0, 0, w, h);
  ctx.drawImage(sourceCanvas, 0, 0);
  const imgData = ctx.getImageData(0, 0, w, h);
  const d = imgData.data;
  const total = w * h;
  const luma = new Uint8Array(total);
  for (let i = 0, p = 0; i < total; i++, p += 4) {
    luma[i] = (d[p] * 77 + d[p + 1] * 150 + d[p + 2] * 29) >> 8;
  }

  // Illumination flattening at 1/4 scale for light-paper receipts/photos (skip on dark-mode UI)
  const flattened = new Uint8Array(total);
  if (report.medianLum >= 95) {
    const bw = Math.max(8, Math.ceil(w / 4));
    const bh = Math.max(8, Math.ceil(h / 4));
    const small = new Float32Array(bw * bh);
    for (let by = 0; by < bh; by++) {
      const sy = Math.min(h - 1, by * 4 + 1);
      const sRow = sy * w;
      const bRow = by * bw;
      for (let bx = 0; bx < bw; bx++) {
        const sx = Math.min(w - 1, bx * 4 + 1);
        small[bRow + bx] = luma[sRow + sx];
      }
    }

    // Separable O(bw*bh) box blur for smooth local background estimation
    const radius = Math.max(6, Math.min(28, Math.round(Math.min(bw, bh) / 14)));
    const tempH = new Float32Array(bw * bh);
    const bg = new Float32Array(bw * bh);

    for (let y = 0; y < bh; y++) {
      const rowOff = y * bw;
      let sum = 0;
      let cnt = 0;
      for (let k = 0; k <= Math.min(radius, bw - 1); k++) {
        sum += small[rowOff + k];
        cnt++;
      }
      for (let x = 0; x < bw; x++) {
        tempH[rowOff + x] = sum / cnt;
        const addIdx = x + radius + 1;
        if (addIdx < bw) {
          sum += small[rowOff + addIdx];
          cnt++;
        }
        const remIdx = x - radius;
        if (remIdx >= 0) {
          sum -= small[rowOff + remIdx];
          cnt--;
        }
      }
    }

    for (let x = 0; x < bw; x++) {
      let sum = 0;
      let cnt = 0;
      for (let k = 0; k <= Math.min(radius, bh - 1); k++) {
        sum += tempH[k * bw + x];
        cnt++;
      }
      for (let y = 0; y < bh; y++) {
        bg[y * bw + x] = sum / cnt;
        const addIdx = y + radius + 1;
        if (addIdx < bh) {
          sum += tempH[addIdx * bw + x];
          cnt++;
        }
        const remIdx = y - radius;
        if (remIdx >= 0) {
          sum -= tempH[remIdx * bw + x];
          cnt--;
        }
      }
    }

    for (let y = 0; y < h; y++) {
      const by = Math.min(bh - 1, y >> 2);
      const row = y * w;
      const bRow = by * bw;
      for (let x = 0; x < w; x++) {
        const bx = Math.min(bw - 1, x >> 2);
        const localBg = Math.max(36, bg[bRow + bx]);
        const norm = (luma[row + x] * 246) / localBg;
        flattened[row + x] = norm >= 255 ? 255 : norm <= 0 ? 0 : norm | 0;
      }
    }
  } else {
    flattened.set(luma);
  }

  // Soft percentile contrast stretch (p1..p98)
  const hist = new Uint32Array(256);
  for (let i = 0; i < total; i++) hist[flattened[i]]++;
  const findP = (frac: number) => {
    const target = Math.floor(total * frac);
    let acc = 0;
    for (let v = 0; v < 256; v++) {
      acc += hist[v];
      if (acc >= target) return v;
    }
    return 255;
  };
  const lo = findP(0.01);
  const hi = Math.max(lo + 20, findP(0.985));
  const stretchLut = new Uint8Array(256);
  const span = hi - lo;
  for (let v = 0; v < 256; v++) {
    const s = ((v - lo) * 255) / span;
    stretchLut[v] = s <= 0 ? 0 : s >= 255 ? 255 : Math.round(s);
  }
  for (let i = 0; i < total; i++) {
    flattened[i] = stretchLut[flattened[i]];
  }

  // Gentle 3x3 unsharp mask to restore blurred receipt/invoice digit strokes
  const sharpAmount = report.isBlurry ? 0.65 : 0.38;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    const yUp = y > 0 ? (y - 1) * w : row;
    const yDn = y + 1 < h ? (y + 1) * w : row;
    for (let x = 0; x < w; x++) {
      const idx = row + x;
      const xL = x > 0 ? x - 1 : x;
      const xR = x + 1 < w ? x + 1 : x;
      const blur =
        (flattened[yUp + xL] +
          2 * flattened[yUp + x] +
          flattened[yUp + xR] +
          2 * flattened[row + xL] +
          4 * flattened[idx] +
          2 * flattened[row + xR] +
          flattened[yDn + xL] +
          2 * flattened[yDn + x] +
          flattened[yDn + xR]) /
        16;
      const cur = flattened[idx];
      let sharpened = cur + sharpAmount * (cur - blur);
      if (sharpened < 0) sharpened = 0;
      else if (sharpened > 255) sharpened = 255;
      const p = idx * 4;
      const v = sharpened | 0;
      d[p] = v;
      d[p + 1] = v;
      d[p + 2] = v;
      d[p + 3] = 255;
    }
  }

  ctx.putImageData(imgData, 0, 0);
  return { canvas: out, applied: true, sharpness: report.score };
}

// ── Fast Pure-TS DBNet Detection + BFS Connected Components ────────────────

interface DetectedRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  /** Optional oriented quad in source-canvas coordinates when text line is tilted (> 2.5 deg) */
  quad?: [[number, number], [number, number], [number, number], [number, number]];
  angle?: number;
  centerX?: number;
  centerY?: number;
  rectW?: number;
  rectH?: number;
  /** Distance in pixels to nearest cut tile seam (used by sliding-window NMS) */
  seamMargin?: number;
}

async function runTurboDet(
  engine: TurboPaddleOcrEngine,
  sourceCanvas: HTMLCanvasElement,
  customMaxDetSide?: number,
  targetMinDetSide?: number
): Promise<DetectedRect[]> {
  const srcW = sourceCanvas.width;
  const srcH = sourceCanvas.height;
  const mobile = isMobileViewport();
  const maxDetSide = customMaxDetSide ?? (mobile ? 960 : 1280);
  const maxDim = Math.max(srcW, srcH);
  const minDim = Math.min(srcW, srcH);

  let detScale = 1;
  if (maxDim > maxDetSide) {
    detScale = maxDetSide / maxDim;
  } else if (targetMinDetSide && maxDim < targetMinDetSide) {
    detScale = Math.min(1.8, targetMinDetSide / Math.max(1, maxDim));
  } else if (minDim < 280) {
    detScale = Math.min(2.0, 420 / Math.max(1, minDim));
  }

  const scaledW = Math.max(1, Math.round(srcW * detScale));
  const scaledH = Math.max(1, Math.round(srcH * detScale));
  // Pad cleanly to multiples of 32 (preserves exact aspect ratio with zero stretching)
  const detW = Math.max(32, Math.ceil(scaledW / 32) * 32);
  const detH = Math.max(32, Math.ceil(scaledH / 32) * 32);

  const detCanvas = document.createElement('canvas');
  detCanvas.width = detW;
  detCanvas.height = detH;
  let imgData: ImageData;
  try {
    const ctx = detCanvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Canvas 2D context unavailable');
    ctx.fillStyle = '#ffffff';
    ctx.fillRect(0, 0, detW, detH);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(sourceCanvas, 0, 0, scaledW, scaledH);
    imgData = ctx.getImageData(0, 0, detW, detH);
  } finally {
    detCanvas.width = 0;
    detCanvas.height = 0;
  }

  // Flat zero-allocation BGR CHW tensor via 256-entry LUT
  const rgba = imgData.data;
  const planeSize = detW * detH;
  const inputData = new Float32Array(3 * planeSize);
  const planeG = planeSize;
  const planeR = planeSize * 2;
  for (let i = 0, p = 0; i < planeSize; i++, p += 4) {
    inputData[i] = DET_LUT_B[rgba[p + 2]];
    inputData[planeG + i] = DET_LUT_G[rgba[p + 1]];
    inputData[planeR + i] = DET_LUT_R[rgba[p]];
  }

  const inputName = engine.detSession.inputNames[0];
  const outputName = engine.detSession.outputNames[0];
  const tensor = new engine.ort.Tensor('float32', inputData, [1, 3, detH, detW]);
  const outputs = await engine.detSession.run({ [inputName]: tensor });
  const outTensor = outputs[outputName];
  const prob = outTensor.data as Float32Array;
  const outH = outTensor.dims[2] || detH;
  const outW = outTensor.dims[3] || detW;

  // Ultra-fast 4-connected BFS connected-component extraction with oriented minAreaRect support
  const thresh = 0.3;
  const validW = Math.min(outW, Math.ceil((scaledW * outW) / detW));
  const validH = Math.min(outH, Math.ceil((scaledH * outH) / detH));
  const visited = new Uint8Array(outW * outH);
  const queue = new Int32Array(outW * outH);

  const rects: DetectedRect[] = [];
  const scaleX = srcW / ((scaledW * outW) / detW);
  const scaleY = srcH / ((scaledH * outH) / detH);

  for (let y = 0; y < validH; y++) {
    const rowOff = y * outW;
    for (let x = 0; x < validW; x++) {
      const startIdx = rowOff + x;
      if (visited[startIdx] || prob[startIdx] <= thresh) continue;

      visited[startIdx] = 1;
      let qHead = 0;
      let qTail = 0;
      queue[qTail++] = startIdx;

      let minX = x;
      let maxX = x;
      let minY = y;
      let maxY = y;
      let count = 0;
      let scoreSum = 0;
      let maxScore = 0;
      let sumX = 0;
      let sumY = 0;
      let sumXX = 0;
      let sumYY = 0;
      let sumXY = 0;

      while (qHead < qTail) {
        const cur = queue[qHead++];
        const cx = cur % outW;
        const cy = (cur - cx) / outW;
        const pv = prob[cur];
        count++;
        scoreSum += pv;
        if (pv > maxScore) maxScore = pv;
        sumX += cx;
        sumY += cy;
        sumXX += cx * cx;
        sumYY += cy * cy;
        sumXY += cx * cy;
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;

        // 4-connected neighbors (prevents tight vertical table rows from merging across diagonal corners)
        if (cx + 1 < validW) {
          const n = cur + 1;
          if (!visited[n] && prob[n] > thresh) {
            visited[n] = 1;
            queue[qTail++] = n;
          }
        }
        if (cx > 0) {
          const n = cur - 1;
          if (!visited[n] && prob[n] > thresh) {
            visited[n] = 1;
            queue[qTail++] = n;
          }
        }
        if (cy + 1 < validH) {
          const n = cur + outW;
          if (!visited[n] && prob[n] > thresh) {
            visited[n] = 1;
            queue[qTail++] = n;
          }
        }
        if (cy > 0) {
          const n = cur - outW;
          if (!visited[n] && prob[n] > thresh) {
            visited[n] = 1;
            queue[qTail++] = n;
          }
        }
      }

      const compW = maxX - minX + 1;
      const compH = maxY - minY + 1;
      const avgScore = scoreSum / Math.max(1, count);
      // Preserve compact high-confidence ink specks (-, ., ¥, small digits) while rejecting faint noise
      if (count < 3 || (compW < 2 && compH < 2)) continue;
      if (count < 5) {
        if (maxScore < 0.52 || avgScore < 0.36) continue;
      } else if (avgScore < 0.38) {
        continue;
      }

      // Check principal axis orientation for tilted receipt/photo lines (2.5°..38°)
      let orientedRect: DetectedRect | null = null;
      if (count >= 16 && compW >= 10) {
        const mx = sumX / count;
        const my = sumY / count;
        const varX = Math.max(0, sumXX / count - mx * mx);
        const varY = Math.max(0, sumYY / count - my * my);
        const covXY = sumXY / count - mx * my;
        const trace = varX + varY;
        const disc = Math.sqrt(Math.max(0, (varX - varY) * (varX - varY) + 4 * covXY * covXY));
        const lam1 = (trace + disc) / 2;
        const lam2 = Math.max(0.25, (trace - disc) / 2);
        const theta = 0.5 * Math.atan2(2 * covXY, varX - varY);
        const absTheta = Math.abs(theta);

        if (lam1 / lam2 >= 4.0 && absTheta >= 0.044 && absTheta <= 0.66) {
          const ux = Math.cos(theta);
          const uy = Math.sin(theta);
          const vx = -uy;
          const vy = ux;
          let minU = Infinity;
          let maxU = -Infinity;
          let minV = Infinity;
          let maxV = -Infinity;
          for (let qi = 0; qi < qTail; qi++) {
            const idx = queue[qi];
            const px = idx % outW;
            const py = (idx - px) / outW;
            const dx = px - mx;
            const dy = py - my;
            const u = dx * ux + dy * uy;
            const v = dx * vx + dy * vy;
            if (u < minU) minU = u;
            if (u > maxU) maxU = u;
            if (v < minV) minV = v;
            if (v > maxV) maxV = v;
          }

          const oW = maxU - minU + 1;
          const oH = maxV - minV + 1;
          if (oW > oH * 1.45 && oH >= 2) {
            const oArea = oW * oH;
            const oPerim = 2 * (oW + oH);
            const oDist = (oArea * 1.5) / Math.max(1, oPerim);
            const exU = Math.max(3, Math.min(oH * 1.0, oDist * 1.28));
            const exV = Math.max(2, Math.min(oH * 0.85, oDist * 1.05));
            const u0 = minU - exU;
            const u1 = maxU + 1 + exU;
            const v0 = minV - exV;
            const v1 = maxV + 1 + exV;

            const toSrc = (u: number, v: number): [number, number] => [
              Math.max(0, Math.min(srcW, (mx + u * ux + v * vx) * scaleX)),
              Math.max(0, Math.min(srcH, (my + u * uy + v * vy) * scaleY)),
            ];
            const p0 = toSrc(u0, v0);
            const p1 = toSrc(u1, v0);
            const p2 = toSrc(u1, v1);
            const p3 = toSrc(u0, v1);
            const quad: [[number, number], [number, number], [number, number], [number, number]] = [
              p0,
              p1,
              p2,
              p3,
            ];
            const qx0 = Math.max(0, Math.floor(Math.min(p0[0], p1[0], p2[0], p3[0])));
            const qy0 = Math.max(0, Math.floor(Math.min(p0[1], p1[1], p2[1], p3[1])));
            const qx1 = Math.min(srcW, Math.ceil(Math.max(p0[0], p1[0], p2[0], p3[0])));
            const qy1 = Math.min(srcH, Math.ceil(Math.max(p0[1], p1[1], p2[1], p3[1])));
            const rectW = Math.hypot(p1[0] - p0[0], p1[1] - p0[1]);
            const rectH = Math.hypot(p3[0] - p0[0], p3[1] - p0[1]);
            if (rectW >= 6 && rectH >= 4) {
              orientedRect = {
                x0: qx0,
                y0: qy0,
                x1: qx1,
                y1: qy1,
                quad,
                angle: Math.atan2(p1[1] - p0[1], p1[0] - p0[0]),
                centerX: (p0[0] + p1[0] + p2[0] + p3[0]) / 4,
                centerY: (p0[1] + p1[1] + p2[1] + p3[1]) / 4,
                rectW,
                rectH,
              };
            }
          }
        }
      }

      if (orientedRect) {
        rects.push(orientedRect);
        continue;
      }

      // Exact DBNet unclip formula: dist = (area * 1.5) / perimeter (generous X margin avoids shaving leading digits)
      const area = compW * compH;
      const perim = 2 * (compW + compH);
      const dist = (area * 1.5) / Math.max(1, perim);
      const expandX = Math.max(3, Math.min(compH * 1.0, dist * 1.28));
      const expandY = Math.max(2, Math.min(compH * 0.85, dist * 1.05));

      const x0 = Math.max(0, Math.floor((minX - expandX) * scaleX));
      const y0 = Math.max(0, Math.floor((minY - expandY) * scaleY));
      const x1 = Math.min(srcW, Math.ceil((maxX + 1 + expandX) * scaleX));
      const y1 = Math.min(srcH, Math.ceil((maxY + 1 + expandY) * scaleY));
      if (x1 - x0 < 4 || y1 - y0 < 4) continue;

      rects.push({ x0, y0, x1, y1 });
    }
  }

  return rects;
}

/**
 * Sliding-window tiled DBNet detection for tall/stitched screenshots or ultra-wide panoramas
 * (aspect > 2.2) so downscaling never crushes text width and loses digits or amounts.
 */
async function runTurboDetTiled(
  engine: TurboPaddleOcrEngine,
  sourceCanvas: HTMLCanvasElement,
  customMaxDetSide?: number,
  targetMinDetSide?: number,
  signal?: AbortSignal
): Promise<{ rects: DetectedRect[]; tiled: boolean; tileCount: number }> {
  const srcW = sourceCanvas.width;
  const srcH = sourceCanvas.height;
  const mobile = isMobileViewport();
  const maxDetSide = customMaxDetSide ?? (mobile ? 960 : 1280);
  const longSide = Math.max(srcW, srcH);
  const shortSide = Math.max(1, Math.min(srcW, srcH));
  const aspect = longSide / shortSide;

  if (aspect <= 2.2 || longSide <= maxDetSide * 1.2) {
    const rects = await runTurboDet(engine, sourceCanvas, customMaxDetSide, targetMinDetSide);
    return { rects, tiled: false, tileCount: 1 };
  }

  const vertical = srcH >= srcW;
  const idealTile = Math.max(
    Math.round(shortSide * 1.25),
    Math.min(Math.round(maxDetSide * 1.15), Math.round(shortSide * 1.65))
  );
  const maxTiles = 18;
  const minTileForCap = Math.ceil((longSide * 1.2) / maxTiles);
  const tileSpan = Math.min(longSide, Math.max(idealTile, minTileForCap));
  const overlap = Math.min(Math.round(tileSpan * 0.18), Math.max(64, Math.round(shortSide * 0.28)));
  const step = Math.max(96, tileSpan - overlap);

  const offsets: Array<{ start: number; len: number }> = [];
  for (let pos = 0; pos < longSide; ) {
    const end = Math.min(longSide, pos + tileSpan);
    const start = Math.max(0, end - tileSpan);
    offsets.push({ start, len: end - start });
    if (end >= longSide) break;
    pos = start + step;
  }

  if (offsets.length <= 1) {
    const rects = await runTurboDet(engine, sourceCanvas, customMaxDetSide, targetMinDetSide);
    return { rects, tiled: false, tileCount: 1 };
  }

  const tileCanvas = document.createElement('canvas');
  const rawGlobalRects: DetectedRect[] = [];
  try {
    for (let tIdx = 0; tIdx < offsets.length; tIdx++) {
      if (signal?.aborted) {
        throw new DOMException('OCR aborted', 'AbortError');
      }
      const { start, len } = offsets[tIdx];
      const tx = vertical ? 0 : start;
      const ty = vertical ? start : 0;
      const tw = vertical ? srcW : len;
      const th = vertical ? len : srcH;

      tileCanvas.width = tw;
      tileCanvas.height = th;
      const tCtx = tileCanvas.getContext('2d', { willReadFrequently: true });
      if (!tCtx) throw new Error('Canvas 2D context unavailable');
      tCtx.fillStyle = '#FFFFFF';
      tCtx.fillRect(0, 0, tw, th);
      tCtx.drawImage(sourceCanvas, tx, ty, tw, th, 0, 0, tw, th);

      const tileRects = await runTurboDet(engine, tileCanvas, customMaxDetSide, targetMinDetSide);
      const hasStartSeam = tIdx > 0;
      const hasEndSeam = tIdx < offsets.length - 1;

      for (const r of tileRects) {
        const distStart = vertical ? r.y0 : r.x0;
        const distEnd = vertical ? th - r.y1 : tw - r.x1;
        const seamMargin = Math.min(
          hasStartSeam ? distStart : Infinity,
          hasEndSeam ? distEnd : Infinity
        );
        const mapped: DetectedRect = {
          x0: r.x0 + tx,
          y0: r.y0 + ty,
          x1: r.x1 + tx,
          y1: r.y1 + ty,
          seamMargin,
        };
        if (r.quad) {
          mapped.quad = [
            [r.quad[0][0] + tx, r.quad[0][1] + ty],
            [r.quad[1][0] + tx, r.quad[1][1] + ty],
            [r.quad[2][0] + tx, r.quad[2][1] + ty],
            [r.quad[3][0] + tx, r.quad[3][1] + ty],
          ];
          mapped.angle = r.angle;
          mapped.centerX = (r.centerX ?? 0) + tx;
          mapped.centerY = (r.centerY ?? 0) + ty;
          mapped.rectW = r.rectW;
          mapped.rectH = r.rectH;
        }
        rawGlobalRects.push(mapped);
      }
      await yieldToUi(0);
    }
  } finally {
    tileCanvas.width = 0;
    tileCanvas.height = 0;
  }

  // Seam-aware NMS: keep unbroken boxes far from cut edges and drop partial duplicates in overlap zones
  rawGlobalRects.sort((a, b) => {
    const ma = a.seamMargin ?? Infinity;
    const mb = b.seamMargin ?? Infinity;
    const aSafe = ma >= 18 ? 1 : 0;
    const bSafe = mb >= 18 ? 1 : 0;
    if (aSafe !== bSafe) return bSafe - aSafe;
    const areaA = (a.x1 - a.x0) * (a.y1 - a.y0);
    const areaB = (b.x1 - b.x0) * (b.y1 - b.y0);
    if (Math.abs(ma - mb) > 12 && !aSafe) return mb - ma;
    return areaB - areaA;
  });

  const kept: DetectedRect[] = [];
  for (const cand of rawGlobalRects) {
    const areaC = Math.max(1, (cand.x1 - cand.x0) * (cand.y1 - cand.y0));
    let duplicate = false;
    for (const prev of kept) {
      const ix0 = Math.max(cand.x0, prev.x0);
      const iy0 = Math.max(cand.y0, prev.y0);
      const ix1 = Math.min(cand.x1, prev.x1);
      const iy1 = Math.min(cand.y1, prev.y1);
      if (ix1 <= ix0 || iy1 <= iy0) continue;
      const inter = (ix1 - ix0) * (iy1 - iy0);
      const areaP = Math.max(1, (prev.x1 - prev.x0) * (prev.y1 - prev.y0));
      const iou = inter / (areaC + areaP - inter);
      const contain = inter / Math.min(areaC, areaP);
      if (iou >= 0.42 || contain >= 0.68) {
        duplicate = true;
        break;
      }
    }
    if (!duplicate) kept.push(cand);
  }

  return { rects: kept, tiled: true, tileCount: offsets.length };
}

/**
 * Splits any DBNet text box that accidentally bridges across a confirmed table grid line
 * (e.g., tightly adjacent cells like "23861" | "问题要不到") BEFORE SVTR recognition runs.
 */
function splitRectsByGridLines(
  rects: DetectedRect[],
  gridLines?: { horizontal: number[]; vertical: number[] }
): DetectedRect[] {
  if (!gridLines) return rects;
  const vLines = [...gridLines.vertical].sort((a, b) => a - b);
  const hLines = [...gridLines.horizontal].sort((a, b) => a - b);
  if (vLines.length === 0 && hLines.length === 0) return rects;

  let cur: DetectedRect[] = rects;

  if (vLines.length > 0) {
    const splitV: DetectedRect[] = [];
    for (const r of cur) {
      const cuts = vLines.filter((vx) => vx > r.x0 + 7 && vx < r.x1 - 7);
      if (cuts.length === 0) {
        splitV.push(r);
        continue;
      }
      let prevX = r.x0;
      for (const vx of cuts) {
        const endX = Math.floor(vx) - 1;
        if (endX - prevX >= 7) {
          splitV.push({ x0: prevX, y0: r.y0, x1: endX, y1: r.y1 });
        }
        prevX = Math.ceil(vx) + 1;
      }
      if (r.x1 - prevX >= 7) {
        splitV.push({ x0: prevX, y0: r.y0, x1: r.x1, y1: r.y1 });
      }
    }
    cur = splitV;
  }

  if (hLines.length > 0 && cur.length > 0) {
    // Only split vertically-merged multi-row boxes (>= 1.5x median line height) across horizontal borders
    // so a single normal line of text can NEVER be sliced horizontally in half!
    const heights = cur.map((r) => r.y1 - r.y0).sort((a, b) => a - b);
    const medH = Math.max(10, heights[Math.floor(heights.length / 2)] || 14);
    const splitH: DetectedRect[] = [];
    for (const r of cur) {
      if (r.y1 - r.y0 < medH * 1.5) {
        splitH.push(r);
        continue;
      }
      const cuts = hLines.filter((hy) => hy > r.y0 + Math.max(6, medH * 0.45) && hy < r.y1 - Math.max(6, medH * 0.45));
      if (cuts.length === 0) {
        splitH.push(r);
        continue;
      }
      let prevY = r.y0;
      for (const hy of cuts) {
        const endY = Math.floor(hy) - 1;
        if (endY - prevY >= Math.max(7, medH * 0.45)) {
          splitH.push({ x0: r.x0, y0: prevY, x1: r.x1, y1: endY });
        }
        prevY = Math.ceil(hy) + 1;
      }
      if (r.y1 - prevY >= Math.max(7, medH * 0.45)) {
        splitH.push({ x0: r.x0, y0: prevY, x1: r.x1, y1: r.y1 });
      }
    }
    cur = splitH;
  }

  return cur;
}

// ── Width-Sorted Mini-Batched SVTR Recognition ─────────────────────────────

function decodeCtcRow(
  data: Float32Array,
  rowOffset: number,
  timesteps: number,
  vocabSize: number,
  dic: string[],
  spaceTokenIdx: number
): {
  text: string;
  confidence: number;
  chars: OcrCharDetail[];
  minCharConfidence: number;
} {
  let prevTok = -1;
  const rawChars: OcrCharDetail[] = [];
  let confSum = 0;
  let scoredCount = 0;

  for (let t = 0; t < timesteps; t++) {
    const base = rowOffset + t * vocabSize;
    let bestIdx = 0;
    let bestVal = data[base];
    let secondIdx = -1;
    let secondVal = -1;
    // Also track best non-blank alternative so digit proofreading knows top-2 competing glyph (e.g. 8 vs 3)
    let altNonBlankIdx = -1;
    let altNonBlankVal = -1;

    for (let v = 1; v < vocabSize; v++) {
      const val = data[base + v];
      if (val > bestVal) {
        if (bestIdx !== 0 && bestVal > altNonBlankVal) {
          altNonBlankVal = bestVal;
          altNonBlankIdx = bestIdx;
        }
        secondVal = bestVal;
        secondIdx = bestIdx;
        bestVal = val;
        bestIdx = v;
      } else {
        if (val > secondVal) {
          secondVal = val;
          secondIdx = v;
        }
        if (v !== bestIdx && val > altNonBlankVal) {
          altNonBlankVal = val;
          altNonBlankIdx = v;
        }
      }
    }

    // Tighter top-2 space-token rescue (0.12 vs 0.04): keeps real English word spaces ("Hello World")
    // without inserting spaces inside numbers ("1 280. 50") or dragging short-amount confidence down!
    let tok = bestIdx;
    let prob = bestVal;
    let rescuedSpace = false;
    if (
      tok === 0 &&
      spaceTokenIdx > 0 &&
      secondIdx === spaceTokenIdx &&
      secondVal > 0.12
    ) {
      tok = spaceTokenIdx;
      prob = secondVal;
      rescuedSpace = true;
    }

    if (tok !== 0 && tok !== prevTok) {
      const ch = dic[tok - 1];
      if (ch !== undefined) {
        const altCh =
          !rescuedSpace && altNonBlankIdx > 0 && altNonBlankVal >= 0.05
            ? dic[altNonBlankIdx - 1]
            : undefined;
        rawChars.push({
          char: ch,
          confidence: rescuedSpace ? 1 : Math.max(0, Math.min(1, prob)),
          ...(altCh && altCh !== ch
            ? { altChar: altCh, altConfidence: Math.max(0, Math.min(1, altNonBlankVal)) }
            : {}),
        });
        // Exclude rescued spaces from confidence mean so amounts like "¥ 88.50" never dip below threshold
        if (!rescuedSpace) {
          confSum += prob;
          scoredCount++;
        }
      }
    }
    prevTok = tok;
  }

  // Trim leading/trailing whitespace while keeping per-character metadata perfectly aligned
  let start = 0;
  let end = rawChars.length;
  while (start < end && /\s/.test(rawChars[start].char)) start++;
  while (end > start && /\s/.test(rawChars[end - 1].char)) end--;

  const cleaned: OcrCharDetail[] = [];
  for (let i = start; i < end; i++) {
    const cur = rawChars[i];
    if (/\s/.test(cur.char)) {
      const prevCh = cleaned.length > 0 ? cleaned[cleaned.length - 1].char : '';
      let nextIdx = i + 1;
      while (nextIdx < end && /\s/.test(rawChars[nextIdx].char)) nextIdx++;
      const nextCh = nextIdx < end ? rawChars[nextIdx].char : '';

      // Collapse repeated spaces, spaces between CJK chars, or spurious spaces inside currency/numbers (e.g. "1 280 . 50")
      const dropBetweenCjk =
        /[\u4e00-\u9fff]/.test(prevCh) && /[\u4e00-\u9fff]/.test(nextCh);
      const dropAfterCurrency = /[¥￥$€£]/.test(prevCh) && /[\d-]/.test(nextCh);
      const dropAroundDecimal =
        (/\d/.test(prevCh) && (nextCh === '.' || nextCh === ',')) ||
        ((prevCh === '.' || prevCh === ',') && /\d/.test(nextCh));
      const dropRepeated = prevCh === ' ';

      if (dropBetweenCjk || dropAfterCurrency || dropAroundDecimal || dropRepeated) {
        continue;
      }
      cleaned.push({ char: ' ', confidence: 1 });
      i = nextIdx - 1;
    } else {
      cleaned.push(cur);
    }
  }

  const trimmed = cleaned.map((c) => c.char).join('');
  const confidence = scoredCount > 0 ? Math.max(0, Math.min(1, confSum / scoredCount)) : 0;
  let minCharConfidence = confidence;
  for (const c of cleaned) {
    if (!/\s/.test(c.char) && c.confidence < minCharConfidence) {
      minCharConfidence = c.confidence;
    }
  }
  return { text: trimmed, confidence, chars: cleaned, minCharConfidence };
}

async function runTurboRecBatched(
  engine: TurboPaddleOcrEngine,
  sourceCanvas: HTMLCanvasElement,
  rects: DetectedRect[],
  minConfidence: number,
  onRecProgress?: (done: number, total: number) => void,
  signal?: AbortSignal
): Promise<OcrBoxLine[]> {
  const total = rects.length;
  if (total === 0) return [];
  if (signal?.aborted) {
    throw new DOMException('OCR aborted', 'AbortError');
  }

  // Prepare width-sorted crop descriptors so mini-batches have minimal right-padding waste
  interface CropItem {
    rect: DetectedRect;
    rotate: boolean;
    w48: number;
  }

  const items: CropItem[] = rects.map((rect) => {
    const bw = Math.max(1, rect.rectW ?? rect.x1 - rect.x0);
    const bh = Math.max(1, rect.rectH ?? rect.y1 - rect.y0);
    // Guard vertical rotation with height >= 52 & aspect > 2.15 so narrow single digits ("1", "7") are never flipped sideways!
    const rotate = !rect.angle && bh >= 52 && bh > bw * 2.15;
    const effW = rotate ? bh : bw;
    const effH = rotate ? bw : bh;
    const w48 = Math.max(16, Math.min(REC_MAX_WIDTH, Math.round(REC_IMG_HEIGHT * (effW / effH))));
    return { rect, rotate, w48 };
  });

  items.sort((a, b) => a.w48 - b.w48);

  // Build dynamic-width mini-batches (up to REC_BATCH_SIZE items of similar width)
  const batches: CropItem[][] = [];
  let curBatch: CropItem[] = [];
  const maxBatchSize = engine.supportsDynamicBatch ? REC_BATCH_SIZE : 1;

  for (const item of items) {
    if (
      curBatch.length >= maxBatchSize ||
      (curBatch.length > 0 && item.w48 > curBatch[0].w48 * 1.55 + 48)
    ) {
      batches.push(curBatch);
      curBatch = [item];
    } else {
      curBatch.push(item);
    }
  }
  if (curBatch.length > 0) batches.push(curBatch);

  // Single reused tiny scratch canvas (height = 48px — ZERO full-image allocations!)
  const cropCanvas = document.createElement('canvas');
  cropCanvas.height = REC_IMG_HEIGHT;
  cropCanvas.width = 64;
  const cropCtx = cropCanvas.getContext('2d', { willReadFrequently: true });
  if (!cropCtx) {
    cropCanvas.width = 0;
    cropCanvas.height = 0;
    throw new Error('Canvas 2D context unavailable');
  }

  const inputName = engine.recSession.inputNames[0];
  const outputName = engine.recSession.outputNames[0];
  const lines: OcrBoxLine[] = [];
  let completed = 0;

  const packItemIntoBatchBuffer = (
    item: CropItem,
    buf: Float32Array,
    batchIdx: number,
    batchW: number
  ) => {
    const { x0, y0, x1, y1, angle, centerX, centerY, rectW, rectH } = item.rect;
    const bw = Math.max(1, x1 - x0);
    const bh = Math.max(1, y1 - y0);
    const w = item.w48;

    if (cropCanvas.width < w) {
      cropCanvas.width = w;
    }
    // Always fill opaque white first so transparent PNGs never turn black-on-black or ghost previous crops!
    cropCtx.fillStyle = '#FFFFFF';
    cropCtx.fillRect(0, 0, w, REC_IMG_HEIGHT);
    cropCtx.imageSmoothingEnabled = true;
    cropCtx.imageSmoothingQuality = 'high';

    if (
      typeof angle === 'number' &&
      Math.abs(angle) > 0.01 &&
      typeof centerX === 'number' &&
      typeof centerY === 'number' &&
      rectW &&
      rectH
    ) {
      // Exact affine deskew warp for tilted receipt / smartphone lines
      cropCtx.save();
      cropCtx.beginPath();
      cropCtx.rect(0, 0, w, REC_IMG_HEIGHT);
      cropCtx.clip();
      cropCtx.translate(w / 2, REC_IMG_HEIGHT / 2);
      cropCtx.scale(w / rectW, REC_IMG_HEIGHT / rectH);
      cropCtx.rotate(-angle);
      cropCtx.drawImage(sourceCanvas, -centerX, -centerY);
      cropCtx.restore();
    } else if (item.rotate) {
      cropCtx.save();
      cropCtx.translate(0, REC_IMG_HEIGHT);
      cropCtx.rotate(-Math.PI / 2);
      cropCtx.drawImage(sourceCanvas, x0, y0, bw, bh, 0, 0, REC_IMG_HEIGHT, w);
      cropCtx.restore();
    } else {
      cropCtx.drawImage(sourceCanvas, x0, y0, bw, bh, 0, 0, w, REC_IMG_HEIGHT);
    }

    const rgba = cropCtx.getImageData(0, 0, w, REC_IMG_HEIGHT).data;
    const planeSize = REC_IMG_HEIGHT * batchW;
    const itemOffset = batchIdx * 3 * planeSize;
    const offG = itemOffset + planeSize;
    const offR = itemOffset + planeSize * 2;

    for (let y = 0; y < REC_IMG_HEIGHT; y++) {
      const dstRow = y * batchW;
      const srcRow = y * w * 4;
      for (let x = 0; x < w; x++) {
        const p = srcRow + x * 4;
        const dst = dstRow + x;
        buf[itemOffset + dst] = REC_LUT[rgba[p + 2]]; // B
        buf[offG + dst] = REC_LUT[rgba[p + 1]]; // G
        buf[offR + dst] = REC_LUT[rgba[p]]; // R
      }
    }
  };

  const runSingleBatch = async (batch: CropItem[]) => {
    const B = batch.length;
    // Align batch width to multiple of 4 for optimal WASM SIMD vector alignment
    const rawMaxW = batch[B - 1].w48;
    const batchW = Math.ceil(rawMaxW / 4) * 4;
    const buf = new Float32Array(B * 3 * REC_IMG_HEIGHT * batchW);

    for (let b = 0; b < B; b++) {
      packItemIntoBatchBuffer(batch[b], buf, b, batchW);
    }

    const tensor = new engine.ort.Tensor('float32', buf, [B, 3, REC_IMG_HEIGHT, batchW]);
    const outputs = await engine.recSession.run({ [inputName]: tensor });
    const out = outputs[outputName];
    const data = out.data as Float32Array;
    const timesteps = out.dims[1];
    const vocabSize = out.dims[2];
    const rowStride = timesteps * vocabSize;

    for (let b = 0; b < B; b++) {
      const { text, confidence, chars, minCharConfidence } = decodeCtcRow(
        data,
        b * rowStride,
        timesteps,
        vocabSize,
        engine.dic,
        engine.spaceTokenIdx
      );
      // Protect short numeric/amount lines from silently disappearing at moderate filter thresholds
      const hasNumeric = /[0-9¥￥$€£]/.test(text);
      const effectiveMinConf = hasNumeric
        ? Math.min(minConfidence, Math.max(0.25, minConfidence * 0.72))
        : minConfidence;
      if (text.length > 0 && confidence >= effectiveMinConf) {
        const { x0, y0, x1, y1, quad } = batch[b].rect;
        lines.push({
          text,
          confidence,
          chars,
          minCharConfidence,
          box: quad ?? [
            [x0, y0],
            [x1, y0],
            [x1, y1],
            [x0, y1],
          ],
        });
      }
    }
  };

  try {
    for (const batch of batches) {
      if (signal?.aborted) {
        throw new DOMException('OCR aborted', 'AbortError');
      }
      if (batch.length > 1 && engine.supportsDynamicBatch) {
        try {
          await runSingleBatch(batch);
        } catch {
          if (signal?.aborted) {
            throw new DOMException('OCR aborted', 'AbortError');
          }
          // Safe fallback if a runtime/model ever rejects dynamic batch > 1
          engine.supportsDynamicBatch = false;
          for (const single of batch) {
            if (signal?.aborted) {
              throw new DOMException('OCR aborted', 'AbortError');
            }
            await runSingleBatch([single]);
          }
        }
      } else {
        for (const single of batch) {
          if (signal?.aborted) {
            throw new DOMException('OCR aborted', 'AbortError');
          }
          await runSingleBatch([single]);
        }
      }

      completed += batch.length;
      onRecProgress?.(completed, total);
      await yieldToUi(0);
    }
  } finally {
    cropCanvas.width = 0;
    cropCanvas.height = 0;
  }

  return lines;
}

type ReusableTesseractWorker = {
  setParameters: Function;
  recognize: Function;
  terminate: () => Promise<unknown>;
};

let cachedTessWorker: {
  lang: string;
  worker: ReusableTesseractWorker;
  idleTimer: number | null;
} | null = null;
let activeTessProgressCb: ((percent: number, stage: string, detail?: string) => void) | null = null;

function disposeCachedTesseractWorker(): void {
  if (!cachedTessWorker) return;
  const entry = cachedTessWorker;
  cachedTessWorker = null;
  if (entry.idleTimer !== null && typeof window !== 'undefined') {
    window.clearTimeout(entry.idleTimer);
  }
  void entry.worker.terminate().catch(() => undefined);
}

function scheduleCachedTesseractIdleCleanup(): void {
  if (!cachedTessWorker || typeof window === 'undefined') return;
  if (cachedTessWorker.idleTimer !== null) {
    window.clearTimeout(cachedTessWorker.idleTimer);
  }
  cachedTessWorker.idleTimer = window.setTimeout(() => {
    disposeCachedTesseractWorker();
  }, 90_000);
}

async function runTesseractOcrInternal(
  sourceCanvas: HTMLCanvasElement,
  lang = 'chi_sim+eng',
  minConfidence = 0.25,
  onProgress?: (percent: number, stage: string, detail?: string) => void,
  options?: { psm?: string; preprocessMode?: OcrPreprocessMode; signal?: AbortSignal }
): Promise<OcrRunResult> {
  if (options?.signal?.aborted) {
    throw new DOMException('OCR aborted', 'AbortError');
  }
  onProgress?.(6, 'compat-fallback');
  await yieldToUi(24);
  if (options?.signal?.aborted) {
    throw new DOMException('OCR aborted', 'AbortError');
  }

  let inputCanvas = sourceCanvas;
  let preprocessed = false;
  let sharpness: number | undefined;
  if (options?.preprocessMode && options.preprocessMode !== 'none') {
    const enh = createEnhancedOcrCanvas(sourceCanvas, options.preprocessMode);
    inputCanvas = enh.canvas;
    preprocessed = enh.applied;
    sharpness = enh.sharpness;
  }

  const mobile = isMobileViewport();
  const maxCap = mobile ? 1400 : 1800;
  const maxDim = Math.max(inputCanvas.width, inputCanvas.height);
  const minDim = Math.min(inputCanvas.width, inputCanvas.height);
  let scale = 1;
  if (minDim < 320) {
    scale = Math.min(2.2, 480 / Math.max(1, minDim));
  } else if (maxDim > maxCap) {
    scale = maxCap / maxDim;
  }

  const workCanvas = document.createElement('canvas');
  workCanvas.width = Math.max(1, Math.round(inputCanvas.width * scale));
  workCanvas.height = Math.max(1, Math.round(inputCanvas.height * scale));

  let worker: ReusableTesseractWorker | null = null;
  let reused = false;

  try {
    activeTessProgressCb = onProgress ?? null;
    if (cachedTessWorker && cachedTessWorker.lang === lang) {
      if (cachedTessWorker.idleTimer !== null && typeof window !== 'undefined') {
        window.clearTimeout(cachedTessWorker.idleTimer);
        cachedTessWorker.idleTimer = null;
      }
      worker = cachedTessWorker.worker;
      reused = true;
      onProgress?.(55, 'recognizing');
    } else {
      disposeCachedTesseractWorker();
      const { createWorker } = await import('tesseract.js');
      if (options?.signal?.aborted) {
        throw new DOMException('OCR aborted', 'AbortError');
      }
      const baseOpts = getTesseractWorkerOptions(!supportsWasmSimd());

      const makeLogger = () => (m: { status?: string; progress?: number }) => {
        const cb = activeTessProgressCb;
        if (!cb) return;
        const p = typeof m.progress === 'number' ? m.progress : 0;
        if (m.status === 'loading tesseract core' || m.status === 'initializing tesseract') {
          cb(Math.max(8, Math.min(24, Math.round(8 + p * 16))), 'compat-fallback');
        } else if (m.status === 'loading language traineddata') {
          cb(Math.max(24, Math.min(55, Math.round(24 + p * 31))), 'downloading');
        } else if (m.status === 'initializing api') {
          cb(58, 'initializing');
        } else if (m.status === 'recognizing text') {
          cb(Math.max(60, Math.min(98, Math.round(60 + p * 38))), 'recognizing');
        }
      };

      const langPaths: Array<string | undefined> = [
        'https://fastly.jsdelivr.net/gh/naptha/tessdata@gh-pages/4.0.0_fast',
        'https://cdn.jsdelivr.net/gh/naptha/tessdata@gh-pages/4.0.0_fast',
        undefined,
      ];
      let lastWorkerErr: unknown = null;
      for (const langPath of langPaths) {
        if (options?.signal?.aborted) {
          throw new DOMException('OCR aborted', 'AbortError');
        }
        let timeoutId: number | undefined;
        let timedOut = false;
        try {
          const createPromise = createWorker(lang, 1, {
            ...baseOpts,
            ...(langPath ? { langPath } : {}),
            logger: makeLogger(),
          });
          void createPromise
            .then((lateWorker) => {
              if (timedOut || options?.signal?.aborted) {
                void lateWorker.terminate().catch(() => {});
              }
            })
            .catch(() => {});
          const created = await Promise.race([
            createPromise,
            new Promise<never>((_, reject) => {
              timeoutId = window.setTimeout(() => {
                timedOut = true;
                reject(new Error('Tesseract worker initialization timed out'));
              }, 25000);
            }),
          ]);
          if (timeoutId !== undefined) window.clearTimeout(timeoutId);
          if (options?.signal?.aborted) {
            void created.terminate().catch(() => {});
            throw new DOMException('OCR aborted', 'AbortError');
          }
          worker = created;
          cachedTessWorker = { lang, worker: created, idleTimer: null };
          lastWorkerErr = null;
          break;
        } catch (err) {
          if (timeoutId !== undefined) window.clearTimeout(timeoutId);
          lastWorkerErr = err;
          if (options?.signal?.aborted) {
            throw new DOMException('OCR aborted', 'AbortError');
          }
        }
      }
      if (!worker) {
        throw lastWorkerErr instanceof Error
          ? lastWorkerErr
          : new Error(String(lastWorkerErr || 'Failed to initialize Tesseract OCR worker'));
      }
    }

    const wCtx = workCanvas.getContext('2d', { willReadFrequently: true });
    if (!wCtx) throw new Error('Canvas 2D context unavailable');
    wCtx.fillStyle = '#FFFFFF';
    wCtx.fillRect(0, 0, workCanvas.width, workCanvas.height);
    wCtx.imageSmoothingEnabled = true;
    wCtx.imageSmoothingQuality = 'high';
    wCtx.drawImage(inputCanvas, 0, 0, workCanvas.width, workCanvas.height);

    // Reset PSM cleanly on reused workers so table mode (psm='6') never leaks into default runs
    await worker.setParameters({
      tessedit_pageseg_mode: options?.psm ?? '3',
    });
    if (options?.signal?.aborted) {
      throw new DOMException('OCR aborted', 'AbortError');
    }

    const { data } = (await worker.recognize(workCanvas, {}, { text: true, blocks: true })) as Awaited<
      ReturnType<Awaited<ReturnType<(typeof import('tesseract.js'))['createWorker']>>['recognize']>
    >;
    if (options?.signal?.aborted) {
      throw new DOMException('OCR aborted', 'AbortError');
    }

    const lines: OcrBoxLine[] = [];
    const minConfPct = Math.max(0, Math.min(95, minConfidence * 100));

    for (const block of data.blocks || []) {
      for (const para of block.paragraphs || []) {
        for (const line of para.lines || []) {
          const lineHeight = Math.max(
            12,
            (line.bbox?.y1 ?? 0) - (line.bbox?.y0 ?? 0)
          );
          const validWords = (line.words || []).filter(
            (w) => w.text && w.text.trim().length > 0 && w.bbox
          );

          if (validWords.length > 0) {
            const splitGap = Math.max(20, lineHeight * 1.45);
            const segments: typeof validWords[] = [];
            let cur: typeof validWords = [validWords[0]];
            for (let i = 1; i < validWords.length; i++) {
              const prev = validWords[i - 1];
              const next = validWords[i];
              if (next.bbox.x0 - prev.bbox.x1 > splitGap) {
                segments.push(cur);
                cur = [next];
              } else {
                cur.push(next);
              }
            }
            segments.push(cur);

            for (const seg of segments) {
              const text = joinTesseractWords(seg.map((w) => w.text));
              if (!text) continue;
              const avgConf =
                seg.reduce((sum, w) => sum + (Number.isFinite(w.confidence) ? w.confidence : 60), 0) /
                seg.length;
              if (avgConf < minConfPct) continue;
              const x0 = Math.min(...seg.map((w) => w.bbox.x0)) / scale;
              const y0 = Math.min(...seg.map((w) => w.bbox.y0)) / scale;
              const x1 = Math.max(...seg.map((w) => w.bbox.x1)) / scale;
              const y1 = Math.max(...seg.map((w) => w.bbox.y1)) / scale;
              lines.push({
                text,
                confidence: Math.max(0, Math.min(1, avgConf / 100)),
                box: [
                  [x0, y0],
                  [x1, y0],
                  [x1, y1],
                  [x0, y1],
                ],
              });
            }
          } else {
            const text = normalizeTesseractText(line.text || '');
            if (!text || !line.bbox) continue;
            const conf = Number.isFinite(line.confidence) ? line.confidence : 60;
            if (conf < minConfPct) continue;
            const x0 = line.bbox.x0 / scale;
            const y0 = line.bbox.y0 / scale;
            const x1 = line.bbox.x1 / scale;
            const y1 = line.bbox.y1 / scale;
            lines.push({
              text,
              confidence: Math.max(0, Math.min(1, conf / 100)),
              box: [
                [x0, y0],
                [x1, y0],
                [x1, y1],
                [x0, y1],
              ],
            });
          }
        }
      }
    }

    sortOcrLinesReadingOrder(lines, sourceCanvas.width);

    let text = lines.map((l) => l.text).join('\n');
    if (!text && data.text) {
      text = data.text
        .split(/\r?\n/)
        .map((ln) => normalizeTesseractText(ln))
        .filter(Boolean)
        .join('\n');
    }

    onProgress?.(100, 'done');
    return {
      lines,
      text,
      engine: 'tesseract',
      preprocessed,
      sharpness,
    };
  } catch (err) {
    // Discard broken worker on error or abort so next run starts cleanly
    if (reused || !(err instanceof DOMException && err.name === 'AbortError')) {
      disposeCachedTesseractWorker();
    }
    throw err;
  } finally {
    activeTessProgressCb = null;
    scheduleCachedTesseractIdleCleanup();
    if (inputCanvas !== sourceCanvas) {
      inputCanvas.width = 0;
      inputCanvas.height = 0;
    }
    workCanvas.width = 0;
    workCanvas.height = 0;
  }
}

/**
 * Non-SIMD compatible OCR runner via Tesseract.js (classic non-module worker + pure WASM 1.0 LSTM core).
 * Reuses a cached worker across multi-image/multi-page batches and serializes through `ocrQueue`.
 */
export async function runTesseractOcrOnCanvas(
  sourceCanvas: HTMLCanvasElement,
  lang = 'chi_sim+eng',
  minConfidence = 0.25,
  onProgress?: (percent: number, stage: string, detail?: string) => void,
  options?: { psm?: string; preprocessMode?: OcrPreprocessMode; signal?: AbortSignal }
): Promise<OcrRunResult> {
  const runTask = () =>
    runTesseractOcrInternal(sourceCanvas, lang, minConfidence, onProgress, options);
  const next = ocrQueue.then(runTask, runTask);
  ocrQueue = next.catch(() => undefined);
  return next;
}

function sortColumnReadingOrder(lines: OcrBoxLine[]): OcrBoxLine[] {
  if (lines.length <= 1) return lines;
  const annotated = lines.map((line) => {
    const ys = line.box.map((p) => p[1]);
    const xs = line.box.map((p) => p[0]);
    const minY = Math.min(...ys);
    const maxY = Math.max(...ys);
    const cy = (minY + maxY) / 2;
    const h = Math.max(8, maxY - minY);
    const x0 = Math.min(...xs);
    return { line, cy, h, x0 };
  });
  annotated.sort((a, b) => a.cy - b.cy || a.x0 - b.x0);

  const rows: Array<{ cy: number; h: number; items: typeof annotated }> = [];
  for (const item of annotated) {
    const lastRow = rows[rows.length - 1];
    if (lastRow) {
      const tol = Math.max(10, Math.min(lastRow.h, item.h) * 0.55);
      if (Math.abs(item.cy - lastRow.cy) <= tol) {
        lastRow.items.push(item);
        lastRow.cy =
          lastRow.items.reduce((acc, it) => acc + it.cy, 0) / lastRow.items.length;
        continue;
      }
    }
    rows.push({ cy: item.cy, h: item.h, items: [item] });
  }

  const out: OcrBoxLine[] = [];
  for (const row of rows) {
    row.items.sort((a, b) => a.x0 - b.x0);
    for (const it of row.items) {
      out.push(it.line);
    }
  }
  return out;
}

/**
 * Strictly transitive reading-order sort (2-pass row clustering top-to-bottom, then left-to-right),
 * with automatic 2-column / 2-up stitched-page detection that preserves row-by-row order on tables/receipts.
 */
function sortOcrLinesReadingOrder(lines: OcrBoxLine[], pageWidth?: number): void {
  if (lines.length <= 1) return;

  // Detect genuine 2-up / two-column prose layouts (e.g. side-by-side stitched document pages)
  // while keeping tables & receipts (narrow right-hand amounts) strictly row-by-row!
  if (lines.length >= 8 && pageWidth && pageWidth > 0) {
    const metrics = lines.map((line) => {
      const xs = line.box.map((p) => p[0]);
      const ys = line.box.map((p) => p[1]);
      const x0 = Math.min(...xs);
      const x1 = Math.max(...xs);
      const y0 = Math.min(...ys);
      const y1 = Math.max(...ys);
      return { line, x0, x1, w: x1 - x0, h: Math.max(8, y1 - y0) };
    });
    const sortedH = metrics.map((m) => m.h).sort((a, b) => a - b);
    const medH = sortedH[Math.floor(sortedH.length / 2)] || 16;

    // Probe candidate vertical split gutters in the middle band [0.35..0.65] of the page
    let bestSplitX = -1;
    let bestGutter = 0;
    const stepX = Math.max(8, Math.round(pageWidth / 60));
    for (let sx = Math.round(pageWidth * 0.35); sx <= Math.round(pageWidth * 0.65); sx += stepX) {
      let crossed = 0;
      let leftMaxX = 0;
      let rightMinX = pageWidth;
      const leftWidths: number[] = [];
      const rightWidths: number[] = [];
      for (const m of metrics) {
        if (m.x0 < sx - 4 && m.x1 > sx + 4) {
          crossed++;
        } else if (m.x1 <= sx + 4) {
          leftWidths.push(m.w);
          if (m.x1 > leftMaxX) leftMaxX = m.x1;
        } else {
          rightWidths.push(m.w);
          if (m.x0 < rightMinX) rightMinX = m.x0;
        }
      }
      if (crossed > Math.floor(metrics.length * 0.05)) continue;
      if (leftWidths.length < 4 || rightWidths.length < 4) continue;
      const gutter = rightMinX - leftMaxX;
      if (gutter < Math.max(24, medH * 2.2)) continue;

      leftWidths.sort((a, b) => a - b);
      rightWidths.sort((a, b) => a - b);
      const p75L = leftWidths[Math.floor(leftWidths.length * 0.75)];
      const p75R = rightWidths[Math.floor(rightWidths.length * 0.75)];
      // Both sides must hold wide multi-word prose lines (> 24% page width), excluding item-price receipts
      if (p75L >= pageWidth * 0.24 && p75R >= pageWidth * 0.24 && gutter > bestGutter) {
        bestGutter = gutter;
        bestSplitX = (leftMaxX + rightMinX) / 2;
      }
    }

    if (bestSplitX > 0) {
      const leftCol: OcrBoxLine[] = [];
      const rightCol: OcrBoxLine[] = [];
      const spanning: OcrBoxLine[] = [];
      for (const m of metrics) {
        if (m.x0 < bestSplitX - 4 && m.x1 > bestSplitX + 4) spanning.push(m.line);
        else if (m.x1 <= bestSplitX + 4) leftCol.push(m.line);
        else rightCol.push(m.line);
      }
      const ordered = [
        ...sortColumnReadingOrder(spanning),
        ...sortColumnReadingOrder(leftCol),
        ...sortColumnReadingOrder(rightCol),
      ];
      for (let i = 0; i < ordered.length; i++) lines[i] = ordered[i];
      return;
    }
  }

  const ordered = sortColumnReadingOrder(lines);
  for (let i = 0; i < ordered.length; i++) {
    lines[i] = ordered[i];
  }
}

/**
 * Runs Turbo Batched PaddleOCR PP-OCRv4 neural text detection + recognition on an HTMLCanvasElement.
 * Includes automatic sliding-window tiling for tall/stitched images, affine deskew for tilted receipts,
 * optional blurry-receipt pre-enhancement, and automatic non-SIMD Tesseract fallback on Android 7-9.
 */
export async function runPaddleOcrOnCanvas(
  sourceCanvas: HTMLCanvasElement,
  minConfidence = 0.45,
  onProgress?: (percent: number, stage: string, detail?: string) => void,
  options?: {
    tesseractPsm?: string;
    maxDetSide?: number;
    targetMinDetSide?: number;
    splitGridLines?: { horizontal: number[]; vertical: number[] };
    preprocessMode?: OcrPreprocessMode;
    disableTiling?: boolean;
    signal?: AbortSignal;
  }
): Promise<OcrRunResult> {
  const runTask = async (): Promise<OcrRunResult> => {
    if (options?.signal?.aborted) {
      throw new DOMException('OCR aborted', 'AbortError');
    }
    if (!supportsWasmSimd()) {
      return runTesseractOcrInternal(
        sourceCanvas,
        'chi_sim+eng',
        Math.min(minConfidence, 0.2),
        onProgress,
        {
          psm: options?.tesseractPsm,
          preprocessMode: options?.preprocessMode,
          signal: options?.signal,
        }
      );
    }

    let engine: TurboPaddleOcrEngine;
    try {
      const alreadyLoaded = Boolean(cachedOcrEngine);
      engine = await loadPaddleOcr((pct, stage) => {
        if (!alreadyLoaded && !options?.signal?.aborted) {
          onProgress?.(Math.round(pct * 0.55), stage);
        }
      });
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (/WebAssembly SIMD|no available backend found|wasm.*simd/i.test(msg)) {
        cachedWasmSimdSupport = false;
        return runTesseractOcrInternal(
          sourceCanvas,
          'chi_sim+eng',
          Math.min(minConfidence, 0.2),
          onProgress,
          {
            psm: options?.tesseractPsm,
            preprocessMode: options?.preprocessMode,
            signal: options?.signal,
          }
        );
      }
      throw err;
    }

    if (options?.signal?.aborted) {
      throw new DOMException('OCR aborted', 'AbortError');
    }

    let workCanvas = sourceCanvas;
    let preprocessed = false;
    let sharpness: number | undefined;
    if (options?.preprocessMode && options.preprocessMode !== 'none') {
      const enh = createEnhancedOcrCanvas(sourceCanvas, options.preprocessMode);
      workCanvas = enh.canvas;
      preprocessed = enh.applied;
      sharpness = enh.sharpness;
    }

    onProgress?.(58, 'detecting');
    await yieldToUi(24);
    if (options?.signal?.aborted) {
      if (workCanvas !== sourceCanvas) {
        workCanvas.width = 0;
        workCanvas.height = 0;
      }
      throw new DOMException('OCR aborted', 'AbortError');
    }

    try {
      let rawRects: DetectedRect[];
      let tiled = false;
      let tileCount = 1;

      if (options?.splitGridLines || options?.disableTiling) {
        rawRects = await runTurboDet(
          engine,
          workCanvas,
          options?.maxDetSide,
          options?.targetMinDetSide
        );
      } else {
        const detRes = await runTurboDetTiled(
          engine,
          workCanvas,
          options?.maxDetSide,
          options?.targetMinDetSide,
          options?.signal
        );
        rawRects = detRes.rects;
        tiled = detRes.tiled;
        tileCount = detRes.tileCount;
      }
      if (options?.signal?.aborted) {
        throw new DOMException('OCR aborted', 'AbortError');
      }
      const rects = splitRectsByGridLines(rawRects, options?.splitGridLines);
      onProgress?.(68, 'recognizing', `0/${rects.length}`);
      await yieldToUi(0);

      const lines = await runTurboRecBatched(
        engine,
        workCanvas,
        rects,
        minConfidence,
        (done, total) => {
          const safeTotal = Math.max(1, total);
          const pct = Math.min(98, 68 + Math.round((done / safeTotal) * 30));
          onProgress?.(pct, 'recognizing', `${done}/${safeTotal}`);
        },
        options?.signal
      );

      // Sort cleanly in natural reading order (strictly transitive 2-pass row clustering + 2-up column guard)
      sortOcrLinesReadingOrder(lines, workCanvas.width);

      const text = lines.map((l) => l.text).join('\n');
      onProgress?.(100, 'done');
      return {
        lines,
        text,
        engine: 'pp-ocrv4',
        tiled,
        tileCount,
        preprocessed,
        sharpness,
      };
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (/WebAssembly SIMD|no available backend found|wasm.*simd/i.test(msg)) {
        cachedWasmSimdSupport = false;
        return runTesseractOcrInternal(
          sourceCanvas,
          'chi_sim+eng',
          Math.min(minConfidence, 0.2),
          onProgress,
          {
            psm: options?.tesseractPsm,
            preprocessMode: options?.preprocessMode,
            signal: options?.signal,
          }
        );
      }
      throw err;
    } finally {
      if (workCanvas !== sourceCanvas) {
        workCanvas.width = 0;
        workCanvas.height = 0;
      }
    }
  };

  // Serialize OCR runs so singleton ONNX sessions never contend on WASM memory
  const next = ocrQueue.then(runTask, runTask);
  ocrQueue = next.catch(() => undefined);
  return next;
}
