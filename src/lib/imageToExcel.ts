import JSZip from 'jszip';
import type { OcrBoxLine } from './ocr';

export interface TableGridLines {
  horizontal: number[];
  vertical: number[];
}

export interface TableRectifyResult {
  canvas: HTMLCanvasElement;
  rectified: boolean;
  wasCopied: boolean;
}

export interface TableReconstructionResult {
  rows: string[][];
  cellConfidences?: Array<Array<number | undefined>>;
  cellBoxes?: Array<Array<OcrBoxLine['box'] | undefined>>;
  colDividers: number[];
  rowDividers: number[];
  hasDetectedBorders: boolean;
  detectedBorderCount: {
    horizontal: number;
    vertical: number;
  };
}

export interface XlsxExportOptions {
  sheetName?: string;
  styleHeader?: boolean;
  freezeHeader?: boolean;
  parseNumbers?: boolean;
  zebraRows?: boolean;
}

const CJK_RE = /[\u3000-\u303f\u3040-\u30ff\u4e00-\u9fff\uff00-\uffef]/;

function median(values: number[]): number {
  if (values.length === 0) return 0;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 0 ? (sorted[mid - 1] + sorted[mid]) / 2 : sorted[mid];
}

function clusterPositions(coords: number[], maxGap: number): number[] {
  if (coords.length === 0) return [];
  const sorted = [...coords].sort((a, b) => a - b);
  const out: number[] = [];
  let sum = sorted[0];
  let count = 1;
  let prev = sorted[0];

  for (let i = 1; i < sorted.length; i++) {
    if (sorted[i] - prev <= maxGap) {
      sum += sorted[i];
      count++;
    } else {
      out.push(sum / count);
      sum = sorted[i];
      count = 1;
    }
    prev = sorted[i];
  }
  out.push(sum / count);
  return out;
}

// ── 1. Slanted Line Tracking + Perspective Auto-Rectification ────────────

interface SlantedLine {
  /** Coordinate at start axis (xTop for vertical, yLeft for horizontal) */
  start: number;
  /** Coordinate at end axis (xBottom for vertical, yRight for horizontal) */
  end: number;
  /** Midpoint coordinate */
  mid: number;
  /** Support ratio 0..1 */
  score: number;
  /** Longest contiguous span ratio 0..1 */
  runRatio: number;
}

function buildLineMaps(
  gray: Uint8Array,
  w: number,
  h: number
): { vMask: Uint8Array; hMask: Uint8Array; isLightBg: boolean } {
  // Estimate background brightness from a coarse grid sample
  const samples: number[] = [];
  const stepX = Math.max(4, Math.floor(w / 24));
  const stepY = Math.max(4, Math.floor(h / 24));
  for (let y = stepY; y < h - stepY; y += stepY) {
    const off = y * w;
    for (let x = stepX; x < w - stepX; x += stepX) {
      samples.push(gray[off + x]);
    }
  }
  samples.sort((a, b) => a - b);
  const bgLum = samples.length > 0 ? samples[Math.floor(samples.length * 0.7)] : 220;
  const isLightBg = bgLum >= 120;

  const vRaw = new Uint8Array(w * h);
  const hRaw = new Uint8Array(w * h);

  // Valley detection (darker than BOTH opposite neighbors on light paper, or brighter on dark UI):
  // Fires strongly on printed/UI table grid lines while completely ignoring paper-to-desk step edges!
  const d1 = 2;
  const d2 = 4;
  const valleyThresh = 10;

  for (let y = d2; y < h - d2; y++) {
    const rowOff = y * w;
    const up1 = (y - d1) * w;
    const dn1 = (y + d1) * w;
    const up2 = (y - d2) * w;
    const dn2 = (y + d2) * w;

    for (let x = d2; x < w - d2; x++) {
      const idx = rowOff + x;
      const g = gray[idx];

      if (isLightBg) {
        // Vertical line check: darker than left & right surroundings (also handles borders adjacent to dark shaded cells)
        const lMax = Math.max(gray[idx - d1], gray[idx - d2]);
        const rMax = Math.max(gray[idx + d1], gray[idx + d2]);
        const vMin = Math.min(lMax, rMax) - g;
        const vMax = Math.max(lMax, rMax) - g;
        if (vMin >= valleyThresh || (vMax >= 20 && vMin >= 2)) vRaw[idx] = 1;

        // Horizontal line check: darker than top & bottom surroundings
        const uMax = Math.max(gray[up1 + x], gray[up2 + x]);
        const dMax = Math.max(gray[dn1 + x], gray[dn2 + x]);
        const hMin = Math.min(uMax, dMax) - g;
        const hMax = Math.max(uMax, dMax) - g;
        if (hMin >= valleyThresh || (hMax >= 20 && hMin >= 2)) hRaw[idx] = 1;
      } else {
        const lMin = Math.min(gray[idx - d1], gray[idx - d2]);
        const rMin = Math.min(gray[idx + d1], gray[idx + d2]);
        if (g - Math.max(lMin, rMin) >= valleyThresh) vRaw[idx] = 1;

        const uMin = Math.min(gray[up1 + x], gray[up2 + x]);
        const dMin = Math.min(gray[dn1 + x], gray[dn2 + x]);
        if (g - Math.max(uMin, dMin) >= valleyThresh) hRaw[idx] = 1;
      }
    }
  }

  // Dilate vRaw horizontally by ±1px and hRaw vertically by ±1px so 1px anti-aliased slanted lines never miss a sample
  const vMask = new Uint8Array(w * h);
  const hMask = new Uint8Array(w * h);
  for (let y = 1; y < h - 1; y++) {
    const off = y * w;
    for (let x = 1; x < w - 1; x++) {
      const idx = off + x;
      if (vRaw[idx] || vRaw[idx - 1] || vRaw[idx + 1]) vMask[idx] = 1;
      if (hRaw[idx] || hRaw[idx - w] || hRaw[idx + w]) hMask[idx] = 1;
    }
  }

  return { vMask, hMask, isLightBg };
}

function detectSlantedVerticalLines(
  vMask: Uint8Array,
  w: number,
  h: number
): SlantedLine[] {
  const halfH = h * 0.5;
  const yStepCoarse = Math.max(3, Math.floor(h / 180));
  const totalCoarse = Math.floor((h - 8) / yStepCoarse);
  const maxSlope = 0.09;
  const slopeStep = 0.006;

  interface Candidate {
    mid: number;
    slope: number;
    score: number;
    runRatio: number;
  }

  const bestPerX: Candidate[] = [];

  for (let xm = 6; xm < w - 6; xm += 2) {
    let bestScore = 0;
    let bestSlope = 0;
    let bestRun = 0;

    for (let s = -maxSlope; s <= maxSlope + 1e-6; s += slopeStep) {
      let hits = 0;
      let run = 0;
      let maxRun = 0;
      let gap = 0;
      for (let y = 4; y < h - 4; y += yStepCoarse) {
        const x = Math.round(xm + s * (y - halfH));
        if (x < 1 || x >= w - 1) {
          gap++;
          if (gap > 3) run = 0;
          continue;
        }
        if (vMask[y * w + x]) {
          hits++;
          run++;
          gap = 0;
          if (run > maxRun) maxRun = run;
        } else {
          gap++;
          if (gap > 3) run = 0;
        }
      }
      const score = hits / Math.max(1, totalCoarse);
      const runRatio = maxRun / Math.max(1, totalCoarse);
      if (score > bestScore) {
        bestScore = score;
        bestSlope = s;
        bestRun = runRatio;
      }
    }

    if (bestScore >= 0.34 && bestRun >= 0.28) {
      bestPerX.push({ mid: xm, slope: bestSlope, score: bestScore, runRatio: bestRun });
    }
  }

  if (bestPerX.length === 0) return [];

  // Cluster adjacent X peaks and fine-refine each line
  bestPerX.sort((a, b) => a.mid - b.mid);
  const clusters: Candidate[][] = [];
  for (const c of bestPerX) {
    const last = clusters[clusters.length - 1];
    if (last && c.mid - last[last.length - 1].mid <= 12) {
      last.push(c);
    } else {
      clusters.push([c]);
    }
  }

  const refined: SlantedLine[] = [];
  const yStepFine = Math.max(2, Math.floor(h / 320));
  const totalFine = Math.floor((h - 8) / yStepFine);

  for (const grp of clusters) {
    grp.sort((a, b) => b.score - a.score);
    const seed = grp[0];

    let bestScore = -1;
    let bestMid = seed.mid;
    let bestSlope = seed.slope;
    let bestRun = seed.runRatio;

    for (let dx = -2; dx <= 2; dx++) {
      const xm = seed.mid + dx;
      for (let ds = -0.01; ds <= 0.0101; ds += 0.002) {
        const s = seed.slope + ds;
        let hits = 0;
        let run = 0;
        let maxRun = 0;
        let gap = 0;
        for (let y = 4; y < h - 4; y += yStepFine) {
          const x = Math.round(xm + s * (y - halfH));
          if (x < 1 || x >= w - 1) {
            gap++;
            if (gap > 4) run = 0;
            continue;
          }
          if (vMask[y * w + x]) {
            hits++;
            run++;
            gap = 0;
            if (run > maxRun) maxRun = run;
          } else {
            gap++;
            if (gap > 4) run = 0;
          }
        }
        const score = hits / Math.max(1, totalFine);
        if (score > bestScore) {
          bestScore = score;
          bestMid = xm;
          bestSlope = s;
          bestRun = maxRun / Math.max(1, totalFine);
        }
      }
    }

    if (bestScore >= 0.34 && bestRun >= 0.28) {
      refined.push({
        start: bestMid - bestSlope * halfH,
        end: bestMid + bestSlope * halfH,
        mid: bestMid,
        score: bestScore,
        runRatio: bestRun,
      });
    }
  }

  return refined;
}

