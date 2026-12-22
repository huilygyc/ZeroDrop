/**
 * Pure client-side multi-resolution App Icon & Windows .ico binary encoder.
 * Packs PNG-compressed frames (16, 32, 48, 64, 128, 256) into a valid ICO file.
 */

import { readBlobBytes } from './metadataScrubber';

export interface IconRenderOptions {
  /** Corner radius percentage 0..50 (0 = square, 22 = macOS squircle-like, 50 = circle) */
  radiusPercent: number;
  /** Padding percentage 0..25 */
  paddingPercent: number;
  /** Optional solid background color (null = keep transparent) */
  backgroundColor: string | null;
}

export async function renderIconPngBlob(
  bitmap: ImageBitmap | HTMLCanvasElement,
  size: number,
  options: IconRenderOptions
): Promise<Blob> {
  const canvas = document.createElement('canvas');
  canvas.width = size;
  canvas.height = size;
  try {
    const ctx = canvas.getContext('2d');
    if (!ctx) throw new Error('Canvas 2D context unavailable');

    const r = (size * Math.max(0, Math.min(50, options.radiusPercent))) / 100;
    if (r > 0) {
      ctx.beginPath();
      ctx.moveTo(r, 0);
      ctx.arcTo(size, 0, size, size, r);
      ctx.arcTo(size, size, 0, size, r);
      ctx.arcTo(0, size, 0, 0, r);
      ctx.arcTo(0, 0, size, 0, r);
      ctx.closePath();
      ctx.clip();
    }

    if (options.backgroundColor) {
      ctx.fillStyle = options.backgroundColor;
      ctx.fillRect(0, 0, size, size);
    }

    const pad = (size * Math.max(0, Math.min(30, options.paddingPercent))) / 100;
    const drawArea = size - pad * 2;
    const scale = Math.min(drawArea / bitmap.width, drawArea / bitmap.height);
    const w = bitmap.width * scale;
    const h = bitmap.height * scale;
    const x = (size - w) / 2;
    const y = (size - h) / 2;

    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(bitmap, x, y, w, h);

    return await new Promise<Blob>((resolve, reject) => {
      canvas.toBlob(
        (b) => (b ? resolve(b) : reject(new Error(`Failed to render ${size}x${size} PNG`))),
        'image/png'
      );
    });
  } finally {
    canvas.width = 0;
    canvas.height = 0;
  }
}

export async function buildMultiSizeIcoBlob(
  bitmap: ImageBitmap | HTMLCanvasElement,
  options: IconRenderOptions,
  sizes: number[] = [16, 32, 48, 64, 128, 256]
): Promise<Blob> {
  const pngFrames: Array<{ size: number; bytes: Uint8Array }> = [];

  for (const s of sizes) {
    const blob = await renderIconPngBlob(bitmap, s, options);
    pngFrames.push({
      size: s,
      bytes: await readBlobBytes(blob),
    });
  }

  const headerSize = 6;
  const dirEntrySize = 16;
  let dataOffset = headerSize + pngFrames.length * dirEntrySize;
  const totalBytes =
    dataOffset + pngFrames.reduce((sum, frame) => sum + frame.bytes.byteLength, 0);

  const out = new Uint8Array(totalBytes);
  const view = new DataView(out.buffer);

  // ICO Header
  view.setUint16(0, 0, true); // reserved
  view.setUint16(2, 1, true); // type = 1 (ICO)
  view.setUint16(4, pngFrames.length, true);

  let entryPos = headerSize;
  for (const frame of pngFrames) {
    out[entryPos] = frame.size >= 256 ? 0 : frame.size;
    out[entryPos + 1] = frame.size >= 256 ? 0 : frame.size;
    out[entryPos + 2] = 0; // color palette
    out[entryPos + 3] = 0; // reserved
    view.setUint16(entryPos + 4, 1, true); // planes
    view.setUint16(entryPos + 6, 32, true); // bpp
    view.setUint32(entryPos + 8, frame.bytes.byteLength, true);
    view.setUint32(entryPos + 12, dataOffset, true);

    out.set(frame.bytes, dataOffset);
    dataOffset += frame.bytes.byteLength;
    entryPos += dirEntrySize;
  }

  return new Blob([out], { type: 'image/x-icon' });
}
