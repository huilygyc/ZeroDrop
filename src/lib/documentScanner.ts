/**
 * Pure client-side Document Scanner computer vision engine:
 * 1. Automatic quadrilateral document edge detection (Sobel gradient + diagonal extrema)
 * 2. Exact 8-DOF 3x3 Projective Homography solver + bilinear perspective warp
 * 3. Morphological background-envelope shadow removal ("Magic Color", "Crisp B&W", "Grayscale", "Lighten")
 */

export interface Point2D {
  x: number;
  y: number;
}

/** Ordered clockwise: [TopLeft, TopRight, BottomRight, BottomLeft] in normalized 0..1 coords */
export type QuadCorners = [Point2D, Point2D, Point2D, Point2D];

export type ScanFilterId = 'magic' | 'bw' | 'gray' | 'lighten' | 'original';

export const DEFAULT_INSET_CORNERS: QuadCorners = [
  { x: 0.08, y: 0.08 },
  { x: 0.92, y: 0.08 },
  { x: 0.92, y: 0.92 },
  { x: 0.08, y: 0.92 },
];

export const FULL_FRAME_CORNERS: QuadCorners = [
  { x: 0, y: 0 },
  { x: 1, y: 0 },
  { x: 1, y: 1 },
  { x: 0, y: 1 },
];

function dist(a: Point2D, b: Point2D): number {
  return Math.hypot(a.x - b.x, a.y - b.y);
}

function quadArea(q: QuadCorners): number {
  let sum = 0;
  for (let i = 0; i < 4; i++) {
    const p1 = q[i];
    const p2 = q[(i + 1) % 4];
    sum += p1.x * p2.y - p2.x * p1.y;
  }
  return Math.abs(sum) / 2;
}

function isConvexQuad(q: QuadCorners): boolean {
  let sign = 0;
  for (let i = 0; i < 4; i++) {
    const a = q[i];
    const b = q[(i + 1) % 4];
    const c = q[(i + 2) % 4];
    const cross = (b.x - a.x) * (c.y - b.y) - (b.y - a.y) * (c.x - b.x);
    if (Math.abs(cross) < 1e-6) return false;
    const curSign = cross > 0 ? 1 : -1;
    if (sign === 0) sign = curSign;
    else if (sign !== curSign) return false;
  }
  return true;
}

/**
 * Automatically detects the primary paper/document quadrilateral in a photo.
 * Returns normalized 0..1 clockwise corners [TL, TR, BR, BL], falling back to clean inset.
 */
