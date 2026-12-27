const EXT_MIME_MAP: Record<string, string> = {
  avif: 'image/avif',
  webp: 'image/webp',
  png: 'image/png',
  jpg: 'image/jpeg',
  jpeg: 'image/jpeg',
  bmp: 'image/bmp',
  gif: 'image/gif',
  svg: 'image/svg+xml',
  ico: 'image/x-icon',
};

const OPAQUE_MIMES = new Set(['image/jpeg', 'image/bmp']);

export interface ThumbnailResult {
  thumbUrl: string;
  width: number;
  height: number;
  isFallback: boolean;
}

export interface ThumbBatchInput {
  id: string;
  file: File | Blob;
}

export interface ThumbBatchResult extends ThumbnailResult {
  id: string;
}

export interface ThumbChunkOptions {
  maxSide?: number;
  chunkSize?: number;
  isCancelled?: () => boolean;
}

function inferImageMime(file: File | Blob): string {
  if (file.type && file.type !== 'application/octet-stream') {
    return file.type.toLowerCase();
  }
  if (typeof File !== 'undefined' && file instanceof File) {
    const ext = file.name.split('.').pop()?.toLowerCase() || '';
    if (EXT_MIME_MAP[ext]) return EXT_MIME_MAP[ext];
  }
  return '';
}

function normalizeDecodeBlob(file: File | Blob, mime: string): Blob {
  if (mime && (!file.type || file.type === 'application/octet-stream')) {
    return new Blob([file], { type: mime });
  }
  return file;
}

async function decodeViaHtmlImage(blob: Blob): Promise<HTMLImageElement> {
  const tempUrl = URL.createObjectURL(blob);
  try {
    return await new Promise<HTMLImageElement>((resolve, reject) => {
      const img = new Image();
      const timer = setTimeout(() => {
        img.onload = null;
        img.onerror = null;
        reject(new Error('Thumbnail image decode timeout'));
      }, 10_000);
      img.onload = () => {
        clearTimeout(timer);
        resolve(img);
      };
      img.onerror = () => {
        clearTimeout(timer);
        reject(new Error('Thumbnail image decode failed'));
      };
      img.src = tempUrl;
    });
  } finally {
    URL.revokeObjectURL(tempUrl);
  }
}

// Serialize scratch-canvas draw/encode so at most one tiny <=192px canvas is allocated at a time.
let scratchCanvas: HTMLCanvasElement | null = null;
let scratchLock: Promise<unknown> = Promise.resolve();

function withScratchCanvas<T>(fn: (canvas: HTMLCanvasElement) => Promise<T>): Promise<T> {
  const run = async (): Promise<T> => {
    if (!scratchCanvas) {
      scratchCanvas = document.createElement('canvas');
    }
    try {
      return await fn(scratchCanvas);
    } finally {
      scratchCanvas.width = 0;
      scratchCanvas.height = 0;
    }
  };
  const next = scratchLock.then(run, run);
  scratchLock = next.catch(() => undefined);
  return next;
}

function canvasToBlob(
  canvas: HTMLCanvasElement,
  mime: string,
  quality?: number
): Promise<Blob | null> {
  return new Promise<Blob | null>((resolve) => {
    try {
      canvas.toBlob((blob) => resolve(blob), mime, quality);
    } catch {
      resolve(null);
    }
  });
}

export function revokeThumbUrl(url: string | null | undefined): void {
  if (url && url.startsWith('blob:')) {
    try {
      URL.revokeObjectURL(url);
    } catch {
      // ignore
    }
  }
}

/**
 * Generates a compact downscaled (<= maxSide px) blob URL thumbnail for queue/list rendering
 * while returning the original full-resolution image dimensions.
 *
 * Uses `createImageBitmap` with an `<img>` fallback for older Chrome 66-79 / Android 7-9 WebViews
 * and SVG inputs. Always zeroes temporary canvas memory and closes `ImageBitmap` immediately.
 * Falls back to `URL.createObjectURL(file)` only if decoding/encoding fails.
 */
