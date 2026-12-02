/** On-device paper detection, perspective rectification and document enhancement. */
export interface Point2D {
  x: number;
  y: number;
}

/** Ordered clockwise: [TopLeft, TopRight, BottomRight, BottomLeft] in normalized 0..1 coords */
export type QuadCorners = [Point2D, Point2D, Point2D, Point2D];

export type ScanFilterId = 'magic' | 'bw' | 'photocopy' | 'gray' | 'lighten' | 'original';

export interface DocumentDetectionResult {
  corners: QuadCorners;
  found: boolean;
  confidence: number; // 0..1
}

export const DEFAULT_INSET_CORNERS: QuadCorners = [
  { x: 0.06, y: 0.06 },
  { x: 0.94, y: 0.06 },
  { x: 0.94, y: 0.94 },
  { x: 0.06, y: 0.94 },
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

function hasReasonableAngles(q: QuadCorners): boolean {
  for (let i = 0; i < 4; i++) {
    const prev = q[(i + 3) % 4];
    const cur = q[i];
    const next = q[(i + 1) % 4];
    const v1x = prev.x - cur.x;
    const v1y = prev.y - cur.y;
    const v2x = next.x - cur.x;
    const v2y = next.y - cur.y;
    const l1 = Math.hypot(v1x, v1y);
    const l2 = Math.hypot(v2x, v2y);
    if (l1 < 1e-4 || l2 < 1e-4) return false;
    const cosAngle = (v1x * v2x + v1y * v2y) / (l1 * l2);
    // Corner angle roughly between 46° and 134°
    if (Math.abs(cosAngle) > 0.70) return false;
  }
  return true;
}

function orderCornersClockwise(pts: Point2D[]): QuadCorners {
  let cx = 0;
  let cy = 0;
  for (const p of pts) {
    cx += p.x;
    cy += p.y;
  }
  cx /= pts.length;
  cy /= pts.length;

  const sorted = [...pts].sort(
    (a, b) => Math.atan2(a.y - cy, a.x - cx) - Math.atan2(b.y - cy, b.x - cx)
  );

  let tlIdx = 0;
  let minSum = Infinity;
  for (let i = 0; i < 4; i++) {
    const s = sorted[i].x + sorted[i].y;
    if (s < minSum) {
      minSum = s;
      tlIdx = i;
    }
  }

  return [
    sorted[tlIdx],
    sorted[(tlIdx + 1) % 4],
    sorted[(tlIdx + 2) % 4],
    sorted[(tlIdx + 3) % 4],
  ];
}

/** Separable 1D grayscale morphological dilation or erosion */
function morph1D(src: Float32Array, w: number, h: number, r: number, isMax: boolean): Float32Array {
  const tmp = new Float32Array(w * h);
  const dst = new Float32Array(w * h);

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      let best = src[row + x];
      const xa = Math.max(0, x - r);
      const xb = Math.min(w - 1, x + r);
      for (let k = xa; k <= xb; k++) {
        const v = src[row + k];
        if (isMax ? v > best : v < best) best = v;
      }
      tmp[row + x] = best;
    }
  }

  for (let y = 0; y < h; y++) {
    const ya = Math.max(0, y - r);
    const yb = Math.min(h - 1, y + r);
    for (let x = 0; x < w; x++) {
      let best = tmp[y * w + x];
      for (let k = ya; k <= yb; k++) {
        const v = tmp[k * w + x];
        if (isMax ? v > best : v < best) best = v;
      }
      dst[y * w + x] = best;
    }
  }
  return dst;
}

/** Morphological closing (dilate -> erode) erases dark printed text/lines inside bright paper */
function morphCloseChannel(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const dilated = morph1D(src, w, h, r, true);
  return morph1D(dilated, w, h, r, false);
}

/** Light 3x3 Gaussian smoothing */
function gaussian3x3(src: Float32Array, w: number, h: number): Float32Array {
  const out = src.slice();
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      out[row + x] =
        (src[row - w + x - 1] +
          2 * src[row - w + x] +
          src[row - w + x + 1] +
          2 * src[row + x - 1] +
          4 * src[row + x] +
          2 * src[row + x + 1] +
          src[row + w + x - 1] +
          2 * src[row + w + x] +
          src[row + w + x + 1]) *
        0.0625;
    }
  }
  return out;
}

function convexHull(points: Point2D[]): Point2D[] {
  if (points.length <= 3) return points;
  const pts = [...points].sort((a, b) => (a.x !== b.x ? a.x - b.x : a.y - b.y));
  const cross = (o: Point2D, a: Point2D, b: Point2D) =>
    (a.x - o.x) * (b.y - o.y) - (a.y - o.y) * (b.x - o.x);

  const lower: Point2D[] = [];
  for (const p of pts) {
    while (lower.length >= 2 && cross(lower[lower.length - 2], lower[lower.length - 1], p) <= 0) {
      lower.pop();
    }
    lower.push(p);
  }
  const upper: Point2D[] = [];
  for (let i = pts.length - 1; i >= 0; i--) {
    const p = pts[i];
    while (upper.length >= 2 && cross(upper[upper.length - 2], upper[upper.length - 1], p) <= 0) {
      upper.pop();
    }
    upper.push(p);
  }
  upper.pop();
  lower.pop();
  return lower.concat(upper);
}

function fitQuadToHull(hull: Point2D[]): QuadCorners | null {
  if (hull.length < 4) return null;
  let pts = hull;
  if (hull.length > 36) {
    pts = [];
    const step = hull.length / 36;
    for (let i = 0; i < 36; i++) pts.push(hull[Math.floor(i * step)]);
  }
  const n = pts.length;
  let bestArea = -1;
  let bestQuad: QuadCorners | null = null;
  const triArea = (a: Point2D, b: Point2D, c: Point2D) =>
    Math.abs((b.x - a.x) * (c.y - a.y) - (b.y - a.y) * (c.x - a.x)) * 0.5;

  for (let i = 0; i < n; i++) {
    for (let k = i + 2; k < n; k++) {
      if (i === 0 && k === n - 1) continue;
      let maxA1 = -1;
      let bestJ = i + 1;
      for (let j = i + 1; j < k; j++) {
        const a1 = triArea(pts[i], pts[j], pts[k]);
        if (a1 > maxA1) {
          maxA1 = a1;
          bestJ = j;
        }
      }
      let maxA2 = -1;
      let bestL = (k + 1) % n;
      for (let l = k + 1; l < n + i; l++) {
        const idx = l % n;
        const a2 = triArea(pts[k], pts[idx], pts[i]);
        if (a2 > maxA2) {
          maxA2 = a2;
          bestL = idx;
        }
      }
      if (maxA1 + maxA2 > bestArea) {
        bestArea = maxA1 + maxA2;
        bestQuad = orderCornersClockwise([pts[i], pts[bestJ], pts[k], pts[bestL]]);
      }
    }
  }
  return bestQuad;
}

function computeOtsuThreshold(values: Uint8Array): number {
  const hist = new Int32Array(256);
  for (let i = 0; i < values.length; i++) hist[values[i]]++;
  const total = values.length;
  let sumAll = 0;
  for (let t = 0; t < 256; t++) sumAll += t * hist[t];
  let sumB = 0;
  let wB = 0;
  let maxVar = -1;
  let bestT = 128;
  for (let t = 0; t < 256; t++) {
    wB += hist[t];
    if (wB === 0) continue;
    const wF = total - wB;
    if (wF === 0) break;
    sumB += t * hist[t];
    const mB = sumB / wB;
    const mF = (sumAll - sumB) / wF;
    const diff = mB - mF;
    const v = wB * wF * diff * diff;
    if (v > maxVar) {
      maxVar = v;
      bestT = t;
    }
  }
  return bestT;
}

interface PolarLine {
  theta: number; // radians in [0, PI)
  rho: number; // pixels: x*cos(theta) + y*sin(theta) = rho
  score: number;
}

function intersectPolarLines(l1: PolarLine, l2: PolarLine): Point2D | null {
  const c1 = Math.cos(l1.theta);
  const s1 = Math.sin(l1.theta);
  const c2 = Math.cos(l2.theta);
  const s2 = Math.sin(l2.theta);
  const det = c1 * s2 - s1 * c2;
  if (Math.abs(det) < 0.22) return null; // nearly parallel
  return {
    x: (l1.rho * s2 - s1 * l2.rho) / det,
    y: (c1 * l2.rho - l1.rho * c2) / det,
  };
}

/**
 * Gradient-Guided Polar Hough Transform (fast 2° bins, scaled peak threshold):
 * Finds straight Top, Bottom, Left, Right document boundaries and generates candidate quads.
 */
