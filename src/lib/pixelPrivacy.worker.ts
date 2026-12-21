import UPNG from 'upng-js';
import { isCompletePng } from './pngIntegrity';
import type { PixelJob, PixelReport } from './pixelPrivacy';

// Stealth PNGInfo stores a 15-byte marker followed by a big-endian bit count.
// Read raw PNG channels: canvas premultiplication can round away low bits.
function processPixels(job: PixelJob) {
  let { width, height, buffer } = job;
  if (job.png) {
    const image = UPNG.decode(buffer);
    if (image.frames.length || image.width !== width || image.height !== height) throw new Error();
    buffer = UPNG.toRGBA8(image)[0];
  }
  const rgba = new Uint8Array(buffer);
  const count = width * height;
  if (rgba.length !== count * 4) throw new Error();
  const report: PixelReport = { signatures: [], transparent: false };
  for (let i = 3; i < rgba.length; i += 4) {
    if (rgba[i] !== 255) { report.transparent = true; break; }
  }

  for (const channels of [1, 3]) {
    for (const vertical of [true, false]) {
      const index = (bit: number) => {
        const n = Math.floor(bit / channels);
        const pixel = vertical ? (n % height) * width + Math.floor(n / height) : n;
        return pixel * 4 + (channels === 1 ? 3 : bit % 3);
      };
      const read = (offset: number, size: number) => {
        let n = 0;
        for (let i = 0; i < size; i++) n = n * 2 + (rgba[index(offset + i)] & 1);
        return n;
      };
      const capacity = count * channels;
      if (capacity < 120) continue;
      let tag = '';
      for (let i = 0; i < 120; i += 8) tag += String.fromCharCode(read(i, 8));
      if (!/^stealth_(png|rgb)(info|comp)$/.test(tag)) continue;
      report.signatures.push(tag + (channels === 1 ? ' · Alpha' : ' · RGB'));
      if (job.mode !== 'deep' && job.mode !== 'auto') continue;
      const bits = read(120, 32);
      const end = bits && bits <= capacity - 152 ? 152 + bits : capacity;
      for (let bit = 0; bit < end; bit++) {
        const i = index(bit);
        rgba[i] = channels === 1 && rgba[i] >= 254 ? 255 : rgba[i] & 254;
      }
    }
  }
  if (job.mode === 'inspect') return { report };
  // Batch mode preserves the original IDAT stream unless pixels need changing.
  if (job.mode === 'auto' && !report.signatures.length && job.orientation === 1) return { report };

  if (job.mode === 'strong') {
    for (let i = 0; i < rgba.length; i += 4) {
      const alpha = rgba[i + 3];
      for (let k = i; k < i + 3; k++) {
        const value = job.flatten ? Math.round(255 - (255 - rgba[k]) * alpha / 255) : rgba[k];
        rgba[k] = value & 254;
      }
      rgba[i + 3] = job.flatten || alpha >= 254 ? 255 : alpha & 254;
    }
  }

  // Apply EXIF orientation only after scanning the original channel order.
  const o = job.orientation;
  if (o > 1) {
    const dest = new Uint32Array(count);
    const src = new Uint32Array(buffer);
    for (let i = 0; i < count; i++) {
      const x = i % width, y = Math.floor(i / width);
      const u = [2, 3, 7, 8].includes(o) ? width - 1 - x : x;
      const v = [3, 4, 6, 7].includes(o) ? height - 1 - y : y;
      dest[o >= 5 ? u * height + v : v * width + u] = src[i];
    }
    buffer = dest.buffer;
    if (o >= 5) [width, height] = [height, width];
  }
  const encoded = UPNG.encode([buffer], width, height, 0, undefined, true);
  if (!isCompletePng(encoded, width, height)) {
    throw new Error();
  }
  return { report, blob: new Blob([encoded], { type: 'image/png' }) };
}

self.onmessage = (event: MessageEvent<PixelJob>) => {
  try {
    self.postMessage(processPixels(event.data));
  } catch {
    self.postMessage({ error: true });
  }
};