function detectSlantedHorizontalLines(
  hMask: Uint8Array,
  w: number,
  h: number
): SlantedLine[] {
  const halfW = w * 0.5;
  const xStepCoarse = Math.max(3, Math.floor(w / 180));
  const totalCoarse = Math.floor((w - 8) / xStepCoarse);
  const maxSlope = 0.08;
  const slopeStep = 0.006;

  interface Candidate {
    mid: number;
    slope: number;
    score: number;
    runRatio: number;
  }

  const bestPerY: Candidate[] = [];

  for (let ym = 6; ym < h - 6; ym += 2) {
    let bestScore = 0;
    let bestSlope = 0;
    let bestRun = 0;

    for (let s = -maxSlope; s <= maxSlope + 1e-6; s += slopeStep) {
      let hits = 0;
      let run = 0;
      let maxRun = 0;
      let gap = 0;
      for (let x = 4; x < w - 4; x += xStepCoarse) {
        const y = Math.round(ym + s * (x - halfW));
        if (y < 1 || y >= h - 1) {
          gap++;
          if (gap > 3) run = 0;
          continue;
        }
        if (hMask[y * w + x]) {
          hits++;
          run++;
          gap = 0;
          if (run > maxRun) maxRun = run;
        } else {
          gap++;
          if (gap > 3) run = 0;
        }
      }
      const score = hits / Math.max(1, totalCoarse);
      const runRatio = maxRun / Math.max(1, totalCoarse);
      if (score > bestScore) {
        bestScore = score;
        bestSlope = s;
        bestRun = runRatio;
      }
    }

    if (bestScore >= 0.36 && bestRun >= 0.3) {
      bestPerY.push({ mid: ym, slope: bestSlope, score: bestScore, runRatio: bestRun });
    }
  }

  if (bestPerY.length === 0) return [];

  bestPerY.sort((a, b) => a.mid - b.mid);
  const clusters: Candidate[][] = [];
  for (const c of bestPerY) {
    const last = clusters[clusters.length - 1];
    if (last && c.mid - last[last.length - 1].mid <= 10) {
      last.push(c);
    } else {
      clusters.push([c]);
    }
  }

  const refined: SlantedLine[] = [];
  const xStepFine = Math.max(2, Math.floor(w / 320));
  const totalFine = Math.floor((w - 8) / xStepFine);

  for (const grp of clusters) {
    grp.sort((a, b) => b.score - a.score);
    const seed = grp[0];

    let bestScore = -1;
    let bestMid = seed.mid;
    let bestSlope = seed.slope;
    let bestRun = seed.runRatio;

    for (let dy = -2; dy <= 2; dy++) {
      const ym = seed.mid + dy;
      for (let ds = -0.01; ds <= 0.0101; ds += 0.002) {
        const s = seed.slope + ds;
        let hits = 0;
        let run = 0;
        let maxRun = 0;
        let gap = 0;
        for (let x = 4; x < w - 4; x += xStepFine) {
          const y = Math.round(ym + s * (x - halfW));
          if (y < 1 || y >= h - 1) {
            gap++;
            if (gap > 4) run = 0;
            continue;
          }
          if (hMask[y * w + x]) {
            hits++;
            run++;
            gap = 0;
            if (run > maxRun) maxRun = run;
          } else {
            gap++;
            if (gap > 4) run = 0;
          }
        }
        const score = hits / Math.max(1, totalFine);
        if (score > bestScore) {
          bestScore = score;
          bestMid = ym;
          bestSlope = s;
          bestRun = maxRun / Math.max(1, totalFine);
        }
      }
    }

    if (bestScore >= 0.36 && bestRun >= 0.3) {
      refined.push({
        start: bestMid - bestSlope * halfW,
        end: bestMid + bestSlope * halfW,
        mid: bestMid,
        score: bestScore,
        runRatio: bestRun,
      });
    }
  }

  return refined;
}

function intersectVH(
  vLine: SlantedLine,
  hLine: SlantedLine,
  w: number,
  h: number
): [number, number] | null {
  const sv = (vLine.end - vLine.start) / Math.max(1, h);
  const sh = (hLine.end - hLine.start) / Math.max(1, w);
  const denom = 1 - sh * sv;
  if (Math.abs(denom) < 1e-6) return null;
  const y = (hLine.start + sh * vLine.start) / denom;
  const x = vLine.start + sv * y;
  return [x, y];
}

/**
 * Solves exact 8-DOF homography mapping destination (u,v) -> source (x,y).
 */
function solveHomographyDstToSrc(
  dst: [[number, number], [number, number], [number, number], [number, number]],
  src: [[number, number], [number, number], [number, number], [number, number]]
): Float64Array | null {
  const A: number[][] = [];
  const b: number[] = [];

  for (let i = 0; i < 4; i++) {
    const [u, v] = dst[i];
    const [x, y] = src[i];
    A.push([u, v, 1, 0, 0, 0, -u * x, -v * x]);
    b.push(x);
    A.push([0, 0, 0, u, v, 1, -u * y, -v * y]);
    b.push(y);
  }

  const n = 8;
  for (let col = 0; col < n; col++) {
    let pivot = col;
    let maxVal = Math.abs(A[col][col]);
    for (let row = col + 1; row < n; row++) {
      const val = Math.abs(A[row][col]);
      if (val > maxVal) {
        maxVal = val;
        pivot = row;
      }
    }
    if (maxVal < 1e-10) return null;
    if (pivot !== col) {
      [A[col], A[pivot]] = [A[pivot], A[col]];
      [b[col], b[pivot]] = [b[pivot], b[col]];
    }

    const diag = A[col][col];
    for (let j = col; j < n; j++) A[col][j] /= diag;
    b[col] /= diag;

    for (let row = 0; row < n; row++) {
      if (row === col) continue;
      const factor = A[row][col];
      if (factor === 0) continue;
      for (let j = col; j < n; j++) A[row][j] -= factor * A[col][j];
      b[row] -= factor * b[col];
    }
  }

  return new Float64Array([b[0], b[1], b[2], b[3], b[4], b[5], b[6], b[7], 1]);
}

/**
 * Automatically detects perspective trapezoid / camera tilt on photographed paper tables
 * and warps them into a crisp 0°-aligned upright table canvas via exact 8-DOF homography.
 * Digital screenshots (skew < 5px) are returned untouched in <15ms.
 */