export function detectDocumentCorners(sourceCanvas: HTMLCanvasElement): QuadCorners {
  const maxSide = 360;
  const scale = Math.min(1, maxSide / Math.max(sourceCanvas.width, sourceCanvas.height));
  const w = Math.max(32, Math.round(sourceCanvas.width * scale));
  const h = Math.max(32, Math.round(sourceCanvas.height * scale));

  const small = document.createElement('canvas');
  small.width = w;
  small.height = h;
  const ctx = small.getContext('2d', { willReadFrequently: true });
  if (!ctx) return DEFAULT_INSET_CORNERS;

  ctx.drawImage(sourceCanvas, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);

  // 1. Grayscale + fast 3x3 blur
  const gray = new Float32Array(w * h);
  for (let i = 0, p = 0; i < data.length; i += 4, p++) {
    gray[p] = data[i] * 0.299 + data[i + 1] * 0.587 + data[i + 2] * 0.114;
  }

  const blurred = new Float32Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      blurred[row + x] =
        (gray[row - w + x - 1] +
          gray[row - w + x] +
          gray[row - w + x + 1] +
          gray[row + x - 1] +
          gray[row + x] +
          gray[row + x + 1] +
          gray[row + w + x - 1] +
          gray[row + w + x] +
          gray[row + w + x + 1]) /
        9;
    }
  }

  // 2. Sobel gradient magnitude
  const mag = new Float32Array(w * h);
  let maxMag = 1;
  const border = Math.max(3, Math.round(Math.min(w, h) * 0.02));
  for (let y = border; y < h - border; y++) {
    const row = y * w;
    for (let x = border; x < w - border; x++) {
      const gx =
        -blurred[row - w + x - 1] +
        blurred[row - w + x + 1] -
        2 * blurred[row + x - 1] +
        2 * blurred[row + x + 1] -
        blurred[row + w + x - 1] +
        blurred[row + w + x + 1];
      const gy =
        -blurred[row - w + x - 1] -
        2 * blurred[row - w + x] -
        blurred[row - w + x + 1] +
        blurred[row + w + x - 1] +
        2 * blurred[row + w + x] +
        blurred[row + w + x + 1];
      const m = Math.hypot(gx, gy);
      mag[row + x] = m;
      if (m > maxMag) maxMag = m;
    }
  }

  // 3. Find bright-paper / strong-edge points using top ~12% gradient threshold
  const threshold = Math.max(38, maxMag * 0.24);
  let tlScore = Infinity;
  let trScore = -Infinity;
  let brScore = -Infinity;
  let blScore = Infinity;
  let tl: Point2D | null = null;
  let tr: Point2D | null = null;
  let br: Point2D | null = null;
  let bl: Point2D | null = null;

  for (let y = border; y < h - border; y++) {
    const row = y * w;
    for (let x = border; x < w - border; x++) {
      if (mag[row + x] < threshold) continue;
      // Score each corner projection:
      // TL minimizes x + y, BR maximizes x + y, TR maximizes x - y, BL minimizes x - y
      const sum = x + y;
      const diff = x - y;
      if (sum < tlScore) {
        tlScore = sum;
        tl = { x: x / w, y: y / h };
      }
      if (sum > brScore) {
        brScore = sum;
        br = { x: x / w, y: y / h };
      }
      if (diff > trScore) {
        trScore = diff;
        tr = { x: x / w, y: y / h };
      }
      if (diff < blScore) {
        blScore = diff;
        bl = { x: x / w, y: y / h };
      }
    }
  }

  if (!tl || !tr || !br || !bl) return DEFAULT_INSET_CORNERS;
  const candidate: QuadCorners = [tl, tr, br, bl];
  const area = quadArea(candidate);

  // Sanity guard: must be convex, cover 18%–95% of frame, and have non-tiny edges
  if (
    !isConvexQuad(candidate) ||
    area < 0.18 ||
    area > 0.95 ||
    dist(tl, tr) < 0.25 ||
    dist(bl, br) < 0.25 ||
    dist(tl, bl) < 0.25 ||
    dist(tr, br) < 0.25
  ) {
    return DEFAULT_INSET_CORNERS;
  }

  return candidate;
}

/**
 * Solves an 8x8 linear system A * x = b via Gaussian elimination with partial pivoting.
 */
function solveLinear8(A: number[][], b: number[]): number[] {
  const n = 8;
  const M = A.map((row, i) => [...row, b[i]]);

  for (let col = 0; col < n; col++) {
    let pivotRow = col;
    for (let r = col + 1; r < n; r++) {
      if (Math.abs(M[r][col]) > Math.abs(M[pivotRow][col])) {
        pivotRow = r;
      }
    }
    const tmp = M[col];
    M[col] = M[pivotRow];
    M[pivotRow] = tmp;

    const pivotVal = M[col][col];
    if (Math.abs(pivotVal) < 1e-12) {
      throw new Error('Degenerate perspective corners');
    }

    for (let c = col; c <= n; c++) M[col][c] /= pivotVal;
    for (let r = 0; r < n; r++) {
      if (r === col) continue;
      const factor = M[r][col];
      for (let c = col; c <= n; c++) {
        M[r][c] -= factor * M[col][c];
      }
    }
  }

  return M.map((row) => row[n]);
}

/**
 * Computes 3x3 Homography matrix mapping destination rectangle (0..dstW, 0..dstH)
 * to arbitrary source quadrilateral [TL, TR, BR, BL] in source pixel coordinates.
 */