function findHoughQuadCandidates(
  edges: Uint8Array,
  mag: Float32Array,
  gxArr: Float32Array,
  gyArr: Float32Array,
  w: number,
  h: number
): QuadCorners[] {
  const thetaBins = 90; // 2-degree bins -> 2x faster & smoother peak aggregation
  const diag = Math.ceil(Math.hypot(w, h));
  const rhoStep = 2;
  const rhoBins = Math.ceil((diag * 2) / rhoStep) + 2;
  const acc = new Float32Array(thetaBins * rhoBins);

  const cosLUT = new Float32Array(thetaBins);
  const sinLUT = new Float32Array(thetaBins);
  for (let t = 0; t < thetaBins; t++) {
    const rad = (t * 2 * Math.PI) / 180;
    cosLUT[t] = Math.cos(rad);
    sinLUT[t] = Math.sin(rad);
  }

  const margin = 2;
  for (let y = margin; y < h - margin; y++) {
    const row = y * w;
    for (let x = margin; x < w - margin; x++) {
      const p = row + x;
      if (edges[p] === 0) continue;
      let deg = (Math.atan2(gyArr[p], gxArr[p]) * 180) / Math.PI;
      if (deg < 0) deg += 180;
      const bin = Math.round(deg * 0.5) % thetaBins;
      const weight = Math.min(180, Math.max(20, mag[p]));

      for (let dt = -1; dt <= 1; dt++) {
        const tb = (bin + dt + thetaBins) % thetaBins;
        const rho = x * cosLUT[tb] + y * sinLUT[tb];
        const rb = Math.round((rho + diag) / rhoStep);
        if (rb >= 0 && rb < rhoBins) {
          acc[tb * rhoBins + rb] += weight * (dt === 0 ? 1 : 0.65);
        }
      }
    }
  }

  const rawPeaks: PolarLine[] = [];
  const minPeakVal = Math.max(150, Math.min(w, h) * 1.45);
  const nmsT = 4; // 8 degrees
  const nmsR = 5; // 10px
  for (let tb = 0; tb < thetaBins; tb++) {
    const tOff = tb * rhoBins;
    for (let rb = 1; rb < rhoBins - 1; rb++) {
      const val = acc[tOff + rb];
      if (val < minPeakVal) continue;

      let isMax = true;
      for (let dt = -nmsT; dt <= nmsT && isMax; dt++) {
        const nt = (tb + dt + thetaBins) % thetaBins;
        const ntOff = nt * rhoBins;
        const rMin = Math.max(0, rb - nmsR);
        const rMax = Math.min(rhoBins - 1, rb + nmsR);
        for (let nr = rMin; nr <= rMax; nr++) {
          if (acc[ntOff + nr] > val) {
            isMax = false;
            break;
          }
        }
      }
      if (isMax) {
        rawPeaks.push({
          theta: (tb * 2 * Math.PI) / 180,
          rho: rb * rhoStep - diag,
          score: val,
        });
      }
    }
  }

  rawPeaks.sort((a, b) => b.score - a.score);

  const topLines: PolarLine[] = [];
  const botLines: PolarLine[] = [];
  const leftLines: PolarLine[] = [];
  const rightLines: PolarLine[] = [];

  for (const line of rawPeaks.slice(0, 48)) {
    const deg = (line.theta * 180) / Math.PI;
    if (deg >= 55 && deg <= 125) {
      const sinT = Math.sin(line.theta);
      if (Math.abs(sinT) < 0.2) continue;
      const yMid = (line.rho - w * 0.5 * Math.cos(line.theta)) / sinT;
      if (yMid >= -h * 0.04 && yMid < h * 0.62 && topLines.length < 6) {
        topLines.push(line);
      }
      if (yMid > h * 0.38 && yMid <= h * 1.04 && botLines.length < 6) {
        botLines.push(line);
      }
    } else if (deg <= 35 || deg >= 145) {
      const cosT = Math.cos(line.theta);
      if (Math.abs(cosT) < 0.2) continue;
      const xMid = (line.rho - h * 0.5 * Math.sin(line.theta)) / cosT;
      if (xMid >= -w * 0.04 && xMid < w * 0.58 && leftLines.length < 6) {
        leftLines.push(line);
      }
      if (xMid > w * 0.42 && xMid <= w * 1.04 && rightLines.length < 6) {
        rightLines.push(line);
      }
    }
  }

  // Always include frame border fallbacks for close-up documents touching 1 edge of the photo
  topLines.push({ theta: Math.PI / 2, rho: 2, score: 1 });
  botLines.push({ theta: Math.PI / 2, rho: h - 3, score: 1 });
  leftLines.push({ theta: 0, rho: 2, score: 1 });
  rightLines.push({ theta: 0, rho: w - 3, score: 1 });

  const quads: QuadCorners[] = [];
  for (const t of topLines) {
    for (const b of botLines) {
      for (const l of leftLines) {
        for (const r of rightLines) {
          const tl = intersectPolarLines(t, l);
          const tr = intersectPolarLines(t, r);
          const br = intersectPolarLines(b, r);
          const bl = intersectPolarLines(b, l);
          if (!tl || !tr || !br || !bl) continue;
          const norm: QuadCorners = [
            { x: tl.x / w, y: tl.y / h },
            { x: tr.x / w, y: tr.y / h },
            { x: br.x / w, y: br.y / h },
            { x: bl.x / w, y: bl.y / h },
          ];
          let inBounds = true;
          for (const pt of norm) {
            if (pt.x < -0.05 || pt.x > 1.05 || pt.y < -0.05 || pt.y > 1.05) {
              inBounds = false;
              break;
            }
          }
          if (!inBounds) continue;
          const clamped = norm.map((pt) => ({
            x: Math.max(0.005, Math.min(0.995, pt.x)),
            y: Math.max(0.005, Math.min(0.995, pt.y)),
          })) as QuadCorners;
          if (isConvexQuad(clamped) && hasReasonableAngles(clamped)) {
            quads.push(clamped);
          }
        }
      }
    }
  }
  return quads;
}

/** Extract up to `maxComps` valid quad candidates from a binary paper mask */
function extractQuadsFromMask(bin: Uint8Array, w: number, h: number, maxComps = 2): QuadCorners[] {
  const n = w * h;
  const labels = new Int32Array(n);
  const queue = new Int32Array(n);
  let nextLabel = 1;
  const comps: Array<{ lbl: number; score: number }> = [];

  for (let start = 0; start < n; start++) {
    if (bin[start] !== 1 || labels[start] !== 0) continue;
    const lbl = nextLabel++;
    let head = 0;
    let tail = 0;
    queue[tail++] = start;
    labels[start] = lbl;
    let area = 0;
    let sx = 0;
    let sy = 0;
    while (head < tail) {
      const cur = queue[head++];
      const cx = cur % w;
      const cy = (cur / w) | 0;
      area++;
      sx += cx;
      sy += cy;
      if (cx > 0 && bin[cur - 1] === 1 && labels[cur - 1] === 0) {
        labels[cur - 1] = lbl;
        queue[tail++] = cur - 1;
      }
      if (cx < w - 1 && bin[cur + 1] === 1 && labels[cur + 1] === 0) {
        labels[cur + 1] = lbl;
        queue[tail++] = cur + 1;
      }
      if (cy > 0 && bin[cur - w] === 1 && labels[cur - w] === 0) {
        labels[cur - w] = lbl;
        queue[tail++] = cur - w;
      }
      if (cy < h - 1 && bin[cur + w] === 1 && labels[cur + w] === 0) {
        labels[cur + w] = lbl;
        queue[tail++] = cur + w;
      }
    }
    const areaRatio = area / n;
    if (areaRatio < 0.08 || areaRatio > 0.96) continue;
    const mx = sx / area / w;
    const my = sy / area / h;
    const sc = areaRatio * (1 - Math.hypot(mx - 0.5, my - 0.5) * 0.45);
    comps.push({ lbl, score: sc });
  }

  comps.sort((a, b) => b.score - a.score);
  const out: QuadCorners[] = [];

  for (const comp of comps.slice(0, maxComps)) {
    const boundary: Point2D[] = [];
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const p = row + x;
        if (labels[p] !== comp.lbl) continue;
        if (
          x === 0 ||
          y === 0 ||
          x === w - 1 ||
          y === h - 1 ||
          labels[p - 1] !== comp.lbl ||
          labels[p + 1] !== comp.lbl ||
          labels[p - w] !== comp.lbl ||
          labels[p + w] !== comp.lbl
        ) {
          boundary.push({ x: x / w, y: y / h });
        }
      }
    }
    if (boundary.length < 16) continue;
    const hull = convexHull(boundary);
    const q = fitQuadToHull(hull);
    if (q && isConvexQuad(q) && hasReasonableAngles(q)) {
      out.push(q);
    }
  }
  return out;
}

/**
 * Dual-Cue Closed-Paper Segmentation:
 * 1. Shadow-Immune Chromaticity Neutrality Mask (unites shadowed + sunlit white paper into ONE
 *    connected region while cleanly rejecting sunlit light-beige/wooden desks!)
 * 2. Classic Closed-Brightness & Border-Contrast Mask (handles white paper on dark neutral gray/black pads)
 */
function findClosedPaperCandidates(
  closedR: Float32Array,
  closedG: Float32Array,
  closedB: Float32Array,
  satArr: Float32Array,
  warmArr: Float32Array,
  w: number,
  h: number
): QuadCorners[] {
  const n = w * h;
  const results: QuadCorners[] = [];

  // --- Cue A: Shadow-Immune Neutral Paper Segmentation ---
  // Neutral paper (even in dark shadow!) has low saturation & near-zero R-B warmth,
  // whereas beige/wood/colored desks have noticeably higher saturation & warm R-B shift.
  const neutralMasks: Array<{ maxSat: number; maxAbsWarm: number }> = [
    { maxSat: 0.078, maxAbsWarm: 0.028 },
    { maxSat: 0.104, maxAbsWarm: 0.038 },
  ];
  for (const cfg of neutralMasks) {
    const bin = new Uint8Array(n);
    for (let p = 0; p < n; p++) {
      const lum = closedR[p] * 0.299 + closedG[p] * 0.587 + closedB[p] * 0.114;
      if (lum > 55 && satArr[p] <= cfg.maxSat && Math.abs(warmArr[p]) <= cfg.maxAbsWarm) {
        bin[p] = 1;
      }
    }
    results.push(...extractQuadsFromMask(bin, w, h, 3));
  }

  // --- Cue B: Brightness + Border-Color Distance Segmentation (for neutral dark desks) ---
  let bgR = 0;
  let bgG = 0;
  let bgB = 0;
  let bgCnt = 0;
  const band = Math.max(2, Math.round(Math.min(w, h) * 0.04));
  for (let y = 0; y < h; y++) {
    const onRow = y < band || y >= h - band;
    for (let x = 0; x < w; x++) {
      if (!onRow && x >= band && x < w - band) continue;
      const p = y * w + x;
      bgR += closedR[p];
      bgG += closedG[p];
      bgB += closedB[p];
      bgCnt++;
    }
  }
  if (bgCnt > 0) {
    bgR /= bgCnt;
    bgG /= bgCnt;
    bgB /= bgCnt;
  }

  const rawScore = new Float32Array(n);
  let minS = Infinity;
  let maxS = -Infinity;
  for (let p = 0; p < n; p++) {
    const r = closedR[p];
    const g = closedG[p];
    const b = closedB[p];
    const lum = r * 0.299 + g * 0.587 + b * 0.114;
    const chroma = Math.max(r, g, b) - Math.min(r, g, b);
    const colDist = Math.hypot(r - bgR, g - bgG, b - bgB);
    const s = lum * 0.72 - chroma * 1.15 + colDist * 0.65;
    rawScore[p] = s;
    if (s < minS) minS = s;
    if (s > maxS) maxS = s;
  }

  const range = Math.max(1, maxS - minS);
  const scoreU8 = new Uint8Array(n);
  for (let p = 0; p < n; p++) {
    scoreU8[p] = Math.round(((rawScore[p] - minS) / range) * 255);
  }

  const otsu = computeOtsuThreshold(scoreU8);
  for (const mult of [1.0, 0.88]) {
    const thresh = Math.max(20, Math.round(otsu * mult));
    const bin = new Uint8Array(n);
    for (let p = 0; p < n; p++) bin[p] = scoreU8[p] >= thresh ? 1 : 0;
    results.push(...extractQuadsFromMask(bin, w, h, 2));
  }

  return results;
}