export function autoRectifyTableCanvas(sourceCanvas: HTMLCanvasElement): TableRectifyResult {
  const srcW = sourceCanvas.width;
  const srcH = sourceCanvas.height;
  if (srcW < 120 || srcH < 120) {
    return { canvas: sourceCanvas, rectified: false, wasCopied: false };
  }

  const maxWork = 800;
  const scale = Math.max(srcW, srcH) > maxWork ? maxWork / Math.max(srcW, srcH) : 1;
  const w = Math.max(40, Math.round(srcW * scale));
  const h = Math.max(40, Math.round(srcH * scale));

  const work = document.createElement('canvas');
  work.width = w;
  work.height = h;
  let vLines: SlantedLine[] = [];
  let hLines: SlantedLine[] = [];

  try {
    const ctx = work.getContext('2d', { willReadFrequently: true });
    if (!ctx) return { canvas: sourceCanvas, rectified: false, wasCopied: false };
    ctx.drawImage(sourceCanvas, 0, 0, w, h);
    const { data } = ctx.getImageData(0, 0, w, h);
    const gray = new Uint8Array(w * h);
    for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
      gray[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
    }

    const { vMask, hMask } = buildLineMaps(gray, w, h);
    vLines = detectSlantedVerticalLines(vMask, w, h);
    hLines = detectSlantedHorizontalLines(hMask, w, h);
  } finally {
    work.width = 0;
    work.height = 0;
  }

  if (vLines.length < 2 || hLines.length < 2) {
    return { canvas: sourceCanvas, rectified: false, wasCopied: false };
  }

  // Pick outer frame lines (leftmost/rightmost vertical, topmost/bottommost horizontal)
  const vLeft = vLines[0];
  const vRight = vLines[vLines.length - 1];
  const hTop = hLines[0];
  const hBottom = hLines[hLines.length - 1];

  const spanX = (vRight.mid - vLeft.mid) / w;
  const spanY = (hBottom.mid - hTop.mid) / h;
  if (spanX < 0.42 || spanY < 0.28) {
    return { canvas: sourceCanvas, rectified: false, wasCopied: false };
  }

  const tlW = intersectVH(vLeft, hTop, w, h);
  const trW = intersectVH(vRight, hTop, w, h);
  const brW = intersectVH(vRight, hBottom, w, h);
  const blW = intersectVH(vLeft, hBottom, w, h);
  if (!tlW || !trW || !brW || !blW) {
    return { canvas: sourceCanvas, rectified: false, wasCopied: false };
  }

  // Map back to original sourceCanvas pixels
  const tl: [number, number] = [tlW[0] / scale, tlW[1] / scale];
  const tr: [number, number] = [trW[0] / scale, trW[1] / scale];
  const br: [number, number] = [brW[0] / scale, brW[1] / scale];
  const bl: [number, number] = [blW[0] / scale, blW[1] / scale];

  // Validate convex quad inside/near image bounds
  const corners = [tl, tr, br, bl];
  for (const [cx, cy] of corners) {
    if (cx < -srcW * 0.08 || cx > srcW * 1.08 || cy < -srcH * 0.08 || cy > srcH * 1.08) {
      return { canvas: sourceCanvas, rectified: false, wasCopied: false };
    }
  }

  // Only rectify when genuine camera tilt/perspective exists (skip crisp 0° digital screenshots!)
  const maxDriftPx = Math.max(
    Math.abs(tl[0] - bl[0]),
    Math.abs(tr[0] - br[0]),
    Math.abs(tl[1] - tr[1]),
    Math.abs(bl[1] - br[1])
  );
  if (maxDriftPx < Math.max(5, Math.min(srcW, srcH) * 0.006)) {
    return { canvas: sourceCanvas, rectified: false, wasCopied: false };
  }

  const topWidth = Math.hypot(tr[0] - tl[0], tr[1] - tl[1]);
  const botWidth = Math.hypot(br[0] - bl[0], br[1] - bl[1]);
  const leftHeight = Math.hypot(bl[0] - tl[0], bl[1] - tl[1]);
  const rightHeight = Math.hypot(br[0] - tr[0], br[1] - tr[1]);

  const rawInnerW = Math.max(topWidth, botWidth);
  const rawInnerH = Math.max(leftHeight, rightHeight);
  if (rawInnerW < 100 || rawInnerH < 80) {
    return { canvas: sourceCanvas, rectified: false, wasCopied: false };
  }

  // Forward homography mapping source table quad -> upright rectangle (0,0)-(rawInnerW,rawInnerH)
  // Then project ALL 4 corners of the full original image so we NEVER crop off Column 1 or edge rows!
  const srcQuad: [[number, number], [number, number], [number, number], [number, number]] = [
    tl,
    tr,
    br,
    bl,
  ];
  const refRect: [[number, number], [number, number], [number, number], [number, number]] = [
    [0, 0],
    [rawInnerW, 0],
    [rawInnerW, rawInnerH],
    [0, rawInnerH],
  ];
  const Hfwd = solveHomographyDstToSrc(srcQuad, refRect);
  if (!Hfwd) {
    return { canvas: sourceCanvas, rectified: false, wasCopied: false };
  }

  const projectPt = (M: Float64Array, x: number, y: number): [number, number] => {
    const den = M[6] * x + M[7] * y + M[8];
    return [(M[0] * x + M[1] * y + M[2]) / den, (M[3] * x + M[4] * y + M[5]) / den];
  };

  const fullCorners = [
    projectPt(Hfwd, 0, 0),
    projectPt(Hfwd, srcW, 0),
    projectPt(Hfwd, srcW, srcH),
    projectPt(Hfwd, 0, srcH),
  ];

  // Clamp projected bounding box safely so extreme perspective corners never explode canvas size
  const minU = Math.max(-rawInnerW * 0.45, Math.min(...fullCorners.map((p) => p[0])));
  const maxU = Math.min(rawInnerW * 1.45, Math.max(...fullCorners.map((p) => p[0])));
  const minV = Math.max(-rawInnerH * 0.35, Math.min(...fullCorners.map((p) => p[1])));
  const maxV = Math.min(rawInnerH * 1.35, Math.max(...fullCorners.map((p) => p[1])));

  const fullW = Math.max(rawInnerW, maxU - minU);
  const fullH = Math.max(rawInnerH, maxV - minV);

  const isMobile = typeof window !== 'undefined' && window.innerWidth <= 768;
  const maxOutSide = isMobile ? 1700 : 2400;
  const outScale = Math.max(fullW, fullH) > maxOutSide ? maxOutSide / Math.max(fullW, fullH) : 1;

  const dstW = Math.max(120, Math.round(fullW * outScale));
  const dstH = Math.max(120, Math.round(fullH * outScale));

  const dstQuad: [[number, number], [number, number], [number, number], [number, number]] = [
    [(0 - minU) * outScale, (0 - minV) * outScale],
    [(rawInnerW - minU) * outScale, (0 - minV) * outScale],
    [(rawInnerW - minU) * outScale, (rawInnerH - minV) * outScale],
    [(0 - minU) * outScale, (rawInnerH - minV) * outScale],
  ];

  const H = solveHomographyDstToSrc(dstQuad, srcQuad);
  if (!H) {
    return { canvas: sourceCanvas, rectified: false, wasCopied: false };
  }

  const srcCtx = sourceCanvas.getContext('2d', { willReadFrequently: true });
  if (!srcCtx) return { canvas: sourceCanvas, rectified: false, wasCopied: false };
  const srcImg = srcCtx.getImageData(0, 0, srcW, srcH).data;

  const outCanvas = document.createElement('canvas');
  outCanvas.width = dstW;
  outCanvas.height = dstH;
  const outCtx = outCanvas.getContext('2d', { willReadFrequently: true });
  if (!outCtx) {
    outCanvas.width = 0;
    outCanvas.height = 0;
    return { canvas: sourceCanvas, rectified: false, wasCopied: false };
  }

  const outImg = outCtx.createImageData(dstW, dstH);
  const dst = outImg.data;
  const h0 = H[0], h1 = H[1], h2 = H[2];
  const h3 = H[3], h4 = H[4], h5 = H[5];
  const h6 = H[6], h7 = H[7];

  for (let v = 0; v < dstH; v++) {
    const rowOff = v * dstW;
    const baseX = h1 * v + h2;
    const baseY = h4 * v + h5;
    const baseZ = h7 * v + 1;

    for (let u = 0; u < dstW; u++) {
      const denom = h6 * u + baseZ;
      const sx = (h0 * u + baseX) / denom;
      const sy = (h3 * u + baseY) / denom;
      const dp = (rowOff + u) * 4;

      if (sx < 0 || sy < 0 || sx >= srcW - 1 || sy >= srcH - 1) {
        dst[dp] = 246;
        dst[dp + 1] = 246;
        dst[dp + 2] = 246;
        dst[dp + 3] = 255;
        continue;
      }

      const x0 = sx | 0;
      const y0 = sy | 0;
      const fx = sx - x0;
      const fy = sy - y0;
      const w00 = (1 - fx) * (1 - fy);
      const w10 = fx * (1 - fy);
      const w01 = (1 - fx) * fy;
      const w11 = fx * fy;

      const p00 = (y0 * srcW + x0) * 4;
      const p10 = p00 + 4;
      const p01 = p00 + srcW * 4;
      const p11 = p01 + 4;

      dst[dp] = (srcImg[p00] * w00 + srcImg[p10] * w10 + srcImg[p01] * w01 + srcImg[p11] * w11 + 0.5) | 0;
      dst[dp + 1] =
        (srcImg[p00 + 1] * w00 + srcImg[p10 + 1] * w10 + srcImg[p01 + 1] * w01 + srcImg[p11 + 1] * w11 + 0.5) | 0;
      dst[dp + 2] =
        (srcImg[p00 + 2] * w00 + srcImg[p10 + 2] * w10 + srcImg[p01 + 2] * w01 + srcImg[p11 + 2] * w11 + 0.5) | 0;
      dst[dp + 3] = 255;
    }
  }

  outCtx.putImageData(outImg, 0, 0);
  return { canvas: outCanvas, rectified: true, wasCopied: true };
}

