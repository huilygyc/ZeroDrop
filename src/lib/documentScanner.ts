/**
 * Pure client-side Document Scanner computer vision engine (v1.3.1):
 * 1. Real-world Document Edge Detector:
 *    - Separable RGB Morphological Closing (erases printed text/tables so only outer paper boundary remains)
 *    - Multi-channel Color-Max Sobel + Non-Maximum Suppression + Hysteresis Canny
 *    - Gradient-Guided Polar Hough Transform (extracts top/bottom/left/right straight document edges & intersects)
 *    - Text-free Closed-Paper Segmentation + Convex Hull Quad candidate
 *    - Multi-cue Oriented Edge Coverage + Inside/Outside Color Contrast + Paper Cleanliness Scorer
 * 2. Exact 8-DOF 3x3 Projective Homography solver + bilinear perspective warp
 * 3. CamScanner-grade enhancement filters with USM sharpening + Sauvola-style adaptive B&W
 */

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
  const out = new Float32Array(w * h);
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
 * Gradient-Guided Polar Hough Transform:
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
  const thetaBins = 180;
  const diag = Math.ceil(Math.hypot(w, h));
  const rhoStep = 2;
  const rhoBins = Math.ceil((diag * 2) / rhoStep) + 2;
  const acc = new Float32Array(thetaBins * rhoBins);

  // Precompute cos/sin lookup tables
  const cosLUT = new Float32Array(thetaBins);
  const sinLUT = new Float32Array(thetaBins);
  for (let t = 0; t < thetaBins; t++) {
    const rad = (t * Math.PI) / 180;
    cosLUT[t] = Math.cos(rad);
    sinLUT[t] = Math.sin(rad);
  }

  // Each Canny edge pixel votes only near its gradient normal (±2°)
  const margin = 2;
  for (let y = margin; y < h - margin; y++) {
    const row = y * w;
    for (let x = margin; x < w - margin; x++) {
      const p = row + x;
      if (edges[p] === 0) continue;
      let deg = Math.round((Math.atan2(gyArr[p], gxArr[p]) * 180) / Math.PI);
      if (deg < 0) deg += 180;
      deg = deg % 180;
      const weight = Math.min(180, Math.max(20, mag[p]));

      for (let dt = -2; dt <= 2; dt++) {
        const tb = (deg + dt + 180) % 180;
        const rho = x * cosLUT[tb] + y * sinLUT[tb];
        const rb = Math.round((rho + diag) / rhoStep);
        if (rb >= 0 && rb < rhoBins) {
          acc[tb * rhoBins + rb] += weight * (dt === 0 ? 1 : 0.65);
        }
      }
    }
  }

  // Non-maximum suppression in (theta, rho) accumulator space
  const rawPeaks: PolarLine[] = [];
  const nmsT = 7;
  const nmsR = 6; // 12px
  for (let tb = 0; tb < thetaBins; tb++) {
    const tOff = tb * rhoBins;
    for (let rb = 1; rb < rhoBins - 1; rb++) {
      const val = acc[tOff + rb];
      if (val < 320) continue;

      let isMax = true;
      for (let dt = -nmsT; dt <= nmsT && isMax; dt++) {
        const nt = (tb + dt + 180) % 180;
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
          theta: (tb * Math.PI) / 180,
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

  for (const line of rawPeaks.slice(0, 40)) {
    const deg = (line.theta * 180) / Math.PI;
    // Horizontal-ish line: normal points near 90° (55°..125°)
    if (deg >= 55 && deg <= 125) {
      const sinT = Math.sin(line.theta);
      if (Math.abs(sinT) < 0.2) continue;
      const yMid = (line.rho - w * 0.5 * Math.cos(line.theta)) / sinT;
      if (yMid >= -h * 0.04 && yMid < h * 0.54 && topLines.length < 5) {
        topLines.push(line);
      } else if (yMid > h * 0.46 && yMid <= h * 1.04 && botLines.length < 5) {
        botLines.push(line);
      }
    } else if (deg <= 35 || deg >= 145) {
      // Vertical-ish line: normal points near 0° or 180°
      const cosT = Math.cos(line.theta);
      if (Math.abs(cosT) < 0.2) continue;
      const xMid = (line.rho - h * 0.5 * Math.sin(line.theta)) / cosT;
      if (xMid >= -w * 0.04 && xMid < w * 0.54 && leftLines.length < 5) {
        leftLines.push(line);
      } else if (xMid > w * 0.46 && xMid <= w * 1.04 && rightLines.length < 5) {
        rightLines.push(line);
      }
    }
  }

  // Add subtle image-edge fallback lines if a close-up document touches 1 border of the frame
  if (topLines.length < 2) topLines.push({ theta: Math.PI / 2, rho: 2, score: 1 });
  if (botLines.length < 2) botLines.push({ theta: Math.PI / 2, rho: h - 3, score: 1 });
  if (leftLines.length < 2) leftLines.push({ theta: 0, rho: 2, score: 1 });
  if (rightLines.length < 2) rightLines.push({ theta: 0, rho: w - 3, score: 1 });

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
          // Quick bounds check
          let inBounds = true;
          for (const pt of norm) {
            if (pt.x < -0.04 || pt.x > 1.04 || pt.y < -0.04 || pt.y > 1.04) {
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

/** Closed-image paper region candidate (works even when 1 edge is low-gradient / softly shadowed) */
function findClosedPaperCandidates(
  closedR: Float32Array,
  closedG: Float32Array,
  closedB: Float32Array,
  w: number,
  h: number
): QuadCorners[] {
  const n = w * h;

  // Estimate border background from outer 4% ring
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
    const s = lum * 0.85 - chroma * 0.65 + colDist * 0.6;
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
  const results: QuadCorners[] = [];

  for (const mult of [1.0, 0.88]) {
    const thresh = Math.max(20, Math.round(otsu * mult));
    const bin = new Uint8Array(n);
    for (let p = 0; p < n; p++) bin[p] = scoreU8[p] >= thresh ? 1 : 0;

    // Largest central connected component (BFS)
    const labels = new Int32Array(n);
    const queue = new Int32Array(n);
    let nextLabel = 1;
    let bestLabel = 0;
    let bestCompScore = -1;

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
      if (areaRatio < 0.1 || areaRatio > 0.96) continue;
      const mx = sx / area / w;
      const my = sy / area / h;
      const sc = areaRatio * (1 - Math.hypot(mx - 0.5, my - 0.5) * 0.45);
      if (sc > bestCompScore) {
        bestCompScore = sc;
        bestLabel = lbl;
      }
    }

    if (bestLabel === 0) continue;
    const boundary: Point2D[] = [];
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        const p = row + x;
        if (labels[p] !== bestLabel) continue;
        if (
          x === 0 ||
          y === 0 ||
          x === w - 1 ||
          y === h - 1 ||
          labels[p - 1] !== bestLabel ||
          labels[p + 1] !== bestLabel ||
          labels[p - w] !== bestLabel ||
          labels[p + w] !== bestLabel
        ) {
          boundary.push({ x: x / w, y: y / h });
        }
      }
    }
    if (boundary.length < 16) continue;
    const hull = convexHull(boundary);
    const q = fitQuadToHull(hull);
    if (q && isConvexQuad(q) && hasReasonableAngles(q)) {
      results.push(q);
    }
  }

  return results;
}

/**
 * Evaluates a candidate quad using:
 * 1. Oriented Canny edge continuity along ALL 4 sides (penalizes hallucinated edges!)
 * 2. Closed-image color & brightness step across all 4 edges (inside vs outside)
 * 3. Paper interior brightness & neutrality
 */
function scoreRealDocumentQuad(
  q: QuadCorners,
  edges: Uint8Array,
  gxArr: Float32Array,
  gyArr: Float32Array,
  closedR: Float32Array,
  closedG: Float32Array,
  closedB: Float32Array,
  w: number,
  h: number
): number {
  const area = quadArea(q);
  if (
    area < 0.1 ||
    area > 0.96 ||
    dist(q[0], q[1]) < 0.18 ||
    dist(q[2], q[3]) < 0.18 ||
    dist(q[0], q[3]) < 0.18 ||
    dist(q[1], q[2]) < 0.18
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
  let totalInLum = 0;
  let totalBorderStep = 0;
  const samples = 22;

  for (let sIdx = 0; sIdx < 4; sIdx++) {
    const a = q[sIdx];
    const b = q[(sIdx + 1) % 4];
    const dx = b.x - a.x;
    const dy = b.y - a.y;
    const segLen = Math.max(1e-4, Math.hypot(dx, dy));
    // Outward normal
    let nx = -dy / segLen;
    let ny = dx / segLen;
    const midX = (a.x + b.x) * 0.5;
    const midY = (a.y + b.y) * 0.5;
    if (nx * (midX - cx) + ny * (midY - cy) < 0) {
      nx = -nx;
      ny = -ny;
    }

    // Check if this side lies flush on the image border (close-up photo)
    const onImageBorder =
      (a.x < 0.025 && b.x < 0.025) ||
      (a.x > 0.975 && b.x > 0.975) ||
      (a.y < 0.025 && b.y < 0.025) ||
      (a.y > 0.975 && b.y > 0.975);

    let edgeHits = 0;
    let sideStep = 0;
    let sideColorStep = 0;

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
            if (align >= 0.82) hit = true; // within ~35° of side normal
          }
        }
      }
      if (hit) edgeHits++;

      // 2. Inside vs outside color & luminance step on text-free closed image
      const inX = Math.max(0, Math.min(w - 1, Math.round(px - nx * 6)));
      const inY = Math.max(0, Math.min(h - 1, Math.round(py - ny * 6)));
      const outX = Math.max(0, Math.min(w - 1, Math.round(px + nx * 6)));
      const outY = Math.max(0, Math.min(h - 1, Math.round(py + ny * 6)));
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
    }

    const cov = onImageBorder ? 0.35 : edgeHits / (samples - 1);
    sideCovs.push(cov);
    totalBorderStep += sideStep / (samples - 1);
    totalContrast += sideColorStep / (samples - 1);
  }

  const minCov = Math.min(...sideCovs);
  const avgCov = (sideCovs[0] + sideCovs[1] + sideCovs[2] + sideCovs[3]) * 0.25;
  const avgInLum = totalInLum / (4 * (samples - 1));
  const avgColorStep = totalContrast * 0.25;
  const avgLumStep = totalBorderStep * 0.25;

  // Reject quads with very weak edge coverage or dark non-paper interiors
  if (avgCov < 0.25 || minCov < 0.12 || avgInLum < 82) return -1;

  // Favor strong edge continuity on ALL 4 sides + real brightness/color step + solid area
  const edgeScore = avgCov * 55 + minCov * 45;
  const contrastScore = Math.min(35, avgColorStep * 0.35 + Math.max(0, avgLumStep) * 0.25);
  const areaScore = Math.sqrt(area) * 18;
  return edgeScore + contrastScore + areaScore;
}