export async function createDownscaledThumb(
  file: File | Blob,
  maxSide = 192
): Promise<ThumbnailResult> {
  if (typeof document === 'undefined') {
    return {
      thumbUrl: URL.createObjectURL(file),
      width: 0,
      height: 0,
      isFallback: true,
    };
  }

  const mime = inferImageMime(file);
  const decodeBlob = normalizeDecodeBlob(file, mime);
  const isSvg = mime === 'image/svg+xml';

  let source: CanvasImageSource | null = null;
  let bitmap: ImageBitmap | null = null;
  let width = 0;
  let height = 0;

  try {
    if (!isSvg && typeof createImageBitmap === 'function') {
      try {
        bitmap = await createImageBitmap(decodeBlob);
        source = bitmap;
        width = bitmap.width;
        height = bitmap.height;
      } catch {
        bitmap = null;
        source = null;
      }
    }

    if (!source) {
      const img = await decodeViaHtmlImage(decodeBlob);
      source = img;
      width = img.naturalWidth || img.width;
      height = img.naturalHeight || img.height;
    }

    if (!width || !height) {
      return {
        thumbUrl: URL.createObjectURL(file),
        width: 0,
        height: 0,
        isFallback: true,
      };
    }

    const safeMax = Math.max(16, Math.round(maxSide));
    const scale = Math.min(1, safeMax / Math.max(width, height));
    const tw = Math.max(1, Math.round(width * scale));
    const th = Math.max(1, Math.round(height * scale));
    const drawSource = source;
    const isOpaque = OPAQUE_MIMES.has(mime);

    const thumbBlob = await withScratchCanvas(async (canvas) => {
      canvas.width = tw;
      canvas.height = th;
      const ctx = canvas.getContext('2d');
      if (!ctx) return null;
      if (isOpaque) {
        ctx.fillStyle = '#FFFFFF';
        ctx.fillRect(0, 0, tw, th);
      } else {
        ctx.clearRect(0, 0, tw, th);
      }
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'medium';
      ctx.drawImage(drawSource, 0, 0, tw, th);

      if (isOpaque) {
        return canvasToBlob(canvas, 'image/jpeg', 0.78);
      }
      const webp = await canvasToBlob(canvas, 'image/webp', 0.78);
      if (webp) return webp;
      return canvasToBlob(canvas, 'image/png');
    });

    if (thumbBlob) {
      return {
        thumbUrl: URL.createObjectURL(thumbBlob),
        width,
        height,
        isFallback: false,
      };
    }

    return {
      thumbUrl: URL.createObjectURL(file),
      width,
      height,
      isFallback: true,
    };
  } catch {
    return {
      thumbUrl: URL.createObjectURL(file),
      width,
      height,
      isFallback: true,
    };
  } finally {
    if (bitmap) {
      try {
        bitmap.close();
      } catch {
        // ignore
      }
    }
  }
}

/**
 * Generates thumbnails in small yielded chunks so dropping dozens of large photos
 * populates list thumbnails & dimensions smoothly without blocking UI or triggering
 * per-image cascading re-renders. Automatically revokes any generated URLs if cancelled.
 */
export async function createDownscaledThumbsChunked(
  items: readonly ThumbBatchInput[],
  onChunk: (results: ThumbBatchResult[]) => void,
  options: ThumbChunkOptions = {}
): Promise<void> {
  const maxSide = options.maxSide ?? 192;
  const chunkSize = Math.max(1, Math.floor(options.chunkSize ?? 4));
  const isCancelled = options.isCancelled;

  for (let start = 0; start < items.length; start += chunkSize) {
    if (isCancelled?.()) return;
    const slice = items.slice(start, start + chunkSize);
    const results: ThumbBatchResult[] = [];

    for (const entry of slice) {
      if (isCancelled?.()) {
        for (const r of results) revokeThumbUrl(r.thumbUrl);
        return;
      }
      const thumb = await createDownscaledThumb(entry.file, maxSide);
      if (isCancelled?.()) {
        revokeThumbUrl(thumb.thumbUrl);
        for (const r of results) revokeThumbUrl(r.thumbUrl);
        return;
      }
      results.push({ id: entry.id, ...thumb });
    }

    if (isCancelled?.()) {
      for (const r of results) revokeThumbUrl(r.thumbUrl);
      return;
    }

    if (results.length > 0) {
      onChunk(results);
    }

    if (start + chunkSize < items.length) {
      await new Promise<void>((resolve) => setTimeout(resolve, 0));
    }
  }
}