/**
 * Gentle local illumination normalization for dim photographed paper sheets.
 * Removes uneven desk shadows & warm grey paper cast so DBNet + SVTR read faint text cleanly,
 * while automatically skipping crisp bright digital screenshots and dark-mode UIs.
 */
export function enhancePaperContrastForOcr(sourceCanvas: HTMLCanvasElement): {
  canvas: HTMLCanvasElement;
  enhanced: boolean;
} {
  const w = sourceCanvas.width;
  const h = sourceCanvas.height;
  if (w < 60 || h < 60) return { canvas: sourceCanvas, enhanced: false };

  const srcCtx = sourceCanvas.getContext('2d', { willReadFrequently: true });
  if (!srcCtx) return { canvas: sourceCanvas, enhanced: false };
  const srcData = srcCtx.getImageData(0, 0, w, h);
  const d = srcData.data;

  // Check 85th-percentile luminance to detect dim camera photos vs bright digital screenshots
  const hist = new Uint32Array(256);
  let sampleTotal = 0;
  for (let i = 0; i < d.length; i += 16) {
    const lum = (d[i] * 77 + d[i + 1] * 150 + d[i + 2] * 29) >> 8;
    hist[lum]++;
    sampleTotal++;
  }
  let acc = 0;
  let p85 = 255;
  const target85 = sampleTotal * 0.85;
  for (let v = 0; v < 256; v++) {
    acc += hist[v];
    if (acc >= target85) {
      p85 = v;
      break;
    }
  }

  // Skip already-white digital screenshots (p85 >= 242) and dark-mode UIs (p85 < 110)
  if (p85 >= 242 || p85 < 110) {
    return { canvas: sourceCanvas, enhanced: false };
  }

  // Estimate smooth local paper brightness on a coarse 48x48 grid via local 3x3 max filter
  const gw = 48;
  const gh = 48;
  const small = document.createElement('canvas');
  small.width = gw;
  small.height = gh;
  const bgUp = document.createElement('canvas');
  bgUp.width = w;
  bgUp.height = h;

  try {
    const sCtx = small.getContext('2d', { willReadFrequently: true });
    const bCtx = bgUp.getContext('2d', { willReadFrequently: true });
    if (!sCtx || !bCtx) return { canvas: sourceCanvas, enhanced: false };

    sCtx.drawImage(sourceCanvas, 0, 0, gw, gh);
    const sImg = sCtx.getImageData(0, 0, gw, gh);
    const sd = sImg.data;
    const dilated = new Uint8ClampedArray(sd.length);

    // 3x3 morphological max dilation removes text/shaded cells from background estimate
    for (let y = 0; y < gh; y++) {
      for (let x = 0; x < gw; x++) {
        let mr = 0, mg = 0, mb = 0;
        for (let dy = -2; dy <= 2; dy++) {
          const yy = Math.max(0, Math.min(gh - 1, y + dy));
          for (let dx = -2; dx <= 2; dx++) {
            const xx = Math.max(0, Math.min(gw - 1, x + dx));
            const p = (yy * gw + xx) * 4;
            if (sd[p] > mr) mr = sd[p];
            if (sd[p + 1] > mg) mg = sd[p + 1];
            if (sd[p + 2] > mb) mb = sd[p + 2];
          }
        }
        const dp = (y * gw + x) * 4;
        dilated[dp] = Math.max(100, mr);
        dilated[dp + 1] = Math.max(100, mg);
        dilated[dp + 2] = Math.max(100, mb);
        dilated[dp + 3] = 255;
      }
    }
    sCtx.putImageData(new ImageData(dilated, gw, gh), 0, 0);

    bCtx.imageSmoothingEnabled = true;
    bCtx.imageSmoothingQuality = 'high';
    bCtx.drawImage(small, 0, 0, w, h);
    const bgData = bCtx.getImageData(0, 0, w, h).data;

    const outCanvas = document.createElement('canvas');
    outCanvas.width = w;
    outCanvas.height = h;
    const outCtx = outCanvas.getContext('2d', { willReadFrequently: true });
    if (!outCtx) {
      outCanvas.width = 0;
      outCanvas.height = 0;
      return { canvas: sourceCanvas, enhanced: false };
    }
    const outImg = outCtx.createImageData(w, h);
    const od = outImg.data;

    for (let i = 0; i < d.length; i += 4) {
      // Normalize each channel against local white paper estimate + gentle contrast stretch
      const nr = (d[i] * 248) / Math.max(90, bgData[i]);
      const ng = (d[i + 1] * 248) / Math.max(90, bgData[i + 1]);
      const nb = (d[i + 2] * 248) / Math.max(90, bgData[i + 2]);
      // Gentle S-lift around midtones: pulls ink darker while keeping grey shaded cells legible
      od[i] = Math.max(0, Math.min(255, Math.round((nr - 128) * 1.16 + 132)));
      od[i + 1] = Math.max(0, Math.min(255, Math.round((ng - 128) * 1.16 + 132)));
      od[i + 2] = Math.max(0, Math.min(255, Math.round((nb - 128) * 1.16 + 132)));
      od[i + 3] = 255;
    }

    outCtx.putImageData(outImg, 0, 0);
    return { canvas: outCanvas, enhanced: true };
  } finally {
    small.width = 0;
    small.height = 0;
    bgUp.width = 0;
    bgUp.height = 0;
  }
}

/**
 * Pure-TypeScript visual ruling-line detector for table screenshots, scans, and rectified photos.
 * Uses local valley detection (shadow-immune & hatched-cell-immune) combined with an edge fallback
 * for soft color-filled header/zebra tables.
 */
export function detectTableGridLines(sourceCanvas: HTMLCanvasElement): TableGridLines {
  const srcW = sourceCanvas.width;
  const srcH = sourceCanvas.height;
  if (srcW < 40 || srcH < 40) return { horizontal: [], vertical: [] };

  const maxWorkSide = 1100;
  const scale = Math.max(srcW, srcH) > maxWorkSide ? maxWorkSide / Math.max(srcW, srcH) : 1;
  const w = Math.max(20, Math.round(srcW * scale));
  const h = Math.max(20, Math.round(srcH * scale));

  const work = document.createElement('canvas');
  work.width = w;
  work.height = h;
  try {
    const ctx = work.getContext('2d', { willReadFrequently: true });
    if (!ctx) return { horizontal: [], vertical: [] };
    ctx.drawImage(sourceCanvas, 0, 0, w, h);
    const { data } = ctx.getImageData(0, 0, w, h);

    const gray = new Uint8Array(w * h);
    for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
      gray[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
    }

    const { vMask, hMask } = buildLineMaps(gray, w, h);

    // 1. Primary Valley-Mask Contiguous-Run Projection:
    // Strictly requires a long CONTINUOUS run (never fires on scattered text baselines!)
    const minHRun = Math.max(56, Math.round(w * 0.36));
    const minVRun = Math.max(40, Math.round(h * 0.22));

    const rawH: number[] = [];
    for (let y = 2; y < h - 2; y++) {
      let run = 0;
      let bestRun = 0;
      let gap = 0;
      const off = y * w;
      for (let x = 2; x < w - 2; x++) {
        if (hMask[off + x]) {
          run++;
          gap = 0;
          if (run > bestRun) bestRun = run;
        } else {
          gap++;
          if (gap > 3) run = 0;
        }
      }
      if (bestRun >= minHRun) {
        rawH.push(y / scale);
      }
    }

    const rawV: number[] = [];
    for (let x = 2; x < w - 2; x++) {
      let run = 0;
      let bestRun = 0;
      let gap = 0;
      for (let y = 2; y < h - 2; y++) {
        if (vMask[y * w + x]) {
          run++;
          gap = 0;
          if (run > bestRun) bestRun = run;
        } else {
          gap++;
          if (gap > 5) run = 0;
        }
      }
      if (bestRun >= minVRun) {
        rawV.push(x / scale);
      }
    }

    // 2. Fallback Edge Scan for borderless zebra-striped / color-header tables where valley is absent
    const edgeThresh = 16;
    if (rawH.length === 0) {
      for (let y = 2; y < h - 2; y++) {
        let run = 0;
        let bestRun = 0;
        let gap = 0;
        const rowOff = y * w;
        const upOff = (y - 2) * w;
        const dnOff = (y + 2) * w;
        for (let x = 2; x < w - 2; x++) {
          const g = gray[rowOff + x];
          if (Math.abs(g - gray[upOff + x]) >= edgeThresh || Math.abs(g - gray[dnOff + x]) >= edgeThresh) {
            run++;
            gap = 0;
            if (run > bestRun) bestRun = run;
          } else {
            gap++;
            if (gap > 2) run = 0;
          }
        }
        if (bestRun >= minHRun) rawH.push(y / scale);
      }
    }

    if (rawV.length === 0) {
      for (let x = 2; x < w - 2; x++) {
        let run = 0;
        let bestRun = 0;
        let gap = 0;
        for (let y = 2; y < h - 2; y++) {
          const off = y * w + x;
          const g = gray[off];
          if (Math.abs(g - gray[off - 2]) >= edgeThresh || Math.abs(g - gray[off + 2]) >= edgeThresh) {
            run++;
            gap = 0;
            if (run > bestRun) bestRun = run;
          } else {
            gap++;
            if (gap > 2) run = 0;
          }
        }
        if (bestRun >= minVRun) rawV.push(x / scale);
      }
    }

    const clusterTol = Math.max(5, Math.round(7 / scale));
    const horizontal = clusterPositions(rawH, clusterTol);
    const vertical = clusterPositions(rawV, clusterTol);

    return { horizontal, vertical };
  } finally {
    work.width = 0;
    work.height = 0;
  }
}