/**
 * Full detection API returning corners, whether a genuine document was found, and confidence 0..1.
 * Pass `maxSide = 200` for real-time 10fps camera tracking, or `260` for static photo inspection.
 */
export function detectDocumentCornersDetailed(
  sourceCanvas: HTMLCanvasElement,
  maxSide = 260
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
  for (let i = 0, p = 0; p < n; i += 4, p++) {
    rRaw[p] = data[i];
    gRaw[p] = data[i + 1];
    bRaw[p] = data[i + 2];
  }

  // 1. Morphological Closing on RGB erases printed text/lines inside the paper!
  const closeR = Math.max(2, Math.min(4, Math.round(Math.min(w, h) * 0.016)));
  const cR = gaussian3x3(morphCloseChannel(rRaw, w, h, closeR), w, h);
  const cG = gaussian3x3(morphCloseChannel(gRaw, w, h, closeR), w, h);
  const cB = gaussian3x3(morphCloseChannel(bRaw, w, h, closeR), w, h);

  // 2. Multi-channel Color-Max Sobel gradient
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

      // Evaluate R, G, B gradients and keep the strongest channel (catches white-on-beige desks!)
      for (let ch = 0; ch < 3; ch++) {
        const arr = ch === 0 ? cR : ch === 1 ? cG : cB;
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

  if (nonZeroMags.length < 30) {
    return { corners: DEFAULT_INSET_CORNERS, found: false, confidence: 0 };
  }
  nonZeroMags.sort((a, b) => a - b);
  const highT = Math.max(20, nonZeroMags[Math.floor(nonZeroMags.length * 0.84)]);
  const lowT = highT * 0.42;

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

  // 4. Collect candidates from BOTH Gradient-Guided Hough 4-Line Intersection & Closed-Paper Segmentation
  const houghQuads = findHoughQuadCandidates(edges, mag, gxArr, gyArr, w, h);
  const segQuads = findClosedPaperCandidates(cR, cG, cB, w, h);
  const allCandidates = [...houghQuads, ...segQuads];

  let bestQuad: QuadCorners | null = null;
  let bestScore = -1;

  for (const cand of allCandidates) {
    const score = scoreRealDocumentQuad(cand, edges, gxArr, gyArr, cR, cG, cB, w, h);
    if (score > bestScore) {
      bestScore = score;
      bestQuad = cand;
    }
  }

  if (!bestQuad || bestScore < 42) {
    return { corners: DEFAULT_INSET_CORNERS, found: false, confidence: 0 };
  }

  return {
    corners: bestQuad,
    found: true,
    confidence: Math.max(0, Math.min(1, bestScore / 100)),
  };
}

/** Convenience wrapper returning detected QuadCorners or DEFAULT_INSET_CORNERS */
export function detectDocumentCorners(sourceCanvas: HTMLCanvasElement): QuadCorners {
  const res = detectDocumentCornersDetailed(sourceCanvas, 260);
  return res.found ? res.corners : DEFAULT_INSET_CORNERS;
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

function estimatePaperBackground(
  lum: Float32Array,
  w: number,
  h: number
): { grid: Float32Array; gw: number; gh: number } {
  const targetMax = 180;
  const ds = Math.max(2, Math.round(Math.max(w, h) / targetMax));
  const gw = Math.max(8, Math.ceil(w / ds));
  const gh = Math.max(8, Math.ceil(h / ds));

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

function clamp255(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : v;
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

  const lum = new Float32Array(count);
  for (let i = 0, p = 0; i < d.length; i += 4, p++) {
    lum[p] = d[i] * 0.299 + d[i + 1] * 0.587 + d[i + 2] * 0.114;
  }

  const { grid: bgGrid, gw, gh } = estimatePaperBackground(lum, w, h);
  const invW = 1 / Math.max(1, w - 1);
  const invH = 1 / Math.max(1, h - 1);

  if (filter === 'magic') {
    const normLum = new Float32Array(count);
    const gainBoost = 1.04 + s * 0.08;
    for (let y = 0; y < h; y++) {
      const row = y * w;
      const vNorm = y * invH;
      for (let x = 0; x < w; x++) {
        const p = row + x;
        const localBg = sampleBilinearGrid(bgGrid, gw, gh, x * invW, vNorm);
        normLum[p] = clamp255((lum[p] / localBg) * 255 * gainBoost);
      }
    }

    const blur1 = boxBlurFloat(normLum, w, h, 2);
    const usmAmount = 0.7 + s * 0.75;
    const whiteClip = 238 - s * 28;
    const blackPoint = 26 + s * 36;
    const contrast = 1.2 + s * 0.55;
    const satBoost = 1.15 + s * 0.2;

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

        const sharpDelta = (normLum[p] - blur1[p]) * usmAmount;
        r += sharpDelta;
        g += sharpDelta;
        b += sharpDelta;

        const maxC = Math.max(r, g, b);
        const minC = Math.min(r, g, b);
        const sat = maxC > 1 ? (maxC - minC) / maxC : 0;

        if (minC > whiteClip && sat < 0.2) {
          r = 255;
          g = 255;
          b = 255;
        } else {
          const span = Math.max(80, whiteClip - blackPoint);
          r = ((r - blackPoint) / span) * 255;
          g = ((g - blackPoint) / span) * 255;
          b = ((b - blackPoint) / span) * 255;

          const curLum = r * 0.299 + g * 0.587 + b * 0.114;
          r = (r - 128) * contrast + 128;
          g = (g - 128) * contrast + 128;
          b = (b - 128) * contrast + 128;
          if (sat > 0.18) {
            r = curLum + (r - curLum) * satBoost;
            g = curLum + (g - curLum) * satBoost;
            b = curLum + (b - curLum) * satBoost;
          }
        }

        d[idx] = clamp255(r);
        d[idx + 1] = clamp255(g);
        d[idx + 2] = clamp255(b);
      }
    }
  } else if (filter === 'bw' || filter === 'photocopy') {
    const normLum = new Float32Array(count);
    for (let y = 0; y < h; y++) {
      const row = y * w;
      const vNorm = y * invH;
      for (let x = 0; x < w; x++) {
        const p = row + x;
        const localBg = sampleBilinearGrid(bgGrid, gw, gh, x * invW, vNorm);
        normLum[p] = clamp255((lum[p] / localBg) * 255);
      }
    }

    const sharpBlur = boxBlurFloat(normLum, w, h, 2);
    const localMeanR = Math.max(8, Math.min(22, Math.round(Math.min(w, h) * 0.016)));
    const localMean = boxBlurFloat(normLum, w, h, localMeanR);

    const isPhotocopy = filter === 'photocopy';
    const usmAmt = isPhotocopy ? 1.15 + s * 0.7 : 0.85 + s * 0.65;
    const globalThresh = isPhotocopy ? 178 + s * 56 : 168 + s * 58;
    const localBias = isPhotocopy ? 0.9 + (s - 0.5) * 0.12 : 0.88 + (s - 0.5) * 0.14;
    const rampHalf = isPhotocopy ? 5 : 13;

    for (let p = 0; p < count; p++) {
      const idx = p * 4;
      const v = clamp255(normLum[p] + (normLum[p] - sharpBlur[p]) * usmAmt);
      const adaptiveT = Math.max(
        globalThresh * 0.82,
        Math.min(globalThresh, localMean[p] * localBias)
      );

      let outVal: number;
      if (v <= adaptiveT - rampHalf) {
        outVal = 0;
      } else if (v >= adaptiveT + rampHalf) {
        outVal = 255;
      } else {
        const t = (v - (adaptiveT - rampHalf)) / (rampHalf * 2);
        const smoothT = t * t * (3 - 2 * t);
        outVal = Math.round(smoothT * 255);
      }

      d[idx] = outVal;
      d[idx + 1] = outVal;
      d[idx + 2] = outVal;
    }
  } else if (filter === 'gray') {
    const normLum = new Float32Array(count);
    for (let y = 0; y < h; y++) {
      const row = y * w;
      const vNorm = y * invH;
      for (let x = 0; x < w; x++) {
        const p = row + x;
        const localBg = sampleBilinearGrid(bgGrid, gw, gh, x * invW, vNorm);
        normLum[p] = clamp255((lum[p] / localBg) * 254);
      }
    }
    const blur1 = boxBlurFloat(normLum, w, h, 2);
    const contrast = 1.2 + s * 0.5;
    const usmAmt = 0.55 + s * 0.45;
    for (let p = 0; p < count; p++) {
      const idx = p * 4;
      let v = normLum[p] + (normLum[p] - blur1[p]) * usmAmt;
      v = (v - 128) * contrast + 128;
      if (v > 236 - s * 16) v = 255;
      const c = clamp255(v);
      d[idx] = c;
      d[idx + 1] = c;
      d[idx + 2] = c;
    }
  } else if (filter === 'lighten') {
    const lift = 14 + s * 24;
    const contrast = 1.08 + s * 0.25;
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