function computeInverseHomography(
  dstW: number,
  dstH: number,
  srcPts: [Point2D, Point2D, Point2D, Point2D]
): number[] {
  const dstPts: [Point2D, Point2D, Point2D, Point2D] = [
    { x: 0, y: 0 },
    { x: dstW, y: 0 },
    { x: dstW, y: dstH },
    { x: 0, y: dstH },
  ];

  const A: number[][] = [];
  const b: number[] = [];

  for (let i = 0; i < 4; i++) {
    const dx = dstPts[i].x;
    const dy = dstPts[i].y;
    const sx = srcPts[i].x;
    const sy = srcPts[i].y;

    A.push([dx, dy, 1, 0, 0, 0, -dx * sx, -dy * sx]);
    b.push(sx);

    A.push([0, 0, 0, dx, dy, 1, -dx * sy, -dy * sy]);
    b.push(sy);
  }

  const h = solveLinear8(A, b);
  return [h[0], h[1], h[2], h[3], h[4], h[5], h[6], h[7], 1];
}

/**
 * Perspective-flattens the quadrilateral region into a crisp rectangular scan canvas
 * using exact projective homography + bilinear interpolation.
 */
export function warpPerspectiveDocument(
  sourceCanvas: HTMLCanvasElement,
  normCorners: QuadCorners,
  maxOutputSide = 2200
): HTMLCanvasElement {
  const sw = sourceCanvas.width;
  const sh = sourceCanvas.height;

  const srcPts: [Point2D, Point2D, Point2D, Point2D] = [
    { x: normCorners[0].x * sw, y: normCorners[0].y * sh },
    { x: normCorners[1].x * sw, y: normCorners[1].y * sh },
    { x: normCorners[2].x * sw, y: normCorners[2].y * sh },
    { x: normCorners[3].x * sw, y: normCorners[3].y * sh },
  ];

  let dstW = Math.round(Math.max(dist(srcPts[0], srcPts[1]), dist(srcPts[3], srcPts[2])));
  let dstH = Math.round(Math.max(dist(srcPts[0], srcPts[3]), dist(srcPts[1], srcPts[2])));

  const scale = Math.min(1, maxOutputSide / Math.max(1, dstW, dstH));
  dstW = Math.max(32, Math.round(dstW * scale));
  dstH = Math.max(32, Math.round(dstH * scale));

  const outCanvas = document.createElement('canvas');
  outCanvas.width = dstW;
  outCanvas.height = dstH;

  const srcCtx = sourceCanvas.getContext('2d', { willReadFrequently: true });
  const dstCtx = outCanvas.getContext('2d');
  if (!srcCtx || !dstCtx) return outCanvas;

  const srcData = srcCtx.getImageData(0, 0, sw, sh).data;
  const dstImageData = dstCtx.createImageData(dstW, dstH);
  const dstData = dstImageData.data;

  let H: number[];
  try {
    H = computeInverseHomography(dstW, dstH, srcPts);
  } catch {
    dstCtx.drawImage(sourceCanvas, 0, 0, dstW, dstH);
    return outCanvas;
  }
  const h0 = H[0],
    h1 = H[1],
    h2 = H[2];
  const h3 = H[3],
    h4 = H[4],
    h5 = H[5];
  const h6 = H[6],
    h7 = H[7],
    h8 = H[8];

  const swMax = sw - 1;
  const shMax = sh - 1;

  for (let y = 0; y < dstH; y++) {
    const rowBase = y * dstW * 4;
    const uyBase = h1 * y + h2;
    const vyBase = h4 * y + h5;
    const wyBase = h7 * y + h8;

    for (let x = 0; x < dstW; x++) {
      const denom = h6 * x + wyBase;
      const sx = (h0 * x + uyBase) / denom;
      const sy = (h3 * x + vyBase) / denom;
      const idx = rowBase + x * 4;

      if (sx < 0 || sy < 0 || sx >= swMax || sy >= shMax) {
        const cx = Math.max(0, Math.min(swMax, Math.round(sx)));
        const cy = Math.max(0, Math.min(shMax, Math.round(sy)));
        const sIdx = (cy * sw + cx) * 4;
        dstData[idx] = srcData[sIdx];
        dstData[idx + 1] = srcData[sIdx + 1];
        dstData[idx + 2] = srcData[sIdx + 2];
        dstData[idx + 3] = 255;
        continue;
      }

      // Bilinear interpolation for crisp anti-aliased text
      const x0 = sx | 0;
      const y0 = sy | 0;
      const fx = sx - x0;
      const fy = sy - y0;
      const fx1 = 1 - fx;
      const fy1 = 1 - fy;

      const w00 = fx1 * fy1;
      const w10 = fx * fy1;
      const w01 = fx1 * fy;
      const w11 = fx * fy;

      const i00 = (y0 * sw + x0) * 4;
      const i10 = i00 + 4;
      const i01 = i00 + sw * 4;
      const i11 = i01 + 4;

      dstData[idx] =
        srcData[i00] * w00 + srcData[i10] * w10 + srcData[i01] * w01 + srcData[i11] * w11;
      dstData[idx + 1] =
        srcData[i00 + 1] * w00 +
        srcData[i10 + 1] * w10 +
        srcData[i01 + 1] * w01 +
        srcData[i11 + 1] * w11;
      dstData[idx + 2] =
        srcData[i00 + 2] * w00 +
        srcData[i10 + 2] * w10 +
        srcData[i01 + 2] * w01 +
        srcData[i11 + 2] * w11;
      dstData[idx + 3] = 255;
    }
  }

  dstCtx.putImageData(dstImageData, 0, 0);
  return outCanvas;
}