interface NormBox {
  text: string;
  confidence: number;
  x0: number;
  y0: number;
  x1: number;
  y1: number;
  cx: number;
  cy: number;
  w: number;
  h: number;
}

function joinCellTokens(boxes: NormBox[]): string {
  if (boxes.length === 0) return '';
  if (boxes.length === 1) return boxes[0].text.trim();

  const medH = Math.max(10, median(boxes.map((b) => b.h)));
  const sorted = [...boxes].sort((a, b) => {
    if (Math.abs(a.cy - b.cy) > medH * 0.55) return a.cy - b.cy;
    return a.x0 - b.x0;
  });

  let out = '';
  for (let i = 0; i < sorted.length; i++) {
    const token = sorted[i].text.trim();
    if (!token) continue;
    if (!out) {
      out = token;
    } else {
      const prev = sorted[i - 1];
      const cur = sorted[i];
      const isNewSubLine = Math.abs(cur.cy - prev.cy) > medH * 0.55;
      const prevChar = out[out.length - 1];
      const nextChar = token[0];
      // Join wrapped CJK lines without inserting awkward spaces (e.g. "合同金额/决" + "算金额")
      if (CJK_RE.test(prevChar) && CJK_RE.test(nextChar)) {
        out += token;
      } else if (isNewSubLine && (prevChar === '/' || prevChar === '-' || nextChar === '/')) {
        out += token;
      } else {
        out += ` ${token}`;
      }
    }
  }
  return out.trim();
}

function assignIndexFromDividers(coord: number, dividers: number[]): number {
  let idx = 0;
  while (idx < dividers.length && coord >= dividers[idx]) {
    idx++;
  }
  return idx;
}

/**
 * Reconstructs a 2D table matrix from OCR bounding boxes + optional visual grid lines.
 * Supports bordered tables, three-line academic/financial tables, and borderless tables.
 */
