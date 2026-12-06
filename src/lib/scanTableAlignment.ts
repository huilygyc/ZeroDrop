/** Slopes of printed horizontal and vertical rules in the source image. */
export interface TableAxes {
  horizontal: number; // dy / dx
  vertical: number;   // dx / dy
}

/** Columns are sampled at regular intervals along each rule. In the vertical
 * pass the caller transposes the image, so both axes use exactly the same fit. */
function ruleSlope(gray: Uint8Array, along: number, across: number): number | undefined {
  const samples = 80;
  const positions = Array.from({ length: samples }, (_, i) => Math.round(3 + (along - 7) * i / (samples - 1)));
  // Record the centre of a dark ridge, with a one-pixel tolerance on either side.
  // A broad change of illumination has little contrast on at least one side.
  const centres = new Int16Array(samples * across).fill(-1);
  for (let k = 0; k < samples; k++) {
    const x = positions[k], offset = k * across;
    for (let y = 3; y < across - 3; y++) {
      const i = y * along + x, v = gray[i];
      if (Math.min(gray[i - 3 * along], gray[i + 3 * along]) - v < 16 ||
          v > gray[i - along] || v >= gray[i + along]) continue;
      centres[offset + y - 1] = centres[offset + y] = centres[offset + y + 1] = y;
    }
  }

  // A long, uninterrupted run is much better evidence than the equally dark
  // but intermittent strokes in a line of text. Require two well-separated rules.
  let bestScore = 0;
  let bestFits: { count: number; slope: number }[] = [];
  const offsets = new Int16Array(samples);
  for (let halfDegrees = -16; halfDegrees <= 16; halfDegrees++) {
    const slope = Math.tan(halfDegrees * Math.PI / 360);
    for (let k = 0; k < samples; k++) offsets[k] = Math.round((positions[k] - along / 2) * slope);
    const candidates: { count: number; start: number; end: number; intercept: number }[] = [];
    for (let intercept = 1; intercept < across - 1; intercept++) {
      let start = 0, best = 0, bestStart = 0, bestEnd = 0;
      for (let k = 0; k < samples; k++) {
        const y = intercept + offsets[k];
        if (y < 0 || y >= across || centres[k * across + y] < 0) { start = k + 1; continue; }
        const count = k - start + 1;
        if (count > best) { best = count; bestStart = start; bestEnd = k; }
      }
      if (best >= 16) candidates.push({ count: best, start: bestStart, end: bestEnd, intercept });
    }
    candidates.sort((a, b) => b.count - a.count);
    const intercepts: number[] = [];
    const fits: { count: number; slope: number }[] = [];
    let score = 0;
    for (const c of candidates) {
      if (intercepts.some(v => Math.abs(v - c.intercept) < Math.max(6, across * 0.035))) continue;
      let sx = 0, sy = 0, xx = 0, xy = 0;
      for (let k = c.start; k <= c.end; k++) {
        const x = positions[k], y = centres[k * across + c.intercept + offsets[k]];
        sx += x; sy += y; xx += x * x; xy += x * y;
      }
      const fitted = (xy - sx * sy / c.count) / (xx - sx * sx / c.count);
      if (Math.abs(fitted - slope) > 0.014) continue;
      intercepts.push(c.intercept);
      fits.push({ count: c.count, slope: fitted });
      score += c.count * c.count;
      if (fits.length === 5) break;
    }
    if (fits.length >= 2 && score > bestScore) { bestScore = score; bestFits = fits; }
  }
  if (!bestFits.length) return undefined;
  const total = bestFits.reduce((n, f) => n + f.count, 0);
  return bestFits.reduce((v, f) => v + f.count * f.slope, 0) / total;
}

/** Used when the sheet extends beyond the frame. The table supplies direction
 * only. Its bounding box must never become the page crop. */
export function estimateTableAxes(source: HTMLCanvasElement): TableAxes | undefined {
  const scale = Math.min(1, 800 / Math.max(source.width, source.height));
  const probe = document.createElement('canvas');
  const w = probe.width = Math.max(1, Math.round(source.width * scale));
  const h = probe.height = Math.max(1, Math.round(source.height * scale));
  if (Math.min(w, h) < 100) return undefined;
  const ctx = probe.getContext('2d', { willReadFrequently: true });
  if (!ctx) return undefined;
  ctx.imageSmoothingQuality = 'high';
  ctx.drawImage(source, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);
  probe.width = probe.height = 0;
  const gray = new Uint8Array(w * h), transposed = new Uint8Array(w * h);
  for (let y = 0; y < h; y++) {
    for (let x = 0; x < w; x++) {
      const p = y * w + x, i = p * 4;
      transposed[x * h + y] = gray[p] = (77 * data[i] + 150 * data[i + 1] + 29 * data[i + 2]) >>> 8;
    }
  }
  const horizontal = ruleSlope(gray, w, h);
  if (horizontal === undefined) return undefined;
  const vertical = ruleSlope(transposed, h, w);
  if (vertical === undefined || Math.max(Math.abs(horizontal), Math.abs(vertical)) < 0.006) return undefined;
  return { horizontal, vertical };
}

/** Map the two line families to the output axes, translating all four image
 * corners into the canvas. Keep the original camera frame and fill new margins. */
export function straightenTable(source: HTMLCanvasElement, axes: TableAxes, maxSide: number, maxPixels: number) {
  const { horizontal: h, vertical: v } = axes;
  const a = 1 / Math.hypot(1, v), c = -v * a;
  const d = 1 / Math.hypot(1, h), b = -h * d;
  const tx = -Math.min(0, c * source.height), ty = -Math.min(0, b * source.width);
  const width = Math.ceil(a * source.width + Math.abs(c) * source.height);
  const height = Math.ceil(Math.abs(b) * source.width + d * source.height);
  const scale = Math.min(1, maxSide / Math.max(width, height), Math.sqrt(maxPixels / (width * height)));
  const out = document.createElement('canvas');
  out.width = Math.max(1, Math.ceil(width * scale));
  out.height = Math.max(1, Math.ceil(height * scale));
  const ctx = out.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Could not create scan canvas');
  ctx.fillStyle = '#fff';
  ctx.fillRect(0, 0, out.width, out.height);
  ctx.imageSmoothingQuality = 'high';
  ctx.setTransform(a * scale, b * scale, c * scale, d * scale, tx * scale, ty * scale);
  ctx.drawImage(source, 0, 0);
  return out;
}