/**
 * Multi-Cue Document Quad Scorer (Shadow-Split Immune + Document-Ink Aware):
 * 1. Oriented Canny edge continuity along ALL 4 sides
 * 2. Both RGB luminance AND shadow-immune chromaticity/warmth step across all 4 borders
 * 3. Cast-shadow cut penalty: rejects sides that slice through uniform neutral white paper
 * 4. Interior paper neutrality & printed-ink presence (distinguishes real documents from blank desks/printers)
 */
function scoreRealDocumentQuad(
  q: QuadCorners,
  edges: Uint8Array,
  gxArr: Float32Array,
  gyArr: Float32Array,
  closedR: Float32Array,
  closedG: Float32Array,
  closedB: Float32Array,
  satArr: Float32Array,
  warmArr: Float32Array,
  inkMap: Float32Array,
  w: number,
  h: number
): number {
  const area = quadArea(q);
  if (
    area < 0.08 ||
    area > 0.96 ||
    dist(q[0], q[1]) < 0.16 ||
    dist(q[2], q[3]) < 0.16 ||
    dist(q[0], q[3]) < 0.16 ||
    dist(q[1], q[2]) < 0.16
  ) {
    return -1;
  }

  let cx = 0;
  let cy = 0;
  for (const pt of q) {
    cx += pt.x;
    cy += pt.y;
  }
  cx *= 0.25;
  cy *= 0.25;

  const sideCovs: number[] = [];
  let totalContrast = 0;
  let totalChromaStep = 0;
  let totalInLum = 0;
  let totalBorderStep = 0;
  let shadowCutPenalty = 0;
  let borderTouchCount = 0;
  const samples = 20;

  for (let sIdx = 0; sIdx < 4; sIdx++) {
    const a = q[sIdx];
    const b = q[(sIdx + 1) % 4];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const segLen = Math.max(1e-4, Math.hypot(dx, dy));
    let nx = -dy / segLen;
    let ny = dx / segLen;
    const midX = (a.x + b.x) * 0.5;
    const midY = (a.y + b.y) * 0.5;
    if (nx * (midX - cx) + ny * (midY - cy) < 0) {
      nx = -nx;
      ny = -ny;
    }

    const onImageBorder =
      (a.x < 0.02 && b.x < 0.02) ||
      (a.x > 0.98 && b.x > 0.98) ||
      (a.y < 0.02 && b.y < 0.02) ||
      (a.y > 0.98 && b.y > 0.98);
    if (onImageBorder) borderTouchCount++;

    let edgeHits = 0;
    let sideStep = 0;
    let sideColorStep = 0;
    let sideChromaStep = 0;
    let shadowLikeSamples = 0;
    let outInkHits = 0;

    for (let k = 1; k < samples; k++) {
      const t = k / samples;
      const px = (a.x + dx * t) * w;
      const py = (a.y + dy * t) * h;

      // 1. Check oriented Canny edge within ±3px along normal
      let hit = false;
      for (let off = -3; off <= 3 && !hit; off++) {
        const ex = Math.max(0, Math.min(w - 1, Math.round(px + nx * off)));
        const ey = Math.max(0, Math.min(h - 1, Math.round(py + ny * off)));
        const p = ey * w + ex;
        if (edges[p] > 0) {
          const gLen = Math.hypot(gxArr[p], gyArr[p]);
          if (gLen > 1e-3) {
            const align = Math.abs((gxArr[p] * nx + gyArr[p] * ny) / gLen);
            if (align >= 0.80) hit = true;
          }
        }
      }
      if (hit) edgeHits++;

      // 2. Inside vs outside step on closed RGB + shadow-invariant chromaticity
      const stepPx = Math.max(4, Math.round(Math.min(w, h) * 0.03));
      const inX = Math.max(0, Math.min(w - 1, Math.round(px - nx * stepPx)));
      const inY = Math.max(0, Math.min(h - 1, Math.round(py - ny * stepPx)));
      const outX = Math.max(0, Math.min(w - 1, Math.round(px + nx * stepPx)));
      const outY = Math.max(0, Math.min(h - 1, Math.round(py + ny * stepPx)));
      const inP = inY * w + inX;
      const outP = outY * w + outX;

      const inLum = closedR[inP] * 0.299 + closedG[inP] * 0.587 + closedB[inP] * 0.114;
      const outLum = closedR[outP] * 0.299 + closedG[outP] * 0.587 + closedB[outP] * 0.114;
      totalInLum += inLum;
      sideStep += inLum - outLum;
      sideColorStep += Math.hypot(
        closedR[inP] - closedR[outP],
        closedG[inP] - closedG[outP],
        closedB[inP] - closedB[outP]
      );

      const dSat = satArr[outP] - satArr[inP]; // desk usually more saturated than white paper
      const dWarm = Math.abs(warmArr[inP] - warmArr[outP]);
      const chromaDiff = Math.max(0, dSat) * 260 + dWarm * 420;
      sideChromaStep += chromaDiff;

      // Detect cast-shadow cutting across the middle of a neutral white sheet!
      if (
        !onImageBorder &&
        satArr[inP] < 0.095 &&
        satArr[outP] < 0.095 &&
        dWarm < 0.022 &&
        outLum > 70 &&
        Math.abs(inLum - outLum) > 22
      ) {
        shadowLikeSamples++;
      }
      if (!onImageBorder && inkMap[outP] > 14 && satArr[outP] < 0.1) {
        outInkHits++;
      }
    }

    const nS = samples - 1;
    const cov = onImageBorder ? 0.32 : edgeHits / nS;
    sideCovs.push(cov);
    totalBorderStep += sideStep / nS;
    totalContrast += sideColorStep / nS;
    totalChromaStep += sideChromaStep / nS;

    // Heavily penalize sides that slice right through a cast shadow on the same white paper
    if (shadowLikeSamples / nS > 0.45) {
      shadowCutPenalty += 26;
    }
    // Also penalize cutting off printed text on neutral paper just outside the border!
    if (outInkHits / nS > 0.22) {
      shadowCutPenalty += 14;
    }
  }

  // Sample 5x5 interior grid: check paper chromatic neutrality & real document text density
  let interiorNeutralCount = 0;
  let interiorNonPaperCount = 0;
  let interiorInkSum = 0;
  const gridN = 5;
  for (let gy = 1; gy <= gridN; gy++) {
    const v = gy / (gridN + 1);
    const lx = q[0].x * (1 - v) + q[3].x * v;
    const ly = q[0].y * (1 - v) + q[3].y * v;
    const rx = q[1].x * (1 - v) + q[2].x * v;
    const ry = q[1].y * (1 - v) + q[2].y * v;
    for (let gx = 1; gx <= gridN; gx++) {
      const u = gx / (gridN + 1);
      const sx = Math.max(0, Math.min(w - 1, Math.round((lx * (1 - u) + rx * u) * w)));
      const sy = Math.max(0, Math.min(h - 1, Math.round((ly * (1 - u) + ry * u) * h)));
      const p = sy * w + sx;
      if (satArr[p] < 0.115 && Math.abs(warmArr[p]) < 0.042) {
        interiorNeutralCount++;
      } else if (satArr[p] > 0.135) {
        interiorNonPaperCount++;
      }
      interiorInkSum += inkMap[p];
    }
  }
  const gridTotal = gridN * gridN;
  const neutralFrac = interiorNeutralCount / gridTotal;
  const nonPaperFrac = interiorNonPaperCount / gridTotal;
  const avgInk = interiorInkSum / gridTotal;

  const minCov = Math.min(...sideCovs);
  const avgCov = (sideCovs[0] + sideCovs[1] + sideCovs[2] + sideCovs[3]) * 0.25;
  const avgInLum = totalInLum / (4 * (samples - 1));
  const avgColorStep = totalContrast * 0.25;
  const avgChromaStep = totalChromaStep * 0.25;
  const avgLumStep = totalBorderStep * 0.25;

  // Reject quads with very weak edge coverage, dark non-paper interiors, or full-frame default fallback
  if (avgCov < 0.24 || minCov < 0.10 || avgInLum < 72 || borderTouchCount >= 3) return -1;

  const edgeScore = avgCov * 52 + minCov * 42;
  const contrastScore = Math.min(
    36,
    avgColorStep * 0.24 + Math.max(0, avgLumStep) * 0.18 + avgChromaStep * 0.65
  );
  const purityScore = neutralFrac * 18 - nonPaperFrac * 34;
  const inkBonus = Math.min(12, avgInk * 0.45);
  const centerBonus = (1 - Math.hypot(cx - 0.5, cy - 0.5)) * 10;
  const areaScore = Math.sqrt(area) * 14;

  return edgeScore + contrastScore + purityScore + inkBonus + centerBonus + areaScore - shadowCutPenalty;
}

/**
 * Full detection API returning corners, whether a genuine document was found, and confidence 0..1.
 * Pass `maxSide = 144` for blazing-fast ~15fps live camera tracking, or `220` for photo inspection.
 */