export function reconstructTableFromOcr(
  ocrLines: OcrBoxLine[],
  imgW: number,
  imgH: number,
  gridLines?: TableGridLines | null,
  colGapSensitivity = 1.0,
  useDetectedBorders = true
): TableReconstructionResult {
  const boxes: NormBox[] = ocrLines
    .filter((l) => l.text && l.text.trim().length > 0 && l.box && l.box.length >= 4)
    .map((l) => {
      const xs = l.box.map((p) => p[0]);
      const ys = l.box.map((p) => p[1]);
      const x0 = Math.max(0, Math.min(...xs));
      const x1 = Math.min(imgW, Math.max(...xs));
      const y0 = Math.max(0, Math.min(...ys));
      const y1 = Math.min(imgH, Math.max(...ys));
      const w = Math.max(1, x1 - x0);
      const h = Math.max(1, y1 - y0);
      return {
        text: l.text.trim(),
        confidence:
          typeof l.minCharConfidence === 'number'
            ? Math.min(l.confidence, l.minCharConfidence)
            : l.confidence,
        x0,
        y0,
        x1,
        y1,
        cx: (x0 + x1) / 2,
        cy: (y0 + y1) / 2,
        w,
        h,
      };
    });

  const detectedBorderCount = {
    horizontal: gridLines?.horizontal.length ?? 0,
    vertical: gridLines?.vertical.length ?? 0,
  };

  if (boxes.length === 0) {
    return {
      rows: [],
      colDividers: [],
      rowDividers: [],
      hasDetectedBorders: false,
      detectedBorderCount,
    };
  }

  const medH = Math.max(10, median(boxes.map((b) => b.h)));
  const minX = Math.min(...boxes.map((b) => b.x0));
  const maxX = Math.max(...boxes.map((b) => b.x1));
  const minY = Math.min(...boxes.map((b) => b.y0));
  const maxY = Math.max(...boxes.map((b) => b.y1));

  // Filter visual grid lines to interior dividers that don't slice straight through lots of text centers
  const cleanInteriorV: number[] = [];
  if (useDetectedBorders && gridLines?.vertical.length) {
    for (const vx of gridLines.vertical) {
      if (vx <= minX + 4 || vx >= maxX - 4) continue;
      let crossed = 0;
      for (const b of boxes) {
        const margin = Math.min(5, b.w * 0.18);
        if (vx > b.x0 + margin && vx < b.x1 - margin) {
          crossed++;
        }
      }
      if (crossed <= Math.max(2, Math.floor(boxes.length * 0.14))) {
        cleanInteriorV.push(vx);
      }
    }
  }

  const cleanInteriorH: number[] = [];
  if (useDetectedBorders && gridLines?.horizontal.length) {
    for (const hy of gridLines.horizontal) {
      if (hy <= minY + 4 || hy >= maxY - 4) continue;
      let crossed = 0;
      for (const b of boxes) {
        const margin = Math.min(4, b.h * 0.22);
        if (hy > b.y0 + margin && hy < b.y1 - margin) {
          crossed++;
        }
      }
      if (crossed <= Math.max(2, Math.floor(boxes.length * 0.14))) {
        cleanInteriorH.push(hy);
      }
    }
  }

  // ── Step 1: Row Clustering ─────────────────────────────────────────────
  const sortedByY = [...boxes].sort((a, b) => a.cy - b.cy || a.x0 - b.x0);
  interface RowGroup {
    boxes: NormBox[];
    y0: number;
    y1: number;
    cy: number;
  }

  const clusterByY = (items: NormBox[]): RowGroup[] => {
    const groups: RowGroup[] = [];
    for (const b of items) {
      let matched: RowGroup | null = null;
      for (let i = groups.length - 1; i >= Math.max(0, groups.length - 3); i--) {
        const g = groups[i];
        const overlap = Math.min(b.y1, g.y1) - Math.max(b.y0, g.y0);
        const minH = Math.min(b.h, g.y1 - g.y0);
        const sameRow =
          (minH > 0 && overlap >= minH * 0.4) ||
          Math.abs(b.cy - g.cy) <= Math.max(7, medH * 0.52);
        if (sameRow) {
          matched = g;
          break;
        }
      }
      if (matched) {
        matched.boxes.push(b);
        matched.y0 = Math.min(matched.y0, b.y0);
        matched.y1 = Math.max(matched.y1, b.y1);
        matched.cy =
          matched.boxes.reduce((sum, item) => sum + item.cy, 0) / matched.boxes.length;
      } else {
        groups.push({ boxes: [b], y0: b.y0, y1: b.y1, cy: b.cy });
      }
    }
    return groups;
  };

  let rowGroups: RowGroup[];
  let rowDividers: number[] = [];

  if (cleanInteriorH.length >= 1) {
    const bands = new Map<number, NormBox[]>();
    for (const b of sortedByY) {
      const idx = assignIndexFromDividers(b.cy, cleanInteriorH);
      const arr = bands.get(idx);
      if (arr) arr.push(b);
      else bands.set(idx, [b]);
    }

    // Compute typical row band spacing so true full-grid tables preserve 2-line wrapped cells inside 1 row,
    // while three-line tables (huge body band with no interior row borders) still sub-cluster cleanly!
    const bandGaps: number[] = [];
    for (let i = 1; i < cleanInteriorH.length; i++) {
      bandGaps.push(cleanInteriorH[i] - cleanInteriorH[i - 1]);
    }
    const medBandSpan = bandGaps.length > 0 ? median(bandGaps) : medH * 2.2;

    rowGroups = [];
    const bandKeys = [...bands.keys()].sort((a, b) => a - b);
    for (const key of bandKeys) {
      const bandBoxes = bands.get(key)!;
      const bandTop = key === 0 ? minY : cleanInteriorH[key - 1];
      const bandBot = key < cleanInteriorH.length ? cleanInteriorH[key] : maxY;
      const bandSpan = Math.max(1, bandBot - bandTop);

      // Dense single-row band (<= 1.48x typical row height): keep 2-line wrapped cells inside this exact row!
      // Any double-height band (missing/partial divider or merged cell) falls through to Y sub-clustering!
      if (cleanInteriorH.length >= 2 && bandSpan <= Math.max(medH * 2.6, medBandSpan * 1.48)) {
        rowGroups.push({
          boxes: bandBoxes,
          y0: Math.min(...bandBoxes.map((b) => b.y0)),
          y1: Math.max(...bandBoxes.map((b) => b.y1)),
          cy: bandBoxes.reduce((s, b) => s + b.cy, 0) / bandBoxes.length,
        });
      } else {
        // Double-height band or unbordered body band (e.g., 3-line academic table): sub-cluster by Y
        rowGroups.push(...clusterByY(bandBoxes));
      }
    }

    rowDividers =
      cleanInteriorH.length >= 2 && rowGroups.length <= cleanInteriorH.length + 2
        ? [...cleanInteriorH]
        : rowGroups.slice(0, -1).map((rg, i) => (rg.y1 + rowGroups[i + 1].y0) / 2);
  } else {
    rowGroups = clusterByY(sortedByY);
    for (let i = 0; i < rowGroups.length - 1; i++) {
      rowDividers.push((rowGroups[i].y1 + rowGroups[i + 1].y0) / 2);
    }
  }

  // ── Step 2: Column Boundary Detection (Hybrid Borders + X-Occupancy Valleys) ──
  const sens = Math.max(0.35, Math.min(2.2, colGapSensitivity));
  const minGutterPx = Math.max(3, Math.round((medH * 0.65) / sens));

  const histW = Math.max(1, Math.ceil(imgW) + 1);
  const occupancy = new Uint16Array(histW);
  const totalTableSpan = Math.max(1, maxX - minX);
  const hasNarrowBoxes = rowGroups.length >= 2 && boxes.some((b) => b.w < totalTableSpan * 0.6);
  for (const b of boxes) {
    // Guard borderless column detection against a single full-width title / merged banner row spanning all columns
    if (hasNarrowBoxes && b.w >= totalTableSpan * 0.72) continue;
    const inset = Math.min(3, b.w * 0.08);
    const sx = Math.max(0, Math.floor(b.x0 + inset));
    const ex = Math.min(histW - 1, Math.ceil(b.x1 - inset));
    for (let x = sx; x <= ex; x++) {
      occupancy[x]++;
    }
  }

  const valleyMaxOcc = rowGroups.length >= 4 ? Math.max(0, Math.floor(rowGroups.length * 0.12)) : 0;
  const xStart = Math.max(0, Math.floor(minX));
  const xEnd = Math.min(histW - 1, Math.ceil(maxX));

  const valleyDividers: number[] = [];
  let inValley = false;
  let valleyStart = xStart;

  for (let x = xStart; x <= xEnd; x++) {
    const isLow = occupancy[x] <= valleyMaxOcc;
    if (isLow && !inValley) {
      inValley = true;
      valleyStart = x;
    } else if (!isLow && inValley) {
      inValley = false;
      const valleyWidth = x - valleyStart;
      if (valleyWidth >= minGutterPx && valleyStart > xStart + 2) {
        valleyDividers.push((valleyStart + x - 1) / 2);
      }
    }
  }

  // When a full visual grid is clearly detected (cleanInteriorV.length >= 3 and sensitivity is default ~1.0),
  // trust visual borders authoritatively so narrow spaces inside a wide remark column don't create false extra columns!
  const mergedCols: number[] = [...cleanInteriorV];
  const minColSpacing = Math.max(10, medH * 0.75);

  if (cleanInteriorV.length < 3 || Math.abs(sens - 1.0) > 0.15) {
    for (const vx of valleyDividers) {
      const nearExisting = mergedCols.some((existing) => Math.abs(existing - vx) < minColSpacing);
      if (!nearExisting) {
        mergedCols.push(vx);
      }
    }
  } else {
    // Even on full grid tables, still check if a wide visual column clearly hides an un-detected vertical gap
    for (const vx of valleyDividers) {
      const nearExisting = mergedCols.some((existing) => Math.abs(existing - vx) < Math.max(18, medH * 1.4));
      // Only add if strictly zero occupancy (clean empty gutter) across ALL rows
      if (!nearExisting && occupancy[Math.round(vx)] === 0) {
        mergedCols.push(vx);
      }
    }
  }
  mergedCols.sort((a, b) => a - b);

  // Fallback for borderless staggered tables
  if (mergedCols.length === 0) {
    const gapCenters: number[] = [];
    for (const rg of rowGroups) {
      const rBoxes = [...rg.boxes].sort((a, b) => a.x0 - b.x0);
      for (let i = 0; i < rBoxes.length - 1; i++) {
        const gap = rBoxes[i + 1].x0 - rBoxes[i].x1;
        if (gap >= minGutterPx * 1.15) {
          gapCenters.push((rBoxes[i].x1 + rBoxes[i + 1].x0) / 2);
        }
      }
    }
    if (gapCenters.length > 0) {
      const clustered = clusterPositions(gapCenters, Math.max(14, medH * 1.1));
      mergedCols.push(...clustered);
    }
  }

  // ── Step 3: Populate Rectangular 2D Matrix ────────────────────────────
  const rawColCount = mergedCols.length + 1;
  const grid: NormBox[][][] = rowGroups.map(() =>
    Array.from({ length: rawColCount }, () => [])
  );

  for (let r = 0; r < rowGroups.length; r++) {
    for (const b of rowGroups[r].boxes) {
      const leftCol = assignIndexFromDividers(b.x0 + Math.min(8, b.w * 0.2), mergedCols);
      const rightCol = assignIndexFromDividers(b.x1 - Math.min(8, b.w * 0.2), mergedCols);
      const colIdx =
        rightCol - leftCol >= 2
          ? leftCol
          : assignIndexFromDividers(b.cx, mergedCols);
      grid[r][Math.max(0, Math.min(rawColCount - 1, colIdx))].push(b);
    }
  }

  let rows: string[][] = grid.map((rowCells) =>
    rowCells.map((cellBoxes) => normalizeTableCellText(joinCellTokens(cellBoxes)))
  );
  let cellConfidences: Array<Array<number | undefined>> = grid.map((rowCells) =>
    rowCells.map((cellBoxes) =>
      cellBoxes.length > 0 ? Math.min(...cellBoxes.map((b) => b.confidence)) : undefined
    )
  );
  let cellBoxes: Array<Array<OcrBoxLine['box'] | undefined>> = grid.map((rowCells) =>
    rowCells.map((boxesInCell) => {
      if (boxesInCell.length === 0) return undefined;
      const bx0 = Math.min(...boxesInCell.map((b) => b.x0));
      const by0 = Math.min(...boxesInCell.map((b) => b.y0));
      const bx1 = Math.max(...boxesInCell.map((b) => b.x1));
      const by1 = Math.max(...boxesInCell.map((b) => b.y1));
      return [
        [bx0, by0],
        [bx1, by0],
        [bx1, by1],
        [bx0, by1],
      ] as OcrBoxLine['box'];
    })
  );

  // Remove completely empty columns and keep colDividers, confidences & boxes aligned
  const nonEmptyColIndices: number[] = [];
  for (let c = 0; c < rawColCount; c++) {
    if (rows.some((r) => r[c] && r[c].trim().length > 0)) {
      nonEmptyColIndices.push(c);
    }
  }
  let finalColDividers = mergedCols;
  if (nonEmptyColIndices.length > 0 && nonEmptyColIndices.length < rawColCount) {
    rows = rows.map((r) => nonEmptyColIndices.map((c) => r[c]));
    cellConfidences = cellConfidences.map((r) => nonEmptyColIndices.map((c) => r[c]));
    cellBoxes = cellBoxes.map((r) => nonEmptyColIndices.map((c) => r[c]));
    finalColDividers = [];
    for (let k = 0; k < nonEmptyColIndices.length - 1; k++) {
      const leftC = nonEmptyColIndices[k];
      const rightC = nonEmptyColIndices[k + 1];
      const leftDiv = mergedCols[leftC];
      const rightDiv = mergedCols[rightC - 1];
      if (leftDiv !== undefined && rightDiv !== undefined) {
        finalColDividers.push((leftDiv + rightDiv) / 2);
      } else if (leftDiv !== undefined) {
        finalColDividers.push(leftDiv);
      }
    }
  }

  // Remove completely empty rows while keeping confidences & boxes aligned
  const keepRowIndices: number[] = [];
  rows.forEach((r, idx) => {
    if (r.some((cell) => cell.trim().length > 0)) keepRowIndices.push(idx);
  });
  rows = keepRowIndices.map((idx) => rows[idx]);
  cellConfidences = keepRowIndices.map((idx) => cellConfidences[idx]);
  cellBoxes = keepRowIndices.map((idx) => cellBoxes[idx]);

  return {
    rows,
    cellConfidences,
    cellBoxes,
    colDividers: finalColDividers,
    rowDividers,
    hasDetectedBorders: cleanInteriorH.length > 0 || cleanInteriorV.length > 0,
    detectedBorderCount,
  };
}