/**
 * Estimates smooth local paper illumination envelope using downsampled morphological dilation
 * + separable smoothing. Unlike naive small-window local mean, this NEVER hollows out solid
 * dark headers, logos, QR codes, stamps, or ID photos while still erasing uneven cast shadows.
 */
function estimatePaperBackground(
  lum: Float32Array,
  w: number,
  h: number
): { grid: Float32Array; gw: number; gh: number } {
  const targetMax = 180;
  const ds = Math.max(2, Math.round(Math.max(w, h) / targetMax));
  const gw = Math.max(8, Math.ceil(w / ds));
  const gh = Math.max(8, Math.ceil(h / ds));

  // 1. Downsample by picking upper-quartile-like brightness per cell (2x2 averaged to ignore single-pixel noise)
  const grid = new Float32Array(gw * gh);
  for (let gy = 0; gy < gh; gy++) {
    const y0 = gy * ds;
    const y1 = Math.min(h, y0 + ds);
    for (let gx = 0; gx < gw; gx++) {
      const x0 = gx * ds;
      const x1 = Math.min(w, x0 + ds);
      let maxSub = 0;
      for (let y = y0; y < y1; y += 2) {
        const yNext = Math.min(h - 1, y + 1);
        for (let x = x0; x < x1; x += 2) {
          const xNext = Math.min(w - 1, x + 1);
          const avg2x2 =
            (lum[y * w + x] +
              lum[y * w + xNext] +
              lum[yNext * w + x] +
              lum[yNext * w + xNext]) *
            0.25;
          if (avg2x2 > maxSub) maxSub = avg2x2;
        }
      }
      grid[gy * gw + gx] = maxSub;
    }
  }

  // 2. Separable 1D morphological max filter (dilation) to bridge solid headers, logos, QR codes & photos
  const dilateR = Math.max(4, Math.min(18, Math.round(Math.min(gw, gh) * 0.095)));
  const temp = new Float32Array(gw * gh);
  for (let y = 0; y < gh; y++) {
    const row = y * gw;
    for (let x = 0; x < gw; x++) {
      let m = 0;
      const xa = Math.max(0, x - dilateR);
      const xb = Math.min(gw - 1, x + dilateR);
      for (let k = xa; k <= xb; k++) {
        if (grid[row + k] > m) m = grid[row + k];
      }
      temp[row + x] = m;
    }
  }
  for (let y = 0; y < gh; y++) {
    const ya = Math.max(0, y - dilateR);
    const yb = Math.min(gh - 1, y + dilateR);
    for (let x = 0; x < gw; x++) {
      let m = 0;
      for (let k = ya; k <= yb; k++) {
        const v = temp[k * gw + x];
        if (v > m) m = v;
      }
      grid[y * gw + x] = m;
    }
  }

  // 3. Two passes of separable box blur for a silky-smooth illumination field
  const blurR = Math.max(2, Math.round(dilateR * 0.55));
  for (let pass = 0; pass < 2; pass++) {
    for (let y = 0; y < gh; y++) {
      const row = y * gw;
      for (let x = 0; x < gw; x++) {
        const xa = Math.max(0, x - blurR);
        const xb = Math.min(gw - 1, x + blurR);
        let sum = 0;
        for (let k = xa; k <= xb; k++) sum += grid[row + k];
        temp[row + x] = sum / (xb - xa + 1);
      }
    }
    for (let y = 0; y < gh; y++) {
      const ya = Math.max(0, y - blurR);
      const yb = Math.min(gh - 1, y + blurR);
      for (let x = 0; x < gw; x++) {
        let sum = 0;
        for (let k = ya; k <= yb; k++) sum += temp[k * gw + x];
        grid[y * gw + x] = Math.max(45, sum / (yb - ya + 1));
      }
    }
  }

  return { grid, gw, gh };
}