export function detectDocumentCornersDetailed(
  sourceCanvas: HTMLCanvasElement,
  maxSide = 220
): DocumentDetectionResult {
  const scale = Math.min(1, maxSide / Math.max(1, sourceCanvas.width, sourceCanvas.height));
  const w = Math.max(48, Math.round(sourceCanvas.width * scale));
  const h = Math.max(48, Math.round(sourceCanvas.height * scale));

  const small = document.createElement('canvas');
  small.width = w;
  small.height = h;
  const ctx = small.getContext('2d', { willReadFrequently: true });
  if (!ctx) return { corners: DEFAULT_INSET_CORNERS, found: false, confidence: 0 };

  ctx.drawImage(sourceCanvas, 0, 0, w, h);
  const { data } = ctx.getImageData(0, 0, w, h);
  small.width = 0;
  small.height = 0;

  const n = w * h;
  const rRaw = new Float32Array(n);
  const gRaw = new Float32Array(n);
  const bRaw = new Float32Array(n);
  const rawLum = new Float32Array(n);
  for (let i = 0, p = 0; p < n; i += 4, p++) {
    const r = data[i];
    const g = data[i + 1];
    const b = data[i + 2];
    rRaw[p] = r;
    gRaw[p] = g;
    bRaw[p] = b;
    rawLum[p] = r * 0.299 + g * 0.587 + b * 0.114;
  }

  // 1. Morphological Closing on RGB erases printed text/lines inside the paper
  const closeR = Math.max(2, Math.min(3, Math.round(Math.min(w, h) * 0.017)));
  const cR = gaussian3x3(morphCloseChannel(rRaw, w, h, closeR), w, h);
  const cG = gaussian3x3(morphCloseChannel(gRaw, w, h, closeR), w, h);
  const cB = gaussian3x3(morphCloseChannel(bRaw, w, h, closeR), w, h);

  // Compute shadow-invariant chromaticity maps & printed-ink density map
  const satArr = new Float32Array(n);
  const warmArr = new Float32Array(n);
  const warmScaled = new Float32Array(n);
  const satScaled = new Float32Array(n);
  const inkMap = new Float32Array(n);

  for (let p = 0; p < n; p++) {
    const r = cR[p];
    const g = cG[p];
    const b = cB[p];
    const mx = Math.max(r, g, b);
    const mn = Math.min(r, g, b);
    const sum = Math.max(18, r + g + b);
    const sat = mx > 12 ? (mx - mn) / mx : 0;
    const warm = (r - b) / sum;
    satArr[p] = sat;
    warmArr[p] = warm;
    // Scaled to match RGB dynamic range so white-on-beige edges pop cleanly even in shadow!
    warmScaled[p] = warm * 1050;
    satScaled[p] = sat * 520;
    const closedLum = r * 0.299 + g * 0.587 + b * 0.114;
    inkMap[p] = Math.max(0, closedLum - rawLum[p]);
  }

  // 2. Multi-channel Color + Shadow-Immune Chromaticity Sobel gradient
  const mag = new Float32Array(n);
  const gxArr = new Float32Array(n);
  const gyArr = new Float32Array(n);

  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const p = row + x;
      let bestMag2 = -1;
      let bestGx = 0;
      let bestGy = 0;

      for (let ch = 0; ch < 5; ch++) {
        const arr =
          ch === 0 ? cR : ch === 1 ? cG : ch === 2 ? cB : ch === 3 ? warmScaled : satScaled;
        const gx =
          -arr[p - w - 1] +
          arr[p - w + 1] -
          2 * arr[p - 1] +
          2 * arr[p + 1] -
          arr[p + w - 1] +
          arr[p + w + 1];
        const gy =
          -arr[p - w - 1] -
          2 * arr[p - w] -
          arr[p - w + 1] +
          arr[p + w - 1] +
          2 * arr[p + w] +
          arr[p + w + 1];
        const m2 = gx * gx + gy * gy;
        if (m2 > bestMag2) {
          bestMag2 = m2;
          bestGx = gx;
          bestGy = gy;
        }
      }
      mag[p] = Math.sqrt(bestMag2);
      gxArr[p] = bestGx;
      gyArr[p] = bestGy;
    }
  }

  // 3. Canny 4-direction Non-Maximum Suppression
  const nms = new Float32Array(n);
  const nonZeroMags: number[] = [];
  for (let y = 2; y < h - 2; y++) {
    const row = y * w;
    for (let x = 2; x < w - 2; x++) {
      const p = row + x;
      const m = mag[p];
      if (m < 8) continue;
      let ang = (Math.atan2(gyArr[p], gxArr[p]) * 180) / Math.PI;
      if (ang < 0) ang += 180;

      let m1 = 0;
      let m2 = 0;
      if (ang < 22.5 || ang >= 157.5) {
        m1 = mag[p - 1];
        m2 = mag[p + 1];
      } else if (ang < 67.5) {
        m1 = mag[p - w - 1];
        m2 = mag[p + w + 1];
      } else if (ang < 112.5) {
        m1 = mag[p - w];
        m2 = mag[p + w];
      } else {
        m1 = mag[p - w + 1];
        m2 = mag[p + w - 1];
      }
      if (m >= m1 && m >= m2) {
        nms[p] = m;
        nonZeroMags.push(m);
      }
    }
  }

  if (nonZeroMags.length < 28) {
    return { corners: DEFAULT_INSET_CORNERS, found: false, confidence: 0 };
  }
  nonZeroMags.sort((a, b) => a - b);
  const highT = Math.max(18, nonZeroMags[Math.floor(nonZeroMags.length * 0.83)]);
  const lowT = highT * 0.4;

  // Hysteresis thresholding
  const edges = new Uint8Array(n);
  const stack: number[] = [];
  for (let p = 0; p < n; p++) {
    if (nms[p] >= highT) {
      edges[p] = 2;
      stack.push(p);
    } else if (nms[p] >= lowT) {
      edges[p] = 1;
    }
  }
  while (stack.length > 0) {
    const cur = stack.pop()!;
    const cx = cur % w;
    const cy = (cur / w) | 0;
    for (let dy = -1; dy <= 1; dy++) {
      const ny = cy + dy;
      if (ny <= 0 || ny >= h - 1) continue;
      for (let dx = -1; dx <= 1; dx++) {
        const nx = cx + dx;
        if (nx <= 0 || nx >= w - 1) continue;
        const np = ny * w + nx;
        if (edges[np] === 1) {
          edges[np] = 2;
          stack.push(np);
        }
      }
    }
  }
  for (let p = 0; p < n; p++) edges[p] = edges[p] === 2 ? 1 : 0;

  // 4. Collect candidates from BOTH Chromaticity-Hough & Shadow-Immune Closed-Paper Segmentation
  const houghQuads = findHoughQuadCandidates(edges, mag, gxArr, gyArr, w, h);
  const segQuads = findClosedPaperCandidates(cR, cG, cB, satArr, warmArr, w, h);
  const allCandidates = [...segQuads, ...houghQuads];

  let bestQuad: QuadCorners | null = null;
  let bestScore = -1;

  for (const cand of allCandidates) {
    const score = scoreRealDocumentQuad(
      cand,
      edges,
      gxArr,
      gyArr,
      cR,
      cG,
      cB,
      satArr,
      warmArr,
      inkMap,
      w,
      h
    );
    if (score > bestScore) {
      bestScore = score;
      bestQuad = cand;
    }
  }

  if (!bestQuad || bestScore < 44) {
    return { corners: DEFAULT_INSET_CORNERS, found: false, confidence: 0 };
  }

  return {
    corners: bestQuad,
    found: true,
    confidence: Math.max(0, Math.min(1, bestScore / 110)),
  };
}

/**
 * Directional sub-pixel edge refiner (works at 960px for still photos and 200px for live preview).
 * Distinguishes true paper-to-desk / paper-to-shadow transitions from outer shadow-to-desk edges,
 * preventing warm wooden desks or drop shadows from leaking inside the cropped document.
 */
export function refineQuadOnImageData(
  coarseCorners: QuadCorners,
  pixels: Uint8ClampedArray,
  w: number,
  h: number,
  inwardTrimFrac = 0.0038
): QuadCorners {
  if (Math.min(w, h) < 48) return coarseCorners;
  const pts = coarseCorners.map((p) => ({ x: p.x * w, y: p.y * h }));
  const radius = Math.min(42, Math.max(5, Math.round(Math.min(w, h) * 0.046)));
  const offNear = Math.max(1, Math.round(Math.min(w, h) * 0.003));
  const offFar = Math.max(2, Math.round(Math.min(w, h) * 0.0075));
  const trimPx = Math.min(6, Math.max(0.6, Math.min(w, h) * inwardTrimFrac));

  const sampleStats = (sx: number, sy: number) => {
    const ix = Math.max(0, Math.min(w - 1, Math.round(sx)));
    const iy = Math.max(0, Math.min(h - 1, Math.round(sy)));
    const idx = (iy * w + ix) * 4;
    const r = pixels[idx];
    const g = pixels[idx + 1];
    const b = pixels[idx + 2];
    const mx = Math.max(r, g, b);
    const mn = Math.min(r, g, b);
    const sat = mx > 12 ? (mx - mn) / mx : 0;
    const warm = (r - b) / Math.max(18, r + g + b);
    const lum = r * 0.299 + g * 0.587 + b * 0.114;
    return { r, g, b, lum, sat, warm };
  };

  const lines = pts.map((a, side) => {
    const b = pts[(side + 1) % 4];
    const length = Math.max(1, dist(a, b));
    // Clockwise [TL, TR, BR, BL]: (nx, ny) points strictly INWARD (into the paper)
    const nx = (a.y - b.y) / length;
    const ny = (b.x - a.x) / length;
    const points: Point2D[] = [];

    for (let k = 0; k < 36; k++) {
      const t = (k + 2) / 39;
      const x = a.x + t * (b.x - a.x);
      const y = a.y + t * (b.y - a.y);
      let best = 14;
      let shift = 0;

      for (let d = -radius; d <= radius; d++) {
        const cx = x + d * nx;
        const cy = y + d * ny;
        if (cx < offFar + 1 || cy < offFar + 1 || cx >= w - offFar - 1 || cy >= h - offFar - 1) {
          continue;
        }

        const in1 = sampleStats(cx + offNear * nx, cy + offNear * ny);
        const in2 = sampleStats(cx + offFar * nx, cy + offFar * ny);
        const out1 = sampleStats(cx - offNear * nx, cy - offNear * ny);
        const out2 = sampleStats(cx - offFar * nx, cy - offFar * ny);

        const inLum = (in1.lum + in2.lum) * 0.5;
        const outLum = (out1.lum + out2.lum) * 0.5;
        const inSat = (in1.sat + in2.sat) * 0.5;
        const outSat = (out1.sat + out2.sat) * 0.5;
        const inWarm = (in1.warm + in2.warm) * 0.5;
        const outWarm = (out1.warm + out2.warm) * 0.5;

        // Reject candidate if the "inside" strip falls on warm wooden desk or dark non-paper gap
        if (inLum < 64 || (inSat > 0.116 && inWarm > 0.025)) continue;

        // Reject outer shadow -> sunlit desk transition (where inside is darker shadow & outside is bright desk)
        if (outLum > inLum + 14 && outSat > 0.09) continue;

        const lumDrop = Math.max(0, inLum - outLum);
        const chromaJump =
          Math.max(0, outSat - inSat) * 340 +
          Math.max(0, Math.abs(outWarm) - Math.abs(inWarm)) * 520 +
          Math.abs(inWarm - outWarm) * 180;
        const rgbStep =
          (Math.abs(in1.r - out1.r) +
            Math.abs(in1.g - out1.g) +
            Math.abs(in1.b - out1.b) +
            Math.abs(in2.r - out2.r) +
            Math.abs(in2.g - out2.g) +
            Math.abs(in2.b - out2.b)) /
          6;

        const rawStrength =
          lumDrop * 1.15 + chromaJump + (inLum >= outLum - 8 ? rgbStep * 0.25 : 0);
        const distPrior = 1 - (0.18 * Math.abs(d)) / radius + (0.04 * d) / radius;
        const score = rawStrength * distPrior;

        if (score > best) {
          best = score;
          shift = d;
        }
      }
      if (best > 14) points.push({ x: t, y: shift });
    }

    let inliers: Point2D[] = [];
    const tol = Math.max(1.5, Math.min(2.6, Math.min(w, h) * 0.0032));
    for (let i = 0; i < points.length; i++) {
      for (let j = i + 1; j < points.length; j++) {
        const p = points[i];
        const q = points[j];
        if (q.x - p.x < 0.32) continue;
        const slope = (q.y - p.y) / (q.x - p.x);
        const group = points.filter((v) => Math.abs(v.y - p.y - slope * (v.x - p.x)) < tol);
        if (group.length > inliers.length) inliers = group;
      }
    }

    let start = 0;
    let end = 0;
    if (inliers.length >= 11) {
      const mx = inliers.reduce((v, p) => v + p.x, 0) / inliers.length;
      const my = inliers.reduce((v, p) => v + p.y, 0) / inliers.length;
      let xx = 0;
      let xy = 0;
      for (const p of inliers) {
        xx += (p.x - mx) ** 2;
        xy += (p.x - mx) * (p.y - my);
      }
      const slope = xy / Math.max(xx, 0.001);
      start = my - slope * mx;
      end = start + slope;
    }

    // Apply clean micro-inset inward so sub-pixel edge roll-off & shallow fold dips never show desk
    const ax = a.x + nx * (start + trimPx);
    const ay = a.y + ny * (start + trimPx);
    const bx = b.x + nx * (end + trimPx);
    const by = b.y + ny * (end + trimPx);
    const theta = Math.atan2(bx - ax, ay - by);
    return { theta, rho: ax * Math.cos(theta) + ay * Math.sin(theta), score: 1 };
  });

  const result: Point2D[] = [];
  for (let i = 0; i < 4; i++) {
    const p = intersectPolarLines(lines[(i + 3) % 4], lines[i]);
    if (!p || dist(p, pts[i]) > 2.1 * radius) return coarseCorners;
    result.push({ x: Math.max(0, Math.min(1, p.x / w)), y: Math.max(0, Math.min(1, p.y / h)) });
  }
  const quad = result as QuadCorners;
  return isConvexQuad(quad) && hasReasonableAngles(quad) ? quad : coarseCorners;
}

