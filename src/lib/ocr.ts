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
const REC_MAX_WIDTH = 1280;
const REC_BATCH_SIZE = 8;

export interface OcrBoxLine {
  text: string;
  confidence: number; // 0..1
  box: [[number, number], [number, number], [number, number], [number, number]];
}

export interface OcrRunResult {
  lines: OcrBoxLine[];
  text: string;
  engine: 'pp-ocrv4' | 'tesseract';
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

// ── Fast Pure-TS DBNet Detection + BFS Connected Components ────────────────

interface DetectedRect {
  x0: number;
  y0: number;
  x1: number;
  y1: number;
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

  // Ultra-fast 4-connected BFS connected-component extraction (runs in < 4ms even on 200-cell tables)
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

      while (qHead < qTail) {
        const cur = queue[qHead++];
        const cx = cur % outW;
        const cy = (cur - cx) / outW;
        count++;
        scoreSum += prob[cur];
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
      if (compW < 2 || compH < 2 || count < 5) continue;
      if (scoreSum / count < 0.42) continue;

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
): { text: string; confidence: number } {
  let prevTok = -1;
  let text = '';
  let confSum = 0;
  let charCount = 0;

  for (let t = 0; t < timesteps; t++) {
    const base = rowOffset + t * vocabSize;
    let bestIdx = 0;
    let bestVal = data[base];
    let secondIdx = -1;
    let secondVal = -1;

    for (let v = 1; v < vocabSize; v++) {
      const val = data[base + v];
      if (val > bestVal) {
        secondVal = bestVal;
        secondIdx = bestIdx;
        bestVal = val;
        bestIdx = v;
      } else if (val > secondVal) {
        secondVal = val;
        secondIdx = v;
      }
    }

    // Strict top-2 space-token rescue: keeps real English word spaces ("Hello World")
    // while preventing bogus spaces inside numbers ("11 000 00") or Chinese words!
    let tok = bestIdx;
    let prob = bestVal;
    if (
      tok === 0 &&
      spaceTokenIdx > 0 &&
      secondIdx === spaceTokenIdx &&
      secondVal > 0.04
    ) {
      tok = spaceTokenIdx;
      prob = secondVal;
    }

    if (tok !== 0 && tok !== prevTok) {
      const ch = dic[tok - 1];
      if (ch !== undefined) {
        text += ch;
        confSum += prob;
        charCount++;
      }
    }
    prevTok = tok;
  }

  // Collapse any accidental space between adjacent CJK characters while keeping English spaces
  const trimmed = text
    .trim()
    .replace(/([\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])/g, '$1');
  const confidence = charCount > 0 ? Math.max(0, Math.min(1, confSum / charCount)) : 0;
  return { text: trimmed, confidence };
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
    const bw = Math.max(1, rect.x1 - rect.x0);
    const bh = Math.max(1, rect.y1 - rect.y0);
    const rotate = bh > bw * 1.65;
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
    const { x0, y0, x1, y1 } = item.rect;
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

    if (item.rotate) {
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
      const { text, confidence } = decodeCtcRow(
        data,
        b * rowStride,
        timesteps,
        vocabSize,
        engine.dic,
        engine.spaceTokenIdx
      );
      if (text.length > 0 && confidence >= minConfidence) {
        const { x0, y0, x1, y1 } = batch[b].rect;
        lines.push({
          text,
          confidence,
          box: [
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

/**
 * Non-SIMD compatible OCR runner via Tesseract.js (classic non-module worker + pure WASM 1.0 LSTM core).
 * Used automatically on Android 7-9 WebViews (where onnxruntime-web WASM SIMD is unavailable)
 * and for dedicated Japanese OCR mode.
 */
export async function runTesseractOcrOnCanvas(
  sourceCanvas: HTMLCanvasElement,
  lang = 'chi_sim+eng',
  minConfidence = 0.25,
  onProgress?: (percent: number, stage: string, detail?: string) => void,
  options?: { psm?: string; signal?: AbortSignal }
): Promise<OcrRunResult> {
  if (options?.signal?.aborted) {
    throw new DOMException('OCR aborted', 'AbortError');
  }
  onProgress?.(6, 'compat-fallback');
  await yieldToUi(32);
  if (options?.signal?.aborted) {
    throw new DOMException('OCR aborted', 'AbortError');
  }

  const mobile = isMobileViewport();
  const maxCap = mobile ? 1400 : 1800;
  const maxDim = Math.max(sourceCanvas.width, sourceCanvas.height);
  const minDim = Math.min(sourceCanvas.width, sourceCanvas.height);
  let scale = 1;
  if (minDim < 320) {
    scale = Math.min(2.2, 480 / Math.max(1, minDim));
  } else if (maxDim > maxCap) {
    scale = maxCap / maxDim;
  }

  const workCanvas = document.createElement('canvas');
  workCanvas.width = Math.max(1, Math.round(sourceCanvas.width * scale));
  workCanvas.height = Math.max(1, Math.round(sourceCanvas.height * scale));

  let worker: { setParameters: Function; recognize: Function; terminate: () => Promise<unknown> } | null = null;

  try {
    const { createWorker } = await import('tesseract.js');
    if (options?.signal?.aborted) {
      throw new DOMException('OCR aborted', 'AbortError');
    }
    const baseOpts = getTesseractWorkerOptions(!supportsWasmSimd());

    const makeLogger = () => (m: { status?: string; progress?: number }) => {
      const p = typeof m.progress === 'number' ? m.progress : 0;
      if (m.status === 'loading tesseract core' || m.status === 'initializing tesseract') {
        onProgress?.(Math.max(8, Math.min(24, Math.round(8 + p * 16))), 'compat-fallback');
      } else if (m.status === 'loading language traineddata') {
        onProgress?.(Math.max(24, Math.min(55, Math.round(24 + p * 31))), 'downloading');
      } else if (m.status === 'initializing api') {
        onProgress?.(58, 'initializing');
      } else if (m.status === 'recognizing text') {
        onProgress?.(Math.max(60, Math.min(98, Math.round(60 + p * 38))), 'recognizing');
      }
    };

    const wCtx = workCanvas.getContext('2d', { willReadFrequently: true });
    if (!wCtx) throw new Error('Canvas 2D context unavailable');
    wCtx.fillStyle = '#FFFFFF';
    wCtx.fillRect(0, 0, workCanvas.width, workCanvas.height);
    wCtx.imageSmoothingEnabled = true;
    wCtx.imageSmoothingQuality = 'high';
    wCtx.drawImage(sourceCanvas, 0, 0, workCanvas.width, workCanvas.height);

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
        lastWorkerErr = null;
        break;
      } catch (err) {
        if (timeoutId !== undefined) window.clearTimeout(timeoutId);
        if (timedOut) {
          // Ensure late-resolving worker terminates if timeout won the race
          lastWorkerErr = err;
        } else {
          lastWorkerErr = err;
        }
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

    if (options?.psm) {
      await worker.setParameters({
        tessedit_pageseg_mode: options.psm,
      });
    }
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

    sortOcrLinesReadingOrder(lines);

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
    };
  } finally {
    if (worker) {
      try {
        await worker.terminate();
      } catch {
        // ignore termination error
      }
    }
    workCanvas.width = 0;
    workCanvas.height = 0;
  }
}

/**
 * Strictly transitive reading-order sort (2-pass row clustering top-to-bottom, then left-to-right).
 * Avoids non-antisymmetric comparator instability when font heights vary within a page.
 */
function sortOcrLinesReadingOrder(lines: OcrBoxLine[]): void {
  if (lines.length <= 1) return;
  const annotated = lines.map((line) => {
    const cy = (line.box[0][1] + line.box[2][1]) / 2;
    const h = Math.max(8, Math.abs(line.box[2][1] - line.box[0][1]));
    const x0 = line.box[0][0];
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

  let idx = 0;
  for (const row of rows) {
    row.items.sort((a, b) => a.x0 - b.x0);
    for (const it of row.items) {
      lines[idx++] = it.line;
    }
  }
}

/**
 * Runs Turbo Batched PaddleOCR PP-OCRv4 neural text detection + recognition on an HTMLCanvasElement.
 * On older Android 7-9 WebViews without WebAssembly SIMD support, automatically falls back to non-SIMD Tesseract LSTM.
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
    signal?: AbortSignal;
  }
): Promise<OcrRunResult> {
  const runTask = async (): Promise<OcrRunResult> => {
    if (options?.signal?.aborted) {
      throw new DOMException('OCR aborted', 'AbortError');
    }
    if (!supportsWasmSimd()) {
      return runTesseractOcrOnCanvas(
        sourceCanvas,
        'chi_sim+eng',
        Math.min(minConfidence, 0.2),
        onProgress,
        { psm: options?.tesseractPsm, signal: options?.signal }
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
        return runTesseractOcrOnCanvas(
          sourceCanvas,
          'chi_sim+eng',
          Math.min(minConfidence, 0.2),
          onProgress,
          { psm: options?.tesseractPsm, signal: options?.signal }
        );
      }
      throw err;
    }

    if (options?.signal?.aborted) {
      throw new DOMException('OCR aborted', 'AbortError');
    }

    onProgress?.(58, 'detecting');
    await yieldToUi(24);
    if (options?.signal?.aborted) {
      throw new DOMException('OCR aborted', 'AbortError');
    }

    try {
      const rawRects = await runTurboDet(
        engine,
        sourceCanvas,
        options?.maxDetSide,
        options?.targetMinDetSide
      );
      if (options?.signal?.aborted) {
        throw new DOMException('OCR aborted', 'AbortError');
      }
      const rects = splitRectsByGridLines(rawRects, options?.splitGridLines);
      onProgress?.(68, 'recognizing', `0/${rects.length}`);
      await yieldToUi(0);

      const lines = await runTurboRecBatched(
        engine,
        sourceCanvas,
        rects,
        minConfidence,
        (done, total) => {
          const safeTotal = Math.max(1, total);
          const pct = Math.min(98, 68 + Math.round((done / safeTotal) * 30));
          onProgress?.(pct, 'recognizing', `${done}/${safeTotal}`);
        },
        options?.signal
      );

      // Sort cleanly in natural reading order (strictly transitive 2-pass row clustering)
      sortOcrLinesReadingOrder(lines);

      const text = lines.map((l) => l.text).join('\n');
      onProgress?.(100, 'done');
      return {
        lines,
        text,
        engine: 'pp-ocrv4',
      };
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        throw err;
      }
      const msg = err instanceof Error ? err.message : String(err);
      if (/WebAssembly SIMD|no available backend found|wasm.*simd/i.test(msg)) {
        cachedWasmSimdSupport = false;
        return runTesseractOcrOnCanvas(
          sourceCanvas,
          'chi_sim+eng',
          Math.min(minConfidence, 0.2),
          onProgress,
          { psm: options?.tesseractPsm, signal: options?.signal }
        );
      }
      throw err;
    }
  };

  // Serialize OCR runs so singleton ONNX sessions never contend on WASM memory
  const next = ocrQueue.then(runTask, runTask);
  ocrQueue = next.catch(() => undefined);
  return next;
}