function sampleBilinearGrid(
  grid: Float32Array,
  gw: number,
  gh: number,
  u: number,
  v: number
): number {
  const fx = Math.max(0, Math.min(gw - 1.0001, u * (gw - 1)));
  const fy = Math.max(0, Math.min(gh - 1.0001, v * (gh - 1)));
  const x0 = fx | 0;
  const y0 = fy | 0;
  const dx = fx - x0;
  const dy = fy - y0;
  const i00 = y0 * gw + x0;
  const top = grid[i00] * (1 - dx) + grid[i00 + 1] * dx;
  const bot = grid[i00 + gw] * (1 - dx) + grid[i00 + gw + 1] * dx;
  return top * (1 - dy) + bot * dy;
}

function clamp255(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

/**
 * Applies CamScanner-style document enhancement filters to a flattened scan canvas.
 * @param strength 0..100 (default 55) controls whitening/contrast aggressiveness
 */
export function applyScanFilter(
  flatCanvas: HTMLCanvasElement,
  filter: ScanFilterId,
  strength = 55
): HTMLCanvasElement {
  const w = flatCanvas.width;
  const h = flatCanvas.height;
  const out = document.createElement('canvas');
  out.width = w;
  out.height = h;
  const outCtx = out.getContext('2d');
  if (!outCtx) return out;

  if (filter === 'original') {
    outCtx.drawImage(flatCanvas, 0, 0);
    return out;
  }

  const srcCtx = flatCanvas.getContext('2d', { willReadFrequently: true });
  if (!srcCtx) return out;

  const imgData = srcCtx.getImageData(0, 0, w, h);
  const d = imgData.data;
  const count = w * h;
  const s = Math.max(0.1, Math.min(1, strength / 100));

  // Build luminance channel + smooth morphological paper-background illumination field
  const lum = new Float32Array(count);
  for (let i = 0, p = 0; i < d.length; i += 4, p++) {
    lum[p] = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
  }

  const { grid: bgGrid, gw, gh } = estimatePaperBackground(lum, w, h);
  const invW = 1 / Math.max(1, w - 1);
  const invH = 1 / Math.max(1, h - 1);

  if (filter === 'magic') {
    // CamScanner "Magic Color": divide by smooth paper envelope to erase shadows while keeping solid dark ink & red seals rich
    const gainBoost = 1.03 + s * 0.1;
    const contrast = 1.12 + s * 0.42;
    const whiteClip = 236 - s * 22;

    for (let y = 0; y < h; y++) {
      const row = y * w;
      const vNorm = y * invH;
      for (let x = 0; x < w; x++) {
        const p = row + x;
        const idx = p * 4;
        const localBg = sampleBilinearGrid(bgGrid, gw, gh, x * invW, vNorm);
        const ratio = (255 / localBg) * gainBoost;

        let r = d[idx] * ratio;
        let g = d[idx + 1] * ratio;
        let b = d[idx + 2] * ratio;

        // Soft paper whitening if pixel is near-neutral bright paper
        const maxC = Math.max(r, g, b);
        const minC = Math.min(r, g, b);
        const sat = maxC > 1 ? (maxC - minC) / maxC : 0;

        if (minC > whiteClip && sat < 0.22) {
          r = 255;
          g = 255;
          b = 255;
        } else {
          // Crisp text contrast curve around midpoint
          r = (r - 128) * contrast + 128;
          g = (g - 128) * contrast + 128;
          b = (b - 128) * contrast + 128;
        }

        d[idx] = clamp255(r);
        d[idx + 1] = clamp255(g);
        d[idx + 2] = clamp255(b);
      }
    }
  } else if (filter === 'bw') {
    // Adaptive thresholding against smooth paper illumination envelope (preserves solid blocks & crisp thin text!)
    const tFactor = 0.8 - (s - 0.5) * 0.22;
    for (let y = 0; y < h; y++) {
      const row = y * w;
      const vNorm = y * invH;
      for (let x = 0; x < w; x++) {
        const p = row + x;
        const idx = p * 4;
        const localBg = sampleBilinearGrid(bgGrid, gw, gh, x * invW, vNorm);
        const thresh = localBg * tFactor;
        const v = lum[p];

        let outVal: number;
        if (v < thresh - 12) {
          outVal = 14;
        } else if (v > thresh + 8) {
          outVal = 255;
        } else {
          // Smooth anti-aliased ramp keeps text strokes super crisp
          const t = (v - (thresh - 12)) / 20;
          outVal = Math.round(14 + t * 241);
        }

        d[idx] = outVal;
        d[idx + 1] = outVal;
        d[idx + 2] = outVal;
      }
    }
  } else if (filter === 'gray') {
    // Clean shadow-removed grayscale
    const contrast = 1.15 + s * 0.38;
    for (let y = 0; y < h; y++) {
      const row = y * w;
      const vNorm = y * invH;
      for (let x = 0; x < w; x++) {
        const p = row + x;
        const idx = p * 4;
        const localBg = sampleBilinearGrid(bgGrid, gw, gh, x * invW, vNorm);
        let v = (lum[p] / localBg) * 252;
        v = (v - 128) * contrast + 128;
        if (v > 236) v = 255;
        const clamped = clamp255(v);
        d[idx] = clamped;
        d[idx + 1] = clamped;
        d[idx + 2] = clamped;
      }
    }
  } else if (filter === 'lighten') {
    // Soft lift & contrast enhancement preserving natural paper tones
    const lift = 12 + s * 22;
    const contrast = 1.05 + s * 0.2;
    for (let i = 0; i < d.length; i += 4) {
      d[i] = clamp255((d[i] - 128) * contrast + 128 + lift);
      d[i + 1] = clamp255((d[i + 1] - 128) * contrast + 128 + lift);
      d[i + 2] = clamp255((d[i + 2] - 128) * contrast + 128 + lift);
    }
  }

  outCtx.putImageData(imgData, 0, 0);
  return out;
}

export function rotateCanvas90(source: HTMLCanvasElement, clockwise = true): HTMLCanvasElement {
  const out = document.createElement('canvas');
  out.width = source.height;
  out.height = source.width;
  const ctx = out.getContext('2d');
  if (!ctx) return out;
  ctx.translate(out.width / 2, out.height / 2);
  ctx.rotate(clockwise ? Math.PI / 2 : -Math.PI / 2);
  ctx.drawImage(source, -source.width / 2, -source.height / 2);
  return out;
}

/** Rotates normalized [TL, TR, BR, BL] corners 90° clockwise to stay locked to rotatedCanvas90 */
export function rotateCorners90CW(corners: QuadCorners): QuadCorners {
  const rot = (p: Point2D): Point2D => ({
    x: Math.max(0, Math.min(1, 1 - p.y)),
    y: Math.max(0, Math.min(1, p.x)),
  });
  return [rot(corners[3]), rot(corners[0]), rot(corners[1]), rot(corners[2])];
}
