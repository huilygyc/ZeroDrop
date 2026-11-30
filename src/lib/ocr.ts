import { Capacitor } from '@capacitor/core';

const OCR_MODEL_VERSION = '1.4.2';
const OCR_CDN_BASES = [
  `https://cdn.jsdelivr.net/npm/@gutenye/ocr-models@${OCR_MODEL_VERSION}/assets`,
  `https://unpkg.com/@gutenye/ocr-models@${OCR_MODEL_VERSION}/assets`,
];
const OCR_CACHE_NAME = `zerodrop-ppocr-v4-${OCR_MODEL_VERSION}`;

const DET_FILE = 'ch_PP-OCRv4_det_infer.onnx';
const REC_FILE = 'ch_PP-OCRv4_rec_infer.onnx';
const DIC_FILE = 'ppocr_keys_v1.txt';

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

type OcrInstance = Awaited<ReturnType<typeof import('esearch-ocr')['init']>>;
let cachedOcrInstance: OcrInstance | null = null;
let initPromise: Promise<OcrInstance> | null = null;

async function fetchModelAsset(
  filename: string,
  onFraction?: (fraction: number) => void
): Promise<Uint8Array> {
  const isLocalHost =
    typeof window !== 'undefined' &&
    (window.location.hostname === 'localhost' || window.location.hostname === '127.0.0.1');
  const hasLocalBundled =
    typeof window !== 'undefined' &&
    (Boolean(window.zeroDropDesktop?.hasBundledOcr) ||
      Capacitor.isNativePlatform() ||
      isLocalHost);
  const localBase = hasLocalBundled ? `${window.location.origin}/ocr` : null;

  // Also check dev-time /ocr path if local server serves it
  const bases = [...(localBase ? [localBase] : []), ...OCR_CDN_BASES];

  const cacheSupported = typeof caches !== 'undefined';
  const cacheKey = `https://zerodrop.local/ppocr-v4/${OCR_MODEL_VERSION}/${filename}`;
  if (cacheSupported) {
    try {
      const cache = await caches.open(OCR_CACHE_NAME);
      const cached = await cache.match(cacheKey);
      if (cached) {
        const buf = new Uint8Array(await cached.arrayBuffer());
        onFraction?.(1);
        return buf;
      }
    } catch {
      // Cache API unavailable
    }
  }

  let lastError: unknown = null;
  for (const base of bases) {
    const url = `${base}/${filename}`;
    try {
      const resp = await fetch(url, { mode: 'cors' });
      if (!resp.ok) throw new Error(`HTTP ${resp.status} for ${url}`);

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

      if (cacheSupported) {
        try {
          const cache = await caches.open(OCR_CACHE_NAME);
          await cache.put(cacheKey, new Response(bytes as BlobPart));
        } catch {
          // ignore cache write failure
        }
      }

      return bytes;
    } catch (err) {
      lastError = err;
    }
  }

  throw new Error(
    `Failed to load PaddleOCR model (${filename}). Details: ${
      lastError instanceof Error ? lastError.message : String(lastError)
    }`
  );
}

/**
 * Lazily initializes the singleton PaddleOCR PP-OCRv4 (DBNet detection + SVTR recognition)
 * running 100% locally in single-threaded ONNX Runtime Web (no SharedArrayBuffer required).
 */