/** Refine only automatic corners. A manually placed corner remains authoritative. */
export function detectDocumentCorners(source: HTMLCanvasElement, fallback = FULL_FRAME_CORNERS): QuadCorners {
  const coarse = detectDocumentCornersDetailed(source, 280);
  if (!coarse.found) return fallback;
  const scale = Math.min(1, 960 / Math.max(source.width, source.height));
  const probe = document.createElement('canvas');
  const w = (probe.width = Math.max(1, Math.round(source.width * scale)));
  const h = (probe.height = Math.max(1, Math.round(source.height * scale)));
  const ctx = probe.getContext('2d', { willReadFrequently: true });
  if (!ctx || Math.min(w, h) < 48) return coarse.corners;
  ctx.drawImage(source, 0, 0, w, h);
  const pixels = ctx.getImageData(0, 0, w, h).data;
  probe.width = probe.height = 0;
  return refineQuadOnImageData(coarse.corners, pixels, w, h, 0.0042);
}

/** Computes mean absolute luminance difference (0..255) between two tiny grayscale thumbnails for page-turn detection */
export function computeThumbMotion(a: Uint8Array | null, b: Uint8Array): number {
  if (!a || a.length !== b.length) return 255;
  let sum = 0;
  for (let i = 0; i < a.length; i++) {
    sum += Math.abs(a[i] - b[i]);
  }
  return sum / Math.max(1, a.length);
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
 * Catmull-Rom cubic interpolation kernel (a = -0.5) for crisp text preservation during perspective warp.
 */
function catmullRomWeights(t: number): [number, number, number, number] {
  const t2 = t * t;
  const t3 = t2 * t;
  return [
    -0.5 * t3 + t2 - 0.5 * t,
    1.5 * t3 - 2.5 * t2 + 1.0,
    -1.5 * t3 + 2.0 * t2 + 0.5 * t,
    0.5 * t3 - 0.5 * t2,
  ];
}

/**
 * Perspective-flattens the quadrilateral region into a crisp rectangular scan canvas
 * using exact projective homography + Catmull-Rom bicubic interpolation (preserves sharp text edges).
 */
export function warpPerspectiveDocument(
  sourceCanvas: HTMLCanvasElement,
  normCorners: QuadCorners,
  maxOutputSide = 3200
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

  // The two columns of a unit-square homography represent the page's physical
  // axes after removing camera intrinsics. Projected edge lengths alone squeeze
  // a tilted page. Use bounded estimates for poorly conditioned vanishing points.
  if (dstW > 1 && dstH > 1 && isConvexQuad(normCorners)) {
    const H = computeInverseHomography(1, 1, srcPts);
    const ux = H[0] - sw * 0.5 * H[6], uy = H[3] - sh * 0.5 * H[6];
    const vx = H[1] - sw * 0.5 * H[7], vy = H[4] - sh * 0.5 * H[7];
    const longSide = Math.max(sw, sh);
    const f2 = -(ux * vx + uy * vy) / (H[6] * H[7]);
    const focal = f2 > (0.45 * longSide) ** 2 && f2 < (2 * longSide) ** 2
      ? Math.sqrt(f2) : 0.85 * longSide;
    const ratio = Math.hypot(ux, uy, focal * H[6]) / Math.hypot(vx, vy, focal * H[7]);
    const measured = dstW / dstH;
    if (Number.isFinite(ratio) && ratio > measured * 0.65 && ratio < measured * 1.55) {
      dstW = Math.max(dstW, dstH * ratio);
      dstH = dstW / ratio;
    }
  }
  // Keep native detail and bound peak memory on a phone. Enlarging a low-res
  // photo before enhancement only magnifies sensor noise.
  const scale = Math.min(1, maxOutputSide / Math.max(1, dstW, dstH),
    Math.sqrt(6_500_000 / Math.max(1, dstW * dstH)));
  dstW = Math.max(1, Math.round(dstW * scale));
  dstH = Math.max(1, Math.round(dstH * scale));

  const outCanvas = document.createElement('canvas');
  outCanvas.width = dstW;
  outCanvas.height = dstH;

  const srcCtx = sourceCanvas.getContext('2d', { willReadFrequently: true });
  const dstCtx = outCanvas.getContext('2d', { willReadFrequently: true });
  if (!srcCtx || !dstCtx) return outCanvas;

  const isIdentity =
    normCorners[0].x <= 0.002 &&
    normCorners[0].y <= 0.002 &&
    normCorners[1].x >= 0.998 &&
    normCorners[1].y <= 0.002 &&
    normCorners[2].x >= 0.998 &&
    normCorners[2].y >= 0.998 &&
    normCorners[3].x <= 0.002 &&
    normCorners[3].y >= 0.998;
  if (isIdentity) {
    dstCtx.imageSmoothingEnabled = true;
    dstCtx.imageSmoothingQuality = 'high';
    dstCtx.drawImage(sourceCanvas, 0, 0, dstW, dstH);
    return outCanvas;
  }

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
  const sw4 = sw * 4;

  for (let y = 0; y < dstH; y++) {
    const rowBase = y * dstW * 4;
    const uyBase = h1 * (y + 0.5) + h0 * 0.5 + h2;
    const vyBase = h4 * (y + 0.5) + h3 * 0.5 + h5;
    const wyBase = h7 * (y + 0.5) + h6 * 0.5 + h8;

    for (let x = 0; x < dstW; x++) {
      const denom = h6 * x + wyBase;
      const sx = (h0 * x + uyBase) / denom - 0.5;
      const sy = (h3 * x + vyBase) / denom - 0.5;
      const idx = rowBase + x * 4;

      if (sx < 1 || sy < 1 || sx >= sw - 2 || sy >= sh - 2) {
        if (sx < 0 || sy < 0 || sx >= swMax || sy >= shMax) {
          const cx = Math.max(0, Math.min(swMax, Math.round(sx)));
          const cy = Math.max(0, Math.min(shMax, Math.round(sy)));
          const sIdx = cy * sw4 + cx * 4;
          dstData[idx] = srcData[sIdx];
          dstData[idx + 1] = srcData[sIdx + 1];
          dstData[idx + 2] = srcData[sIdx + 2];
          dstData[idx + 3] = 255;
        } else {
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
          const i00 = y0 * sw4 + x0 * 4;
          const i10 = i00 + 4;
          const i01 = i00 + sw4;
          const i11 = i01 + 4;
          dstData[idx] = srcData[i00] * w00 + srcData[i10] * w10 + srcData[i01] * w01 + srcData[i11] * w11;
          dstData[idx + 1] =
            srcData[i00 + 1] * w00 + srcData[i10 + 1] * w10 + srcData[i01 + 1] * w01 + srcData[i11 + 1] * w11;
          dstData[idx + 2] =
            srcData[i00 + 2] * w00 + srcData[i10 + 2] * w10 + srcData[i01 + 2] * w01 + srcData[i11 + 2] * w11;
          dstData[idx + 3] = 255;
        }
        continue;
      }

      // Fast 4x4 Catmull-Rom bicubic interpolation
      const x0 = sx | 0;
      const y0 = sy | 0;
      const [wx0, wx1, wx2, wx3] = catmullRomWeights(sx - x0);
      const [wy0, wy1, wy2, wy3] = catmullRomWeights(sy - y0);

      let rr = 0;
      let gg = 0;
      let bb = 0;
      const baseCol = (x0 - 1) * 4;

      const r0 = (y0 - 1) * sw4 + baseCol;
      rr += wy0 * (wx0 * srcData[r0] + wx1 * srcData[r0 + 4] + wx2 * srcData[r0 + 8] + wx3 * srcData[r0 + 12]);
      gg += wy0 * (wx0 * srcData[r0 + 1] + wx1 * srcData[r0 + 5] + wx2 * srcData[r0 + 9] + wx3 * srcData[r0 + 13]);
      bb += wy0 * (wx0 * srcData[r0 + 2] + wx1 * srcData[r0 + 6] + wx2 * srcData[r0 + 10] + wx3 * srcData[r0 + 14]);

      const r1 = r0 + sw4;
      rr += wy1 * (wx0 * srcData[r1] + wx1 * srcData[r1 + 4] + wx2 * srcData[r1 + 8] + wx3 * srcData[r1 + 12]);
      gg += wy1 * (wx0 * srcData[r1 + 1] + wx1 * srcData[r1 + 5] + wx2 * srcData[r1 + 9] + wx3 * srcData[r1 + 13]);
      bb += wy1 * (wx0 * srcData[r1 + 2] + wx1 * srcData[r1 + 6] + wx2 * srcData[r1 + 10] + wx3 * srcData[r1 + 14]);

      const r2 = r1 + sw4;
      rr += wy2 * (wx0 * srcData[r2] + wx1 * srcData[r2 + 4] + wx2 * srcData[r2 + 8] + wx3 * srcData[r2 + 12]);
      gg += wy2 * (wx0 * srcData[r2 + 1] + wx1 * srcData[r2 + 5] + wx2 * srcData[r2 + 9] + wx3 * srcData[r2 + 13]);
      bb += wy2 * (wx0 * srcData[r2 + 2] + wx1 * srcData[r2 + 6] + wx2 * srcData[r2 + 10] + wx3 * srcData[r2 + 14]);

      const r3 = r2 + sw4;
      rr += wy3 * (wx0 * srcData[r3] + wx1 * srcData[r3 + 4] + wx2 * srcData[r3 + 8] + wx3 * srcData[r3 + 12]);
      gg += wy3 * (wx0 * srcData[r3 + 1] + wx1 * srcData[r3 + 5] + wx2 * srcData[r3 + 9] + wx3 * srcData[r3 + 13]);
      bb += wy3 * (wx0 * srcData[r3 + 2] + wx1 * srcData[r3 + 6] + wx2 * srcData[r3 + 10] + wx3 * srcData[r3 + 14]);

      dstData[idx] = clamp255(rr);
      dstData[idx + 1] = clamp255(gg);
      dstData[idx + 2] = clamp255(bb);
      dstData[idx + 3] = 255;
    }
  }

  dstCtx.putImageData(dstImageData, 0, 0);
  return outCanvas;
}

/**
 * Per-channel RGB morphological closing background estimator.
 * - Eliminates warm yellow indoor lamp casts by white-balancing R, G, B separately.
 * - Tracks sharp hand/phone shadows tightly via closing (dilate -> erode -> smooth)
 *   instead of overly-broad dilation that bleeds bright hotspots across shadows.
 */
function estimateRgbPaperBackground(
  data: Uint8ClampedArray,
  w: number,
  h: number
): { bgR: Float32Array; bgG: Float32Array; bgB: Float32Array; gw: number; gh: number } {
  const cellSize = Math.max(6, Math.max(w, h) / 80);
  const gw = Math.max(1, Math.ceil(w / cellSize)), gh = Math.max(1, Math.ceil(h / cellSize));
  const channels = [new Float32Array(gw * gh), new Float32Array(gw * gh), new Float32Array(gw * gh)];
  const hist = new Uint32Array(64);
  const sums = new Float64Array(64 * 3);
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      hist.fill(0);
      sums.fill(0);
      let samples = 0;
      const x0 = Math.floor(gx * w / gw), x1 = Math.floor((gx + 1) * w / gw);
      const y0 = Math.floor(gy * h / gh), y1 = Math.floor((gy + 1) * h / gh);
      for (let y = y0; y < y1; y += 2) {
        for (let x = x0; x < x1; x += 2) {
          const i = (y * w + x) * 4;
          const bin = (77 * data[i] + 150 * data[i + 1] + 29 * data[i + 2]) >>> 10;
          hist[bin]++;
          for (let c = 0; c < 3; c++) sums[bin * 3 + c] += data[i + c];
          samples++;
        }
      }
      // Average the upper paper tones. An isolated highlight or a single noisy
      // pixel should not set the white balance of the entire cell.
      let seen = 0, weight = 0;
      const cell = gy * gw + gx;
      for (let bin = 0; bin < 64; bin++) {
        const next = seen + hist[bin];
        const take = Math.min(next, samples * 0.90) - Math.max(seen, samples * 0.68);
        if (take > 0) {
          for (let c = 0; c < 3; c++) channels[c][cell] += sums[bin * 3 + c] * take / hist[bin];
          weight += take;
        }
        seen = next;
      }
      for (const channel of channels) channel[cell] = Math.max(32, channel[cell] / weight);
    }
  }
  const radius = Math.max(3, Math.round(Math.max(gw, gh) * 0.055));
  const process = (c: Float32Array) => boxBlurFloat(morphCloseChannel(c, gw, gh, radius), gw, gh, 1);
  return { bgR: process(channels[0]), bgG: process(channels[1]), bgB: process(channels[2]), gw, gh };
}