/**
 * Creates a temporary canvas copy with detected thin horizontal/vertical table borders gently
 * replaced by local background pixels. Dramatically improves non-SIMD Tesseract OCR accuracy
 * on bordered tables (prevents Tesseract from misreading grid lines as "|", "[", "]").
 */
export function createBorderErasedCanvas(
  sourceCanvas: HTMLCanvasElement,
  gridLines: TableGridLines
): HTMLCanvasElement {
  const w = sourceCanvas.width;
  const h = sourceCanvas.height;
  const out = document.createElement('canvas');
  out.width = w;
  out.height = h;
  const ctx = out.getContext('2d', { willReadFrequently: true });
  if (!ctx) return out;
  ctx.drawImage(sourceCanvas, 0, 0);

  if (gridLines.horizontal.length === 0 && gridLines.vertical.length === 0) {
    return out;
  }

  const imgData = ctx.getImageData(0, 0, w, h);
  const d = imgData.data;
  const halfBand = Math.max(2, Math.min(5, Math.round(Math.max(w, h) / 280)));
  const sampleOff = halfBand + 4;

  for (const rawY of gridLines.horizontal) {
    const cy = Math.round(rawY);
    const yUp = Math.max(0, cy - sampleOff);
    const yDn = Math.min(h - 1, cy + sampleOff);
    const y0 = Math.max(0, cy - halfBand);
    const y1 = Math.min(h - 1, cy + halfBand);

    for (let x = 0; x < w; x++) {
      const pUp = (yUp * w + x) * 4;
      const pDn = (yDn * w + x) * 4;
      const lumUp = d[pUp] + d[pUp + 1] + d[pUp + 2];
      const lumDn = d[pDn] + d[pDn + 1] + d[pDn + 2];
      const src = lumUp >= lumDn ? pUp : pDn;
      const r = d[src];
      const g = d[src + 1];
      const b = d[src + 2];
      for (let y = y0; y <= y1; y++) {
        const p = (y * w + x) * 4;
        d[p] = r;
        d[p + 1] = g;
        d[p + 2] = b;
        d[p + 3] = 255;
      }
    }
  }

  for (const rawX of gridLines.vertical) {
    const cx = Math.round(rawX);
    const xL = Math.max(0, cx - sampleOff);
    const xR = Math.min(w - 1, cx + sampleOff);
    const x0 = Math.max(0, cx - halfBand);
    const x1 = Math.min(w - 1, cx + halfBand);

    for (let y = 0; y < h; y++) {
      const pL = (y * w + xL) * 4;
      const pR = (y * w + xR) * 4;
      const lumL = d[pL] + d[pL + 1] + d[pL + 2];
      const lumR = d[pR] + d[pR + 1] + d[pR + 2];
      const src = lumL >= lumR ? pL : pR;
      const r = d[src];
      const g = d[src + 1];
      const b = d[src + 2];
      for (let x = x0; x <= x1; x++) {
        const p = (y * w + x) * 4;
        d[p] = r;
        d[p + 1] = g;
        d[p + 2] = b;
        d[p + 3] = 255;
      }
    }
  }

  ctx.putImageData(imgData, 0, 0);
  return out;
}

function normalizeFullWidthDigits(str: string): string {
  return str
    .replace(/[０-９]/g, (ch) => String.fromCharCode(ch.charCodeAt(0) - 0xfee0))
    .replace(/．/g, '.')
    .replace(/－/g, '-')
    .replace(/，/g, ',');
}

function normalizeTableCellText(raw: string): string {
  let s = raw.trim();
  if (!s) return '';
  s = s.replace(/^[|｜]+|[|｜]+$/g, '').trim();
  // Remove stray spaces between adjacent Chinese characters
  s = s.replace(
    /([\u4e00-\u9fff])\s+(?=[\u4e00-\u9fff])/g,
    '$1'
  );
  // Collapse accidental spaces inside pure numeric cells (e.g. "11 000 00" -> "1100000")
  const fw = normalizeFullWidthDigits(s);
  if (/^-?[\d\s,]+(\.\d+)?%?$/.test(fw) && /\d\s+\d/.test(fw)) {
    const compact = fw.replace(/\s+/g, '');
    if (/^-?[\d,]+(\.\d+)?%?$/.test(compact)) {
      return compact;
    }
  }
  if (/^-?[\d,]+(\.\d+)?%?$/.test(fw)) {
    return fw;
  }
  return s;
}

// ── Export Helpers: .XLSX (OOXML), .CSV (UTF-8 BOM), TSV (Clipboard) ──────

function escapeXml(str: string): string {
  return str
    .replace(/[\x00-\x08\x0B\x0C\x0E-\x1F\x7F]/g, '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&apos;');
}

export function colIndexToLetters(index: number): string {
  let n = index;
  let letters = '';
  while (n >= 0) {
    letters = String.fromCharCode((n % 26) + 65) + letters;
    n = Math.floor(n / 26) - 1;
  }
  return letters;
}

function sanitizeSheetName(name: string): string {
  const cleaned = name
    .replace(/[:\\/?*[\]]/g, '_')
    .replace(/^'+|'+$/g, '')
    .trim();
  return (cleaned || 'Table').slice(0, 31);
}

function tryParseExcelNumber(raw: string): number | null {
  const trimmed = normalizeFullWidthDigits(raw.trim());
  if (!trimmed) return null;

  const isCommaNum = /^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(trimmed);
  const isPlainNum = /^-?\d+(\.\d+)?$/.test(trimmed);
  if (!isCommaNum && !isPlainNum) return null;

  const normalized = trimmed.replace(/,/g, '');
  const unsigned = normalized.startsWith('-') ? normalized.slice(1) : normalized;
  const intPart = unsigned.split('.')[0];

  if (intPart.length > 1 && intPart.startsWith('0')) return null;
  if (intPart.length >= 12) return null;

  const num = Number(normalized);
  return Number.isFinite(num) ? num : null;
}

function estimateDisplayWidth(text: string): number {
  let w = 0;
  for (const ch of text) {
    w += CJK_RE.test(ch) ? 2.15 : 1.1;
  }
  return w;
}