export async function loadPaddleOcr(
  onProgress?: (percent: number, stage: string) => void
): Promise<OcrInstance> {
  if (cachedOcrInstance) {
    onProgress?.(100, 'ready');
    return cachedOcrInstance;
  }
  if (initPromise) return initPromise;

  initPromise = (async () => {
    onProgress?.(5, 'downloading');
    let detFrac = 0;
    let recFrac = 0;
    let dicFrac = 0;
    const emit = () => {
      // det is ~4.7MB (30%), rec is ~10.8MB (69%), dic is ~26KB (1%)
      const combined = detFrac * 0.3 + recFrac * 0.69 + dicFrac * 0.01;
      onProgress?.(Math.max(5, Math.min(85, Math.round(combined * 85))), 'downloading');
    };

    const [detBytes, recBytes, dicBytes, ortMod, esearchOcr] = await Promise.all([
      fetchModelAsset(DET_FILE, (f) => {
        detFrac = f;
        emit();
      }),
      fetchModelAsset(REC_FILE, (f) => {
        recFrac = f;
        emit();
      }),
      fetchModelAsset(DIC_FILE, (f) => {
        dicFrac = f;
        emit();
      }),
      import('onnxruntime-web'),
      import('esearch-ocr'),
    ]);

    onProgress?.(90, 'initializing');

    // Configure single-threaded WASM (no SharedArrayBuffer / COOP+COEP headers needed)
    ortMod.env.wasm.numThreads = 1;
    ortMod.env.wasm.proxy = false;

    const decodeDic = new TextDecoder('utf-8').decode(dicBytes);

    // Pass ArrayBuffer (not Uint8Array) so esearch-ocr's `n instanceof ArrayBuffer`
    // short-circuits before touching `SharedArrayBuffer` on non-COOP/COEP pages.
    const detArrayBuffer = detBytes.slice().buffer;
    const recArrayBuffer = recBytes.slice().buffer;

    const instance = await esearchOcr.init({
      ort: ortMod as unknown as Parameters<typeof esearchOcr.init>[0]['ort'],
      ortOption: {
        executionProviders: ['wasm'],
      },
      det: {
        input: detArrayBuffer,
        ratio: 1,
      },
      rec: {
        input: recArrayBuffer,
        decodeDic,
        imgh: 48,
        optimize: { space: true },
      },
    });

    cachedOcrInstance = instance;
    onProgress?.(100, 'ready');
    return instance;
  })().catch((err) => {
    initPromise = null;
    cachedOcrInstance = null;
    throw err;
  });

  return initPromise;
}

/**
 * Runs PaddleOCR PP-OCRv4 neural text detection + recognition on an HTMLCanvasElement.
 * Automatically upscales small screenshots so fine UI/game fonts remain crisp for DBNet & SVTR.
 */
export async function runPaddleOcrOnCanvas(
  sourceCanvas: HTMLCanvasElement,
  minConfidence = 0.45,
  onProgress?: (percent: number, stage: string) => void
): Promise<OcrRunResult> {
  const ocrEngine = await loadPaddleOcr((pct, stage) => {
    onProgress?.(Math.round(pct * 0.55), stage);
  });

  onProgress?.(60, 'detecting');

  // Normalize resolution: upscale tiny crops (height < 360) and gently cap giant 4K scans
  const maxDim = Math.max(sourceCanvas.width, sourceCanvas.height);
  const minDim = Math.min(sourceCanvas.width, sourceCanvas.height);
  let scale = 1;
  if (minDim < 320) {
    scale = Math.min(2.5, 480 / Math.max(1, minDim));
  } else if (maxDim > 2000) {
    scale = 2000 / maxDim;
  }

  const workCanvas = document.createElement('canvas');
  workCanvas.width = Math.max(1, Math.round(sourceCanvas.width * scale));
  workCanvas.height = Math.max(1, Math.round(sourceCanvas.height * scale));
  const wCtx = workCanvas.getContext('2d', { willReadFrequently: true });
  if (!wCtx) throw new Error('Canvas 2D context unavailable');
  wCtx.imageSmoothingEnabled = true;
  wCtx.imageSmoothingQuality = 'high';
  wCtx.drawImage(sourceCanvas, 0, 0, workCanvas.width, workCanvas.height);

  onProgress?.(75, 'recognizing');

  const rawResult = await ocrEngine.ocr(workCanvas);
  const srcItems = rawResult.src || [];

  // Map bounding boxes back to original sourceCanvas pixel coordinates & filter low-confidence noise
  const lines: OcrBoxLine[] = srcItems
    .filter((item) => item.text && item.text.trim().length > 0 && item.mean >= minConfidence)
    .map((item) => ({
      text: item.text.trim(),
      confidence: item.mean,
      box: item.box.map(([x, y]) => [x / scale, y / scale]) as OcrBoxLine['box'],
    }));

  // Sort cleanly in natural reading order (top-to-bottom rows, left-to-right within row)
  lines.sort((a, b) => {
    const ay = (a.box[0][1] + a.box[2][1]) / 2;
    const by = (b.box[0][1] + b.box[2][1]) / 2;
    const rowTol = Math.max(12, Math.abs(a.box[2][1] - a.box[0][1]) * 0.6);
    if (Math.abs(ay - by) > rowTol) return ay - by;
    return a.box[0][0] - b.box[0][0];
  });

  // Prefer smart paragraph layout if available, else join sorted lines cleanly
  const text = lines.map((l) => l.text).join('\n');

  onProgress?.(100, 'done');
  return {
    lines,
    text,
    engine: 'pp-ocrv4',
  };
}