function sampleBilinearGrid(
  grid: Float32Array,
  gw: number,
  gh: number,
  u: number,
  v: number
): number {
  const fx = Math.max(0, Math.min(gw - 1, u * gw - 0.5));
  const fy = Math.max(0, Math.min(gh - 1, v * gh - 0.5));
  const x0 = Math.floor(fx), y0 = Math.floor(fy);
  const x1 = Math.min(gw - 1, x0 + 1), y1 = Math.min(gh - 1, y0 + 1);
  const dx = fx - x0, dy = fy - y0;
  const top = grid[y0 * gw + x0] * (1 - dx) + grid[y0 * gw + x1] * dx;
  const bot = grid[y1 * gw + x0] * (1 - dx) + grid[y1 * gw + x1] * dx;
  return top * (1 - dy) + bot * dy;
}

function boxBlurFloat(src: Float32Array, w: number, h: number, r: number): Float32Array {
  const tmp = new Float32Array(w * h);
  const dst = new Float32Array(w * h);
  const invWin = 1 / (2 * r + 1);
  const wMax = w - 1;
  const hMax = h - 1;

  for (let y = 0; y < h; y++) {
    const row = y * w;
    let sum = src[row] * (r + 1);
    for (let k = 1; k <= r; k++) sum += src[row + (k < wMax ? k : wMax)];
    for (let x = 0; x < w; x++) {
      tmp[row + x] = sum * invWin;
      const ax = x + r + 1;
      const sx = x - r;
      sum += src[row + (ax < wMax ? ax : wMax)] - src[row + (sx > 0 ? sx : 0)];
    }
  }

  for (let x = 0; x < w; x++) {
    let sum = tmp[x] * (r + 1);
    for (let k = 1; k <= r; k++) sum += tmp[(k < hMax ? k : hMax) * w + x];
    for (let y = 0; y < h; y++) {
      dst[y * w + x] = sum * invWin;
      const ay = y + r + 1;
      const sy = y - r;
      sum += tmp[(ay < hMax ? ay : hMax) * w + x] - tmp[(sy > 0 ? sy : 0) * w + x];
    }
  }

  return dst;
}

/** Fast histogram percentile on a luminance array (sampled for O(1) latency). */
function computeLumPercentiles(lum: Float32Array): { p2: number; p10: number; p75: number } {
  const hist = new Uint32Array(256);
  const step = Math.max(1, Math.floor(lum.length / 45000));
  let total = 0;
  for (let i = 0; i < lum.length; i += step) {
    const bin = Math.max(0, Math.min(255, lum[i] | 0));
    hist[bin]++;
    total++;
  }
  const findP = (frac: number) => {
    const target = total * frac;
    let acc = 0;
    for (let b = 0; b < 256; b++) {
      acc += hist[b];
      if (acc >= target) return b;
    }
    return 255;
  };
  return { p2: findP(0.02), p10: findP(0.1), p75: findP(0.75) };
}

function clamp255(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v;
}

/** Estimate the typical printed ink from dark samples only. Blank margins,
 * receipts with little text and dense forms then share the same tone response. */
function estimateInk(luma: Uint8Array): number {
  const hist = new Uint32Array(192);
  const step = Math.max(1, Math.floor(luma.length / 120000));
  let count = 0;
  for (let i = 0; i < luma.length; i += step) {
    if (luma[i] < hist.length) { hist[luma[i]]++; count++; }
  }
  if (count < 12) return 28;
  let sum = 0;
  for (let i = 0; i < hist.length; i++) {
    sum += hist[i];
    if (sum >= count * 0.18) return Math.max(12, Math.min(120, i));
  }
  return 28;
}