export async function buildXlsxBlob(
  inputRows: string[][],
  options: XlsxExportOptions = {}
): Promise<Blob> {
  const {
    sheetName = '识别表格',
    styleHeader = true,
    freezeHeader = true,
    parseNumbers = true,
    zebraRows = true,
  } = options;

  const safeSheetName = sanitizeSheetName(sheetName);
  const rows = inputRows.length > 0 ? inputRows : [['']];
  const colCount = Math.max(1, ...rows.map((r) => r.length));
  const rowCount = rows.length;

  const sharedStrings: string[] = [];
  const stringMap = new Map<string, number>();
  const internString = (val: string): number => {
    const existing = stringMap.get(val);
    if (existing !== undefined) return existing;
    const idx = sharedStrings.length;
    sharedStrings.push(val);
    stringMap.set(val, idx);
    return idx;
  };

  const colWidths = new Array<number>(colCount).fill(10);
  for (const row of rows) {
    for (let c = 0; c < colCount; c++) {
      const val = (row[c] ?? '').trim();
      if (!val) continue;
      const lines = val.split(/\r?\n/);
      const maxLineW = Math.max(...lines.map(estimateDisplayWidth));
      colWidths[c] = Math.min(50, Math.max(colWidths[c], Math.ceil(maxLineW + 3.5)));
    }
  }

  const sheetRowsXml: string[] = [];
  for (let r = 0; r < rowCount; r++) {
    const rowNum = r + 1;
    const isHeader = styleHeader && r === 0;
    const isZebra = !isHeader && zebraRows && r % 2 === 0;
    const rowHeight = isHeader ? 26 : 22;

    const cellsXml: string[] = [];
    for (let c = 0; c < colCount; c++) {
      const ref = `${colIndexToLetters(c)}${rowNum}`;
      const rawVal = rows[r][c] ?? '';
      const trimmed = rawVal.trim();

      if (!trimmed) {
        const emptyStyle = isHeader ? 1 : isZebra ? 4 : 2;
        cellsXml.push(`<c r="${ref}" s="${emptyStyle}"/>`);
        continue;
      }

      const parsedNum = parseNumbers && !isHeader ? tryParseExcelNumber(trimmed) : null;
      if (parsedNum !== null) {
        const numStyle = isZebra ? 5 : 3;
        cellsXml.push(`<c r="${ref}" s="${numStyle}"><v>${parsedNum}</v></c>`);
      } else {
        const strStyle = isHeader ? 1 : isZebra ? 4 : 2;
        const sIdx = internString(trimmed);
        cellsXml.push(`<c r="${ref}" t="s" s="${strStyle}"><v>${sIdx}</v></c>`);
      }
    }

    sheetRowsXml.push(
      `<row r="${rowNum}" ht="${rowHeight}" customHeight="1">${cellsXml.join('')}</row>`
    );
  }

  const lastRef = `${colIndexToLetters(colCount - 1)}${rowCount}`;
  const colsXml = colWidths
    .map(
      (width, i) =>
        `<col min="${i + 1}" max="${i + 1}" width="${width}" customWidth="1"/>`
    )
    .join('');

  const paneXml =
    freezeHeader && rowCount > 1
      ? '<pane ySplit="1" topLeftCell="A2" activePane="bottomLeft" state="frozen"/>'
      : '';

  const sheet1Xml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<worksheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <dimension ref="A1:${lastRef}"/>
  <sheetViews>
    <sheetView tabSelected="1" workbookViewId="0">${paneXml}</sheetView>
  </sheetViews>
  <sheetFormatPr defaultRowHeight="22"/>
  <cols>${colsXml}</cols>
  <sheetData>${sheetRowsXml.join('')}</sheetData>
</worksheet>`;

  const sharedStringsItems = sharedStrings
    .map((s) => {
      const escaped = escapeXml(s);
      const preserve = /^\s|\s$|\n/.test(s) ? ' xml:space="preserve"' : '';
      return `<si><t${preserve}>${escaped}</t></si>`;
    })
    .join('');

  const sharedStringsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<sst xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" count="${sharedStrings.length}" uniqueCount="${sharedStrings.length}">${sharedStringsItems}</sst>`;

  const stylesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<styleSheet xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main">
  <fonts count="2">
    <font>
      <sz val="11"/>
      <color rgb="FF1E293B"/>
      <name val="Microsoft YaHei"/>
    </font>
    <font>
      <b/>
      <sz val="11"/>
      <color rgb="FF0F172A"/>
      <name val="Microsoft YaHei"/>
    </font>
  </fonts>
  <fills count="4">
    <fill><patternFill patternType="none"/></fill>
    <fill><patternFill patternType="gray125"/></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFEFF6FF"/><bgColor indexed="64"/></patternFill></fill>
    <fill><patternFill patternType="solid"><fgColor rgb="FFF8FAFC"/><bgColor indexed="64"/></patternFill></fill>
  </fills>
  <borders count="3">
    <border><left/><right/><top/><bottom/><diagonal/></border>
    <border>
      <left style="thin"><color rgb="FFCBD5E1"/></left>
      <right style="thin"><color rgb="FFCBD5E1"/></right>
      <top style="thin"><color rgb="FFCBD5E1"/></top>
      <bottom style="thin"><color rgb="FFCBD5E1"/></bottom>
      <diagonal/>
    </border>
    <border>
      <left style="thin"><color rgb="FFCBD5E1"/></left>
      <right style="thin"><color rgb="FFCBD5E1"/></right>
      <top style="thin"><color rgb="FFCBD5E1"/></top>
      <bottom style="medium"><color rgb="FF93C5FD"/></bottom>
      <diagonal/>
    </border>
  </borders>
  <cellStyleXfs count="1">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0"/>
  </cellStyleXfs>
  <cellXfs count="6">
    <xf numFmtId="0" fontId="0" fillId="0" borderId="0" xfId="0"/>
    <xf numFmtId="0" fontId="1" fillId="2" borderId="2" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="center" vertical="center" wrapText="1"/>
    </xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="left" vertical="center" wrapText="1"/>
    </xf>
    <xf numFmtId="0" fontId="0" fillId="0" borderId="1" xfId="0" applyFont="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="right" vertical="center"/>
    </xf>
    <xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="left" vertical="center" wrapText="1"/>
    </xf>
    <xf numFmtId="0" fontId="0" fillId="3" borderId="1" xfId="0" applyFont="1" applyFill="1" applyBorder="1" applyAlignment="1">
      <alignment horizontal="right" vertical="center"/>
    </xf>
  </cellXfs>
  <cellStyles count="1">
    <cellStyle name="Normal" xfId="0" builtinId="0"/>
  </cellStyles>
</styleSheet>`;

  const workbookXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<workbook xmlns="http://schemas.openxmlformats.org/spreadsheetml/2006/main" xmlns:r="http://schemas.openxmlformats.org/officeDocument/2006/relationships">
  <sheets>
    <sheet name="${escapeXml(safeSheetName)}" sheetId="1" r:id="rId1"/>
  </sheets>
</workbook>`;

  const workbookRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/worksheet" Target="worksheets/sheet1.xml"/>
  <Relationship Id="rId2" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/styles" Target="styles.xml"/>
  <Relationship Id="rId3" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/sharedStrings" Target="sharedStrings.xml"/>
</Relationships>`;

  const rootRelsXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Relationships xmlns="http://schemas.openxmlformats.org/package/2006/relationships">
  <Relationship Id="rId1" Type="http://schemas.openxmlformats.org/officeDocument/2006/relationships/officeDocument" Target="xl/workbook.xml"/>
</Relationships>`;

  const contentTypesXml = `<?xml version="1.0" encoding="UTF-8" standalone="yes"?>
<Types xmlns="http://schemas.openxmlformats.org/package/2006/content-types">
  <Default Extension="rels" ContentType="application/vnd.openxmlformats-package.relationships+xml"/>
  <Default Extension="xml" ContentType="application/xml"/>
  <Override PartName="/xl/workbook.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sheet.main+xml"/>
  <Override PartName="/xl/worksheets/sheet1.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.worksheet+xml"/>
  <Override PartName="/xl/styles.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.styles+xml"/>
  <Override PartName="/xl/sharedStrings.xml" ContentType="application/vnd.openxmlformats-officedocument.spreadsheetml.sharedStrings+xml"/>
</Types>`;

  const zip = new JSZip();
  zip.file('[Content_Types].xml', contentTypesXml);
  zip.file('_rels/.rels', rootRelsXml);
  zip.file('xl/workbook.xml', workbookXml);
  zip.file('xl/_rels/workbook.xml.rels', workbookRelsXml);
  zip.file('xl/styles.xml', stylesXml);
  zip.file('xl/sharedStrings.xml', sharedStringsXml);
  zip.file('xl/worksheets/sheet1.xml', sheet1Xml);

  return zip.generateAsync({
    type: 'blob',
    mimeType: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
    compression: 'DEFLATE',
    compressionOptions: { level: 6 },
  });
}

export function buildCsvBlob(rows: string[][]): Blob {
  const escapeCell = (val: string) => {
    const clean = (val ?? '').replace(/\r?\n/g, ' ');
    if (/[",\r\n]/.test(clean)) {
      return `"${clean.replace(/"/g, '""')}"`;
    }
    return clean;
  };
  const csvBody = rows.map((row) => row.map(escapeCell).join(',')).join('\r\n');
  return new Blob(['\uFEFF' + csvBody], { type: 'text/csv;charset=utf-8' });
}

export function buildTsvText(rows: string[][]): string {
  return rows
    .map((row) =>
      row
        .map((cell) => (cell ?? '').replace(/\t/g, ' ').replace(/\r?\n/g, ' ').trim())
        .join('\t')
    )
    .join('\n');
}