export function applyScanFilter(
  flatCanvas: HTMLCanvasElement,
  filter: ScanFilterId,
  strength = 60
): HTMLCanvasElement {
  const w = flatCanvas.width;
  const h = flatCanvas.height;
  const out = document.createElement('canvas');
  out.width = w;
  out.height = h;
  const outCtx = out.getContext('2d', { willReadFrequently: true });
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

  const { bgR, bgG, bgB, gw, gh } = estimateRgbPaperBackground(d, w, h);
  const invW = 1 / Math.max(1, w - 1);
  const invH = 1 / Math.max(1, h - 1);

  if (filter === 'magic' || filter === 'bw' || filter === 'photocopy') {
    // Clean any thin outer desk/shadow fringe (<= 1.8% border) leaked by curved or folded paper edges,
    // without ever touching neutral dark printed ink strokes that sit near the margin!
    const borderBand = Math.min(28, Math.max(3, Math.round(Math.min(w, h) * 0.018)));
    if (Math.min(w, h) >= 120) {
      const isWarmDeskOrEdgeShadow = (idx: number, refLum: number, refWarm: number) => {
        const r = d[idx];
        const g = d[idx + 1];
        const b = d[idx + 2];
        const mx = Math.max(r, g, b);
        const mn = Math.min(r, g, b);
        const sat = mx > 12 ? (mx - mn) / mx : 0;
        const warm = (r - b) / Math.max(18, r + g + b);
        const lum = r * 0.299 + g * 0.587 + b * 0.114;
        // Warm wooden/colored desk sliver on outer edge
        if (sat > 0.105 && warm - refWarm > 0.022) return true;
        // Soft outer paper-edge shadow (never dark neutral printed ink `lum < refLum * 0.54 && sat < 0.10`)
        if (lum < refLum * 0.88 && (lum > refLum * 0.54 || sat >= 0.10)) return true;
        return false;
      };

      // Top & Bottom outer fringes (only clean continuous >=16px spans or warm desk)
      const topDepth = new Int16Array(w);
      const botDepth = new Int16Array(w);
      for (let x = 0; x < w; x++) {
        const refT = (Math.min(h - 1, borderBand + 4) * w + x) * 4;
        const rTl = d[refT] * 0.299 + d[refT + 1] * 0.587 + d[refT + 2] * 0.114;
        const rTw = (d[refT] - d[refT + 2]) / Math.max(18, d[refT] + d[refT + 1] + d[refT + 2]);
        let kt = 0;
        while (kt < borderBand && isWarmDeskOrEdgeShadow((kt * w + x) * 4, rTl, rTw)) kt++;
        topDepth[x] = kt;

        const refB = (Math.max(0, h - 1 - borderBand - 4) * w + x) * 4;
        const rBl = d[refB] * 0.299 + d[refB + 1] * 0.587 + d[refB + 2] * 0.114;
        const rBw = (d[refB] - d[refB + 2]) / Math.max(18, d[refB] + d[refB + 1] + d[refB + 2]);
        let kb = 0;
        while (kb < borderBand && isWarmDeskOrEdgeShadow(((h - 1 - kb) * w + x) * 4, rBl, rBw)) kb++;
        botDepth[x] = kb;
      }
      for (let x = 0; x < w; x++) {
        // Require neighbor continuity so isolated thin vertical strokes touching edge are untouched
        const xL = Math.max(0, x - 6);
        const xR = Math.min(w - 1, x + 6);
        if (topDepth[x] > 0 && (topDepth[xL] > 0 || topDepth[xR] > 0)) {
          const srcIdx = (Math.min(h - 1, topDepth[x] + 2) * w + x) * 4;
          for (let y = 0; y < topDepth[x]; y++) {
            const dstIdx = (y * w + x) * 4;
            d[dstIdx] = d[srcIdx];
            d[dstIdx + 1] = d[srcIdx + 1];
            d[dstIdx + 2] = d[srcIdx + 2];
          }
        }
        if (botDepth[x] > 0 && (botDepth[xL] > 0 || botDepth[xR] > 0)) {
          const srcIdx = (Math.max(0, h - 1 - botDepth[x] - 2) * w + x) * 4;
          for (let y = 0; y < botDepth[x]; y++) {
            const dstIdx = ((h - 1 - y) * w + x) * 4;
            d[dstIdx] = d[srcIdx];
            d[dstIdx + 1] = d[srcIdx + 1];
            d[dstIdx + 2] = d[srcIdx + 2];
          }
        }
      }

      // Left & Right outer fringes
      const leftDepth = new Int16Array(h);
      const rightDepth = new Int16Array(h);
      for (let y = 0; y < h; y++) {
        const refL = (y * w + Math.min(w - 1, borderBand + 4)) * 4;
        const rLl = d[refL] * 0.299 + d[refL + 1] * 0.587 + d[refL + 2] * 0.114;
        const rLw = (d[refL] - d[refL + 2]) / Math.max(18, d[refL] + d[refL + 1] + d[refL + 2]);
        let kl = 0;
        while (kl < borderBand && isWarmDeskOrEdgeShadow((y * w + kl) * 4, rLl, rLw)) kl++;
        leftDepth[y] = kl;

        const refR = (y * w + Math.max(0, w - 1 - borderBand - 4)) * 4;
        const rRl = d[refR] * 0.299 + d[refR + 1] * 0.587 + d[refR + 2] * 0.114;
        const rRw = (d[refR] - d[refR + 2]) / Math.max(18, d[refR] + d[refR + 1] + d[refR + 2]);
        let kr = 0;
        while (kr < borderBand && isWarmDeskOrEdgeShadow((y * w + (w - 1 - kr)) * 4, rRl, rRw)) kr++;
        rightDepth[y] = kr;
      }
      for (let y = 0; y < h; y++) {
        const yU = Math.max(0, y - 6);
        const yD = Math.min(h - 1, y + 6);
        if (leftDepth[y] > 0 && (leftDepth[yU] > 0 || leftDepth[yD] > 0)) {
          const srcIdx = (y * w + Math.min(w - 1, leftDepth[y] + 2)) * 4;
          for (let x = 0; x < leftDepth[y]; x++) {
            const dstIdx = (y * w + x) * 4;
            d[dstIdx] = d[srcIdx];
            d[dstIdx + 1] = d[srcIdx + 1];
            d[dstIdx + 2] = d[srcIdx + 2];
          }
        }
        if (rightDepth[y] > 0 && (rightDepth[yU] > 0 || rightDepth[yD] > 0)) {
          const srcIdx = (y * w + Math.max(0, w - 1 - rightDepth[y] - 2)) * 4;
          for (let x = 0; x < rightDepth[y]; x++) {
            const dstIdx = (y * w + (w - 1 - x)) * 4;
            d[dstIdx] = d[srcIdx];
            d[dstIdx + 1] = d[srcIdx + 1];
            d[dstIdx + 2] = d[srcIdx + 2];
          }
        }
      }
    }

    // Stage 1: Coarse per-channel RGB illumination white-balance (removes broad shadows & color casts)
    const rawNormLum = new Float32Array(count);
    for (let y = 0; y < h; y++) {
      const v = (y + 0.5) / h;
      for (let x = 0; x < w; x++) {
        const p = y * w + x, i = p * 4;
        const u = (x + 0.5) / w;
        d[i] = 255 * d[i] / sampleBilinearGrid(bgR, gw, gh, u, v);
        d[i + 1] = 255 * d[i + 1] / sampleBilinearGrid(bgG, gw, gh, u, v);
        d[i + 2] = 255 * d[i + 2] / sampleBilinearGrid(bgB, gw, gh, u, v);
        rawNormLum[p] = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
      }
    }

    // Stage 2: Resolution-Adaptive Optical PSF Deconvolution (runs BEFORE crease estimation!)
    // - Restores slightly defocused/shaken thin strokes ("二维码", "95555") so they never fade out
    // - Opens narrow white intra-character gaps inside dense glyphs ("线", "盟", QR modules) so they never clog
    // - Tapers positive overshoot near paper white -> zero white ringing halos!
    const rOptic = Math.max(2, Math.min(4, Math.round(Math.max(w, h) / 680)));
    const blurFine = gaussian3x3(rawNormLum, w, h);
    const blurOptic = boxBlurFloat(boxBlurFloat(rawNormLum, w, h, rOptic), w, h, rOptic);
    const luma = new Uint8Array(count);
    const gainFine = 0.42 + 0.34 * s;
    const gainOptic = 0.58 + 0.46 * s;

    for (let p = 0; p < count; p++) {
      const i = p * 4;
      const v = rawNormLum[p];
      const df = v - blurFine[p];
      const dOpt = v - blurOptic[p];
      let deconv: number;
      if (Math.abs(df) < 3.2 && Math.abs(dOpt) < 4.2) {
        // Gentle sensor-grain smoothing on flat paper
        deconv = -0.45 * df;
      } else {
        const rawD = df * gainFine + dOpt * gainOptic;
        if (rawD < 0) {
          // Pull blurry/faint ink strokes crisply darker (capped smoothly to avoid stair-stepping)
          deconv = Math.max(-54, rawD);
        } else {
          // Open narrow bright gaps inside dense characters/QR, while tapering near paper white to avoid halos
          const haloGuard = v <= 205 ? 1.0 : Math.max(0.12, (242 - v) / 37);
          deconv = Math.min(40, rawD * haloGuard);
        }
      }
      const nv = clamp255(v + deconv);
      const shift = nv - v;
      d[i] = clamp255(d[i] + shift);
      d[i + 1] = clamp255(d[i + 1] + shift);
      d[i + 2] = clamp255(d[i + 2] + shift);
      luma[p] = Math.round(nv);
    }

    // Stage 3: Ink-Protected Fine Crease Envelope (~4-6px cells) erases fold grooves & paper wrinkles
    // while strictly skipping any cell near sharpened ink (`localFloor < 136` or `std > 14`)!
    const fineStep = Math.max(4, Math.round(Math.max(w, h) / 340));
    const fw = Math.max(4, Math.ceil(w / fineStep));
    const fh = Math.max(4, Math.ceil(h / fineStep));
    const fn = fw * fh;
    const cellMax = new Float32Array(fn);
    const cellMin = new Float32Array(fn);
    for (let fy = 0; fy < fh; fy++) {
      const y0 = fy * fineStep, y1 = Math.min(h, y0 + fineStep);
      for (let fx = 0; fx < fw; fx++) {
        const x0 = fx * fineStep, x1 = Math.min(w, x0 + fineStep);
        let mx = 0, mn = 255;
        for (let y = y0; y < y1; y++) {
          const row = y * w;
          for (let x = x0; x < x1; x++) {
            const lv = luma[row + x];
            if (lv > mx) mx = lv;
            if (lv < mn) mn = lv;
          }
        }
        const cIdx = fy * fw + fx;
        cellMax[cIdx] = mx;
        cellMin[cIdx] = mn;
      }
    }
    const localCeil = morph1D(cellMax, fw, fh, 1, true);
    const localFloor = morph1D(cellMin, fw, fh, 1, false);
    const finePaper = new Float32Array(fn);
    const hasPaper = new Uint8Array(fn);
    for (let fy = 0; fy < fh; fy++) {
      const y0 = fy * fineStep, y1 = Math.min(h, y0 + fineStep);
      for (let fx = 0; fx < fw; fx++) {
        const cIdx = fy * fw + fx;
        if (localFloor[cIdx] < 136) continue;
        const ceil = localCeil[cIdx];
        const x0 = fx * fineStep, x1 = Math.min(w, x0 + fineStep);
        let sum = 0, sumSq = 0, cnt = 0;
        for (let y = y0; y < y1; y++) {
          const row = y * w;
          for (let x = x0; x < x1; x++) {
            const p = row + x, i = p * 4;
            const lv = luma[p];
            const ch = Math.max(d[i], d[i + 1], d[i + 2]) - Math.min(d[i], d[i + 1], d[i + 2]);
            if (lv >= 146 && ceil - lv <= 32 && ch <= 32) {
              sum += lv;
              sumSq += lv * lv;
              cnt++;
            }
          }
        }
        if (cnt >= 3) {
          const mean = sum / cnt;
          const std = Math.sqrt(Math.max(0, sumSq / cnt - mean * mean));
          if (std <= 14.5) {
            finePaper[cIdx] = Math.max(150, mean);
            hasPaper[cIdx] = 1;
          }
        }
      }
    }
    for (let pass = 0; pass < 12; pass++) {
      let missing = false;
      const nextVals = finePaper.slice();
      const nextHas = hasPaper.slice();
      for (let fy = 0; fy < fh; fy++) {
        for (let fx = 0; fx < fw; fx++) {
          const cIdx = fy * fw + fx;
          if (hasPaper[cIdx]) continue;
          let sVal = 0, sCnt = 0;
          for (let dy = -1; dy <= 1; dy++) {
            const ny = fy + dy;
            if (ny < 0 || ny >= fh) continue;
            for (let dx = -1; dx <= 1; dx++) {
              const nx = fx + dx;
              if (nx < 0 || nx >= fw) continue;
              const nc = ny * fw + nx;
              if (hasPaper[nc]) {
                sVal += finePaper[nc];
                sCnt++;
              }
            }
          }
          if (sCnt > 0) {
            nextVals[cIdx] = sVal / sCnt;
            nextHas[cIdx] = 1;
          } else {
            missing = true;
          }
        }
      }
      finePaper.set(nextVals);
      hasPaper.set(nextHas);
      if (!missing) break;
    }
    for (let cIdx = 0; cIdx < fn; cIdx++) {
      if (!hasPaper[cIdx]) finePaper[cIdx] = 248;
    }
    const smoothFine = boxBlurFloat(finePaper, fw, fh, 1);

    for (let y = 0; y < h; y++) {
      const v = (y + 0.5) / h;
      for (let x = 0; x < w; x++) {
        const p = y * w + x, i = p * 4;
        const u = (x + 0.5) / w;
        const fBg = sampleBilinearGrid(smoothFine, fw, fh, u, v);
        const scaleF = 252 / Math.max(150, fBg);
        d[i] = clamp255(d[i] * scaleF);
        d[i + 1] = clamp255(d[i + 1] * scaleF);
        d[i + 2] = clamp255(d[i + 2] * scaleF);
        luma[p] = (77 * d[i] + 150 * d[i + 1] + 29 * d[i + 2] + 128) >>> 8;
      }
    }

    // Stage 4: Adaptive Local-Ink Calibration + Smooth Fractional-Coverage Tone Mapping
    // Equalizes slight focus/blur variations across left vs right sides of handheld phone scans!
    const ink = estimateInk(luma);
    const exam = filter === 'photocopy';
    const baseBlack = Math.min(exam ? 138 : 110, ink * (0.60 + 0.44 * s) + (exam ? 24 : 5) * s);
    const white = 236 - (exam ? 22 : 14) * s;

    // Coarse local darkest-stroke grid (~36px cells) detects slightly softer text regions
    const inkStep = Math.max(16, Math.round(Math.max(w, h) / 52));
    const iw = Math.max(2, Math.ceil(w / inkStep));
    const ih = Math.max(2, Math.ceil(h / inkStep));
    const inkGrid = new Float32Array(iw * ih);
    for (let iy = 0; iy < ih; iy++) {
      const y0 = iy * inkStep, y1 = Math.min(h, y0 + inkStep);
      for (let ix = 0; ix < iw; ix++) {
        const x0 = ix * inkStep, x1 = Math.min(w, x0 + inkStep);
        let mn = 255;
        for (let y = y0; y < y1; y += 2) {
          const row = y * w;
          for (let x = x0; x < x1; x += 2) {
            if (luma[row + x] < mn) mn = luma[row + x];
          }
        }
        inkGrid[iy * iw + ix] = mn;
      }
    }
    const localDarkest = boxBlurFloat(morph1D(inkGrid, iw, ih, 1, false), iw, ih, 1);
    const curveAmt = exam ? 0.68 : 0.16 + 0.18 * s;
    const gammaExp = 1 + (exam ? 0.46 : 0.24) * s;

    for (let y = 0; y < h; y++) {
      const row = y * w;
      const vNorm = (y + 0.5) / h;
      for (let x = 0; x < w; x++) {
        const p = row + x, i = p * 4, v = luma[p];
        const uNorm = (x + 0.5) / w;
        const regMin = sampleBilinearGrid(localDarkest, iw, ih, uNorm, vNorm);
        // If this text block has slightly softer stroke cores (e.g. regMin ~ 75..135), lift black point gently
        const localBlack =
          regMin <= 145
            ? Math.max(baseBlack, Math.min(exam ? 142 : 124, regMin * 0.85 + 18))
            : baseBlack;

        const t = Math.max(0, Math.min(1, (v - localBlack) / Math.max(40, white - localBlack)));
        const coverage = t + curveAmt * (t * t * (3 - 2 * t) - t);
        const value = Math.round(255 * Math.pow(coverage, gammaExp));

        const maxC = Math.max(d[i], d[i + 1], d[i + 2]);
        const minC = Math.min(d[i], d[i + 1], d[i + 2]);
        const chroma = maxC - minC;
        const sat = maxC > 10 ? chroma / maxC : 0;
        const color =
          filter === 'magic' && sat > 0.18
            ? Math.min(1, Math.max(0, (chroma - 28) / 38))
            : 0;
        for (let c = 0; c < 3; c++) {
          d[i + c] = value + color * (d[i + c] - v + (v - value) * 0.55);
        }
      }
    }
  } else if (filter === 'gray') {
    const normLum = new Float32Array(count);
    for (let y = 0; y < h; y++) {
      const row = y * w;
      const vNorm = y * invH;
      for (let x = 0; x < w; x++) {
        const p = row + x;
        const idx = p * 4;
        const uNorm = x * invW;
        const r = clamp255((d[idx] / sampleBilinearGrid(bgR, gw, gh, uNorm, vNorm)) * 254);
        const g = clamp255((d[idx + 1] / sampleBilinearGrid(bgG, gw, gh, uNorm, vNorm)) * 254);
        const b = clamp255((d[idx + 2] / sampleBilinearGrid(bgB, gw, gh, uNorm, vNorm)) * 254);
        normLum[p] = r * 0.299 + g * 0.587 + b * 0.114;
      }
    }
    const { p2, p75 } = computeLumPercentiles(normLum);
    const fineBlur = gaussian3x3(normLum, w, h);
    const blackPt = Math.max(14, Math.min(125, p2 + 12 + s * 34));
    const whitePt = Math.max(blackPt + 65, Math.min(242, p75 - (4 + s * 18)));
    const invSpan = 1 / Math.max(40, whitePt - blackPt);
    const gamma = 1.18 + s * 0.65;
    const usmAmt = 0.8 + s * 0.75;

    for (let p = 0; p < count; p++) {
      const idx = p * 4;
      const v = clamp255(normLum[p] + (normLum[p] - fineBlur[p]) * usmAmt);
      const t = Math.max(0, Math.min(1, (v - blackPt) * invSpan));
      const c = t >= 0.985 ? 255 : clamp255(Math.pow(t, gamma) * 255);
      d[idx] = c;
      d[idx + 1] = c;
      d[idx + 2] = c;
    }
  } else if (filter === 'lighten') {
    // Gentle shadow removal + clarity sharpening while preserving natural color photos/charts
    const blend = 0.55 + s * 0.35;
    const normLum = new Float32Array(count);
    const outR = new Float32Array(count);
    const outG = new Float32Array(count);
    const outB = new Float32Array(count);

    for (let y = 0; y < h; y++) {
      const row = y * w;
      const vNorm = y * invH;
      for (let x = 0; x < w; x++) {
        const p = row + x;
        const idx = p * 4;
        const uNorm = x * invW;
        const nr = clamp255((d[idx] / sampleBilinearGrid(bgR, gw, gh, uNorm, vNorm)) * 255);
        const ng = clamp255((d[idx + 1] / sampleBilinearGrid(bgG, gw, gh, uNorm, vNorm)) * 255);
        const nb = clamp255((d[idx + 2] / sampleBilinearGrid(bgB, gw, gh, uNorm, vNorm)) * 255);
        outR[p] = d[idx] * (1 - blend) + nr * blend;
        outG[p] = d[idx + 1] * (1 - blend) + ng * blend;
        outB[p] = d[idx + 2] * (1 - blend) + nb * blend;
        normLum[p] = outR[p] * 0.299 + outG[p] * 0.587 + outB[p] * 0.114;
      }
    }
    const fineBlur = gaussian3x3(normLum, w, h);
    const usmAmt = 0.5 + s * 0.5;
    for (let p = 0; p < count; p++) {
      const idx = p * 4;
      const delta = (normLum[p] - fineBlur[p]) * usmAmt;
      d[idx] = clamp255(outR[p] + delta);
      d[idx + 1] = clamp255(outG[p] + delta);
      d[idx + 2] = clamp255(outB[p] + delta);
    }
  }

  outCtx.putImageData(imgData, 0, 0);
  return out;
}

export function rotateCanvas90(source: HTMLCanvasElement, clockwise = true): HTMLCanvasElement {
  const out = document.createElement('canvas');
  out.width = source.height;
  out.height = source.width;
  const ctx = out.getContext('2d', { willReadFrequently: true });
  if (!ctx) return out;
  ctx.translate(out.width / 2, out.height / 2);
  ctx.rotate(clockwise ? Math.PI / 2 : -Math.PI / 2);
  ctx.drawImage(source, -source.width / 2, -source.height / 2);
  return out;
}

export function rotateCorners90CW(corners: QuadCorners): QuadCorners {
  const rot = (p: Point2D): Point2D => ({
    x: Math.max(0, Math.min(1, 1 - p.y)),
    y: Math.max(0, Math.min(1, p.x)),
  });
  return [rot(corners[3]), rot(corners[0]), rot(corners[1]), rot(corners[2])];
}
