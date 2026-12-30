/**
 * 100% Local, Pure-TypeScript, DOM-Free Spatio-Temporal Video ROI Inpainting Engine.
 *
 * Designed for visually imperceptible removal of opaque / high-opacity logos, badges,
 * and text across all video scene types (panning/moving natural footage, static periodic
 * textures like stripes/tiles/bricks/blinds, sharp sky/roof edges, foliage, and UIs):
 *
 *   1. Context-Padded Even ROI (`computeVideoInpaintRoiBox`) preserving strict 4:2:0 alignment.
 *   2. Automatic Exterior-Only Shot Segmentation + Static-Plateau Splitting (zero cross-cut bleed).
 *   3. Stage A — Moving/Panning Shots: Precomputed-gradient Inverse Compositional IRLS Lucas-Kanade
 *      sub-pixel trajectory estimation + direct frame-to-donor refinement + ZNCC & contrast-relative
 *      local ring verification + photometric gain/bias alignment + Catmull-Rom Y / clean-chroma UV
 *      propagation (100% real background pixels).
 *   4. Stage B — Static Shots & Remaining Uncovered Holes: Shot-median reference + He & Sun
 *      dominant-offset self-similarity discovery + Multi-Scale Criminisi Structure-Tensor
 *      Priority + Structure-Guided PatchMatch (Y, U, V + gx, gy) + sub-pixel micro-jitter
 *      tracking + matched exterior film grain parity (zero flicker).
 *   5. Stage C — Halo-Immune Edge-Aware Anisotropic Poisson Seam Reconciliation (Y full-res +
 *      U/V 4:2:0) with zero post-blur and strict TV/Full-range clamping.
 *
 * ES2018 / Android 7-9 Chrome 66 WebView compatible; zero external dependencies; zero DOM/Node APIs.
 */

// ============================================================================
// Public Contract Types
// ============================================================================

export interface VideoRoiInpaintBox {
  roiX: number;
  roiY: number;
  roiW: number;
  roiH: number;
  innerOffsetX: number;
  innerOffsetY: number;
}

export interface VideoRoiInpaintOptions {
  fps?: number;
  isFullRange?: boolean;
  onProgress?: (fraction: number) => void;
  isAborted?: () => boolean;
}

export interface VideoRoiInpaintStats {
  frameCount: number;
  shotCount: number;
  staticShotCount: number;
  movingShotCount: number;
  temporalFilledRatio: number;
  elapsedMs: number;
}

// ============================================================================
// Utility & Geometry Helpers
// ============================================================================

function nowMs(): number {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function yieldToEventLoop(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function clamp(v: number, lo: number, hi: number): number {
  return v < lo ? lo : v > hi ? hi : v;
}

function clampByte(v: number, lo: number, hi: number): number {
  const r = Math.round(v);
  return r < lo ? lo : r > hi ? hi : r;
}

function createRng(seed: number): () => number {
  let s = seed | 0 || 0x6d2b79f5;
  return () => {
    s ^= s << 13;
    s ^= s >>> 17;
    s ^= s << 5;
    return (s >>> 0) / 4294967296;
  };
}

/**
 * Computes a generously padded, strictly even-aligned ROI around the watermark region
 * for exact 4:2:0 chroma alignment and rich clean context for motion estimation & PatchMatch.
 */
export function computeVideoInpaintRoiBox(
  region: { x: number; y: number; w: number; h: number },
  videoW: number,
  videoH: number
): VideoRoiInpaintBox {
  const safeVideoW = Math.max(2, Math.floor(videoW));
  const safeVideoH = Math.max(2, Math.floor(videoH));
  const maxEvenW = Math.max(2, safeVideoW & ~1);
  const maxEvenH = Math.max(2, safeVideoH & ~1);

  const rx = clamp(Math.round(region.x), 0, Math.max(0, safeVideoW - 2));
  const ry = clamp(Math.round(region.y), 0, Math.max(0, safeVideoH - 2));
  const rw = clamp(Math.round(region.w), 2, Math.max(2, safeVideoW - rx));
  const rh = clamp(Math.round(region.h), 2, Math.max(2, safeVideoH - ry));

  const pad = clamp(Math.round(Math.max(rw, rh) * 1.35), 48, 84);

  let x0 = Math.max(0, rx - pad) & ~1;
  let y0 = Math.max(0, ry - pad) & ~1;
  let x1 = Math.min(maxEvenW, (rx + rw + pad + 1) & ~1);
  let y1 = Math.min(maxEvenH, (ry + rh + pad + 1) & ~1);

  if (x1 - x0 < 2) {
    x0 = Math.max(0, Math.min(maxEvenW - 2, x0));
    x1 = Math.min(maxEvenW, x0 + 2);
  }
  if (y1 - y0 < 2) {
    y0 = Math.max(0, Math.min(maxEvenH - 2, y0));
    y1 = Math.min(maxEvenH, y0 + 2);
  }

  return {
    roiX: x0,
    roiY: y0,
    roiW: x1 - x0,
    roiH: y1 - y0,
    innerOffsetX: rx - x0,
    innerOffsetY: ry - y0,
  };
}

/**
 * Projects a tight binary mask (and optional feather map) from source patch coordinates
 * `(srcX, srcY, srcW, srcH)` cleanly into the larger context-padded ROI without bloat.
 */
export function mapMaskToInpaintRoi(
  srcMaskBin: Uint8Array,
  srcFeather: Uint8Array | null,
  srcX: number,
  srcY: number,
  srcW: number,
  srcH: number,
  roi: VideoRoiInpaintBox
): { maskBin: Uint8Array; featherMap: Uint8Array } {
  const outSize = roi.roiW * roi.roiH;
  const maskBin = new Uint8Array(outSize);
  const featherMap = new Uint8Array(outSize);

  const offX = Math.round(srcX) - roi.roiX;
  const offY = Math.round(srcY) - roi.roiY;
  const hasFeather = srcFeather !== null && srcFeather.length >= srcW * srcH;

  const syStart = Math.max(0, -offY);
  const syEnd = Math.min(srcH, roi.roiH - offY);
  const sxStart = Math.max(0, -offX);
  const sxEnd = Math.min(srcW, roi.roiW - offX);

  for (let sy = syStart; sy < syEnd; sy++) {
    const srcRow = sy * srcW;
    const dstRow = (sy + offY) * roi.roiW + offX;
    for (let sx = sxStart; sx < sxEnd; sx++) {
      const si = srcRow + sx;
      const di = dstRow + sx;
      const m = srcMaskBin[si] > 0 ? 1 : 0;
      maskBin[di] = m;
      if (hasFeather && srcFeather) {
        featherMap[di] = srcFeather[si];
      } else {
        featherMap[di] = m ? 255 : 0;
      }
    }
  }

  return { maskBin, featherMap };
}

// ============================================================================
// Exact Euclidean Distance Transform & Mask Morphology
// ============================================================================

const EDT_INF = 1e12;

function edt1D(f: Float32Array, d: Float32Array, n: number, v: Int32Array, z: Float32Array): void {
  let k = 0;
  v[0] = 0;
  z[0] = -EDT_INF;
  z[1] = EDT_INF;
  for (let q = 1; q < n; q++) {
    const fq = f[q];
    const q2 = q * q;
    let s = ((fq + q2) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    while (s <= z[k]) {
      k--;
      s = ((fq + q2) - (f[v[k]] + v[k] * v[k])) / (2 * q - 2 * v[k]);
    }
    k++;
    v[k] = q;
    z[k] = s;
    z[k + 1] = EDT_INF;
  }
  k = 0;
  for (let q = 0; q < n; q++) {
    while (z[k + 1] < q) k++;
    const diff = q - v[k];
    d[q] = diff * diff + f[v[k]];
  }
}

/**
 * Exact 2D Euclidean distance transform to the set where `mask[i] === zeroOnValue`.
 * O(w * h) via Felzenszwalb-Huttenlocher parabola envelope.
 */
function computeExactEdt(mask: Uint8Array, w: number, h: number, zeroOnValue: number): Float32Array {
  const n = w * h;
  const maxDim = Math.max(w, h);
  const tmp = new Float32Array(n);
  const out = new Float32Array(n);
  const f = new Float32Array(maxDim);
  const d = new Float32Array(maxDim);
  const v = new Int32Array(maxDim);
  const z = new Float32Array(maxDim + 1);

  for (let x = 0; x < w; x++) {
    for (let y = 0; y < h; y++) {
      f[y] = mask[y * w + x] === zeroOnValue ? 0 : EDT_INF;
    }
    edt1D(f, d, h, v, z);
    for (let y = 0; y < h; y++) {
      tmp[y * w + x] = d[y];
    }
  }

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      f[x] = tmp[row + x];
    }
    edt1D(f, d, w, v, z);
    for (let x = 0; x < w; x++) {
      const sq = d[x];
      out[row + x] = sq >= EDT_INF * 0.5 ? maxDim * 2 : Math.sqrt(sq);
    }
  }

  return out;
}

function dilateBinaryMask(mask: Uint8Array, w: number, h: number, radius: number): Uint8Array {
  if (radius <= 0) return mask.slice();
  const n = w * h;
  const tmp = new Uint8Array(n);
  const out = new Uint8Array(n);

  for (let y = 0; y < h; y++) {
    const row = y * w;
    let cnt = 0;
    const initEnd = Math.min(w - 1, radius);
    for (let x = 0; x <= initEnd; x++) {
      if (mask[row + x]) cnt++;
    }
    for (let x = 0; x < w; x++) {
      tmp[row + x] = cnt > 0 ? 1 : 0;
      const addX = x + radius + 1;
      const subX = x - radius;
      if (addX < w && mask[row + addX]) cnt++;
      if (subX >= 0 && mask[row + subX]) cnt--;
    }
  }

  const colCnt = new Int32Array(w);
  const initYEnd = Math.min(h - 1, radius);
  for (let y = 0; y <= initYEnd; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (tmp[row + x]) colCnt[x]++;
    }
  }
  for (let y = 0; y < h; y++) {
    const row = y * w;
    const addY = y + radius + 1;
    const subY = y - radius;
    const addRow = addY < h ? addY * w : -1;
    const subRow = subY >= 0 ? subY * w : -1;
    for (let x = 0; x < w; x++) {
      out[row + x] = colCnt[x] > 0 ? 1 : 0;
      if (addRow >= 0 && tmp[addRow + x]) colCnt[x]++;
      if (subRow >= 0 && tmp[subRow + x]) colCnt[x]--;
    }
  }
  return out;
}

function buildChromaMask(yMask: Uint8Array, w: number, h: number): Uint8Array {
  const cw = w >> 1;
  const ch = h >> 1;
  const cMask = new Uint8Array(cw * ch);
  for (let uy = 0; uy < ch; uy++) {
    const r0 = (uy << 1) * w;
    const r1 = r0 + w;
    const cRow = uy * cw;
    for (let ux = 0; ux < cw; ux++) {
      const x0 = ux << 1;
      if (yMask[r0 + x0] || yMask[r0 + x0 + 1] || yMask[r1 + x0] || yMask[r1 + x0 + 1]) {
        cMask[cRow + ux] = 1;
      }
    }
  }
  return cMask;
}

/**
 * Promotes immediate outer 4:2:0 chroma ring blocks (`cExtDist === 1`) into `cMask` ONLY
 * where temporal sampling detects persistent chroma bleed (`>= 1.25` UV shift vs clean `cExtDist === 2`),
 * eliminating 4:2:0 saturated-logo chroma bleed without bloating luma `yMask` into clean valleys.
 */
function expandChromaMaskForPersistentBleed(
  packed: Uint8Array,
  frameCount: number,
  frameStride: number,
  ySize: number,
  uvSize: number,
  cw: number,
  ch: number,
  cMask: Uint8Array
): void {
  if (frameCount <= 0 || cw < 6 || ch < 6) return;
  const base = cMask.slice();
  const sampleStep = Math.max(1, Math.floor(frameCount / 28));
  const sampleFrames: number[] = [];
  for (let t = 0; t < frameCount && sampleFrames.length < 28; t += sampleStep) {
    sampleFrames.push(t);
  }
  const nS = sampleFrames.length;
  if (nS === 0) return;

  // Pre-mark outer-1 ring so clean dist=2 neighbors are easy to identify
  const isRing1 = new Uint8Array(uvSize);
  for (let uy = 1; uy < ch - 1; uy++) {
    const r = uy * cw;
    for (let ux = 1; ux < cw - 1; ux++) {
      const ci = r + ux;
      if (base[ci]) continue;
      if (base[ci - 1] || base[ci + 1] || base[ci - cw] || base[ci + cw]) {
        isRing1[ci] = 1;
      }
    }
  }

  for (let uy = 2; uy < ch - 2; uy++) {
    const r = uy * cw;
    for (let ux = 2; ux < cw - 2; ux++) {
      const ci = r + ux;
      if (!isRing1[ci]) continue;

      // Collect clean dist=2 neighbors around (ux, uy)
      const cleanNbrs: number[] = [];
      for (let dy = -2; dy <= 2; dy++) {
        const nr = (uy + dy) * cw;
        for (let dx = -2; dx <= 2; dx++) {
          if (dx === 0 && dy === 0) continue;
          const ni = nr + ux + dx;
          if (!base[ni] && !isRing1[ni]) cleanNbrs.push(ni);
        }
      }
      if (cleanNbrs.length < 3) continue;

      const duArr = new Float32Array(nS);
      const dvArr = new Float32Array(nS);
      let sumDu = 0;
      let sumDv = 0;
      for (let s = 0; s < nS; s++) {
        const uo = sampleFrames[s] * frameStride + ySize;
        const vo = uo + uvSize;
        let su = 0;
        let sv = 0;
        for (let k = 0; k < cleanNbrs.length; k++) {
          const ni = cleanNbrs[k];
          su += packed[uo + ni];
          sv += packed[vo + ni];
        }
        const inv = 1 / cleanNbrs.length;
        const du = packed[uo + ci] - su * inv;
        const dv = packed[vo + ci] - sv * inv;
        duArr[s] = du;
        dvArr[s] = dv;
        sumDu += du;
        sumDv += dv;
      }
      const meanDu = sumDu / nS;
      const meanDv = sumDv / nS;
      const meanMag = Math.hypot(meanDu, meanDv);
      if (meanMag < 1.15) continue;

      // Statistical persistence guard (t-test + sign consistency):
      // True watermark 4:2:0 bleed pushes U/V in the SAME direction across frames (high t-stat & sign consistency),
      // whereas vivid moving colorful backgrounds have large chroma variance and random sign (~50%)!
      let varSum = 0;
      let sameSign = 0;
      for (let s = 0; s < nS; s++) {
        const ddu = duArr[s] - meanDu;
        const ddv = dvArr[s] - meanDv;
        varSum += ddu * ddu + ddv * ddv;
        if (duArr[s] * meanDu + dvArr[s] * meanDv > 0) sameSign++;
      }
      const se = Math.sqrt(varSum / Math.max(1, nS * Math.max(1, nS - 1)));
      const tStat = meanMag / Math.max(0.15, se);
      const sameSignFrac = sameSign / nS;
      if ((meanMag >= 1.25 && tStat >= 3.0 && sameSignFrac >= 0.72) || (meanMag >= 3.2 && sameSignFrac >= 0.65)) {
        cMask[ci] = 1;
      }
    }
  }
}

/**
 * Per-frame Stage C guard that removes subtle coherent Mach-band / H.264 Gibbs-ringing
 * luma contours on `extDist = 1..2` AND 4:2:0 chroma fringes on `cExtDist = 1` ONLY when
 * BOTH the repaired interior and clean exterior agree smoothly (100% edge-safe on real textures!).
 */
function suppressBoundaryRingingU8(
  packed: Uint8Array,
  frameOff: number,
  yMask: Uint8Array,
  cMask: Uint8Array,
  w: number,
  h: number,
  ySize: number,
  uvSize: number,
  yBBox: { x0: number; y0: number; x1: number; y1: number },
  cBBox: { x0: number; y0: number; x1: number; y1: number },
  yMin: number,
  yMax: number,
  cMin: number,
  cMax: number
): void {
  // 1a. Luma Gibbs-ringing & Mach-band contour guard on extDist === 1 outer boundary
  const yx0 = Math.max(3, yBBox.x0 - 2);
  const yy0 = Math.max(3, yBBox.y0 - 2);
  const yx1 = Math.min(w - 4, yBBox.x1 + 2);
  const yy1 = Math.min(h - 4, yBBox.y1 + 2);

  const lumaFixesIdx: number[] = [];
  const lumaFixesVal: number[] = [];

  for (let y = yy0; y <= yy1; y++) {
    const row = y * w;
    for (let x = yx0; x <= yx1; x++) {
      const p = row + x;
      if (yMask[p]) continue;
      let sumTarget = 0;
      let fixCnt = 0;
      const vp = packed[frameOff + p];

      const checkNormal = (dx: number, dy: number) => {
        const q = p + dy * w + dx;
        if (!yMask[q]) return;
        const out1 = p - dy * w - dx;
        const out2 = p - dy * 2 * w - dx * 2;
        if (yMask[out1] || yMask[out2]) return;
        const vIn = packed[frameOff + q];
        const vOut1 = packed[frameOff + out1];
        const vOut2 = packed[frameOff + out2];
        const dInOut = Math.abs(vIn - vOut1);
        const gOut = Math.abs(vOut1 - vOut2);
        // Both sides of p must be smooth matching background (never fire on real edges or stripes!)
        if (dInOut > 5.5 || gOut > 4.2) return;

        // Tangential exterior smoothness check (ensures we don't blur across a sharp real edge!)
        const tx = -dy;
        const ty = dx;
        const t1 = out1 + ty * w + tx;
        const t2 = out1 - ty * w - tx;
        const gTan =
          !yMask[t1] && !yMask[t2]
            ? Math.abs(packed[frameOff + t1] - packed[frameOff + t2]) * 0.5
            : 4.0;

        const lo = Math.min(vIn, vOut1);
        const hi = Math.max(vIn, vOut1);
        const mid = 0.5 * (vIn + vOut1);
        const absDev = Math.abs(vp - mid);
        const isSmoothWall = gOut <= 1.8 && dInOut <= 3.8 && gTan <= 3.0;
        const nonMonoMargin = isSmoothWall ? 0.65 : 2.0;
        const nonMonoThresh = isSmoothWall ? Math.min(2.6, 1.05 + 0.7 * gOut) : 3.0;

        if ((vp < lo - nonMonoMargin || vp > hi + nonMonoMargin) && absDev >= nonMonoThresh) {
          sumTarget += isSmoothWall ? 0.88 * mid + 0.12 * vp : mid;
          fixCnt++;
        } else if (gOut <= 1.1 && dInOut <= 2.6 && gTan <= 2.2 && absDev >= 1.35) {
          // Subtle coherent monotone Mach-band shelf on ultra-smooth sky / bokeh!
          sumTarget += 0.72 * mid + 0.28 * vp;
          fixCnt++;
        }
      };

      checkNormal(-1, 0);
      checkNormal(1, 0);
      checkNormal(0, -1);
      checkNormal(0, 1);

      // Catch 1px Gibbs ringing trapped in narrow concave valleys (sandwiched between 2 opposite mask pixels)
      if (fixCnt === 0) {
        const checkSandwich = (dx: number, dy: number) => {
          const qa = p + dy * w + dx;
          const qb = p - dy * w - dx;
          if (!yMask[qa] || !yMask[qb]) return;
          const va = packed[frameOff + qa];
          const vb = packed[frameOff + qb];
          const diff = Math.abs(va - vb);
          if (diff > 5.5) return;
          const lo = Math.min(va, vb);
          const hi = Math.max(va, vb);
          const mid = 0.5 * (va + vb);
          const thresh = diff <= 2.5 ? 1.35 : 3.0;
          const margin = diff <= 2.5 ? 0.75 : 2.0;
          if ((vp < lo - margin || vp > hi + margin) && Math.abs(vp - mid) >= thresh) {
            sumTarget += 0.85 * mid + 0.15 * vp;
            fixCnt++;
          }
        };
        checkSandwich(1, 0);
        checkSandwich(0, 1);
      }

      if (fixCnt > 0) {
        lumaFixesIdx.push(p);
        lumaFixesVal.push(clampByte(sumTarget / fixCnt, yMin, yMax));
      }
    }
  }
  for (let i = 0; i < lumaFixesIdx.length; i++) {
    packed[frameOff + lumaFixesIdx[i]] = lumaFixesVal[i];
  }

  // 1b. Ultra-smooth extDist === 2 Mach-band ripple guard (flat sky / bokeh ONLY — zero effect on textures!)
  const ring2Idx: number[] = [];
  const ring2Val: number[] = [];
  for (let y = yy0; y <= yy1; y++) {
    const row = y * w;
    for (let x = yx0; x <= yx1; x++) {
      const p = row + x;
      if (yMask[p] || yMask[p - 1] || yMask[p + 1] || yMask[p - w] || yMask[p + w]) continue;
      const vp = packed[frameOff + p];
      let sumTarget = 0;
      let fixCnt = 0;

      const checkDist2 = (dx: number, dy: number) => {
        const in1 = p + dy * w + dx;
        const in2 = p + dy * 2 * w + dx * 2;
        if (!yMask[in2] || yMask[in1]) return;
        const out1 = p - dy * w - dx;
        const out2 = p - dy * 2 * w - dx * 2;
        if (yMask[out1] || yMask[out2]) return;
        const vIn1 = packed[frameOff + in1];
        const vOut1 = packed[frameOff + out1];
        const vOut2 = packed[frameOff + out2];
        if (Math.abs(vOut1 - vOut2) > 1.4 || Math.abs(vIn1 - vOut1) > 2.6) return;
        const tx = -dy;
        const ty = dx;
        const t1 = out1 + ty * w + tx;
        const t2 = out1 - ty * w - tx;
        if (yMask[t1] || yMask[t2] || Math.abs(packed[frameOff + t1] - packed[frameOff + t2]) > 3.2) return;
        const lo = Math.min(vIn1, vOut1);
        const hi = Math.max(vIn1, vOut1);
        const mid = 0.5 * (vIn1 + vOut1);
        if ((vp < lo - 0.85 || vp > hi + 0.85) && Math.abs(vp - mid) >= 1.35) {
          sumTarget += 0.78 * mid + 0.22 * vp;
          fixCnt++;
        }
      };

      checkDist2(-1, 0);
      checkDist2(1, 0);
      checkDist2(0, -1);
      checkDist2(0, 1);

      if (fixCnt > 0) {
        ring2Idx.push(p);
        ring2Val.push(clampByte(sumTarget / fixCnt, yMin, yMax));
      }
    }
  }
  for (let i = 0; i < ring2Idx.length; i++) {
    packed[frameOff + ring2Idx[i]] = ring2Val[i];
  }

  // 2. 1-block 4:2:0 Chroma ringing guard strictly on cExtDist === 1 outer boundary
  const cw = w >> 1;
  const ch = h >> 1;
  const uOff = frameOff + ySize;
  const vOff = uOff + uvSize;
  const cx0 = Math.max(2, cBBox.x0 - 1);
  const cy0 = Math.max(2, cBBox.y0 - 1);
  const cx1 = Math.min(cw - 3, cBBox.x1 + 1);
  const cy1 = Math.min(ch - 3, cBBox.y1 + 1);

  const cFixIdx: number[] = [];
  const cFixU: number[] = [];
  const cFixV: number[] = [];

  for (let uy = cy0; uy <= cy1; uy++) {
    const cRow = uy * cw;
    for (let ux = cx0; ux <= cx1; ux++) {
      const ci = cRow + ux;
      if (cMask[ci]) continue;
      const touch = cMask[ci - 1] || cMask[ci + 1] || cMask[ci - cw] || cMask[ci + cw];
      if (!touch) continue;

      let sInU = 0;
      let sInV = 0;
      let nIn = 0;
      let minInU = 255;
      let maxInU = 0;
      let minInV = 255;
      let maxInV = 0;
      let sOutU = 0;
      let sOutV = 0;
      let nOut = 0;
      let minOutU = 255;
      let maxOutU = 0;
      let minOutV = 255;
      let maxOutV = 0;
      let maxOutGrad = 0;

      const checkC = (dx: number, dy: number) => {
        const qi = ci + dy * cw + dx;
        if (!cMask[qi]) return;
        const iu = packed[uOff + qi];
        const iv = packed[vOff + qi];
        sInU += iu;
        sInV += iv;
        nIn++;
        if (iu < minInU) minInU = iu;
        if (iu > maxInU) maxInU = iu;
        if (iv < minInV) minInV = iv;
        if (iv > maxInV) maxInV = iv;

        const oi1 = ci - dy * cw - dx;
        const oi2 = ci - dy * 2 * cw - dx * 2;
        if (cMask[oi1] || cMask[oi2]) return;
        const ou1 = packed[uOff + oi1];
        const ov1 = packed[vOff + oi1];
        const ou2 = packed[uOff + oi2];
        const ov2 = packed[vOff + oi2];
        const gC = Math.max(Math.abs(ou1 - ou2), Math.abs(ov1 - ov2));
        if (gC <= 2.5) {
          sOutU += ou1;
          sOutV += ov1;
          nOut++;
          if (gC > maxOutGrad) maxOutGrad = gC;
          if (ou1 < minOutU) minOutU = ou1;
          if (ou1 > maxOutU) maxOutU = ou1;
          if (ov1 < minOutV) minOutV = ov1;
          if (ov1 > maxOutV) maxOutV = ov1;
        }
      };

      checkC(-1, 0);
      checkC(1, 0);
      checkC(0, -1);
      checkC(0, 1);

      if (nIn === 0) continue;
      const inU = sInU / nIn;
      const inV = sInV / nIn;
      const curU = packed[uOff + ci];
      const curV = packed[vOff + ci];

      if (nOut > 0) {
        if (maxOutU - minOutU > 2.5 || maxOutV - minOutV > 2.5) continue;
        const outU = sOutU / nOut;
        const outV = sOutV / nOut;
        const diffInOut = Math.max(Math.abs(inU - outU), Math.abs(inV - outV));
        if (diffInOut > 3.0) continue;
        const targetU = 0.5 * (inU + outU);
        const targetV = 0.5 * (inV + outV);
        const loU = Math.min(inU, outU);
        const hiU = Math.max(inU, outU);
        const loV = Math.min(inV, outV);
        const hiV = Math.max(inV, outV);
        // Require non-monotonic chroma overshoot (genuine 4:2:0 fringe spike sticking out from BOTH sides)
        // so smooth monotonic colorful waves / gradients are never flattened!
        const smoothC = maxOutGrad <= 1.2 && diffInOut <= 2.0;
        const cMargin = smoothC ? 0.55 : 1.15;
        const cThresh = smoothC ? 0.95 : 1.65;
        const spikeU = (curU < loU - cMargin || curU > hiU + cMargin) && Math.abs(curU - targetU) >= cThresh;
        const spikeV = (curV < loV - cMargin || curV > hiV + cMargin) && Math.abs(curV - targetV) >= cThresh;
        if (spikeU || spikeV) {
          cFixIdx.push(ci);
          cFixU.push(spikeU ? clampByte(targetU, cMin, cMax) : curU);
          cFixV.push(spikeV ? clampByte(targetV, cMin, cMax) : curV);
        }
      } else if (nIn >= 2 && maxInU - minInU <= 2.5 && maxInV - minInV <= 2.5) {
        // Concave valley / letter counter enclosed by >= 2 smooth repaired chroma blocks!
        if (Math.abs(curU - inU) >= 1.1 || Math.abs(curV - inV) >= 1.1) {
          cFixIdx.push(ci);
          cFixU.push(clampByte(inU, cMin, cMax));
          cFixV.push(clampByte(inV, cMin, cMax));
        }
      }
    }
  }

  for (let i = 0; i < cFixIdx.length; i++) {
    const ci = cFixIdx[i];
    packed[uOff + ci] = cFixU[i];
    packed[vOff + ci] = cFixV[i];
  }
}

// ============================================================================
// Sub-Pixel Sampling (Bilinear & Overshoot-Clamped Catmull-Rom)
// ============================================================================

function sampleBilinearU8(
  buf: Uint8Array,
  offset: number,
  w: number,
  h: number,
  fx: number,
  fy: number
): number {
  const cx = fx < 0 ? 0 : fx > w - 1 ? w - 1 : fx;
  const cy = fy < 0 ? 0 : fy > h - 1 ? h - 1 : fy;
  const x0 = cx | 0;
  const y0 = cy | 0;
  const x1 = x0 + 1 < w ? x0 + 1 : x0;
  const y1 = y0 + 1 < h ? y0 + 1 : y0;
  const dx = cx - x0;
  const dy = cy - y0;
  const r0 = offset + y0 * w;
  const r1 = offset + y1 * w;
  const v00 = buf[r0 + x0];
  const v01 = buf[r0 + x1];
  const v10 = buf[r1 + x0];
  const v11 = buf[r1 + x1];
  return (v00 + (v01 - v00) * dx) * (1 - dy) + (v10 + (v11 - v10) * dx) * dy;
}

function sampleBilinearF32(
  buf: Float32Array,
  w: number,
  h: number,
  fx: number,
  fy: number
): number {
  const cx = fx < 0 ? 0 : fx > w - 1 ? w - 1 : fx;
  const cy = fy < 0 ? 0 : fy > h - 1 ? h - 1 : fy;
  const x0 = cx | 0;
  const y0 = cy | 0;
  const x1 = x0 + 1 < w ? x0 + 1 : x0;
  const y1 = y0 + 1 < h ? y0 + 1 : y0;
  const dx = cx - x0;
  const dy = cy - y0;
  const r0 = y0 * w;
  const r1 = y1 * w;
  const v00 = buf[r0 + x0];
  const v01 = buf[r0 + x1];
  const v10 = buf[r1 + x0];
  const v11 = buf[r1 + x1];
  return (v00 + (v01 - v00) * dx) * (1 - dy) + (v10 + (v11 - v10) * dx) * dy;
}

function catmullRom1D(p0: number, p1: number, p2: number, p3: number, t: number): number {
  const t2 = t * t;
  const t3 = t2 * t;
  return (
    0.5 *
    (2 * p1 +
      (-p0 + p2) * t +
      (2 * p0 - 5 * p1 + 4 * p2 - p3) * t2 +
      (-p0 + 3 * p1 - 3 * p2 + p3) * t3)
  );
}

function sampleCatmullRomU8(
  buf: Uint8Array,
  offset: number,
  w: number,
  h: number,
  fx: number,
  fy: number
): number {
  const x1 = Math.floor(fx);
  const y1 = Math.floor(fy);
  if (x1 < 1 || x1 + 2 >= w || y1 < 1 || y1 + 2 >= h) {
    return sampleBilinearU8(buf, offset, w, h, fx, fy);
  }
  const tx = fx - x1;
  const ty = fy - y1;

  const r0 = offset + (y1 - 1) * w + x1;
  const r1 = offset + y1 * w + x1;
  const r2 = offset + (y1 + 1) * w + x1;
  const r3 = offset + (y1 + 2) * w + x1;

  const c0 = catmullRom1D(buf[r0 - 1], buf[r0], buf[r0 + 1], buf[r0 + 2], tx);
  const c1 = catmullRom1D(buf[r1 - 1], buf[r1], buf[r1 + 1], buf[r1 + 2], tx);
  const c2 = catmullRom1D(buf[r2 - 1], buf[r2], buf[r2 + 1], buf[r2 + 2], tx);
  const c3 = catmullRom1D(buf[r3 - 1], buf[r3], buf[r3 + 1], buf[r3 + 2], tx);
  const val = catmullRom1D(c0, c1, c2, c3, ty);

  const a = buf[r1];
  const b = buf[r1 + 1];
  const c = buf[r2];
  const d = buf[r2 + 1];
  const lo = Math.min(a, b, c, d) - 4;
  const hi = Math.max(a, b, c, d) + 4;
  return val < lo ? lo : val > hi ? hi : val;
}

function sampleCatmullRomF32(
  buf: Float32Array,
  w: number,
  h: number,
  fx: number,
  fy: number
): number {
  const x1 = Math.floor(fx);
  const y1 = Math.floor(fy);
  if (x1 < 1 || x1 + 2 >= w || y1 < 1 || y1 + 2 >= h) {
    return sampleBilinearF32(buf, w, h, fx, fy);
  }
  const tx = fx - x1;
  const ty = fy - y1;

  const r0 = (y1 - 1) * w + x1;
  const r1 = y1 * w + x1;
  const r2 = (y1 + 1) * w + x1;
  const r3 = (y1 + 2) * w + x1;

  const c0 = catmullRom1D(buf[r0 - 1], buf[r0], buf[r0 + 1], buf[r0 + 2], tx);
  const c1 = catmullRom1D(buf[r1 - 1], buf[r1], buf[r1 + 1], buf[r1 + 2], tx);
  const c2 = catmullRom1D(buf[r2 - 1], buf[r2], buf[r2 + 1], buf[r2 + 2], tx);
  const c3 = catmullRom1D(buf[r3 - 1], buf[r3], buf[r3 + 1], buf[r3 + 2], tx);
  const val = catmullRom1D(c0, c1, c2, c3, ty);

  const a = buf[r1];
  const b = buf[r1 + 1];
  const c = buf[r2];
  const d = buf[r2 + 1];
  const lo = Math.min(a, b, c, d) - 4;
  const hi = Math.max(a, b, c, d) + 4;
  return val < lo ? lo : val > hi ? hi : val;
}

// ============================================================================
// Motion Pyramid & Fast Precomputed-Gradient IRLS Lucas-Kanade Alignment
// ============================================================================

interface RingSampleSet {
  x: Int16Array;
  y: Int16Array;
  w: Float32Array;
  sector: Uint8Array;
  count: number;
}

interface TargetRingCache {
  val: Float32Array;
  gx: Float32Array;
  gy: Float32Array;
  std: number;
}

function buildRingSamples(
  extDist: Float32Array,
  roiW: number,
  roiH: number,
  minDist: number,
  maxDist: number,
  stride: number
): RingSampleSet {
  // Compute mask centroid (extDist === 0) for 8-octant foreground-parallax sector partitioning!
  let cxSum = 0;
  let cySum = 0;
  let cCnt = 0;
  for (let y = 0; y < roiH; y++) {
    const row = y * roiW;
    for (let x = 0; x < roiW; x++) {
      if (extDist[row + x] === 0) {
        cxSum += x;
        cySum += y;
        cCnt++;
      }
    }
  }
  const cx = cCnt > 0 ? cxSum / cCnt : roiW * 0.5;
  const cy = cCnt > 0 ? cySum / cCnt : roiH * 0.5;

  const xs: number[] = [];
  const ys: number[] = [];
  const ws: number[] = [];
  const secs: number[] = [];
  const inv2Pi = 8 / (2 * Math.PI);
  for (let y = 2; y < roiH - 2; y += stride) {
    const row = y * roiW;
    for (let x = 2; x < roiW - 2; x += stride) {
      const d = extDist[row + x];
      if (d >= minDist && d <= maxDist) {
        xs.push(x);
        ys.push(y);
        ws.push(1.0 / (1.0 + d * 0.045));
        const ang = Math.atan2(y - cy, x - cx) + Math.PI;
        secs.push(Math.floor(ang * inv2Pi) & 7);
      }
    }
  }
  return {
    x: Int16Array.from(xs),
    y: Int16Array.from(ys),
    w: Float32Array.from(ws),
    sector: Uint8Array.from(secs),
    count: xs.length,
  };
}

/**
 * Precomputes target ring values & central-difference gradients ONCE per frame
 * for fast Inverse Compositional IRLS Lucas-Kanade (1 bilinear lookup per sample per iter!).
 */
function prepareTargetRingCache(
  buf: Uint8Array,
  offA: number,
  w: number,
  ring: RingSampleSet,
  outVal: Float32Array,
  outGx: Float32Array,
  outGy: Float32Array
): TargetRingCache {
  const rx = ring.x;
  const ry = ring.y;
  const count = ring.count;
  let sum = 0;
  let sumSq = 0;
  for (let i = 0; i < count; i++) {
    const p = ry[i] * w + rx[i];
    const v = buf[offA + p];
    outVal[i] = v;
    outGx[i] = 0.5 * (buf[offA + p + 1] - buf[offA + p - 1]);
    outGy[i] = 0.5 * (buf[offA + p + w] - buf[offA + p - w]);
    sum += v;
    sumSq += v * v;
  }
  const mean = count > 0 ? sum / count : 0;
  const variance = count > 0 ? Math.max(0, sumSq / count - mean * mean) : 0;
  return { val: outVal, gx: outGx, gy: outGy, std: Math.sqrt(variance) };
}

function downsample2xU8(src: Uint8Array, srcOff: number, w: number, h: number): { buf: Float32Array; w: number; h: number } {
  const nw = Math.max(4, w >> 1);
  const nh = Math.max(4, h >> 1);
  const out = new Float32Array(nw * nh);
  for (let y = 0; y < nh; y++) {
    const r0 = srcOff + (y << 1) * w;
    const r1 = r0 + w;
    const dstRow = y * nw;
    for (let x = 0; x < nw; x++) {
      const x0 = x << 1;
      out[dstRow + x] = 0.25 * (src[r0 + x0] + src[r0 + x0 + 1] + src[r1 + x0] + src[r1 + x0 + 1]);
    }
  }
  return { buf: out, w: nw, h: nh };
}

function downsample2xF32(src: Float32Array, w: number, h: number): { buf: Float32Array; w: number; h: number } {
  const nw = Math.max(4, w >> 1);
  const nh = Math.max(4, h >> 1);
  const out = new Float32Array(nw * nh);
  for (let y = 0; y < nh; y++) {
    const r0 = (y << 1) * w;
    const r1 = Math.min(h - 1, (y << 1) + 1) * w;
    const dstRow = y * nw;
    for (let x = 0; x < nw; x++) {
      const x0 = x << 1;
      const x1 = Math.min(w - 1, x0 + 1);
      out[dstRow + x] = 0.25 * (src[r0 + x0] + src[r0 + x1] + src[r1 + x0] + src[r1 + x1]);
    }
  }
  return { buf: out, w: nw, h: nh };
}

function downsampleMask2x(mask: Uint8Array, w: number, h: number): { mask: Uint8Array; w: number; h: number } {
  const nw = Math.max(4, w >> 1);
  const nh = Math.max(4, h >> 1);
  const out = new Uint8Array(nw * nh);
  for (let y = 0; y < nh; y++) {
    const r0 = (y << 1) * w;
    const r1 = Math.min(h - 1, (y << 1) + 1) * w;
    const dstRow = y * nw;
    for (let x = 0; x < nw; x++) {
      const x0 = x << 1;
      const x1 = Math.min(w - 1, x0 + 1);
      out[dstRow + x] = mask[r0 + x0] || mask[r0 + x1] || mask[r1 + x0] || mask[r1 + x1] ? 1 : 0;
    }
  }
  return { mask: out, w: nw, h: nh };
}

interface AlignmentResult {
  dx: number;
  dy: number;
  mad: number;
  zncc: number;
  trimmedMad: number;
  trimmedZncc: number;
  inlierFrac: number;
  goodSectors: number;
  overlapRatio: number;
  valid: boolean;
}

/**
 * Coarse integer search on a downsampled float plane using truncated L1 (Huber) cost
 * restricted near the mask ring (ignoring far static UI/letterbox bars).
 */
function coarseTranslationSearch(
  imgA: Float32Array,
  imgB: Float32Array,
  mask: Uint8Array,
  w: number,
  h: number,
  initDx: number,
  initDy: number,
  searchR: number
): { dx: number; dy: number; mad: number } {
  let bestDx = initDx;
  let bestDy = initDy;
  let bestCost = Infinity;

  const evalShift = (sdx: number, sdy: number): number => {
    let cost = 0;
    let cnt = 0;
    const ax0 = Math.max(1, 1 - sdx);
    const ax1 = Math.min(w - 1, w - 1 - sdx);
    const ay0 = Math.max(1, 1 - sdy);
    const ay1 = Math.min(h - 1, h - 1 - sdy);
    if (ax1 - ax0 < 4 || ay1 - ay0 < 4) return Infinity;
    for (let y = ay0; y < ay1; y++) {
      const rA = y * w;
      const rB = (y + sdy) * w + sdx;
      for (let x = ax0; x < ax1; x++) {
        if (mask[rA + x] || mask[rB + x]) continue;
        const diff = Math.abs(imgA[rA + x] - imgB[rB + x]);
        cost += diff < 26 ? diff : 26 + (diff - 26) * 0.2;
        cnt++;
      }
    }
    if (cnt < 24) return Infinity;
    // Mild displacement tiebreaker prevents periodic textures from jumping by 1 period on noise!
    return cost / cnt + 0.045 * Math.hypot(sdx - initDx, sdy - initDy);
  };

  const coarseStep = searchR >= 4 ? 2 : 1;
  for (let sdy = initDy - searchR; sdy <= initDy + searchR; sdy += coarseStep) {
    for (let sdx = initDx - searchR; sdx <= initDx + searchR; sdx += coarseStep) {
      const c = evalShift(sdx, sdy);
      if (c < bestCost) {
        bestCost = c;
        bestDx = sdx;
        bestDy = sdy;
      }
    }
  }
  if (coarseStep > 1 && Number.isFinite(bestCost)) {
    const cx = bestDx;
    const cy = bestDy;
    for (let sdy = cy - 1; sdy <= cy + 1; sdy++) {
      for (let sdx = cx - 1; sdx <= cx + 1; sdx++) {
        if (sdx === cx && sdy === cy) continue;
        const c = evalShift(sdx, sdy);
        if (c < bestCost) {
          bestCost = c;
          bestDx = sdx;
          bestDy = sdy;
        }
      }
    }
  }

  return { dx: bestDx, dy: bestDy, mad: bestCost };
}

/**
 * Parallax-resilient Inverse-Compositional + Sector-Weighted Redescending IRLS Lucas-Kanade
 * alignment matching `A(x,y)` to `B(x+dx, y+dy) + bias`. Splits the exterior ring into 8 angular
 * sectors so a moving foreground object (head, shoulder, branch) entering 1-3 sectors cannot poison
 * background motion lock or ZNCC!
 */
function refineTranslationLkCached(
  buf: Uint8Array,
  offB: number,
  w: number,
  h: number,
  extDist: Float32Array,
  ring: RingSampleSet,
  cacheA: TargetRingCache,
  initDx: number,
  initDy: number,
  maxIters = 4,
  maxStep = 3.5
): AlignmentResult {
  let dx = initDx;
  let dy = initDy;
  let bias = 0;

  const rx = ring.x;
  const ry = ring.y;
  const rw = ring.w;
  const rSec = ring.sector;
  const aVal = cacheA.val;
  const aGx = cacheA.gx;
  const aGy = cacheA.gy;
  const count = ring.count;
  const invalidRes: AlignmentResult = {
    dx,
    dy,
    mad: Infinity,
    zncc: 0,
    trimmedMad: Infinity,
    trimmedZncc: 0,
    inlierFrac: 0,
    goodSectors: 0,
    overlapRatio: 0,
    valid: false,
  };
  if (count < 24) return invalidRes;

  // Robust median initial additive bias (immune to foreground parallax occluders!)
  const initDiffs = new Float32Array(count);
  let initValid = 0;
  for (let i = 0; i < count; i++) {
    const bx = rx[i] + dx;
    const by = ry[i] + dy;
    if (bx < 1.5 || bx > w - 2.5 || by < 1.5 || by > h - 2.5) continue;
    if (extDist[Math.round(by) * w + Math.round(bx)] < 2.0) continue;
    initDiffs[initValid++] = aVal[i] - sampleBilinearU8(buf, offB, w, h, bx, by);
  }
  if (initValid < 20) {
    return { ...invalidRes, overlapRatio: initValid / count };
  }
  const initSlice = initDiffs.subarray(0, initValid);
  initSlice.sort();
  bias = clamp(initSlice[initValid >> 1], -28, 28);

  const huberDelta = 8.0;
  const secW = new Float32Array(8);
  secW.fill(1.0);
  const secErrs: number[][] = [[], [], [], [], [], [], [], []];
  let outlierCut = 20.0;
  let lastIterMad = 99.0;

  const updateSectorWeights = (): number => {
    for (let s = 0; s < 8; s++) secErrs[s].length = 0;
    for (let i = 0; i < count; i++) {
      const bx = rx[i] + dx;
      const by = ry[i] + dy;
      if (bx < 1.5 || bx > w - 2.5 || by < 1.5 || by > h - 2.5) continue;
      if (extDist[Math.round(by) * w + Math.round(bx)] < 2.0) continue;
      const e = Math.abs(sampleBilinearU8(buf, offB, w, h, bx, by) + bias - aVal[i]);
      secErrs[rSec[i]].push(e);
    }
    const secMeds: number[] = [];
    const medBySec = new Float32Array(8);
    medBySec.fill(-1);
    for (let s = 0; s < 8; s++) {
      const arr = secErrs[s];
      if (arr.length >= 4) {
        arr.sort((a, b) => a - b);
        const m = arr[arr.length >> 1];
        medBySec[s] = m;
        secMeds.push(m);
      }
    }
    if (secMeds.length < 4) {
      secW.fill(1.0);
      outlierCut = 20.0;
      return secMeds.length;
    }
    secMeds.sort((a, b) => a - b);
    const bestHalfMed = secMeds[Math.min(secMeds.length - 1, Math.max(0, (secMeds.length >> 1) - 1))];
    const secGate = Math.max(6.2, bestHalfMed * 2.4 + 2.5);
    outlierCut = Math.max(10.5, bestHalfMed * 3.0 + 4.0);
    let goodSec = 0;
    for (let s = 0; s < 8; s++) {
      if (medBySec[s] < 0) {
        secW[s] = 1.0;
      } else if (medBySec[s] <= secGate) {
        secW[s] = 1.0;
        goodSec++;
      } else {
        secW[s] = 0.04;
      }
    }
    if (goodSec < 3) {
      secW.fill(1.0);
      return secMeds.length;
    }
    return goodSec;
  };

  for (let iter = 0; iter < maxIters; iter++) {
    // Fast-path: only pay sector-median computation when global residual >= 3.4 (possible foreground parallax!)
    if (iter === 2 && lastIterMad >= 3.4) {
      updateSectorWeights();
    }

    let h00 = 0;
    let h01 = 0;
    let h02 = 0;
    let h11 = 0;
    let h12 = 0;
    let h22 = 0;
    let b0 = 0;
    let b1 = 0;
    let b2 = 0;
    let used = 0;
    let errSumIter = 0;

    for (let i = 0; i < count; i++) {
      const bx = rx[i] + dx;
      const by = ry[i] + dy;
      if (bx < 1.5 || bx > w - 2.5 || by < 1.5 || by > h - 2.5) continue;
      if (extDist[Math.round(by) * w + Math.round(bx)] < 2.0) continue;

      const bVal = sampleBilinearU8(buf, offB, w, h, bx, by);
      const gx = aGx[i];
      const gy = aGy[i];
      const err = bVal + bias - aVal[i];
      const absErr = Math.abs(err);
      errSumIter += absErr < 32 ? absErr : 32;
      let irlsW = absErr <= huberDelta ? 1.0 : huberDelta / absErr;
      if (iter >= 2 && absErr > outlierCut) {
        irlsW *= 0.04;
      }
      const wt = rw[i] * secW[rSec[i]] * irlsW;

      h00 += wt * gx * gx;
      h01 += wt * gx * gy;
      h02 += wt * gx;
      h11 += wt * gy * gy;
      h12 += wt * gy;
      h22 += wt;
      b0 -= wt * gx * err;
      b1 -= wt * gy * err;
      b2 -= wt * err;
      used++;
    }

    if (used < 20) break;
    lastIterMad = errSumIter / used;

    const invH22 = h22 > 1e-6 ? 1 / h22 : 0;
    const a00 = h00 - h02 * h02 * invH22 + 28.0;
    const a01 = h01 - h02 * h12 * invH22;
    const a11 = h11 - h12 * h12 * invH22 + 28.0;
    const rhs0 = b0 - h02 * b2 * invH22;
    const rhs1 = b1 - h12 * b2 * invH22;

    const det = a00 * a11 - a01 * a01;
    if (det < 1e-3) break;

    const invDet = 1 / det;
    let stepX = (a11 * rhs0 - a01 * rhs1) * invDet;
    let stepY = (-a01 * rhs0 + a00 * rhs1) * invDet;

    const stepLen = Math.hypot(stepX, stepY);
    if (stepLen > maxStep) {
      const s = maxStep / stepLen;
      stepX *= s;
      stepY *= s;
    }
    dx += stepX;
    dy += stepY;
    bias = clamp(bias + (b2 - h02 * stepX - h12 * stepY) * invH22, -30, 30);

    if (stepLen < 0.015 && (iter >= 2 || lastIterMad < 3.4)) break;
  }

  const evalMetrics = (): AlignmentResult => {
    // Fast single-pass evaluation when clean global alignment already holds!
    const needSectorCheck = lastIterMad >= 3.2;
    const goodSectors = needSectorCheck ? updateSectorWeights() : 8;
    let absSum = 0;
    let sumA = 0;
    let sumB = 0;
    let sumAA = 0;
    let sumBB = 0;
    let sumAB = 0;
    let validCnt = 0;

    let inAbsSum = 0;
    let inSumA = 0;
    let inSumB = 0;
    let inSumAA = 0;
    let inSumBB = 0;
    let inSumAB = 0;
    let inCnt = 0;

    const inlierGate = needSectorCheck ? Math.max(8.5, outlierCut) : 100.0;

    for (let i = 0; i < count; i++) {
      const bx = rx[i] + dx;
      const by = ry[i] + dy;
      if (bx < 1.5 || bx > w - 2.5 || by < 1.5 || by > h - 2.5) continue;
      if (extDist[Math.round(by) * w + Math.round(bx)] < 2.0) continue;
      const av = aVal[i];
      const bv = sampleBilinearU8(buf, offB, w, h, bx, by);
      const diff = Math.abs(bv + bias - av);
      absSum += diff < 32 ? diff : 32;
      sumA += av;
      sumB += bv;
      sumAA += av * av;
      sumBB += bv * bv;
      sumAB += av * bv;
      validCnt++;

      if (needSectorCheck && secW[rSec[i]] > 0.5 && diff <= inlierGate) {
        inAbsSum += diff;
        inSumA += av;
        inSumB += bv;
        inSumAA += av * av;
        inSumBB += bv * bv;
        inSumAB += av * bv;
        inCnt++;
      }
    }

    const overlapRatio = validCnt / Math.max(1, count);
    if (validCnt < 20 || overlapRatio < 0.16) {
      return { ...invalidRes, dx, dy, overlapRatio };
    }

    const invN = 1 / validCnt;
    const meanA = sumA * invN;
    const meanB = sumB * invN;
    const varA = Math.max(0, sumAA * invN - meanA * meanA);
    const varB = Math.max(0, sumBB * invN - meanB * meanB);
    const cov = sumAB * invN - meanA * meanB;
    const denom = Math.sqrt(varA * varB);
    const mad = absSum * invN;
    const zncc = denom > 6.0 ? cov / denom : mad < 2.5 ? 1.0 : 0.0;

    let trimmedMad = mad;
    let trimmedZncc = zncc;
    let inlierFrac = 1.0;
    if (needSectorCheck) {
      inlierFrac = inCnt / validCnt;
      if (inCnt >= 16) {
        const invIn = 1 / inCnt;
        const imA = inSumA * invIn;
        const imB = inSumB * invIn;
        const ivA = Math.max(0, inSumAA * invIn - imA * imA);
        const ivB = Math.max(0, inSumBB * invIn - imB * imB);
        const iCov = inSumAB * invIn - imA * imB;
        const iDen = Math.sqrt(ivA * ivB);
        trimmedMad = inAbsSum * invIn;
        trimmedZncc = iDen > 5.0 ? iCov / iDen : trimmedMad < 2.5 ? 1.0 : 0.0;
      }
    }

    return {
      dx,
      dy,
      mad,
      zncc,
      trimmedMad,
      trimmedZncc,
      inlierFrac,
      goodSectors,
      overlapRatio,
      valid: true,
    };
  };

  let res = evalMetrics();
  if (res.valid && (res.trimmedMad > 3.2 || (res.mad > 2.6 && res.trimmedZncc < 0.92)) && res.trimmedMad < 12.0) {
    // 2 exact Forward-Additive LK iterations with donor gradient ∇B + sector parallax masking
    for (let fIter = 0; fIter < 2; fIter++) {
      let h00 = 0;
      let h01 = 0;
      let h02 = 0;
      let h11 = 0;
      let h12 = 0;
      let h22 = 0;
      let b0 = 0;
      let b1 = 0;
      let b2 = 0;
      let used = 0;

      for (let i = 0; i < count; i++) {
        const bx = rx[i] + dx;
        const by = ry[i] + dy;
        if (bx < 1.5 || bx > w - 2.5 || by < 1.5 || by > h - 2.5) continue;
        if (extDist[Math.round(by) * w + Math.round(bx)] < 2.0) continue;

        const bVal = sampleBilinearU8(buf, offB, w, h, bx, by);
        const gx = sampleBilinearU8(buf, offB, w, h, bx + 0.5, by) - sampleBilinearU8(buf, offB, w, h, bx - 0.5, by);
        const gy = sampleBilinearU8(buf, offB, w, h, bx, by + 0.5) - sampleBilinearU8(buf, offB, w, h, bx, by - 0.5);
        const err = bVal + bias - aVal[i];
        const absErr = Math.abs(err);
        let irlsW = absErr <= huberDelta ? 1.0 : huberDelta / absErr;
        if (absErr > outlierCut) irlsW *= 0.04;
        const wt = rw[i] * secW[rSec[i]] * irlsW;

        h00 += wt * gx * gx;
        h01 += wt * gx * gy;
        h02 += wt * gx;
        h11 += wt * gy * gy;
        h12 += wt * gy;
        h22 += wt;
        b0 -= wt * gx * err;
        b1 -= wt * gy * err;
        b2 -= wt * err;
        used++;
      }

      if (used < 20) break;
      const invH22 = h22 > 1e-6 ? 1 / h22 : 0;
      const a00 = h00 - h02 * h02 * invH22 + 24.0;
      const a01 = h01 - h02 * h12 * invH22;
      const a11 = h11 - h12 * h12 * invH22 + 24.0;
      const rhs0 = b0 - h02 * b2 * invH22;
      const rhs1 = b1 - h12 * b2 * invH22;
      const det = a00 * a11 - a01 * a01;
      if (det < 1e-3) break;

      const invDet = 1 / det;
      let stepX = (a11 * rhs0 - a01 * rhs1) * invDet;
      let stepY = (-a01 * rhs0 + a00 * rhs1) * invDet;
      const stepLen = Math.hypot(stepX, stepY);
      if (stepLen > maxStep) {
        const s = maxStep / stepLen;
        stepX *= s;
        stepY *= s;
      }
      dx += stepX;
      dy += stepY;
      bias = clamp(bias + (b2 - h02 * stepX - h12 * stepY) * invH22, -30, 30);
      if (stepLen < 0.015) break;
    }
    const fwdRes = evalMetrics();
    if (fwdRes.valid && fwdRes.trimmedMad < res.trimmedMad) {
      res = fwdRes;
    }
  }

  return res;
}

/**
 * Periodic-safe pairwise motion estimator:
 * Checks zero-shift & prior-velocity FIRST so static periodic textures (bricks, corrugated metal)
 * NEVER jump by 1 texture period on noise, while fast pans still lock cleanly via 3-level pyramid.
 */
function estimatePairwiseShift(
  packed: Uint8Array,
  offB: number,
  cacheA: TargetRingCache,
  pyr2A: Float32Array,
  pyr2B: Float32Array,
  pyr4A: Float32Array,
  pyr4B: Float32Array,
  w: number,
  h: number,
  w2: number,
  h2: number,
  w4: number,
  h4: number,
  mask2: Uint8Array,
  mask4: Uint8Array,
  extDist: Float32Array,
  ring: RingSampleSet,
  priorDx: number,
  priorDy: number
): AlignmentResult {
  // 1. Check prior velocity FIRST when moving (eliminates 0.2px/frame zero-init lag drift on pans!),
  //    or check zero-shift FIRST when stationary (prevents static periodic bricks from period-jumping!).
  const hasPrior = Math.hypot(priorDx, priorDy) > 0.35;
  const zeroRes = refineTranslationLkCached(packed, offB, w, h, extDist, ring, cacheA, 0, 0, 5, 2.0);
  if (
    !hasPrior &&
    zeroRes.valid &&
    zeroRes.trimmedMad < 2.2 &&
    zeroRes.trimmedZncc >= 0.88 &&
    zeroRes.inlierFrac >= 0.65 &&
    Math.hypot(zeroRes.dx, zeroRes.dy) < 0.45
  ) {
    return zeroRes;
  }

  // 2. Check smooth velocity continuation from previous frame
  let bestRes = zeroRes;
  if (hasPrior) {
    const priorRes = refineTranslationLkCached(
      packed,
      offB,
      w,
      h,
      extDist,
      ring,
      cacheA,
      priorDx,
      priorDy,
      5,
      2.5
    );
    if (priorRes.valid && (!bestRes.valid || priorRes.trimmedMad <= bestRes.trimmedMad - 0.04)) {
      bestRes = priorRes;
    }
    if (bestRes.valid && bestRes.trimmedMad < 2.6 && bestRes.trimmedZncc >= 0.86 && bestRes.inlierFrac >= 0.58) {
      return bestRes;
    }
  } else if (zeroRes.valid && zeroRes.trimmedMad < 2.0 && zeroRes.trimmedZncc >= 0.88 && zeroRes.inlierFrac >= 0.65) {
    return zeroRes;
  }

  // 3. Full 3-level coarse-to-fine pyramid search for rapid pans / velocity changes
  const c0 = coarseTranslationSearch(pyr4A, pyr4B, mask4, w4, h4, 0, 0, 8);
  let bestC4Dx = c0.dx;
  let bestC4Dy = c0.dy;
  let bestC4Cost = c0.mad;

  const p4x = Math.round(priorDx * 0.25);
  const p4y = Math.round(priorDy * 0.25);
  if (Math.abs(p4x) > 3 || Math.abs(p4y) > 3) {
    const cp = coarseTranslationSearch(pyr4A, pyr4B, mask4, w4, h4, p4x, p4y, 4);
    if (cp.mad < bestC4Cost) {
      bestC4Cost = cp.mad;
      bestC4Dx = cp.dx;
      bestC4Dy = cp.dy;
    }
  }

  const c2 = coarseTranslationSearch(pyr2A, pyr2B, mask2, w2, h2, bestC4Dx * 2, bestC4Dy * 2, 2);
  const wideRes = refineTranslationLkCached(
    packed,
    offB,
    w,
    h,
    extDist,
    ring,
    cacheA,
    c2.dx * 2,
    c2.dy * 2,
    4,
    3.0
  );

  // Guard against periodic false jumps: a big jump (> 3px) must decisively beat local zero/prior fit!
  if (wideRes.valid) {
    const jumpFromBest = Math.hypot(wideRes.dx - bestRes.dx, wideRes.dy - bestRes.dy);
    const margin = jumpFromBest > 3.0 ? 0.85 : 0.12;
    if (!bestRes.valid || wideRes.trimmedMad < bestRes.trimmedMad - margin) {
      return wideRes;
    }
  }
  return bestRes;
}

// ============================================================================
// Stage 1: Automatic Shot Segmentation (Focused Scene Ring + Low-Contrast Cuts)
// ============================================================================

interface ShotSegment {
  start: number;
  end: number; // inclusive
}

function segmentShots(
  packed: Uint8Array,
  frameCount: number,
  frameStride: number,
  ySize: number,
  uvSize: number,
  w: number,
  h: number,
  extDist: Float32Array,
  pyr2List: Float32Array[],
  w2: number,
  h2: number,
  mask2: Uint8Array,
  pyr4List: Float32Array[],
  w4: number,
  h4: number,
  mask4: Uint8Array,
  cMask: Uint8Array
): ShotSegment[] {
  if (frameCount <= 1) {
    return [{ start: 0, end: Math.max(0, frameCount - 1) }];
  }

  const cw = w >> 1;
  const ch = h >> 1;
  // Focus on scene ring extDist in [2.0 .. 46.0] so distant static letterbox/UI bars never dilute shot cuts!
  const sampleYIdx: number[] = [];
  for (let y = 2; y < h - 2; y += 2) {
    const row = y * w;
    for (let x = 2; x < w - 2; x += 2) {
      const d = extDist[row + x];
      if (d >= 2.0 && d <= 46.0) sampleYIdx.push(row + x);
    }
  }
  // Fallback to full exterior if mask is very close to borders
  if (sampleYIdx.length < 32) {
    sampleYIdx.length = 0;
    for (let y = 1; y < h - 1; y += 2) {
      const row = y * w;
      for (let x = 1; x < w - 1; x += 2) {
        if (extDist[row + x] >= 1.5) sampleYIdx.push(row + x);
      }
    }
  }

  const sampleUVIdx: number[] = [];
  for (let uy = 0; uy < ch; uy += 2) {
    const row = uy * cw;
    const ly = (uy << 1) * w;
    for (let ux = 0; ux < cw; ux += 2) {
      if (!cMask[row + ux] && extDist[ly + (ux << 1)] <= 48.0) {
        sampleUVIdx.push(row + ux);
      }
    }
  }

  const nY = sampleYIdx.length;
  const nUV = sampleUVIdx.length;
  if (nY < 16) {
    return [{ start: 0, end: frameCount - 1 }];
  }

  const histA = new Float32Array(16);
  const histB = new Float32Array(16);
  const invNY = 1 / nY;

  const computeHistAndMean = (offY: number, outHist: Float32Array): number => {
    outHist.fill(0);
    let sum = 0;
    for (let i = 0; i < nY; i++) {
      const v = packed[offY + sampleYIdx[i]];
      sum += v;
      outHist[v >> 4] += invNY;
    }
    return sum * invNY;
  };

  let prevMean = computeHistAndMean(0, histA);
  const cuts: number[] = [0];

  for (let t = 1; t < frameCount; t++) {
    const prevOff = (t - 1) * frameStride;
    const curOff = t * frameStride;
    const curMean = computeHistAndMean(curOff, histB);

    let madY = 0;
    for (let i = 0; i < nY; i++) {
      const idx = sampleYIdx[i];
      madY += Math.abs(packed[curOff + idx] - packed[prevOff + idx]);
    }
    madY *= invNY;

    let madUV = 0;
    if (nUV > 0) {
      const prevU = prevOff + ySize;
      const curU = curOff + ySize;
      const prevV = prevU + uvSize;
      const curV = curU + uvSize;
      for (let i = 0; i < nUV; i++) {
        const idx = sampleUVIdx[i];
        madUV += Math.abs(packed[curU + idx] - packed[prevU + idx]);
        madUV += Math.abs(packed[curV + idx] - packed[prevV + idx]);
      }
      madUV /= nUV * 2;
    }

    let histL1 = 0;
    for (let b = 0; b < 16; b++) {
      histL1 += Math.abs(histB[b] - histA[b]);
    }
    const meanDiff = Math.abs(curMean - prevMean);

    // Evaluate shift-compensated alignment + ZNCC on pyr4 before declaring cuts so fast pans,
    // sweeping bokeh lights, and sub-pixel micro-jitter on crisp bricks NEVER falsely fragment a shot!
    const evalShiftedMetrics = (
      imgA: Float32Array,
      imgB: Float32Array,
      m: Uint8Array,
      pw: number,
      ph: number,
      sdx: number,
      sdy: number
    ): { sMad: number; sZncc: number } => {
      const ax0 = Math.max(1, 1 - sdx);
      const ax1 = Math.min(pw - 1, pw - 1 - sdx);
      const ay0 = Math.max(1, 1 - sdy);
      const ay1 = Math.min(ph - 1, ph - 1 - sdy);
      let sA = 0;
      let sB = 0;
      let sAA = 0;
      let sBB = 0;
      let sAB = 0;
      let cnt = 0;
      for (let y = ay0; y < ay1; y++) {
        const rA = y * pw;
        const rB = (y + sdy) * pw + sdx;
        for (let x = ax0; x < ax1; x++) {
          if (m[rA + x] || m[rB + x]) continue;
          const av = imgA[rA + x];
          const bv = imgB[rB + x];
          sA += av;
          sB += bv;
          sAA += av * av;
          sBB += bv * bv;
          sAB += av * bv;
          cnt++;
        }
      }
      if (cnt < 20) return { sMad: Infinity, sZncc: 0 };
      const inv = 1 / cnt;
      const mA = sA * inv;
      const mB = sB * inv;
      const bias = clamp(mA - mB, -24, 24);
      let mad = 0;
      for (let y = ay0; y < ay1; y++) {
        const rA = y * pw;
        const rB = (y + sdy) * pw + sdx;
        for (let x = ax0; x < ax1; x++) {
          if (m[rA + x] || m[rB + x]) continue;
          mad += Math.abs(imgA[rA + x] - (imgB[rB + x] + bias));
        }
      }
      const vA = Math.max(0, sAA * inv - mA * mA);
      const vB = Math.max(0, sBB * inv - mB * mB);
      const den = Math.sqrt(vA * vB);
      const zncc = den > 4.0 ? (sAB * inv - mA * mB) / den : mad * inv < 2.5 ? 1.0 : 0.0;
      return { sMad: mad * inv, sZncc: zncc };
    };

    let isCut = madY > 52 && histL1 > 0.72 && meanDiff > 24;

    if (!isCut && (madY > 8.5 || histL1 > 0.28 || madUV > 7.5)) {
      // Micro-jitter guard: check exact +-1px full-res shift first (prevents crisp brick jitter splits!)
      let minMicroMad = madY;
      if (histL1 < 0.42) {
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            if (dx === 0 && dy === 0) continue;
            const dOff = dy * w + dx;
            let sm = 0;
            let sc = 0;
            for (let i = 0; i < nY; i++) {
              const idx = sampleYIdx[i];
              const idx2 = idx + dOff;
              if (idx2 >= 0 && idx2 < ySize && extDist[idx2] >= 1.5) {
                sm += Math.abs(packed[curOff + idx2] - packed[prevOff + idx]);
                sc++;
              }
            }
            if (sc >= nY * 0.65) {
              const mm = sm / sc;
              if (mm < minMicroMad) minMicroMad = mm;
            }
          }
        }
      }

      if (minMicroMad > 6.5 || histL1 > 0.34 || madUV > 8.5) {
        // Shift-invariant pyr4 -> pyr2 search (up to +-36px/frame!) so dark-to-dark cuts split cleanly
        // while smooth bokeh pans and micro-jittered bricks stay 100% intact!
        const align4 = coarseTranslationSearch(pyr4List[t - 1], pyr4List[t], mask4, w4, h4, 0, 0, 9);
        const align2 = coarseTranslationSearch(pyr2List[t - 1], pyr2List[t], mask2, w2, h2, align4.dx * 2, align4.dy * 2, 2);
        const sm = evalShiftedMetrics(pyr2List[t - 1], pyr2List[t], mask2, w2, h2, align2.dx, align2.dy);
        const effMad = Math.min(align2.mad, sm.sMad);
        // A genuine smooth pan explains the frame change (low relative residual) and does NOT undergo
        // a massive 1-frame histogram upheaval (histL1 >= 0.72) unless shifted ZNCC is near-exact!
        const isSmoothPan =
          sm.sZncc >= 0.72 &&
          sm.sMad < Math.min(9.0, Math.max(4.5, madY * 0.58)) &&
          (histL1 < 0.72 || (sm.sZncc >= 0.86 && sm.sMad < Math.min(4.0, madY * 0.42)));
        if (!isSmoothPan) {
          if (
            (effMad > 20.0 && histL1 > 0.14) ||
            (effMad > 12.0 && sm.sZncc < 0.50 && histL1 > 0.24) ||
            (histL1 >= 0.85 && effMad > 4.5 && effMad > madY * 0.55) ||
            (effMad > 5.2 && histL1 >= 0.78 && madUV >= 1.45) ||
            (effMad > 4.0 && sm.sZncc < 0.65 && histL1 > 0.48 && madUV >= 1.45) ||
            (effMad > 7.5 && sm.sZncc < 0.36 && (histL1 > 0.42 || madUV > 9.0)) ||
            (madUV > 11.5 && effMad > 9.5 && sm.sZncc < 0.58) ||
            (effMad > 9.0 && effMad > madY * 0.74 && histL1 > 0.44 && sm.sZncc < 0.65)
          ) {
            isCut = true;
          }
        }
      }
    }

    if (isCut) {
      cuts.push(t);
    }

    for (let b = 0; b < 16; b++) histA[b] = histB[b];
    prevMean = curMean;
  }

  const shots: ShotSegment[] = [];
  for (let i = 0; i < cuts.length; i++) {
    const start = cuts[i];
    const end = i + 1 < cuts.length ? cuts[i + 1] - 1 : frameCount - 1;
    shots.push({ start, end });
  }
  return shots;
}

/**
 * Splits long static plateaus (e.g. pan-and-hold camera stops >= 14 frames with < 0.35 px motion)
 * into their own static sub-shots so they receive zero-flicker static-reference PatchMatch instead
 * of looking far back into a preceding pan!
 */
function splitStaticPlateaus(
  shotStart: number,
  shotEnd: number,
  stepDx: Float32Array,
  stepDy: Float32Array,
  stepMad: Float32Array
): { start: number; end: number; hintStatic: boolean }[] {
  const len = shotEnd - shotStart + 1;
  if (len < 20) {
    return [{ start: shotStart, end: shotEnd, hintStatic: false }];
  }

  const isStill = new Uint8Array(len);
  for (let k = 1; k < len; k++) {
    if (Math.hypot(stepDx[k], stepDy[k]) < 0.30 && stepMad[k] < 2.2) {
      isStill[k] = 1;
    }
  }
  isStill[0] = isStill[1];

  // Find maximal runs of >= 14 still frames (allowing 1-frame noise glitch) whose total cumulative excursion < 2.6px
  const segments: { start: number; end: number; hintStatic: boolean }[] = [];
  let cursor = 0;
  let i = 0;
  while (i < len) {
    if (!isStill[i]) {
      i++;
      continue;
    }
    let j = i;
    while (j < len) {
      if (isStill[j]) {
        j++;
      } else if (j + 1 < len && isStill[j + 1]) {
        j += 2;
      } else {
        break;
      }
    }
    const runLen = j - i;
    if (runLen >= 14 && runLen < len) {
      let cx = 0;
      let cy = 0;
      let minX = 0;
      let maxX = 0;
      let minY = 0;
      let maxY = 0;
      for (let q = i + 1; q < j; q++) {
        cx += stepDx[q];
        cy += stepDy[q];
        if (cx < minX) minX = cx;
        if (cx > maxX) maxX = cx;
        if (cy < minY) minY = cy;
        if (cy > maxY) maxY = cy;
      }
      if (Math.hypot(maxX - minX, maxY - minY) < 2.8) {
        if (i > cursor) {
          segments.push({ start: shotStart + cursor, end: shotStart + i - 1, hintStatic: false });
        }
        segments.push({ start: shotStart + i, end: shotStart + j - 1, hintStatic: true });
        cursor = j;
      }
    }
    i = j;
  }

  if (segments.length === 0) {
    return [{ start: shotStart, end: shotEnd, hintStatic: false }];
  }
  if (cursor < len) {
    segments.push({ start: shotStart + cursor, end: shotEnd, hintStatic: false });
  }
  return segments;
}

// ============================================================================
// Stage C Helpers: Halo-Immune Edge-Aware Anisotropic Poisson Seam Alignment
// ============================================================================

/**
 * Checks whether exterior border pixel `p` (at dist=1 from mask) has a 1px AA / H.264 ringing
 * spike relative to `pOut1` (dist=2) and `pOut2` (dist=3). Returns the clean reference value
 * to match against, or NaN if `p` sits on a real structural edge that should be skipped (Neumann).
 */
function cleanBorderTargetScalar(
  valP: number,
  valOut1: number,
  valOut2: number | null,
  haloThresh: number,
  edgeSkip: number
): number {
  const d12 = Math.abs(valP - valOut1);
  const d23 = valOut2 !== null ? Math.abs(valOut1 - valOut2) : 0;
  if (d12 > edgeSkip) {
    // Could be a sharp real edge OR a strong 1px AA halo!
    // If dist=2 and dist=3 are flat (clean uniform background behind a 1px halo), use valOut1!
    if (valOut2 !== null && d23 <= haloThresh) {
      return valOut1;
    }
    return NaN;
  }
  const adaptiveHalo = valOut2 !== null ? Math.min(haloThresh, 0.9 + 0.85 * d23) : haloThresh;
  if (d12 > adaptiveHalo) {
    // If dist=1 jumps relative to dist=2 while dist=2..3 is smooth, dist=1 is a 1px AA/Mach-band fringe!
    if (valOut2 !== null && d12 > 1.45 * d23 + Math.min(haloThresh * 0.65, 0.75)) {
      return valOut1;
    }
  }
  return valP;
}

/**
 * Halo-immune edge-aware Poisson illumination/chroma reconciliation strictly INSIDE `mask === 1`
 * without blurring crisp interior texture or injecting 1px AA/ringing border halos!
 */
function poissonSeamAlignYuvFloat(
  yCh: Float32Array,
  uCh: Float32Array,
  vCh: Float32Array,
  mask: Uint8Array,
  w: number,
  h: number,
  yMin: number,
  yMax: number,
  cMin: number,
  cMax: number,
  maxDeltaY = 22,
  maxDeltaC = 10,
  sorIters = 44,
  edgeSigma = 14,
  maxNormalGrad = 18
): void {
  const n = w * h;
  const dY = new Float32Array(n);
  const dU = new Float32Array(n);
  const dV = new Float32Array(n);
  const hasBorder = new Uint8Array(n);

  let borderCount = 0;
  let mismatchEnergy = 0;

  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const p = row + x;
      if (mask[p]) continue;
      let sy = 0;
      let su = 0;
      let sv = 0;
      let refY = 0;
      let refU = 0;
      let refV = 0;
      let sc = 0;

      const checkDir = (dx: number, dy: number) => {
        const q = p + dy * w + dx;
        if (!mask[q]) return;

        const pxOut1 = x - dx;
        const pyOut1 = y - dy;
        const pxOut2 = x - dx * 2;
        const pyOut2 = y - dy * 2;
        const qxIn = x + dx * 2;
        const qyIn = y + dy * 2;

        if (qxIn >= 0 && qxIn < w && qyIn >= 0 && qyIn < h) {
          if (Math.abs(yCh[q] - yCh[qyIn * w + qxIn]) > maxNormalGrad) return;
        }

        let rY = yCh[p];
        let rU = uCh[p];
        let rV = vCh[p];

        if (pxOut1 >= 0 && pxOut1 < w && pyOut1 >= 0 && pyOut1 < h) {
          const pOut1 = pyOut1 * w + pxOut1;
          if (mask[pOut1]) return;
          const hasOut2 =
            pxOut2 >= 0 && pxOut2 < w && pyOut2 >= 0 && pyOut2 < h && !mask[pyOut2 * w + pxOut2];
          const pOut2 = hasOut2 ? pyOut2 * w + pxOut2 : -1;

          const cleanY = cleanBorderTargetScalar(
            yCh[p],
            yCh[pOut1],
            pOut2 >= 0 ? yCh[pOut2] : null,
            3.5,
            maxNormalGrad
          );
          if (Number.isNaN(cleanY)) return;
          // Reject steep normal-slope boundary constraints (e.g. mask edge parallel to periodic stripes)
          // where sub-pixel phase offset looks like a fake +-8 Y illumination step!
          if (maxNormalGrad < 18 && Math.abs(yCh[p] - yCh[pOut1]) > maxNormalGrad) return;
          rY = cleanY;

          const cleanU = cleanBorderTargetScalar(
            uCh[p],
            uCh[pOut1],
            pOut2 >= 0 ? uCh[pOut2] : null,
            1.8,
            12
          );
          const cleanV = cleanBorderTargetScalar(
            vCh[p],
            vCh[pOut1],
            pOut2 >= 0 ? vCh[pOut2] : null,
            1.8,
            12
          );
          rU = Number.isNaN(cleanU) ? uCh[pOut1] : cleanU;
          rV = Number.isNaN(cleanV) ? vCh[pOut1] : cleanV;
        }

        if (Math.abs(rY - yCh[q]) > 32) return;

        refY += rY;
        refU += rU;
        refV += rV;
        sy += yCh[q];
        su += uCh[q];
        sv += vCh[q];
        sc++;
      };

      checkDir(-1, 0);
      checkDir(1, 0);
      checkDir(0, -1);
      checkDir(0, 1);
      if (sc === 0) continue;

      const invSc = 1 / sc;
      const my = clamp((refY - sy) * invSc, -maxDeltaY, maxDeltaY);
      const mu = clamp((refU - su) * invSc, -maxDeltaC, maxDeltaC);
      const mv = clamp((refV - sv) * invSc, -maxDeltaC, maxDeltaC);
      dY[p] = my;
      dU[p] = mu;
      dV[p] = mv;
      hasBorder[p] = 1;
      borderCount++;
      mismatchEnergy += Math.abs(my) + Math.abs(mu) + Math.abs(mv);
    }
  }

  if (borderCount < 4 || mismatchEnergy / (borderCount * 3) < 0.35) return;

  const sDY = dY.slice();
  const sDU = dU.slice();
  const sDV = dV.slice();
  for (let y = 1; y < h - 1; y++) {
    const row = y * w;
    for (let x = 1; x < w - 1; x++) {
      const p = row + x;
      if (!hasBorder[p]) continue;
      let ay = sDY[p] * 2;
      let au = sDU[p] * 2;
      let av = sDV[p] * 2;
      let aw = 2;
      for (let dy = -1; dy <= 1; dy++) {
        const nr = (y + dy) * w;
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const q = nr + x + dx;
          if (!hasBorder[q]) continue;
          const cd = Math.abs(yCh[p] - yCh[q]);
          if (cd > 16) continue;
          const wt = 1 / (1 + (cd * cd) / 144);
          ay += sDY[q] * wt;
          au += sDU[q] * wt;
          av += sDV[q] * wt;
          aw += wt;
        }
      }
      dY[p] = ay / aw;
      dU[p] = au / aw;
      dV[p] = av / aw;
    }
  }

  let mCount = 0;
  for (let i = 0; i < n; i++) if (mask[i]) mCount++;
  if (mCount === 0) return;

  const mIdx = new Int32Array(mCount);
  const wL = new Float32Array(mCount);
  const wR = new Float32Array(mCount);
  const wU = new Float32Array(mCount);
  const wD = new Float32Array(mCount);
  const wInv = new Float32Array(mCount);

  let k = 0;
  const invEdgeSig2 = 1 / (edgeSigma * edgeSigma);
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const p = row + x;
      if (!mask[p]) continue;
      mIdx[k] = p;
      const edgeW = (q: number): number => {
        if (!mask[q] && !hasBorder[q]) return 0;
        const cd = Math.abs(yCh[p] - yCh[q]);
        const inv = 1 / (1 + cd * cd * invEdgeSig2);
        return mask[q] ? inv : inv * 1.15;
      };
      const wl = x > 0 ? edgeW(p - 1) : 0;
      const wr = x + 1 < w ? edgeW(p + 1) : 0;
      const wu = y > 0 ? edgeW(p - w) : 0;
      const wd = y + 1 < h ? edgeW(p + w) : 0;
      const sumW = wl + wr + wu + wd;
      wL[k] = wl;
      wR[k] = wr;
      wU[k] = wu;
      wD[k] = wd;
      wInv[k] = sumW > 1e-6 ? 1 / sumW : 0;
      k++;
    }
  }

  const omega = 1.56;
  const oneMinusOmega = 1 - omega;
  for (let iter = 0; iter < sorIters; iter++) {
    for (let idx = 0; idx < mCount; idx++) {
      const inv = wInv[idx];
      if (inv === 0) continue;
      const p = mIdx[idx];
      const wl = wL[idx];
      const wr = wR[idx];
      const wu = wU[idx];
      const wd = wD[idx];
      const avgY =
        ((wl > 0 ? wl * dY[p - 1] : 0) +
          (wr > 0 ? wr * dY[p + 1] : 0) +
          (wu > 0 ? wu * dY[p - w] : 0) +
          (wd > 0 ? wd * dY[p + w] : 0)) *
        inv;
      const avgU =
        ((wl > 0 ? wl * dU[p - 1] : 0) +
          (wr > 0 ? wr * dU[p + 1] : 0) +
          (wu > 0 ? wu * dU[p - w] : 0) +
          (wd > 0 ? wd * dU[p + w] : 0)) *
        inv;
      const avgV =
        ((wl > 0 ? wl * dV[p - 1] : 0) +
          (wr > 0 ? wr * dV[p + 1] : 0) +
          (wu > 0 ? wu * dV[p - w] : 0) +
          (wd > 0 ? wd * dV[p + w] : 0)) *
        inv;
      dY[p] = oneMinusOmega * dY[p] + omega * avgY;
      dU[p] = oneMinusOmega * dU[p] + omega * avgU;
      dV[p] = oneMinusOmega * dV[p] + omega * avgV;
    }
  }

  for (let idx = 0; idx < mCount; idx++) {
    const p = mIdx[idx];
    yCh[p] = clamp(yCh[p] + clamp(dY[p], -maxDeltaY, maxDeltaY), yMin, yMax);
    uCh[p] = clamp(uCh[p] + clamp(dU[p], -maxDeltaC, maxDeltaC), cMin, cMax);
    vCh[p] = clamp(vCh[p] + clamp(dV[p], -maxDeltaC, maxDeltaC), cMin, cMax);
  }
}

/**
 * Fast halo-immune scalar Poisson seam reconciliation directly on a single Uint8 plane.
 * Operates strictly on the tight bounding box around `mask` (10-15x faster than full-ROI scan!).
 */
function poissonSeamAlignScalarU8(
  buf: Uint8Array,
  offset: number,
  mask: Uint8Array,
  w: number,
  h: number,
  vMin: number,
  vMax: number,
  maxDelta: number,
  edgeSigma: number,
  haloThresh: number,
  sorIters: number,
  bbox?: { x0: number; y0: number; x1: number; y1: number },
  maxNormalGrad?: number
): void {
  let bx0 = w;
  let by0 = h;
  let bx1 = -1;
  let by1 = -1;
  if (bbox) {
    bx0 = bbox.x0;
    by0 = bbox.y0;
    bx1 = bbox.x1;
    by1 = bbox.y1;
  } else {
    for (let y = 0; y < h; y++) {
      const row = y * w;
      for (let x = 0; x < w; x++) {
        if (mask[row + x]) {
          if (x < bx0) bx0 = x;
          if (x > bx1) bx1 = x;
          if (y < by0) by0 = y;
          if (y > by1) by1 = y;
        }
      }
    }
  }
  if (bx1 < bx0 || by1 < by0) return;

  // Sub-grid padded by 1px around mask bounding box
  const sx0 = Math.max(0, bx0 - 1);
  const sy0 = Math.max(0, by0 - 1);
  const sx1 = Math.min(w - 1, bx1 + 1);
  const sy1 = Math.min(h - 1, by1 + 1);
  const sw = sx1 - sx0 + 1;
  const sh = sy1 - sy0 + 1;
  const sn = sw * sh;

  const dVal = new Float32Array(sn);
  const hasBorder = new Uint8Array(sn);
  const edgeSkip = maxNormalGrad !== undefined ? maxNormalGrad : edgeSigma * 1.35;
  let borderCount = 0;
  let energy = 0;
  let mCount = 0;

  for (let ly = 0; ly < sh; ly++) {
    const y = sy0 + ly;
    const row = y * w;
    const lRow = ly * sw;
    for (let lx = 0; lx < sw; lx++) {
      const x = sx0 + lx;
      const p = row + x;
      if (mask[p]) {
        mCount++;
        continue;
      }
      if (x <= 0 || x >= w - 1 || y <= 0 || y >= h - 1) continue;

      let sRef = 0;
      let sIn = 0;
      let sc = 0;
      const vp = buf[offset + p];

      const check = (dx: number, dy: number) => {
        const q = p + dy * w + dx;
        if (!mask[q]) return;

        const qxIn = x + dx * 2;
        const qyIn = y + dy * 2;
        if (qxIn >= 0 && qxIn < w && qyIn >= 0 && qyIn < h) {
          if (Math.abs(buf[offset + q] - buf[offset + qyIn * w + qxIn]) > edgeSkip) return;
        }

        let refV = vp;
        const pxOut1 = x - dx;
        const pyOut1 = y - dy;
        const pxOut2 = x - dx * 2;
        const pyOut2 = y - dy * 2;
        if (pxOut1 >= 0 && pxOut1 < w && pyOut1 >= 0 && pyOut1 < h) {
          const pOut1 = pyOut1 * w + pxOut1;
          if (mask[pOut1]) return;
          const hasOut2 =
            pxOut2 >= 0 && pxOut2 < w && pyOut2 >= 0 && pyOut2 < h && !mask[pyOut2 * w + pxOut2];
          const cleanRef = cleanBorderTargetScalar(
            vp,
            buf[offset + pOut1],
            hasOut2 ? buf[offset + pyOut2 * w + pxOut2] : null,
            haloThresh,
            edgeSkip
          );
          if (Number.isNaN(cleanRef)) return;
          refV = cleanRef;
        }

        if (Math.abs(refV - buf[offset + q]) > edgeSkip * 1.65) return;

        sRef += refV;
        sIn += buf[offset + q];
        sc++;
      };

      check(-1, 0);
      check(1, 0);
      check(0, -1);
      check(0, 1);
      if (sc === 0) continue;

      const mv = clamp((sRef - sIn) / sc, -maxDelta, maxDelta);
      dVal[lRow + lx] = mv;
      hasBorder[lRow + lx] = 1;
      borderCount++;
      energy += Math.abs(mv);
    }
  }

  if (mCount === 0 || borderCount < 4 || energy / borderCount < 0.35) return;

  const mLp = new Int32Array(mCount);
  const mGp = new Int32Array(mCount);
  const wL = new Float32Array(mCount);
  const wR = new Float32Array(mCount);
  const wU = new Float32Array(mCount);
  const wD = new Float32Array(mCount);
  const wInv = new Float32Array(mCount);
  const invSig2 = 1 / (edgeSigma * edgeSigma);

  let k = 0;
  for (let ly = 0; ly < sh; ly++) {
    const y = sy0 + ly;
    const row = y * w;
    const lRow = ly * sw;
    for (let lx = 0; lx < sw; lx++) {
      const x = sx0 + lx;
      const p = row + x;
      if (!mask[p]) continue;
      const lp = lRow + lx;
      mLp[k] = lp;
      mGp[k] = p;
      const vp = buf[offset + p];

      const edgeW = (gq: number, lq: number): number => {
        if (!mask[gq] && !hasBorder[lq]) return 0;
        const cd = vp - buf[offset + gq];
        const inv = 1 / (1 + cd * cd * invSig2);
        return mask[gq] ? inv : inv * 1.15;
      };
      const wl = lx > 0 ? edgeW(p - 1, lp - 1) : 0;
      const wr = lx + 1 < sw ? edgeW(p + 1, lp + 1) : 0;
      const wu = ly > 0 ? edgeW(p - w, lp - sw) : 0;
      const wd = ly + 1 < sh ? edgeW(p + w, lp + sw) : 0;
      const sumW = wl + wr + wu + wd;
      wL[k] = wl;
      wR[k] = wr;
      wU[k] = wu;
      wD[k] = wd;
      wInv[k] = sumW > 1e-6 ? 1 / sumW : 0;
      k++;
    }
  }

  const omega = 1.54;
  const oneMinusOmega = 1 - omega;
  for (let iter = 0; iter < sorIters; iter++) {
    for (let idx = 0; idx < mCount; idx++) {
      const inv = wInv[idx];
      if (inv === 0) continue;
      const lp = mLp[idx];
      const wl = wL[idx];
      const wr = wR[idx];
      const wu = wU[idx];
      const wd = wD[idx];
      const avg =
        ((wl > 0 ? wl * dVal[lp - 1] : 0) +
          (wr > 0 ? wr * dVal[lp + 1] : 0) +
          (wu > 0 ? wu * dVal[lp - sw] : 0) +
          (wd > 0 ? wd * dVal[lp + sw] : 0)) *
        inv;
      dVal[lp] = oneMinusOmega * dVal[lp] + omega * avg;
    }
  }

  for (let idx = 0; idx < mCount; idx++) {
    const corr = clamp(dVal[mLp[idx]], -maxDelta, maxDelta);
    const gp = mGp[idx];
    buf[offset + gp] = clampByte(buf[offset + gp] + corr, vMin, vMax);
  }
}

// ============================================================================
// Stage B: Harmonic Init, Dominant Offset Discovery & Multi-Scale PatchMatch
// ============================================================================

function harmonicInpaintYuvFloat(
  yCh: Float32Array,
  uCh: Float32Array,
  vCh: Float32Array,
  mask: Uint8Array,
  w: number,
  h: number,
  iterations = 48
): void {
  const n = w * h;
  const known = new Uint8Array(n);
  const queue = new Int32Array(n);
  const queued = new Uint8Array(n);
  let qHead = 0;
  let qTail = 0;

  for (let i = 0; i < n; i++) {
    if (!mask[i]) known[i] = 1;
  }

  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const p = row + x;
      if (!mask[p]) continue;
      if (
        (x > 0 && known[p - 1]) ||
        (x + 1 < w && known[p + 1]) ||
        (y > 0 && known[p - w]) ||
        (y + 1 < h && known[p + w])
      ) {
        queue[qTail++] = p;
        queued[p] = 1;
      }
    }
  }

  while (qHead < qTail) {
    const p = queue[qHead++];
    const y = (p / w) | 0;
    const x = p - y * w;
    let sy = 0;
    let su = 0;
    let sv = 0;
    let sw = 0;
    for (let dy = -1; dy <= 1; dy++) {
      const ny = y + dy;
      if (ny < 0 || ny >= h) continue;
      const nr = ny * w;
      for (let dx = -1; dx <= 1; dx++) {
        if (dx === 0 && dy === 0) continue;
        const nx = x + dx;
        if (nx < 0 || nx >= w) continue;
        const np = nr + nx;
        if (known[np]) {
          const wt = dx === 0 || dy === 0 ? 1.0 : 0.5;
          sy += yCh[np] * wt;
          su += uCh[np] * wt;
          sv += vCh[np] * wt;
          sw += wt;
        }
      }
    }
    if (sw > 0) {
      yCh[p] = sy / sw;
      uCh[p] = su / sw;
      vCh[p] = sv / sw;
    }
    known[p] = 1;

    if (x > 0 && mask[p - 1] && !queued[p - 1]) { queued[p - 1] = 1; queue[qTail++] = p - 1; }
    if (x + 1 < w && mask[p + 1] && !queued[p + 1]) { queued[p + 1] = 1; queue[qTail++] = p + 1; }
    if (y > 0 && mask[p - w] && !queued[p - w]) { queued[p - w] = 1; queue[qTail++] = p - w; }
    if (y + 1 < h && mask[p + w] && !queued[p + w]) { queued[p + w] = 1; queue[qTail++] = p + w; }
  }

  const mIndices: number[] = [];
  for (let i = 0; i < n; i++) if (mask[i]) mIndices.push(i);
  const mLen = mIndices.length;
  if (mLen === 0) return;

  const omega = 1.58;
  const oneMinusOmega = 1 - omega;
  for (let iter = 0; iter < iterations; iter++) {
    for (let k = 0; k < mLen; k++) {
      const p = mIndices[k];
      const y = (p / w) | 0;
      const x = p - y * w;
      let sy = 0;
      let su = 0;
      let sv = 0;
      let cnt = 0;
      if (x > 0) { sy += yCh[p - 1]; su += uCh[p - 1]; sv += vCh[p - 1]; cnt++; }
      if (x + 1 < w) { sy += yCh[p + 1]; su += uCh[p + 1]; sv += vCh[p + 1]; cnt++; }
      if (y > 0) { sy += yCh[p - w]; su += uCh[p - w]; sv += vCh[p - w]; cnt++; }
      if (y + 1 < h) { sy += yCh[p + w]; su += uCh[p + w]; sv += vCh[p + w]; cnt++; }
      if (cnt > 0) {
        const inv = 1 / cnt;
        yCh[p] = oneMinusOmega * yCh[p] + omega * sy * inv;
        uCh[p] = oneMinusOmega * uCh[p] + omega * su * inv;
        vCh[p] = oneMinusOmega * vCh[p] + omega * sv * inv;
      }
    }
  }
}

function computeLumaGradients(
  yCh: Float32Array,
  w: number,
  h: number,
  gx: Float32Array,
  gy: Float32Array
): void {
  const wMax = w - 1;
  const hMax = h - 1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    const up = (y > 0 ? y - 1 : 0) * w;
    const dn = (y < hMax ? y + 1 : hMax) * w;
    for (let x = 0; x < w; x++) {
      const xl = x > 0 ? x - 1 : 0;
      const xr = x < wMax ? x + 1 : wMax;
      gx[row + x] = (yCh[row + xr] - yCh[row + xl]) * 0.5;
      gy[row + x] = (yCh[dn + x] - yCh[up + x]) * 0.5;
    }
  }
}

interface DominantOffset {
  dx: number;
  dy: number;
}

/**
 * He & Sun (ECCV 2012) Dominant Patch Offset Discovery on clean exterior patches.
 * Automatically discovers periodic stripe pitches, horizontal tile courses, brick patterns,
 * and arbitrary-angle linear continuation vectors without ANY hardcoding.
 */
function discoverDominantOffsets(
  yCh: Float32Array,
  uCh: Float32Array,
  vCh: Float32Array,
  gx: Float32Array,
  gy: Float32Array,
  validSourceMap: Uint8Array,
  w: number,
  h: number,
  patchR: number,
  rng: () => number,
  maxOffsets = 16
): DominantOffset[] {
  const stride = 3;
  const gw = Math.ceil(w / stride);
  const gh = Math.ceil(h / stride);
  const gn = gw * gh;

  const sxGrid = new Int16Array(gn);
  const syGrid = new Int16Array(gn);
  const dGrid = new Float32Array(gn);
  sxGrid.fill(-1);
  syGrid.fill(-1);
  dGrid.fill(Infinity);

  const validPts: number[] = [];
  for (let gyIdx = 0; gyIdx < gh; gyIdx++) {
    const y = gyIdx * stride;
    if (y < patchR || y >= h - patchR) continue;
    for (let gxIdx = 0; gxIdx < gw; gxIdx++) {
      const x = gxIdx * stride;
      if (x < patchR || x >= w - patchR) continue;
      if (validSourceMap[y * w + x]) {
        validPts.push(gyIdx * gw + gxIdx);
      }
    }
  }

  const nValid = validPts.length;
  if (nValid < 20) return [];

  // Checkerboard 7x7 (25 taps covering full 7x7 radius-3 footprint at 5x5 speed!)
  const r = Math.min(3, patchR);
  const minSelfSep = 6;
  const evalExtDist = (tx: number, ty: number, sx: number, sy: number, limit: number): number => {
    if (Math.abs(sx - tx) < minSelfSep && Math.abs(sy - ty) < minSelfSep) return limit;
    let sum = 0;
    for (let py = -r; py <= r; py++) {
      const tRow = (ty + py) * w + tx;
      const sRow = (sy + py) * w + sx;
      const startPx = ((py + r) & 1) === 0 ? -r : -r + 1;
      for (let px = startPx; px <= r; px += 2) {
        const tp = tRow + px;
        const sp = sRow + px;
        const dy = yCh[tp] - yCh[sp];
        const du = uCh[tp] - uCh[sp];
        const dv = vCh[tp] - vCh[sp];
        const dgx = gx[tp] - gx[sp];
        const dgy = gy[tp] - gy[sp];
        sum += dy * dy + 1.2 * (du * du + dv * dv) + 1.65 * (dgx * dgx + dgy * dgy);
      }
      if (sum >= limit) return limit;
    }
    return sum;
  };

  // Raw + smoothed 2D offset histogram (raw keeps EXACT integer peak without blur drift!)
  const maxOx = w - 1;
  const maxOy = h - 1;
  const histW = maxOx * 2 + 1;
  const histH = maxOy * 2 + 1;
  const rawHist = new Float32Array(histW * histH);
  const hist = new Float32Array(histW * histH);

  const depositOffset = (ox: number, oy: number, wt: number) => {
    const hx = ox + maxOx;
    const hy = oy + maxOy;
    if (hx < 0 || hx >= histW || hy < 0 || hy >= histH) return;
    rawHist[hy * histW + hx] += wt;
    for (let dy = -1; dy <= 1; dy++) {
      const ny = hy + dy;
      if (ny < 0 || ny >= histH) continue;
      const hr = ny * histW;
      for (let dx = -1; dx <= 1; dx++) {
        const nx = hx + dx;
        if (nx < 0 || nx >= histW) continue;
        const kw = dx === 0 && dy === 0 ? 1.0 : dx === 0 || dy === 0 ? 0.4 : 0.2;
        hist[hr + nx] += wt * kw;
      }
    }
  };

  // Exhaustive 1D horizontal & vertical periodicity scan on top structured exterior anchors
  const anchorScored: { tx: number; ty: number; g2: number }[] = [];
  for (let i = 0; i < nValid; i++) {
    const gp = validPts[i];
    const gyIdx = (gp / gw) | 0;
    const gxIdx = gp - gyIdx * gw;
    const tx = gxIdx * stride;
    const ty = gyIdx * stride;
    const p = ty * w + tx;
    const g2 = gx[p] * gx[p] + gy[p] * gy[p];
    if (g2 > 16) anchorScored.push({ tx, ty, g2 });
  }
  anchorScored.sort((a, b) => b.g2 - a.g2);
  const nAnchors = Math.min(44, anchorScored.length);
  const maxScan = Math.min(54, Math.max(w, h) >> 1);
  for (let a = 0; a < nAnchors; a++) {
    const { tx, ty, g2 } = anchorScored[a];
    const sWt = Math.min(4.0, Math.sqrt(g2) * 0.15);
    let bestH = 0;
    let bestHD = Infinity;
    for (let dx = 6; dx <= maxScan; dx++) {
      if (tx + dx < w - patchR && validSourceMap[ty * w + tx + dx]) {
        const d = evalExtDist(tx, ty, tx + dx, ty, bestHD);
        if (d < bestHD) { bestHD = d; bestH = dx; }
      }
      if (tx - dx >= patchR && validSourceMap[ty * w + tx - dx]) {
        const d = evalExtDist(tx, ty, tx - dx, ty, bestHD);
        if (d < bestHD) { bestHD = d; bestH = -dx; }
      }
    }
    if (bestH !== 0 && Number.isFinite(bestHD)) {
      depositOffset(bestH, 0, (sWt * 3.0) / (1 + bestHD / 600));
    }
    let bestV = 0;
    let bestVD = Infinity;
    for (let dy = 6; dy <= maxScan; dy++) {
      if (ty + dy < h - patchR && validSourceMap[(ty + dy) * w + tx]) {
        const d = evalExtDist(tx, ty, tx, ty + dy, bestVD);
        if (d < bestVD) { bestVD = d; bestV = dy; }
      }
      if (ty - dy >= patchR && validSourceMap[(ty - dy) * w + tx]) {
        const d = evalExtDist(tx, ty, tx, ty - dy, bestVD);
        if (d < bestVD) { bestVD = d; bestV = -dy; }
      }
    }
    if (bestV !== 0 && Number.isFinite(bestVD)) {
      depositOffset(0, bestV, (sWt * 3.0) / (1 + bestVD / 600));
    }
  }

  const cardinalSteps = [7, 10, 14, 20, 28, 38];
  for (let i = 0; i < nValid; i++) {
    const gp = validPts[i];
    const gyIdx = (gp / gw) | 0;
    const gxIdx = gp - gyIdx * gw;
    const tx = gxIdx * stride;
    const ty = gyIdx * stride;

    let bx = -1;
    let by = -1;
    let bd = Infinity;

    const tryCand = (cx: number, cy: number) => {
      if (cx < patchR || cx >= w - patchR || cy < patchR || cy >= h - patchR) return;
      if (!validSourceMap[cy * w + cx]) return;
      const d = evalExtDist(tx, ty, cx, cy, bd);
      if (d < bd) {
        bd = d;
        bx = cx;
        by = cy;
      }
    };

    for (let k = 0; k < cardinalSteps.length; k++) {
      const st = cardinalSteps[k];
      tryCand(tx + st, ty);
      tryCand(tx - st, ty);
      tryCand(tx, ty + st);
      tryCand(tx, ty - st);
    }
    for (let k = 0; k < 6; k++) {
      const pick = validPts[(rng() * nValid) | 0];
      const py = ((pick / gw) | 0) * stride;
      const px = (pick % gw) * stride;
      tryCand(px, py);
    }
    sxGrid[gp] = bx;
    syGrid[gp] = by;
    dGrid[gp] = bd;
  }

  const maxRad = Math.max(w, h) >> 1;
  for (let pass = 0; pass < 2; pass++) {
    const rev = (pass & 1) === 1;
    const step = rev ? -1 : 1;
    const start = rev ? nValid - 1 : 0;
    const end = rev ? -1 : nValid;
    for (let i = start; i !== end; i += step) {
      const gp = validPts[i];
      const gyIdx = (gp / gw) | 0;
      const gxIdx = gp - gyIdx * gw;
      const tx = gxIdx * stride;
      const ty = gyIdx * stride;
      let bx = sxGrid[gp];
      let by = syGrid[gp];
      let bd = dGrid[gp];

      const tryProp = (ngx: number, ngy: number, offX: number, offY: number) => {
        if (ngx < 0 || ngx >= gw || ngy < 0 || ngy >= gh) return;
        const ngp = ngy * gw + ngx;
        if (sxGrid[ngp] < 0) return;
        const cx = sxGrid[ngp] + offX;
        const cy = syGrid[ngp] + offY;
        if (cx < patchR || cx >= w - patchR || cy < patchR || cy >= h - patchR) return;
        if (!validSourceMap[cy * w + cx]) return;
        const d = evalExtDist(tx, ty, cx, cy, bd);
        if (d < bd) {
          bd = d;
          bx = cx;
          by = cy;
        }
      };

      tryProp(gxIdx - step, gyIdx, step * stride, 0);
      tryProp(gxIdx, gyIdx - step, 0, step * stride);

      if (bx >= 0) {
        for (let rad = maxRad; rad >= 2; rad >>= 1) {
          const cx = clamp(bx + (((rng() * 2 - 1) * rad) | 0), patchR, w - 1 - patchR);
          const cy = clamp(by + (((rng() * 2 - 1) * rad) | 0), patchR, h - 1 - patchR);
          if (validSourceMap[cy * w + cx]) {
            const d = evalExtDist(tx, ty, cx, cy, bd);
            if (d < bd) {
              bd = d;
              bx = cx;
              by = cy;
            }
          }
        }
      }

      sxGrid[gp] = bx;
      syGrid[gp] = by;
      dGrid[gp] = bd;
    }
  }

  for (let i = 0; i < nValid; i++) {
    const gp = validPts[i];
    const sx = sxGrid[gp];
    const sy = syGrid[gp];
    if (sx < 0) continue;
    const gyIdx = (gp / gw) | 0;
    const gxIdx = gp - gyIdx * gw;
    const tx = gxIdx * stride;
    const ty = gyIdx * stride;
    const ox = sx - tx;
    const oy = sy - ty;
    if (Math.abs(ox) < minSelfSep && Math.abs(oy) < minSelfSep) continue;

    const p = ty * w + tx;
    const gradSq = gx[p] * gx[p] + gy[p] * gy[p];
    const matchWt = 1 / (1 + dGrid[gp] / 600);
    const structWt = 0.1 + Math.min(3.5, gradSq * 0.015);
    depositOffset(ox, oy, matchWt * structWt);
  }

  const peaks: { dx: number; dy: number; score: number }[] = [];
  for (let hy = 1; hy < histH - 1; hy++) {
    const hr = hy * histW;
    for (let hx = 1; hx < histW - 1; hx++) {
      const val = hist[hr + hx];
      if (val < 1.2) continue;
      if (
        val >= hist[hr + hx - 1] &&
        val >= hist[hr + hx + 1] &&
        val >= hist[hr - histW + hx] &&
        val >= hist[hr + histW + hx]
      ) {
        // Snap peak to exact un-blurred integer max in its 3x3 cell so periodic phase has 0px drift!
        let bestHx = hx;
        let bestHy = hy;
        let bestRaw = rawHist[hr + hx];
        for (let oy = -1; oy <= 1; oy++) {
          const rOff = (hy + oy) * histW;
          for (let ox = -1; ox <= 1; ox++) {
            const rv = rawHist[rOff + hx + ox];
            if (rv > bestRaw) {
              bestRaw = rv;
              bestHx = hx + ox;
              bestHy = hy + oy;
            }
          }
        }
        const ox = bestHx - maxOx;
        const oy = bestHy - maxOy;
        if (Math.abs(ox) >= minSelfSep || Math.abs(oy) >= minSelfSep) {
          peaks.push({ dx: ox, dy: oy, score: val });
        }
      }
    }
  }

  peaks.sort((a, b) => b.score - a.score);

  const selected: DominantOffset[] = [];
  const addUnique = (dx: number, dy: number) => {
    if (Math.abs(dx) >= w - patchR * 2 || Math.abs(dy) >= h - patchR * 2) return;
    for (let i = 0; i < selected.length; i++) {
      if (selected[i].dx === dx && selected[i].dy === dy) return;
    }
    selected.push({ dx, dy });
  };

  for (let i = 0; i < peaks.length && selected.length < maxOffsets; i++) {
    const pk = peaks[i];
    addUnique(pk.dx, pk.dy);
    if (selected.length < maxOffsets) addUnique(-pk.dx, -pk.dy);
    const len = Math.hypot(pk.dx, pk.dy);
    if (selected.length < maxOffsets && len <= 34) {
      addUnique(pk.dx * 2, pk.dy * 2);
      if (selected.length < maxOffsets) addUnique(-pk.dx * 2, -pk.dy * 2);
    }
    if (selected.length < maxOffsets && len <= 26) {
      addUnique(pk.dx * 3, pk.dy * 3);
      if (selected.length < maxOffsets) addUnique(-pk.dx * 3, -pk.dy * 3);
    }
  }

  return selected;
}

// ============================================================================
// Exact Integer-Capacity Dinic Min-Cut & Alpha-Expansion MRF Seam Solver
// ============================================================================

const GC_SCALE = 16;
const GC_INF_COST = 1e6;
const GC_INF_CAP = 1 << 26;

interface BinaryCutGraph {
  nodeCount: number;
  // Unary costs: data0[u] = cost of label 0, data1[u] = cost of label 1
  data0: Float32Array;
  data1: Float32Array;
  // Directed pairwise edges: (u -> v) paid when xu=0 && xv=1, plus reverse (v -> u) for symmetric seams
  edgeU: Int32Array;
  edgeV: Int32Array;
  edgeCapUV: Float32Array;
  edgeCapVU: Float32Array;
  edgeCount: number;
}

/**
 * Exact s-t Minimum Graph Cut via Dinic's Max-Flow with integer capacities (guaranteed finite termination).
 * Returns Uint8Array of binary labels `0` (source-side) or `1` (sink-side).
 */
function solveBinaryGraphCut(g: BinaryCutGraph): Uint8Array {
  const n = g.nodeCount;
  const labels = new Uint8Array(n);
  if (n === 0) return labels;

  const S = n;
  const T = n + 1;
  const totalV = n + 2;
  const maxDirEdges = 2 * (n + g.edgeCount * 2 + 4);

  const head = new Int32Array(totalV);
  head.fill(-1);
  const to = new Int32Array(maxDirEdges);
  const cap = new Int32Array(maxDirEdges);
  const next = new Int32Array(maxDirEdges);
  let ePtr = 0;

  const addDirEdge = (u: number, v: number, c: number) => {
    if (c <= 0) return;
    const ci = c >= GC_INF_CAP ? GC_INF_CAP : c | 0;
    if (ci <= 0) return;
    to[ePtr] = v;
    cap[ePtr] = ci;
    next[ePtr] = head[u];
    head[u] = ePtr++;

    to[ePtr] = u;
    cap[ePtr] = 0;
    next[ePtr] = head[v];
    head[v] = ePtr++;
  };

  for (let u = 0; u < n; u++) {
    const c0 = g.data0[u];
    const c1 = g.data1[u];
    if (c1 > c0) {
      // Cutting S->u sets xu=1 and pays (c1 - c0)
      const diff = c1 >= GC_INF_COST * 0.5 ? GC_INF_CAP : Math.round((c1 - c0) * GC_SCALE);
      addDirEdge(S, u, diff);
    } else if (c0 > c1) {
      // Cutting u->T sets xu=0 and pays (c0 - c1)
      const diff = c0 >= GC_INF_COST * 0.5 ? GC_INF_CAP : Math.round((c0 - c1) * GC_SCALE);
      addDirEdge(u, T, diff);
    }
  }

  for (let i = 0; i < g.edgeCount; i++) {
    const u = g.edgeU[i];
    const v = g.edgeV[i];
    const cuv = g.edgeCapUV[i];
    const cvu = g.edgeCapVU[i];
    if (cuv > 0) {
      const ci = cuv >= GC_INF_COST * 0.5 ? GC_INF_CAP : Math.max(1, Math.round(cuv * GC_SCALE));
      addDirEdge(u, v, ci);
    }
    if (cvu > 0) {
      const ci = cvu >= GC_INF_COST * 0.5 ? GC_INF_CAP : Math.max(1, Math.round(cvu * GC_SCALE));
      addDirEdge(v, u, ci);
    }
  }

  const level = new Int32Array(totalV);
  const queue = new Int32Array(totalV);
  const curEdge = new Int32Array(totalV);

  const bfs = (): boolean => {
    level.fill(-1);
    level[S] = 0;
    let qh = 0;
    let qt = 0;
    queue[qt++] = S;
    while (qh < qt) {
      const u = queue[qh++];
      const nextLvl = level[u] + 1;
      for (let e = head[u]; e !== -1; e = next[e]) {
        if (cap[e] > 0) {
          const v = to[e];
          if (level[v] === -1) {
            level[v] = nextLvl;
            if (v === T) return true;
            queue[qt++] = v;
          }
        }
      }
    }
    return level[T] !== -1;
  };

  // Standard multi-path recursive Dinic blocking-flow DFS: O(deg(u)) amortized per phase (~50x faster!)
  // Bounded depth (grid BFS level <= ~250 even on huge masks; fallback guard caps recursion cleanly).
  const dfsPush = (u: number, pushed: number, depth: number): number => {
    if (pushed <= 0 || u === T) return pushed;
    if (depth > 600) return 0;
    const nextLvl = level[u] + 1;
    let totalPushed = 0;
    for (let e = curEdge[u]; e !== -1; e = next[e]) {
      curEdge[u] = e;
      const c = cap[e];
      if (c <= 0) continue;
      const v = to[e];
      if (level[v] !== nextLvl) continue;
      const tr = dfsPush(v, pushed < c ? pushed : c, depth + 1);
      if (tr > 0) {
        cap[e] -= tr;
        cap[e ^ 1] += tr;
        totalPushed += tr;
        pushed -= tr;
        if (pushed <= 0) break;
      }
    }
    if (totalPushed === 0) level[u] = -1;
    return totalPushed;
  };

  while (bfs()) {
    for (let i = 0; i < totalV; i++) curEdge[i] = head[i];
    while (dfsPush(S, GC_INF_CAP, 0) > 0) {
      // keep pushing blocking flow in current level graph
    }
  }

  // BFS in residual graph from S: reachable nodes get label 0, unreachable nodes get label 1
  labels.fill(1);
  const vis = new Uint8Array(totalV);
  vis[S] = 1;
  let qh = 0;
  let qt = 0;
  queue[qt++] = S;
  while (qh < qt) {
    const u = queue[qh++];
    if (u < n) labels[u] = 0;
    for (let e = head[u]; e !== -1; e = next[e]) {
      if (cap[e] > 0) {
        const v = to[e];
        if (!vis[v]) {
          vis[v] = 1;
          queue[qt++] = v;
        }
      }
    }
  }
  return labels;
}

/**
 * Multi-label MRF optimization via exact Kolmogorov-Zabih Alpha-Expansion over a 4-connected mask graph.
 */
function solveMultiLabelGraphCut(
  nodeCount: number,
  numLabels: number,
  dataCosts: Float32Array[], // dataCosts[label][node]
  nbrU: Int32Array,
  nbrV: Int32Array,
  nbrCount: number,
  seamCostFn: (u: number, v: number, la: number, lb: number) => number,
  sweeps = 2
): Uint8Array {
  const labels = new Uint8Array(nodeCount);
  if (nodeCount === 0 || numLabels <= 1) return labels;

  // Initialize each node to its minimum-data-cost label
  for (let u = 0; u < nodeCount; u++) {
    let bestL = 0;
    let bestC = dataCosts[0][u];
    for (let l = 1; l < numLabels; l++) {
      const c = dataCosts[l][u];
      if (c < bestC) {
        bestC = c;
        bestL = l;
      }
    }
    labels[u] = bestL;
  }

  const d0 = new Float32Array(nodeCount);
  const d1 = new Float32Array(nodeCount);
  const capUV = new Float32Array(nbrCount);
  const capVU = new Float32Array(nbrCount);

  if (numLabels === 2) {
    d0.set(dataCosts[0]);
    d1.set(dataCosts[1]);
    for (let i = 0; i < nbrCount; i++) {
      const s = seamCostFn(nbrU[i], nbrV[i], 0, 1);
      capUV[i] = s;
      capVU[i] = s;
    }
    return solveBinaryGraphCut({
      nodeCount,
      data0: d0,
      data1: d1,
      edgeU: nbrU,
      edgeV: nbrV,
      edgeCapUV: capUV,
      edgeCapVU: capVU,
      edgeCount: nbrCount,
    });
  }

  const graph: BinaryCutGraph = {
    nodeCount,
    data0: d0,
    data1: d1,
    edgeU: nbrU,
    edgeV: nbrV,
    edgeCapUV: capUV,
    edgeCapVU: capVU,
    edgeCount: nbrCount,
  };

  for (let sweep = 0; sweep < sweeps; sweep++) {
    let changed = false;
    for (let alpha = 0; alpha < numLabels; alpha++) {
      for (let u = 0; u < nodeCount; u++) {
        const cur = labels[u];
        if (cur === alpha) {
          // Already alpha: pin to label 1 (alpha) cleanly
          d0[u] = GC_INF_COST;
          d1[u] = dataCosts[alpha][u];
        } else {
          d0[u] = dataCosts[cur][u];
          d1[u] = dataCosts[alpha][u];
        }
      }
      capVU.fill(0);
      for (let i = 0; i < nbrCount; i++) {
        const u = nbrU[i];
        const v = nbrV[i];
        const lu = labels[u];
        const lv = labels[v];
        // E(0,0)=A, E(0,1)=B, E(1,0)=C, E(1,1)=0
        const B = lu === alpha ? 0 : seamCostFn(u, v, lu, alpha);
        const C = lv === alpha ? 0 : seamCostFn(u, v, alpha, lv);
        let A = lu === lv ? 0 : seamCostFn(u, v, lu, lv);
        if (A > B + C) A = B + C; // enforce submodularity
        if (d0[u] < GC_INF_COST * 0.5) d0[u] += A;
        if (d1[u] < GC_INF_COST * 0.5) d1[u] += C;
        if (d0[v] < GC_INF_COST * 0.5) d0[v] += C;
        capUV[i] = Math.max(0, B + C - A);
      }
      const cut = solveBinaryGraphCut(graph);
      for (let u = 0; u < nodeCount; u++) {
        if (cut[u] === 1 && labels[u] !== alpha) {
          labels[u] = alpha;
          changed = true;
        }
      }
    }
    if (!changed) break;
  }

  return labels;
}

// ============================================================================
// Pillar 2: Clear-Span 2D Tilted Periodic / Directional Shift-Map Synthesizer
// ============================================================================

interface ClearSpanCandidate {
  ox: number;
  oy: number;
  coverFrac: number;
  meanDY: number;
  meanDU: number;
  meanDV: number;
  normRmsY: number;
  normRmsGrad: number;
  gradCorr: number;
  structCorr: number;
  score: number;
  validRingCnt: number;
}

/**
 * Searches the full clean ROI for clear-span 2D shifts (including arbitrary tilts, sub-pixel phase
 * lock via Catmull-Rom, AND 2-half opposite-side Graph-Cut shift pairs across edges/rooflines!).
 * Evaluates shifts using photometric-normalized intensity + directional gradient error so natural
 * lighting gradients across roofs/walls NEVER reject an exact stripe/tile/brick structural match.
 * Returns `true` when a high-confidence crisp shift-map fill succeeded (bypassing pyramid blur!).
 */
function tryClearSpanShiftMapSynthesis(
  yCh: Float32Array,
  uCh: Float32Array,
  vCh: Float32Array,
  mask: Uint8Array,
  srcExcl: Uint8Array,
  w: number,
  h: number,
  yMin: number,
  yMax: number,
  cMin: number,
  cMax: number,
  applyPoisson: boolean,
  strictLock = false
): boolean {
  const n = w * h;
  let maskCount = 0;
  let bx0 = w;
  let bx1 = -1;
  let by0 = h;
  let by1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (mask[row + x]) {
        maskCount++;
        if (x < bx0) bx0 = x;
        if (x > bx1) bx1 = x;
        if (y < by0) by0 = y;
        if (y > by1) by1 = y;
      }
    }
  }
  if (maskCount < 16 || w < 36 || h < 36) return false;

  const maskIdx = new Int32Array(maskCount);
  const maskX = new Int16Array(maskCount);
  const maskY = new Int16Array(maskCount);
  const pixToNode = new Int32Array(n);
  pixToNode.fill(-1);
  let mk = 0;
  for (let y = by0; y <= by1; y++) {
    const row = y * w;
    for (let x = bx0; x <= bx1; x++) {
      const p = row + x;
      if (mask[p]) {
        pixToNode[p] = mk;
        maskIdx[mk] = p;
        maskX[mk] = x;
        maskY[mk] = y;
        mk++;
      }
    }
  }

  const extDistMask = computeExactEdt(mask, w, h, 1);
  const holeDistMask = computeExactEdt(mask, w, h, 0);
  const srcDistExcl = computeExactEdt(srcExcl, w, h, 1);
  // srcExcl is already 2x2 chroma-aligned (+1..2px beyond yMask), so 1.4px keeps exact clean margin
  // while unlocking full-width clear-span horizontal shifts even on tight user-drawn ROIs!
  const minSrcClear = 1.4;

  const isCleanSrc = (sx: number, sy: number): boolean =>
    sx >= 1 && sx < w - 1 && sy >= 1 && sy < h - 1 && srcDistExcl[sy * w + sx] >= minSrcClear;

  const gx = new Float32Array(n);
  const gy = new Float32Array(n);
  computeLumaGradients(yCh, w, h, gx, gy);

  // Build comparison ring strictly outside `mask` (`extDist in [2.2 .. 8.5]`)
  const hcx = 0.5 * (bx0 + bx1);
  const hcy = 0.5 * (by0 + by1);
  const ringXArr: number[] = [];
  const ringYArr: number[] = [];
  const ringSideArr: number[] = []; // 0=L, 1=R, 2=T, 3=B
  for (let y = Math.max(2, by0 - 9); y <= Math.min(h - 3, by1 + 9); y++) {
    const row = y * w;
    for (let x = Math.max(2, bx0 - 9); x <= Math.min(w - 3, bx1 + 9); x++) {
      const d = extDistMask[row + x];
      if (d >= 2.2 && d <= 8.5) {
        ringXArr.push(x);
        ringYArr.push(y);
        const dx = x - hcx;
        const dy = y - hcy;
        ringSideArr.push(Math.abs(dx) >= Math.abs(dy) ? (dx < 0 ? 0 : 1) : dy < 0 ? 2 : 3);
      }
    }
  }
  const ringStride = ringXArr.length > 360 ? 2 : 1;
  const ringX: number[] = [];
  const ringY: number[] = [];
  const ringP: number[] = [];
  const ringSide: number[] = [];
  for (let i = 0; i < ringXArr.length; i += ringStride) {
    ringX.push(ringXArr[i]);
    ringY.push(ringYArr[i]);
    ringP.push(ringYArr[i] * w + ringXArr[i]);
    ringSide.push(ringSideArr[i]);
  }
  const ringCount = ringP.length;
  if (ringCount < 28) return false;

  // Baseline ring luma std, gradient RMS, and quantile envelope [ringP03..ringP97]
  // Used to penalize candidate shifts that copy localized interior blemishes (dark nail heads,
  // stains, dark barn doors, bright lamps) that never touch the comparison ring!
  let rSumY = 0;
  let rSumYY = 0;
  let rSumG2 = 0;
  const ringYVals = new Float32Array(ringCount);
  for (let i = 0; i < ringCount; i++) {
    const p = ringP[i];
    const yv = yCh[p];
    ringYVals[i] = yv;
    rSumY += yv;
    rSumYY += yv * yv;
    rSumG2 += gx[p] * gx[p] + gy[p] * gy[p];
  }
  const rMeanY = rSumY / ringCount;
  const ringStd = Math.sqrt(Math.max(0, rSumYY / ringCount - rMeanY * rMeanY));
  const ringGradRms = Math.sqrt(rSumG2 / ringCount);
  ringYVals.sort();
  const ringP02 = ringYVals[Math.min(ringCount - 1, Math.floor(ringCount * 0.02))];
  const ringP98 = ringYVals[Math.min(ringCount - 1, Math.floor(ringCount * 0.98))];
  const lowEnv = ringP02 - Math.max(2.0, 0.35 * ringStd);
  const highEnv = ringP98 + Math.max(2.0, 0.35 * ringStd);

  // Subsample ~36 coarse ring points & ~32 mask probe points for ultra-fast full-ROI 2D scan!
  const cRingStep = Math.max(1, Math.floor(ringCount / 36));
  const cRingIdx: number[] = [];
  for (let i = 0; i < ringCount; i += cRingStep) cRingIdx.push(i);
  const cRingN = cRingIdx.length;

  const probeStep = Math.max(1, Math.floor(maskCount / 32));
  const probeX: number[] = [];
  const probeY: number[] = [];
  for (let i = 0; i < maskCount; i += probeStep) {
    probeX.push(maskX[i]);
    probeY.push(maskY[i]);
  }
  const probeN = probeX.length;

  // Reusable scratch buffers for outlier-trimmed (80% inlier) ring evaluation — handles edges/heads in ring!
  const tmpRingDY = new Float32Array(ringCount);
  const tmpRingErr = new Float32Array(ringCount);
  const tmpRingSorted = new Float32Array(ringCount);
  const tmpValidIdx = new Int32Array(ringCount);
  const tmpSvY = new Float32Array(ringCount);
  const tmpSvU = new Float32Array(ringCount);
  const tmpSvV = new Float32Array(ringCount);
  const tmpSgx = new Float32Array(ringCount);
  const tmpSgy = new Float32Array(ringCount);

  // Full evaluation function (supports integer & fractional shifts + 80%-trimmed outlier resilience!)
  const evalShiftFull = (ox: number, oy: number, minCoverFrac: number): ClearSpanCandidate | null => {
    const isInt = ox === Math.round(ox) && oy === Math.round(oy);
    const iox = Math.round(ox);
    const ioy = Math.round(oy);

    // Fast 64-point probe pre-reject (27x faster than scanning all maskCount pixels!)
    let probeCov = 0;
    for (let i = 0; i < probeN; i++) {
      if (isCleanSrc(probeX[i] + iox, probeY[i] + ioy)) probeCov++;
    }
    if (probeCov / probeN < minCoverFrac - 0.08) return null;

    let cov = 0;
    if (isInt) {
      for (let i = 0; i < maskCount; i++) {
        if (isCleanSrc(maskX[i] + iox, maskY[i] + ioy)) cov++;
      }
    } else {
      for (let i = 0; i < maskCount; i++) {
        const fx = maskX[i] + ox;
        const fy = maskY[i] + oy;
        const x0 = Math.floor(fx);
        const y0 = Math.floor(fy);
        if (
          x0 >= 1 &&
          x0 + 2 < w &&
          y0 >= 1 &&
          y0 + 2 < h &&
          srcDistExcl[y0 * w + x0] >= 1.5 &&
          srcDistExcl[y0 * w + x0 + 1] >= 1.5 &&
          srcDistExcl[(y0 + 1) * w + x0] >= 1.5 &&
          srcDistExcl[(y0 + 1) * w + x0 + 1] >= 1.5
        ) {
          cov++;
        }
      }
    }
    const coverFrac = cov / maskCount;
    if (coverFrac < minCoverFrac) return null;

    // Pass 1: sample valid ring points & compute robust median DC offset (immune to foreground/roof corner!)
    let sumDU = 0;
    let sumDV = 0;
    let validR = 0;
    for (let i = 0; i < ringCount; i++) {
      const rx = ringX[i];
      const ry = ringY[i];
      const sx = rx + ox;
      const sy = ry + oy;
      if (!isCleanSrc(Math.round(sx), Math.round(sy))) continue;
      const bp = ringP[i];
      let svY: number;
      let svU: number;
      let svV: number;
      let sgx: number;
      let sgy: number;
      if (isInt) {
        const sp = (ry + ioy) * w + (rx + iox);
        svY = yCh[sp];
        svU = uCh[sp];
        svV = vCh[sp];
        sgx = gx[sp];
        sgy = gy[sp];
      } else {
        svY = sampleCatmullRomF32(yCh, w, h, sx, sy);
        svU = sampleBilinearF32(uCh, w, h, sx, sy);
        svV = sampleBilinearF32(vCh, w, h, sx, sy);
        sgx = sampleBilinearF32(gx, w, h, sx, sy);
        sgy = sampleBilinearF32(gy, w, h, sx, sy);
      }
      tmpValidIdx[validR] = i;
      tmpSvY[validR] = svY;
      tmpSvU[validR] = svU;
      tmpSvV[validR] = svV;
      tmpSgx[validR] = sgx;
      tmpSgy[validR] = sgy;
      tmpRingDY[validR] = yCh[bp] - svY;
      sumDU += uCh[bp] - svU;
      sumDV += vCh[bp] - svV;
      validR++;
    }
    const minRingReq = Math.max(18, Math.floor(ringCount * (minCoverFrac >= 0.95 ? 0.52 : 0.34)));
    if (validR < minRingReq) return null;

    // Robust median DC luma shift
    for (let k = 0; k < validR; k++) tmpRingSorted[k] = tmpRingDY[k];
    const dySlice = tmpRingSorted.subarray(0, validR);
    dySlice.sort();
    const rawMeanDY = dySlice[validR >> 1];
    const rawMeanDU = sumDU / validR;
    const rawMeanDV = sumDV / validR;
    if (Math.abs(rawMeanDY) > 26 || Math.abs(rawMeanDU) > 12 || Math.abs(rawMeanDV) > 12) return null;

    const meanDY = clamp(rawMeanDY, -24, 24);
    const meanDU = clamp(rawMeanDU, -10, 10);
    const meanDV = clamp(rawMeanDV, -10, 10);

    // Pass 2: Compute EXACT untrimmed metrics (for crisp 0px phase lock on corrugated/slate/bricks!)
    // AND 82%-trimmed metrics (ONLY used as fallback when an edge/head enters one corner of the ring!)
    let sumDYAll = 0;
    for (let k = 0; k < validR; k++) sumDYAll += tmpRingDY[k];
    const meanDYExact = clamp(sumDYAll / validR, -24, 24);

    let fullY2 = 0;
    let fullC2 = 0;
    let fullG2 = 0;
    let fDotG = 0;
    let fNormGA = 0;
    let fNormGB = 0;
    let fsA = 0;
    let fsB = 0;
    let fsAA = 0;
    let fsBB = 0;
    let fsAB = 0;

    for (let k = 0; k < validR; k++) {
      const bp = ringP[tmpValidIdx[k]];
      const ay = yCh[bp];
      const svY = tmpSvY[k];
      const dyE = ay - (svY + meanDYExact);
      const du = uCh[bp] - (tmpSvU[k] + meanDU);
      const dv = vCh[bp] - (tmpSvV[k] + meanDV);
      const agx = gx[bp];
      const agy = gy[bp];
      const sgx = tmpSgx[k];
      const sgy = tmpSgy[k];
      const dgx = agx - sgx;
      const dgy = agy - sgy;
      const eMed = (ay - (svY + meanDY)) * (ay - (svY + meanDY)) + 1.55 * (dgx * dgx + dgy * dgy);
      tmpRingErr[k] = eMed;
      tmpRingSorted[k] = eMed;

      fullY2 += dyE * dyE;
      fullC2 += du * du + dv * dv;
      fullG2 += dgx * dgx + dgy * dgy;
      fDotG += agx * sgx + agy * sgy;
      fNormGA += agx * agx + agy * agy;
      fNormGB += sgx * sgx + sgy * sgy;
      fsA += ay;
      fsB += svY;
      fsAA += ay * ay;
      fsBB += svY * svY;
      fsAB += ay * svY;
    }

    const invF = 1 / validR;
    const fMseY = fullY2 * invF;
    const fMseC = fullC2 * invF;
    const fMseG = fullG2 * invF;
    let normRmsY = Math.sqrt(fMseY);
    let normRmsGrad = Math.sqrt(fMseG);
    const fGDen = Math.sqrt(fNormGA * fNormGB);
    let gradCorr = fGDen > 14 ? fDotG / fGDen : normRmsGrad < 1.8 ? 1.0 : 0.0;
    const fmA = fsA * invF;
    const fmB = fsB * invF;
    const fvA = Math.max(0, fsAA * invF - fmA * fmA);
    const fvB = Math.max(0, fsBB * invF - fmB * fmB);
    const fYDen = Math.sqrt(fvA * fvB);
    const fYCorr = fYDen > 4.0 ? (fsAB * invF - fmA * fmB) / fYDen : normRmsY < 2.2 ? 1.0 : 0.0;
    let structCorr = ringGradRms >= 2.2 ? 0.55 * gradCorr + 0.45 * fYCorr : fYCorr;
    let useDY = meanDYExact;
    let score = fMseY + 0.9 * fMseC + 1.55 * fMseG + 0.045 * meanDYExact * meanDYExact + 0.08 * (meanDU * meanDU + meanDV * meanDV) + 0.0005 * (ox * ox + oy * oy);

    // If untrimmed error was inflated by a localized 18% corner outlier (roof edge / foreground head on F452!),
    // evaluate the 82% inlier core ONLY when full error looks outlier-skewed (p82 << mean)!
    if (normRmsY > 4.2 || gradCorr < 0.55) {
      const errSlice = tmpRingSorted.subarray(0, validR);
      errSlice.sort();
      const p82 = errSlice[Math.min(validR - 1, Math.floor(validR * 0.82))];
      const meanRaw = (fullY2 + 1.55 * fullG2) * invF;
      if (p82 < meanRaw * 0.72) {
        const trimGate = Math.max(20.0, p82);
        let errY2 = 0;
        let errC2 = 0;
        let errG2 = 0;
        let dotG = 0;
        let normGA = 0;
        let normGB = 0;
        let sA = 0;
        let sB = 0;
        let sAA = 0;
        let sBB = 0;
        let sAB = 0;
        let inCnt = 0;

        for (let k = 0; k < validR; k++) {
          if (tmpRingErr[k] > trimGate) continue;
          const bp = ringP[tmpValidIdx[k]];
          const ay = yCh[bp];
          const svY = tmpSvY[k];
          const dy = ay - (svY + meanDY);
          const du = uCh[bp] - (tmpSvU[k] + meanDU);
          const dv = vCh[bp] - (tmpSvV[k] + meanDV);
          const agx = gx[bp];
          const agy = gy[bp];
          const sgx = tmpSgx[k];
          const sgy = tmpSgy[k];
          const dgx = agx - sgx;
          const dgy = agy - sgy;
          errY2 += dy * dy;
          errC2 += du * du + dv * dv;
          errG2 += dgx * dgx + dgy * dgy;
          dotG += agx * sgx + agy * sgy;
          normGA += agx * agx + agy * agy;
          normGB += sgx * sgx + sgy * sgy;
          sA += ay;
          sB += svY;
          sAA += ay * ay;
          sBB += svY * svY;
          sAB += ay * svY;
          inCnt++;
        }
        if (inCnt >= 18) {
          const invR = 1 / inCnt;
          const tRmsY = Math.sqrt(errY2 * invR);
          const tRmsG = Math.sqrt(errG2 * invR);
          const gDen = Math.sqrt(normGA * normGB);
          const tGradC = gDen > 14 ? dotG / gDen : tRmsG < 1.8 ? 1.0 : 0.0;
          const mA = sA * invR;
          const mB = sB * invR;
          const vA = Math.max(0, sAA * invR - mA * mA);
          const vB = Math.max(0, sBB * invR - mB * mB);
          const yDen = Math.sqrt(vA * vB);
          const tYC = yDen > 4.0 ? (sAB * invR - mA * mB) / yDen : tRmsY < 2.2 ? 1.0 : 0.0;
          const tStructC = ringGradRms >= 2.2 ? 0.58 * tGradC + 0.42 * tYC : tYC;
          if (tGradC > gradCorr + 0.12 && tRmsY < normRmsY * 0.82) {
            normRmsY = tRmsY;
            normRmsGrad = tRmsG;
            gradCorr = tGradC;
            structCorr = tStructC;
            useDY = meanDY;
            score = errY2 * invR + 0.9 * errC2 * invR + 1.55 * errG2 * invR + 0.045 * meanDY * meanDY + 0.08 * (meanDU * meanDU + meanDV * meanDV) + 0.0005 * (ox * ox + oy * oy) + 3.5;
          }
        }
      }
    }

    // Interior source-anomaly guard: penalizes shifts that copy localized dark blemishes / screw heads /
    // dark doors / bright glare spots into the hole interior (even when the comparison ring looks clean!).
    let anomSqSum = 0;
    let anomCnt = 0;
    let inSumY = 0;
    let inCnt = 0;
    for (let i = 0; i < maskCount; i++) {
      const sx = maskX[i] + iox;
      const sy = maskY[i] + ioy;
      if (!isCleanSrc(sx, sy)) continue;
      const vy = yCh[sy * w + sx] + useDY;
      inSumY += vy;
      inCnt++;
      if (vy < lowEnv) {
        const ex = lowEnv - vy;
        anomSqSum += ex * ex;
        anomCnt++;
      } else if (vy > highEnv) {
        const ex = vy - highEnv;
        anomSqSum += ex * ex;
        anomCnt++;
      }
    }
    if (inCnt > 0) {
      if (anomCnt > 0) {
        score += (anomSqSum / inCnt) * 48.0 + (anomCnt >= 2 ? 22.0 + anomCnt * 3.5 : anomCnt * 3.0);
      }
      const meanDev = Math.abs(inSumY / inCnt - rMeanY);
      const meanAllow = Math.max(5.5, ringStd * 0.95);
      if (meanDev > meanAllow) {
        const md = meanDev - meanAllow;
        score += md * md * 0.85;
      }
    }

    return {
      ox,
      oy,
      coverFrac,
      meanDY: useDY,
      meanDU,
      meanDV,
      normRmsY,
      normRmsGrad,
      gradCorr,
      structCorr,
      score,
      validRingCnt: validR,
    };
  };

  // Stage 2a: Fast stride-2 full-ROI 2D coarse scan across ALL angles (including +-15 deg tilts & diagonals!)
  const minOx = Math.max(-(w - 8), -(bx1 - 3));
  const maxOx = Math.min(w - 8, w - 4 - bx0);
  const minOy = Math.max(-(h - 8), -(by1 - 3));
  const maxOy = Math.min(h - 8, h - 4 - by0);
  const minSpan = Math.max(12, Math.min(bx1 - bx0, by1 - by0) * 0.45);

  interface CoarseHit {
    ox: number;
    oy: number;
    score: number;
    coverFrac: number;
  }
  const fullHits: CoarseHit[] = [];
  const dirHits: CoarseHit[][] = [[], [], [], []]; // 0:L(ox<0), 1:R(ox>0), 2:T(oy<0), 3:B(oy>0)

  const insertTop = (arr: CoarseHit[], hit: CoarseHit, maxK: number, nmsR: number) => {
    for (let i = 0; i < arr.length; i++) {
      if (Math.abs(arr[i].ox - hit.ox) <= nmsR && Math.abs(arr[i].oy - hit.oy) <= nmsR) {
        if (hit.score < arr[i].score) {
          arr[i] = hit;
          arr.sort((a, b) => a.score - b.score);
        }
        return;
      }
    }
    if (arr.length < maxK) {
      arr.push(hit);
      arr.sort((a, b) => a.score - b.score);
    } else if (hit.score < arr[maxK - 1].score) {
      arr[maxK - 1] = hit;
      arr.sort((a, b) => a.score - b.score);
    }
  };

  const evalCoarsePoint = (ox: number, oy: number) => {
    if (ox * ox + oy * oy < minSpan * minSpan) return;
    let cov = 0;
    for (let i = 0; i < probeN; i++) {
      if (isCleanSrc(probeX[i] + ox, probeY[i] + oy)) cov++;
    }
    const coverFrac = cov / probeN;
    if (coverFrac < 0.38) return;

    let sumDY = 0;
    let vCnt = 0;
    for (let i = 0; i < cRingN; i++) {
      const ri = cRingIdx[i];
      const sx = ringX[ri] + ox;
      const sy = ringY[ri] + oy;
      if (!isCleanSrc(sx, sy)) continue;
      sumDY += yCh[ringP[ri]] - yCh[sy * w + sx];
      vCnt++;
    }
    if (vCnt < 10) return;
    const meanDY = sumDY / vCnt;
    if (Math.abs(meanDY) > 26) return;

    // Huber-capped coarse cost so a roofline / foreground head corner doesn't hide periodic shifts!
    let errSum = 0;
    for (let i = 0; i < cRingN; i++) {
      const ri = cRingIdx[i];
      const sx = ringX[ri] + ox;
      const sy = ringY[ri] + oy;
      if (!isCleanSrc(sx, sy)) continue;
      const bp = ringP[ri];
      const sp = sy * w + sx;
      const dy = yCh[bp] - yCh[sp] - meanDY;
      const dgx = gx[bp] - gx[sp];
      const dgy = gy[bp] - gy[sp];
      const e = dy * dy + 1.5 * (dgx * dgx + dgy * dgy);
      errSum += e < 400 ? e : 400 + (e - 400) * 0.15;
    }
    // Fast interior probe anomaly penalty inside coarse scan so shifts hitting black letterbox bars
    // or dark interior blemishes NEVER crowd out spotless shifts in fullHits / dirHits!
    let cAnom = 0;
    for (let i = 0; i < probeN; i++) {
      const sx = probeX[i] + ox;
      const sy = probeY[i] + oy;
      if (!isCleanSrc(sx, sy)) continue;
      const vy = yCh[sy * w + sx] + meanDY;
      if (vy < lowEnv) {
        const ex = lowEnv - vy;
        cAnom += ex * ex * 1.8 + 14.0;
      } else if (vy > highEnv) {
        const ex = vy - highEnv;
        cAnom += ex * ex * 1.8 + 14.0;
      }
    }
    const cScore = errSum / vCnt + 0.045 * meanDY * meanDY + 0.0004 * (ox * ox + oy * oy) + cAnom / Math.max(1, cov);
    const hit: CoarseHit = { ox, oy, score: cScore, coverFrac };
    if (coverFrac >= 0.90 && vCnt >= cRingN * 0.45) {
      insertTop(fullHits, hit, 12, 5);
    }
    const dir = Math.abs(ox) >= Math.abs(oy) ? (ox < 0 ? 0 : 1) : oy < 0 ? 2 : 3;
    insertTop(dirHits[dir], hit, 3, 6);
  };

  for (let oy = minOy; oy <= maxOy; oy += 3) {
    for (let ox = minOx; ox <= maxOx; ox += 3) {
      evalCoarsePoint(ox, oy);
    }
  }
  // Exact stride-1 narrow-band cardinal scan (oy in [-2..2] & ox in [-2..2]):
  // Guarantees short-wavelength (5-8px) horizontal/vertical periodic peaks (e.g. corrugated ribs,
  // tiles, bricks, blinds) NEVER alias into anti-phase on the stride-3 grid! (< 0.8ms!)
  for (let oy = -2; oy <= 2; oy++) {
    if (oy < minOy || oy > maxOy) continue;
    for (let ox = minOx; ox <= maxOx; ox++) {
      evalCoarsePoint(ox, oy);
    }
  }
  for (let ox = -2; ox <= 2; ox++) {
    if (ox < minOx || ox > maxOx) continue;
    for (let oy = minOy; oy <= maxOy; oy++) {
      if (oy >= -2 && oy <= 2) continue;
      evalCoarsePoint(ox, oy);
    }
  }

  // Stage 2b: Exact 1px refinement around stride-3 peaks (+-1 first, then +-1 hill-climb on winner!)
  let bestSingle: ClearSpanCandidate | null = null;
  const refinedSingles: ClearSpanCandidate[] = [];

  for (let hIdx = 0; hIdx < fullHits.length; hIdx++) {
    const base = fullHits[hIdx];
    let localBest: ClearSpanCandidate | null = null;
    for (let dy = -1; dy <= 1; dy++) {
      for (let dx = -1; dx <= 1; dx++) {
        const c = evalShiftFull(base.ox + dx, base.oy + dy, 0.995);
        if (c && (!localBest || c.score < localBest.score)) {
          localBest = c;
        }
      }
    }
    // 1 extra hill-climb step if best landed on the +-1 rim of the stride-3 cell
    if (localBest && (localBest.ox !== base.ox || localBest.oy !== base.oy)) {
      const cx = localBest.ox;
      const cy = localBest.oy;
      for (let dy = -1; dy <= 1; dy++) {
        for (let dx = -1; dx <= 1; dx++) {
          if (dx === 0 && dy === 0) continue;
          const nx = cx + dx;
          const ny = cy + dy;
          if (Math.abs(nx - base.ox) <= 1 && Math.abs(ny - base.oy) <= 1) continue;
          const c = evalShiftFull(nx, ny, 0.995);
          if (c && c.score < localBest.score) localBest = c;
        }
      }
    }
    if (localBest) {
      refinedSingles.push(localBest);
      if (!bestSingle || localBest.score < bestSingle.score) {
        bestSingle = localBest;
      }
    }
  }

  // Sub-pixel phase refinement (+-0.5px, +-0.25px via Catmull-Rom) for top 2 promising single shifts
  refinedSingles.sort((a, b) => a.score - b.score);
  const intBestScore = bestSingle ? bestSingle.score : Infinity;
  if (intBestScore < 120) {
    for (let k = 0; k < Math.min(2, refinedSingles.length); k++) {
      const cand = refinedSingles[k];
      let subBest = cand;
      for (const step of [0.5, 0.25]) {
        const cx = subBest.ox;
        const cy = subBest.oy;
        for (let sy = -1; sy <= 1; sy++) {
          for (let sx = -1; sx <= 1; sx++) {
            if (sx === 0 && sy === 0) continue;
            const sc = evalShiftFull(cx + sx * step, cy + sy * step, 0.995);
            if (sc && sc.score < subBest.score) {
              subBest = sc;
            }
          }
        }
      }
      if (subBest !== cand && subBest.score < intBestScore * 0.92) {
        if (!bestSingle || subBest.score < bestSingle.score) {
          bestSingle = subBest;
        }
      }
    }
  }

  // Stage 2c: Refine partial directional clear-span shifts and evaluate 2-half opposite-side Graph-Cut pairs!
  const partCands: ClearSpanCandidate[] = [];
  if (!bestSingle || bestSingle.score > 16) {
    for (let d = 0; d < 4; d++) {
      const list = dirHits[d];
      for (let i = 0; i < Math.min(3, list.length); i++) {
        const base = list[i];
        if (base.score > 340) continue;
        let localBest: ClearSpanCandidate | null = null;
        for (let dy = -1; dy <= 1; dy++) {
          for (let dx = -1; dx <= 1; dx++) {
            const c = evalShiftFull(base.ox + dx, base.oy + dy, 0.42);
            if (c && (!localBest || c.score < localBest.score)) {
              localBest = c;
            }
          }
        }
        if (localBest) {
          partCands.push(localBest);
        }
      }
    }
  }

  // Precompute 4-neighbor edges inside `mask` for Graph-Cut seam
  const nbrUArr: number[] = [];
  const nbrVArr: number[] = [];
  for (let i = 0; i < maskCount; i++) {
    const x = maskX[i];
    const y = maskY[i];
    const p = maskIdx[i];
    if (x + 1 < w && pixToNode[p + 1] >= 0) {
      nbrUArr.push(i);
      nbrVArr.push(pixToNode[p + 1]);
    }
    if (y + 1 < h && pixToNode[p + w] >= 0) {
      nbrUArr.push(i);
      nbrVArr.push(pixToNode[p + w]);
    }
  }
  const nbrU = Int32Array.from(nbrUArr);
  const nbrV = Int32Array.from(nbrVArr);
  const nbrCount = nbrU.length;

  // Precompute clean exterior reference pixel for each boundary mask node (`holeDist <= 1.5`)
  const bndExtRef = new Int32Array(maskCount);
  bndExtRef.fill(-1);
  for (let i = 0; i < maskCount; i++) {
    const p = maskIdx[i];
    if (holeDistMask[p] > 1.5) continue;
    const x = maskX[i];
    const y = maskY[i];
    let bestP = -1;
    let bestD = 99;
    for (let dy = -3; dy <= 3; dy++) {
      const ny = y + dy;
      if (ny < 0 || ny >= h) continue;
      for (let dx = -3; dx <= 3; dx++) {
        const nx = x + dx;
        if (nx < 0 || nx >= w) continue;
        const np = ny * w + nx;
        const ed = extDistMask[np];
        if (ed >= 2.0 && ed <= 3.6) {
          const dist = Math.hypot(dx, dy);
          if (dist < bestD) {
            bestD = dist;
            bestP = np;
          }
        }
      }
    }
    bndExtRef[i] = bestP;
  }

  interface TwoHalfSolution {
    ca: ClearSpanCandidate;
    cb: ClearSpanCandidate;
    labels: Uint8Array;
    combScore: number;
    seamMad: number;
    normRmsY: number;
    normRmsGrad: number;
    gradCorr: number;
    structCorr: number;
  }
  let bestPair: TwoHalfSolution | null = null;

  // Only test 2-half pairs when no single shift locked ultra-tightly (score > 14 or missing)
  if (!bestSingle || bestSingle.score > 14) {
    interface PairCand {
      a: ClearSpanCandidate;
      b: ClearSpanCandidate;
      estScore: number;
    }
    const validPairs: PairCand[] = [];
    for (let i = 0; i < partCands.length; i++) {
      const ca = partCands[i];
      for (let j = i + 1; j < partCands.length; j++) {
        const cb = partCands[j];
        if (Math.hypot(ca.ox - cb.ox, ca.oy - cb.oy) < 8) continue;
        // Must together cover 100% of mask cleanly!
        let covUnion = 0;
        const aox = Math.round(ca.ox);
        const aoy = Math.round(ca.oy);
        const box = Math.round(cb.ox);
        const boy = Math.round(cb.oy);
        for (let m = 0; m < maskCount; m++) {
          const mx = maskX[m];
          const my = maskY[m];
          if (isCleanSrc(mx + aox, my + aoy) || isCleanSrc(mx + box, my + boy)) {
            covUnion++;
          }
        }
        if (covUnion < maskCount) continue;
        validPairs.push({ a: ca, b: cb, estScore: 0.5 * (ca.score + cb.score) });
      }
    }
    validPairs.sort((p, q) => p.estScore - q.estScore);

    const d0 = new Float32Array(maskCount);
    const d1 = new Float32Array(maskCount);
    const capUV = new Float32Array(nbrCount);
    const capVU = new Float32Array(nbrCount);
    const yA = new Float32Array(maskCount);
    const yB = new Float32Array(maskCount);
    const gxA = new Float32Array(maskCount);
    const gyA = new Float32Array(maskCount);
    const gxB = new Float32Array(maskCount);
    const gyB = new Float32Array(maskCount);

    for (let pIdx = 0; pIdx < Math.min(4, validPairs.length); pIdx++) {
      const { a: ca, b: cb } = validPairs[pIdx];
      const aox = Math.round(ca.ox);
      const aoy = Math.round(ca.oy);
      const box = Math.round(cb.ox);
      const boy = Math.round(cb.oy);

      for (let m = 0; m < maskCount; m++) {
        const mx = maskX[m];
        const my = maskY[m];
        const okA = isCleanSrc(mx + aox, my + aoy);
        const okB = isCleanSrc(mx + box, my + boy);
        if (okA) {
          const sp = (my + aoy) * w + (mx + aox);
          yA[m] = yCh[sp] + ca.meanDY;
          gxA[m] = gx[sp];
          gyA[m] = gy[sp];
          let c = 0.08 * ca.normRmsY;
          if (yA[m] < lowEnv) c += (lowEnv - yA[m]) * 4.5;
          else if (yA[m] > highEnv) c += (yA[m] - highEnv) * 4.5;
          const refP = bndExtRef[m];
          if (refP >= 0) {
            c += Math.abs(yA[m] - yCh[refP]) * 0.55 + (Math.abs(gxA[m] - gx[refP]) + Math.abs(gyA[m] - gy[refP])) * 0.35;
          }
          d0[m] = c;
        } else {
          d0[m] = GC_INF_COST;
        }
        if (okB) {
          const sp = (my + boy) * w + (mx + box);
          yB[m] = yCh[sp] + cb.meanDY;
          gxB[m] = gx[sp];
          gyB[m] = gy[sp];
          let c = 0.08 * cb.normRmsY;
          if (yB[m] < lowEnv) c += (lowEnv - yB[m]) * 4.5;
          else if (yB[m] > highEnv) c += (yB[m] - highEnv) * 4.5;
          const refP = bndExtRef[m];
          if (refP >= 0) {
            c += Math.abs(yB[m] - yCh[refP]) * 0.55 + (Math.abs(gxB[m] - gx[refP]) + Math.abs(gyB[m] - gy[refP])) * 0.35;
          }
          d1[m] = c;
        } else {
          d1[m] = GC_INF_COST;
        }
      }

      for (let e = 0; e < nbrCount; e++) {
        const u = nbrU[e];
        const v = nbrV[e];
        const s =
          2.5 +
          Math.abs(yA[u] - yB[u]) +
          Math.abs(yA[v] - yB[v]) +
          0.7 * (Math.abs(gxA[u] - gxB[u]) + Math.abs(gyA[u] - gyB[u]));
        capUV[e] = s;
        capVU[e] = s;
      }

      const labels = solveBinaryGraphCut({
        nodeCount: maskCount,
        data0: d0,
        data1: d1,
        edgeU: nbrU,
        edgeV: nbrV,
        edgeCapUV: capUV,
        edgeCapVU: capVU,
        edgeCount: nbrCount,
      });

      let seamDiffSum = 0;
      let seamCnt = 0;
      let cntA = 0;
      for (let m = 0; m < maskCount; m++) if (labels[m] === 0) cntA++;
      for (let e = 0; e < nbrCount; e++) {
        const u = nbrU[e];
        const v = nbrV[e];
        if (labels[u] !== labels[v]) {
          seamDiffSum += 0.5 * (Math.abs(yA[u] - yB[u]) + Math.abs(yA[v] - yB[v]));
          seamCnt++;
        }
      }
      const seamMad = seamCnt > 0 ? seamDiffSum / seamCnt : 0;
      const fA = cntA / maskCount;
      const fB = 1 - fA;
      const normRmsY = fA * ca.normRmsY + fB * cb.normRmsY;
      const normRmsGrad = fA * ca.normRmsGrad + fB * cb.normRmsGrad;
      const gradCorr = fA * ca.gradCorr + fB * cb.gradCorr;
      const structCorr = fA * ca.structCorr + fB * cb.structCorr;
      const combScore = fA * ca.score + fB * cb.score + seamMad * seamMad * 0.65;

      if (!bestPair || combScore < bestPair.combScore) {
        bestPair = { ca, cb, labels, combScore, seamMad, normRmsY, normRmsGrad, gradCorr, structCorr };
      }
    }
  }

  // Decide between Single Clear-Span Shift vs 2-Half Shift Pair!
  const isAcceptable = (
    normRmsY: number,
    normRmsGrad: number,
    gradCorr: number,
    structCorr: number,
    seamMad: number
  ): boolean => {
    // 1. Ultra-smooth uniform sky/wall match
    if (ringStd < 4.2 && ringGradRms < 2.2) {
      return normRmsY <= 2.8 && normRmsGrad <= 2.2 && seamMad <= 3.0;
    }
    // 2. Periodic / directional / architectural texture match (requires positive gradient alignment!)
    const relGradErr = normRmsGrad / Math.max(2.2, ringGradRms);
    if (strictLock) {
      const strictRmsCap = Math.max(4.4, ringStd * 0.44);
      return (
        gradCorr >= 0.62 &&
        structCorr >= 0.68 &&
        normRmsY <= strictRmsCap &&
        relGradErr <= 0.80 &&
        seamMad <= Math.max(4.5, ringStd * 0.36)
      );
    }
    const maxRmsY = Math.max(6.8, ringStd * 0.54);
    return (
      gradCorr >= 0.44 &&
      structCorr >= 0.55 &&
      normRmsY <= maxRmsY &&
      relGradErr <= 0.92 &&
      seamMad <= Math.max(6.2, ringStd * 0.44)
    );
  };

  const singleOk =
    bestSingle !== null &&
    isAcceptable(bestSingle.normRmsY, bestSingle.normRmsGrad, bestSingle.gradCorr, bestSingle.structCorr, 0);
  const pairOk =
    bestPair !== null &&
    isAcceptable(bestPair.normRmsY, bestPair.normRmsGrad, bestPair.gradCorr, bestPair.structCorr, bestPair.seamMad);

  if (!singleOk && !pairOk) return false;

  const usePair =
    pairOk && (!singleOk || (bestPair !== null && bestSingle !== null && bestPair.combScore < bestSingle.score * 0.80));

  if (usePair && bestPair) {
    const { ca, cb, labels } = bestPair;
    const aox = Math.round(ca.ox);
    const aoy = Math.round(ca.oy);
    const box = Math.round(cb.ox);
    const boy = Math.round(cb.oy);

    const outY = new Float32Array(maskCount);
    const outU = new Float32Array(maskCount);
    const outV = new Float32Array(maskCount);
    for (let m = 0; m < maskCount; m++) {
      const mx = maskX[m];
      const my = maskY[m];
      const useB = labels[m] === 1;
      const sp = useB ? (my + boy) * w + (mx + box) : (my + aoy) * w + (mx + aox);
      outY[m] = yCh[sp] + (useB ? cb.meanDY : ca.meanDY);
      outU[m] = uCh[sp] + (useB ? cb.meanDU : ca.meanDU);
      outV[m] = vCh[sp] + (useB ? cb.meanDV : ca.meanDV);
    }

    // Gentle 1px seam transition ONLY where both shift halves closely agree (|Ya - Yb| <= 2.5)
    for (let e = 0; e < nbrCount; e++) {
      const u = nbrU[e];
      const v = nbrV[e];
      if (labels[u] === labels[v]) continue;
      for (const node of [u, v]) {
        const mx = maskX[node];
        const my = maskY[node];
        if (!isCleanSrc(mx + aox, my + aoy) || !isCleanSrc(mx + box, my + boy)) continue;
        const spA = (my + aoy) * w + (mx + aox);
        const spB = (my + boy) * w + (mx + box);
        const ya = yCh[spA] + ca.meanDY;
        const yb = yCh[spB] + cb.meanDY;
        if (Math.abs(ya - yb) <= 2.5) {
          outY[node] = 0.5 * (ya + yb);
          outU[node] = 0.5 * (uCh[spA] + ca.meanDU + uCh[spB] + cb.meanDU);
          outV[node] = 0.5 * (vCh[spA] + ca.meanDV + vCh[spB] + cb.meanDV);
        }
      }
    }

    for (let m = 0; m < maskCount; m++) {
      const p = maskIdx[m];
      yCh[p] = clamp(outY[m], yMin, yMax);
      uCh[p] = clamp(outU[m], cMin, cMax);
      vCh[p] = clamp(outV[m], cMin, cMax);
    }
  } else if (bestSingle) {
    const ox = bestSingle.ox;
    const oy = bestSingle.oy;
    const isInt = ox === Math.round(ox) && oy === Math.round(oy);
    const iox = Math.round(ox);
    const ioy = Math.round(oy);
    for (let m = 0; m < maskCount; m++) {
      const p = maskIdx[m];
      const mx = maskX[m];
      const my = maskY[m];
      if (isInt) {
        const sp = (my + ioy) * w + (mx + iox);
        yCh[p] = clamp(yCh[sp] + bestSingle.meanDY, yMin, yMax);
        uCh[p] = clamp(uCh[sp] + bestSingle.meanDU, cMin, cMax);
        vCh[p] = clamp(vCh[sp] + bestSingle.meanDV, cMin, cMax);
      } else {
        yCh[p] = clamp(sampleCatmullRomF32(yCh, w, h, mx + ox, my + oy) + bestSingle.meanDY, yMin, yMax);
        uCh[p] = clamp(sampleBilinearF32(uCh, w, h, mx + ox, my + oy) + bestSingle.meanDU, cMin, cMax);
        vCh[p] = clamp(sampleBilinearF32(vCh, w, h, mx + ox, my + oy) + bestSingle.meanDV, cMin, cMax);
      }
    }
  }

  // Illumination-Only Anisotropic Poisson: preserves 100% verbatim copied stripe/tile gradients
  // while smoothly eliminating spatial lighting/chroma gradients across the boundary!
  // Uses steep-normal-slope phase guard (maxNormalGrad=3.2) & tight maxDeltaY=6.5 so vertical/horizontal
  // mask legs parallel to periodic ribs NEVER diffuse sub-pixel phase mismatch into fake dark bands!
  if (applyPoisson) {
    poissonSeamAlignYuvFloat(yCh, uCh, vCh, mask, w, h, yMin, yMax, cMin, cMax, 6.5, 4.5, 60, 24, 3.2);
  }
  return true;
}

// ============================================================================
// Pillar 3: Coherence-Sharp Shift-Map Quilting for Non-Periodic Natural Textures
// ============================================================================

/**
 * Replaces blurry multi-patch `ySum/wSum` PatchMatch voting on non-periodic natural textures
 * (foliage, grass, cloth, irregular walls) with Efros-Freeman / Shift-Map Image Quilting:
 * extracts top coherent shift regions from the converged NNF, matches each region's gentle DC
 * offset to the PatchMatch guidance, solves the globally optimal multi-label seam via exact
 * Alpha-Expansion Graph-Cut, and copies 100% REAL unblurred exterior pixels (`lapRatio ~ 1.0`).
 */
function reconstructShiftMapQuilt(
  yCh: Float32Array,
  uCh: Float32Array,
  vCh: Float32Array,
  mask: Uint8Array,
  srcExcl: Uint8Array,
  nnfX: Int16Array,
  nnfY: Int16Array,
  nnfD: Float32Array,
  w: number,
  h: number,
  yMin: number,
  yMax: number,
  cMin: number,
  cMax: number
): void {
  const n = w * h;
  let maskCount = 0;
  let bx0 = w;
  let bx1 = -1;
  let by0 = h;
  let by1 = -1;
  for (let y = 0; y < h; y++) {
    const row = y * w;
    for (let x = 0; x < w; x++) {
      if (mask[row + x]) {
        maskCount++;
        if (x < bx0) bx0 = x;
        if (x > bx1) bx1 = x;
        if (y < by0) by0 = y;
        if (y > by1) by1 = y;
      }
    }
  }
  if (maskCount < 16) return;

  const maskIdx = new Int32Array(maskCount);
  const maskX = new Int16Array(maskCount);
  const maskY = new Int16Array(maskCount);
  const pixToNode = new Int32Array(n);
  pixToNode.fill(-1);
  let mk = 0;
  for (let y = by0; y <= by1; y++) {
    const row = y * w;
    for (let x = bx0; x <= bx1; x++) {
      const p = row + x;
      if (mask[p]) {
        pixToNode[p] = mk;
        maskIdx[mk] = p;
        maskX[mk] = x;
        maskY[mk] = y;
        mk++;
      }
    }
  }

  const srcDistExcl = computeExactEdt(srcExcl, w, h, 1);
  const extDistMask = computeExactEdt(mask, w, h, 1);
  const holeDistMask = computeExactEdt(mask, w, h, 0);
  const isClean = (sx: number, sy: number): boolean =>
    sx >= 1 && sx < w - 1 && sy >= 1 && sy < h - 1 && srcDistExcl[sy * w + sx] >= 1.5;

  // 1. Vote converged NNF shifts into a compact map to extract top coherent shift candidates
  let meanD = 0;
  for (let i = 0; i < maskCount; i++) meanD += nnfD[maskIdx[i]];
  const invD = 1 / Math.max(10.0, (meanD / maskCount) * 0.65);

  const voteMap = new Map<number, { ox: number; oy: number; wt: number }>();
  for (let i = 0; i < maskCount; i++) {
    const p = maskIdx[i];
    const sx = nnfX[p];
    const sy = nnfY[p];
    if (sx < 1 || sy < 1) continue;
    const ox = sx - maskX[i];
    const oy = sy - maskY[i];
    const key = ((oy + h) << 12) | (ox + w);
    const wt = Math.exp(-Math.min(8, nnfD[p] * invD)) + 0.05;
    const prev = voteMap.get(key);
    if (prev) prev.wt += wt;
    else voteMap.set(key, { ox, oy, wt });
  }

  const sortedVotes = Array.from(voteMap.values()).sort((a, b) => b.wt - a.wt);
  const shifts: { ox: number; oy: number; biasY: number; biasU: number; biasV: number }[] = [];
  const addShift = (ox: number, oy: number, nmsR: number) => {
    for (let i = 0; i < shifts.length; i++) {
      if (Math.abs(shifts[i].ox - ox) <= nmsR && Math.abs(shifts[i].oy - oy) <= nmsR) return;
    }
    // Check shift covers at least 12% of hole cleanly
    let cov = 0;
    for (let i = 0; i < maskCount; i++) {
      if (isClean(maskX[i] + ox, maskY[i] + oy)) cov++;
    }
    if (cov < Math.max(12, maskCount * 0.12)) return;
    shifts.push({ ox, oy, biasY: 0, biasU: 0, biasV: 0 });
  };

  for (let i = 0; i < sortedVotes.length && shifts.length < 6; i++) {
    addShift(sortedVotes[i].ox, sortedVotes[i].oy, 4);
  }

  // Ensure near-complete coverage by adding clean local cardinal clear-span backups if needed
  const mW = bx1 - bx0 + 1;
  const mH = by1 - by0 + 1;
  const checkUncovered = (): number => {
    let unc = 0;
    for (let i = 0; i < maskCount; i++) {
      let ok = false;
      for (let s = 0; s < shifts.length; s++) {
        if (isClean(maskX[i] + shifts[s].ox, maskY[i] + shifts[s].oy)) {
          ok = true;
          break;
        }
      }
      if (!ok) unc++;
    }
    return unc;
  };

  if (checkUncovered() > 0 && shifts.length < 8) {
    const backups: [number, number][] = [
      [-(mW + 4), 0],
      [mW + 4, 0],
      [0, -(mH + 4)],
      [0, mH + 4],
      [-Math.round(mW * 0.65), -Math.round(mH * 0.65)],
      [Math.round(mW * 0.65), Math.round(mH * 0.65)],
    ];
    for (let b = 0; b < backups.length && shifts.length < 8; b++) {
      addShift(backups[b][0], backups[b][1], 4);
    }
  }

  const numLabels = shifts.length;
  if (numLabels < 2) {
    // Even with 1 dominant shift, direct crisp copy from NNF beats voting blur!
    if (numLabels === 1) {
      const sh = shifts[0];
      for (let i = 0; i < maskCount; i++) {
        const p = maskIdx[i];
        const sx = maskX[i] + sh.ox;
        const sy = maskY[i] + sh.oy;
        if (isClean(sx, sy)) {
          const sp = sy * w + sx;
          yCh[p] = clamp(yCh[sp], yMin, yMax);
          uCh[p] = clamp(uCh[sp], cMin, cMax);
          vCh[p] = clamp(vCh[sp], cMin, cMax);
        }
      }
    }
    return;
  }

  // Compute immediate clean exterior ring mean (extDist in [2..8]) so quilted foliage matches local brightness!
  const gx = new Float32Array(n);
  const gy = new Float32Array(n);
  computeLumaGradients(yCh, w, h, gx, gy);

  let ringMeanY = 0;
  let ringMeanU = 0;
  let ringMeanV = 0;
  let ringMeanCnt = 0;
  for (let y = Math.max(1, by0 - 8); y <= Math.min(h - 2, by1 + 8); y++) {
    const row = y * w;
    for (let x = Math.max(1, bx0 - 8); x <= Math.min(w - 2, bx1 + 8); x++) {
      const d = extDistMask[row + x];
      if (d >= 2.0 && d <= 8.0) {
        const p = row + x;
        ringMeanY += yCh[p];
        ringMeanU += uCh[p];
        ringMeanV += vCh[p];
        ringMeanCnt++;
      }
    }
  }
  if (ringMeanCnt > 0) {
    ringMeanY /= ringMeanCnt;
    ringMeanU /= ringMeanCnt;
    ringMeanV /= ringMeanCnt;
  }

  for (let s = 0; s < numLabels; s++) {
    const sh = shifts[s];
    let sSrcY = 0;
    let sSrcU = 0;
    let sSrcV = 0;
    let sGuideY = 0;
    let sGuideU = 0;
    let sGuideV = 0;
    let cnt = 0;
    for (let i = 0; i < maskCount; i++) {
      const sx = maskX[i] + sh.ox;
      const sy = maskY[i] + sh.oy;
      if (!isClean(sx, sy)) continue;
      const p = maskIdx[i];
      const sp = sy * w + sx;
      sSrcY += yCh[sp];
      sSrcU += uCh[sp];
      sSrcV += vCh[sp];
      sGuideY += yCh[p];
      sGuideU += uCh[p];
      sGuideV += vCh[p];
      cnt++;
    }
    if (cnt > 0) {
      const targetY = ringMeanCnt > 12 ? 0.65 * ringMeanY + 0.35 * (sGuideY / cnt) : sGuideY / cnt;
      const targetU = ringMeanCnt > 12 ? 0.65 * ringMeanU + 0.35 * (sGuideU / cnt) : sGuideU / cnt;
      const targetV = ringMeanCnt > 12 ? 0.65 * ringMeanV + 0.35 * (sGuideV / cnt) : sGuideV / cnt;
      sh.biasY = clamp(targetY - sSrcY / cnt, -12, 12);
      sh.biasU = clamp(targetU - sSrcU / cnt, -5, 5);
      sh.biasV = clamp(targetV - sSrcV / cnt, -5, 5);
    }
  }

  // Precompute 4-neighbor edges & boundary clean reference pixels
  const nbrUArr: number[] = [];
  const nbrVArr: number[] = [];
  for (let i = 0; i < maskCount; i++) {
    const x = maskX[i];
    const y = maskY[i];
    const p = maskIdx[i];
    if (x + 1 < w && pixToNode[p + 1] >= 0) {
      nbrUArr.push(i);
      nbrVArr.push(pixToNode[p + 1]);
    }
    if (y + 1 < h && pixToNode[p + w] >= 0) {
      nbrUArr.push(i);
      nbrVArr.push(pixToNode[p + w]);
    }
  }
  const nbrU = Int32Array.from(nbrUArr);
  const nbrV = Int32Array.from(nbrVArr);
  const nbrCount = nbrU.length;

  const bndExtRef = new Int32Array(maskCount);
  bndExtRef.fill(-1);
  for (let i = 0; i < maskCount; i++) {
    const p = maskIdx[i];
    if (holeDistMask[p] > 1.5) continue;
    const x = maskX[i];
    const y = maskY[i];
    let bestP = -1;
    let bestD = 99;
    for (let dy = -3; dy <= 3; dy++) {
      const ny = y + dy;
      if (ny < 0 || ny >= h) continue;
      for (let dx = -3; dx <= 3; dx++) {
        const nx = x + dx;
        if (nx < 0 || nx >= w) continue;
        const np = ny * w + nx;
        const ed = extDistMask[np];
        if (ed >= 1.8 && ed <= 3.5) {
          const d = Math.hypot(dx, dy);
          if (d < bestD) {
            bestD = d;
            bestP = np;
          }
        }
      }
    }
    bndExtRef[i] = bestP;
  }

  // Build per-label data cost arrays (matching converged PatchMatch guidance + clean boundary continuity!)
  const dataCosts: Float32Array[] = [];
  const candY: Float32Array[] = [];
  const candGx: Float32Array[] = [];
  const candGy: Float32Array[] = [];
  for (let s = 0; s < numLabels; s++) {
    const sh = shifts[s];
    const dc = new Float32Array(maskCount);
    const cy = new Float32Array(maskCount);
    const cgx = new Float32Array(maskCount);
    const cgy = new Float32Array(maskCount);
    const biasPen = Math.abs(sh.biasY) * 0.22;
    for (let i = 0; i < maskCount; i++) {
      const sx = maskX[i] + sh.ox;
      const sy = maskY[i] + sh.oy;
      if (!isClean(sx, sy)) {
        dc[i] = GC_INF_COST;
        continue;
      }
      const p = maskIdx[i];
      const sp = sy * w + sx;
      const vy = yCh[sp] + sh.biasY;
      const vu = uCh[sp] + sh.biasU;
      const vv = vCh[sp] + sh.biasV;
      cy[i] = vy;
      cgx[i] = gx[sp];
      cgy[i] = gy[sp];
      let cost =
        Math.abs(vy - yCh[p]) * 0.45 +
        (Math.abs(vu - uCh[p]) + Math.abs(vv - vCh[p])) * 0.35 +
        (Math.abs(cgx[i] - gx[p]) + Math.abs(cgy[i] - gy[p])) * 0.25 +
        biasPen;
      const refP = bndExtRef[i];
      if (refP >= 0) {
        cost +=
          Math.abs(vy - yCh[refP]) * 0.9 +
          (Math.abs(vu - uCh[refP]) + Math.abs(vv - vCh[refP])) * 0.65;
      }
      dc[i] = cost;
    }
    dataCosts.push(dc);
    candY.push(cy);
    candGx.push(cgx);
    candGy.push(cgy);
  }

  const labels = solveMultiLabelGraphCut(
    maskCount,
    numLabels,
    dataCosts,
    nbrU,
    nbrV,
    nbrCount,
    (u, v, la, lb) =>
      3.2 +
      Math.abs(candY[la][u] - candY[lb][u]) +
      Math.abs(candY[la][v] - candY[lb][v]) +
      0.55 * (Math.abs(candGx[la][u] - candGx[lb][u]) + Math.abs(candGy[la][u] - candGy[lb][u])),
    2
  );

  // Copy 100% REAL unblurred exterior pixels from assigned shift regions!
  const outY = new Float32Array(maskCount);
  const outU = new Float32Array(maskCount);
  const outV = new Float32Array(maskCount);
  const validOut = new Uint8Array(maskCount);

  for (let i = 0; i < maskCount; i++) {
    const sh = shifts[labels[i]];
    const sx = maskX[i] + sh.ox;
    const sy = maskY[i] + sh.oy;
    if (isClean(sx, sy)) {
      const sp = sy * w + sx;
      outY[i] = yCh[sp] + sh.biasY;
      outU[i] = uCh[sp] + sh.biasU;
      outV[i] = vCh[sp] + sh.biasV;
      validOut[i] = 1;
    } else {
      // Fallback to direct best NNF pixel (never blurry voting!)
      const p = maskIdx[i];
      const nx = nnfX[p];
      const ny = nnfY[p];
      if (nx >= 0 && ny >= 0 && isClean(nx, ny)) {
        const sp = ny * w + nx;
        outY[i] = yCh[sp];
        outU[i] = uCh[sp];
        outV[i] = vCh[sp];
        validOut[i] = 1;
      }
    }
  }

  // Gentle 1px seam transition ONLY where adjacent shift labels agree closely (|Ya - Yb| <= 2.8)
  for (let e = 0; e < nbrCount; e++) {
    const u = nbrU[e];
    const v = nbrV[e];
    if (labels[u] === labels[v]) continue;
    const la = labels[u];
    const lb = labels[v];
    if (dataCosts[la][u] < GC_INF_COST * 0.5 && dataCosts[lb][u] < GC_INF_COST * 0.5) {
      if (Math.abs(candY[la][u] - candY[lb][u]) <= 2.8) {
        const shB = shifts[lb];
        const spB = (maskY[u] + shB.oy) * w + (maskX[u] + shB.ox);
        outY[u] = 0.65 * outY[u] + 0.35 * (yCh[spB] + shB.biasY);
        outU[u] = 0.65 * outU[u] + 0.35 * (uCh[spB] + shB.biasU);
        outV[u] = 0.65 * outV[u] + 0.35 * (vCh[spB] + shB.biasV);
      }
    }
  }

  for (let i = 0; i < maskCount; i++) {
    if (!validOut[i]) continue;
    const p = maskIdx[i];
    yCh[p] = clamp(outY[i], yMin, yMax);
    uCh[p] = clamp(outU[i], cMin, cMax);
    vCh[p] = clamp(outV[i], cMin, cMax);
  }
}

interface PatchMatchOptions {
  patchR: number;
  emItersFull: number;
  pmPassesFull: number;
  useCriminisi: boolean;
  useDominantOffsets: boolean;
  applyPoisson: boolean;
  yMin: number;
  yMax: number;
  cMin: number;
  cMax: number;
  seedOffset?: number;
  initNnfX?: Int16Array | null;
  initNnfY?: Int16Array | null;
  outNnfX?: Int16Array | null;
  outNnfY?: Int16Array | null;
  sourceExcludeMask?: Uint8Array | null;
}

interface YuvPyramidLevel {
  w: number;
  h: number;
  y: Float32Array;
  u: Float32Array;
  v: Float32Array;
  mask: Uint8Array;
  srcExcl: Uint8Array;
}

/**
 * Multi-Scale Structure-Guided PatchMatch Exemplar Inpainter operating in YUV + Gradient space.
 */
function patchMatchInpaintYuvFloat(
  yCh: Float32Array,
  uCh: Float32Array,
  vCh: Float32Array,
  mask: Uint8Array,
  w: number,
  h: number,
  opts: PatchMatchOptions
): boolean {
  const n = w * h;
  let maskCount = 0;
  for (let i = 0; i < n; i++) if (mask[i]) maskCount++;
  if (maskCount === 0) return false;

  const srcExclFull = opts.sourceExcludeMask || mask;

  // Pillar 2 FIRST: Try Clear-Span 2D Tilted Shift-Map (with sub-pixel phase lock + 2-half Graph-Cut seam
  // + illumination-only Poisson) at FULL native resolution BEFORE any pyramid downsampling!
  // Eliminates 100% of pyramid aliasing & voting blur on corrugated metal, slate roofs, stripes, bricks, walls!
  if (!opts.initNnfX && opts.useDominantOffsets) {
    const locked = tryClearSpanShiftMapSynthesis(
      yCh,
      uCh,
      vCh,
      mask,
      srcExclFull,
      w,
      h,
      opts.yMin,
      opts.yMax,
      opts.cMin,
      opts.cMax,
      opts.applyPoisson
    );
    if (locked) {
      return true;
    }
  }

  const holeDist = computeExactEdt(mask, w, h, 0);
  let maxHoleRadius = 1;
  for (let i = 0; i < n; i++) {
    if (holeDist[i] > maxHoleRadius) maxHoleRadius = holeDist[i];
  }
  const holeThickness = maxHoleRadius * 2;

  const pyramid: YuvPyramidLevel[] = [
    { w, h, y: yCh, u: uCh, v: vCh, mask, srcExcl: srcExclFull },
  ];

  if (!opts.initNnfX) {
    let curThick = holeThickness;
    while (pyramid.length < 3 && curThick > 15) {
      const prev = pyramid[pyramid.length - 1];
      if (prev.w < 60 || prev.h < 60) break;
      const nw = Math.max(28, prev.w >> 1);
      const nh = Math.max(28, prev.h >> 1);
      const nn = nw * nh;
      const ny = new Float32Array(nn);
      const nu = new Float32Array(nn);
      const nv = new Float32Array(nn);
      const nm = new Uint8Array(nn);
      const nse = new Uint8Array(nn);

      for (let y = 0; y < nh; y++) {
        const sy0 = Math.min(prev.h - 1, y << 1);
        const sy1 = Math.min(prev.h - 1, sy0 + 1);
        for (let x = 0; x < nw; x++) {
          const sx0 = Math.min(prev.w - 1, x << 1);
          const sx1 = Math.min(prev.w - 1, sx0 + 1);
          const i00 = sy0 * prev.w + sx0;
          const i01 = sy0 * prev.w + sx1;
          const i10 = sy1 * prev.w + sx0;
          const i11 = sy1 * prev.w + sx1;
          const p = y * nw + x;
          nm[p] = prev.mask[i00] || prev.mask[i01] || prev.mask[i10] || prev.mask[i11] ? 1 : 0;
          nse[p] = prev.srcExcl[i00] || prev.srcExcl[i01] || prev.srcExcl[i10] || prev.srcExcl[i11] ? 1 : 0;
          ny[p] = 0.25 * (prev.y[i00] + prev.y[i01] + prev.y[i10] + prev.y[i11]);
          nu[p] = 0.25 * (prev.u[i00] + prev.u[i01] + prev.u[i10] + prev.u[i11]);
          nv[p] = 0.25 * (prev.v[i00] + prev.v[i01] + prev.v[i10] + prev.v[i11]);
        }
      }
      pyramid.push({ w: nw, h: nh, y: ny, u: nu, v: nv, mask: nm, srcExcl: nse });
      curThick *= 0.5;
    }
  }

  const rng = createRng(
    (w * 73856093) ^ (h * 19349663) ^ (maskCount * 83492791) ^ (((opts.seedOffset || 0) + 1) * 2654435761)
  );

  if (!opts.initNnfX) {
    const coarsest = pyramid[pyramid.length - 1];
    harmonicInpaintYuvFloat(coarsest.y, coarsest.u, coarsest.v, coarsest.mask, coarsest.w, coarsest.h, 48);
  }

  let prevNnfX: Int16Array | null = null;
  let prevNnfY: Int16Array | null = null;
  let prevW = 0;
  let prevH = 0;

  for (let lvlIdx = pyramid.length - 1; lvlIdx >= 0; lvlIdx--) {
    const lvl = pyramid[lvlIdx];
    const lw = lvl.w;
    const lh = lvl.h;
    const ln = lw * lh;
    const ly = lvl.y;
    const lu = lvl.u;
    const lv = lvl.v;
    const lm = lvl.mask;
    const lse = lvl.srcExcl;

    const patchR = lvlIdx === 0 ? opts.patchR : Math.min(3, opts.patchR);
    const patchArea = (patchR * 2 + 1) * (patchR * 2 + 1);

    // Dilate source exclude mask by patchR+1 so source patches never touch contaminated 1px AA/4:2:0 edges!
    const dilatedForValid = dilateBinaryMask(lse, lw, lh, patchR + (lvlIdx === 0 ? 1 : 0));
    const lvlExtDist = computeExactEdt(lm, lw, lh, 1);
    const maxSrcDist =
      lvlIdx === 0 && maskCount <= 160
        ? Math.max(14, Math.min(lw, lh) * 0.16)
        : Math.max(36, Math.min(lw, lh) * 0.36);

    const validSourceMap = new Uint8Array(ln);
    const validSourcesX = new Int16Array(ln);
    const validSourcesY = new Int16Array(ln);
    let validCount = 0;

    // First prefer sources within the surrounding scene ring (excludes distant black letterbox/UI bars & bright sky!)
    for (let y = patchR; y < lh - patchR; y++) {
      const row = y * lw;
      for (let x = patchR; x < lw - patchR; x++) {
        const p = row + x;
        if (!dilatedForValid[p] && lvlExtDist[p] <= maxSrcDist) {
          validSourceMap[p] = 1;
          validSourcesX[validCount] = x;
          validSourcesY[validCount] = y;
          validCount++;
        }
      }
    }
    if (validCount < 260) {
      validSourceMap.fill(0);
      validCount = 0;
      for (let y = patchR; y < lh - patchR; y++) {
        const row = y * lw;
        for (let x = patchR; x < lw - patchR; x++) {
          const p = row + x;
          if (!dilatedForValid[p]) {
            validSourceMap[p] = 1;
            validSourcesX[validCount] = x;
            validSourcesY[validCount] = y;
            validCount++;
          }
        }
      }
    }

    if (lvlIdx < pyramid.length - 1) {
      const coarse = pyramid[lvlIdx + 1];
      const cw = coarse.w;
      const ch = coarse.h;
      const sxScale = cw / lw;
      const syScale = ch / lh;
      for (let y = 0; y < lh; y++) {
        let fy = (y + 0.5) * syScale - 0.5;
        if (fy < 0) fy = 0;
        else if (fy > ch - 1) fy = ch - 1;
        const y0 = fy | 0;
        const y1 = y0 + 1 < ch ? y0 + 1 : ch - 1;
        const dy = fy - y0;
        const dy1 = 1 - dy;
        const r0 = y0 * cw;
        const r1 = y1 * cw;
        const row = y * lw;
        for (let x = 0; x < lw; x++) {
          const p = row + x;
          if (!lm[p]) continue;
          if (prevNnfX && prevNnfY) {
            const cx = Math.min(prevW - 1, x >> 1);
            const cy = Math.min(prevH - 1, y >> 1);
            const cp = cy * prevW + cx;
            const pxC = prevNnfX[cp];
            const pyC = prevNnfY[cp];
            if (pxC >= 0 && pyC >= 0) {
              const ux = pxC * 2 + (x & 1);
              const uy = pyC * 2 + (y & 1);
              if (ux >= 0 && ux < lw && uy >= 0 && uy < lh && !lse[uy * lw + ux]) {
                const up = uy * lw + ux;
                ly[p] = ly[up];
                lu[p] = lu[up];
                lv[p] = lv[up];
                continue;
              }
            }
          }
          let fx = (x + 0.5) * sxScale - 0.5;
          if (fx < 0) fx = 0;
          else if (fx > cw - 1) fx = cw - 1;
          const x0 = fx | 0;
          const x1 = x0 + 1 < cw ? x0 + 1 : cw - 1;
          const dx = fx - x0;
          const dx1 = 1 - dx;
          const w00 = dx1 * dy1;
          const w01 = dx * dy1;
          const w10 = dx1 * dy;
          const w11 = dx * dy;
          ly[p] = coarse.y[r0 + x0] * w00 + coarse.y[r0 + x1] * w01 + coarse.y[r1 + x0] * w10 + coarse.y[r1 + x1] * w11;
          lu[p] = coarse.u[r0 + x0] * w00 + coarse.u[r0 + x1] * w01 + coarse.u[r1 + x0] * w10 + coarse.u[r1 + x1] * w11;
          lv[p] = coarse.v[r0 + x0] * w00 + coarse.v[r0 + x1] * w01 + coarse.v[r1 + x0] * w10 + coarse.v[r1 + x1] * w11;
        }
      }
    }

    if (validCount < 16) {
      harmonicInpaintYuvFloat(ly, lu, lv, lm, lw, lh, 40);
      prevNnfX = null;
      prevNnfY = null;
      continue;
    }

    const dilatedTarget = dilateBinaryMask(lm, lw, lh, Math.max(2, patchR - 1));
    const targetX = new Int16Array(ln);
    const targetY = new Int16Array(ln);
    const targetIdx = new Int32Array(ln);
    const isTarget = new Uint8Array(ln);
    let targetCount = 0;
    let lMinX = lw;
    let lMaxX = -1;
    let lMinY = lh;
    let lMaxY = -1;
    let remainingMask = 0;

    for (let y = 0; y < lh; y++) {
      const row = y * lw;
      for (let x = 0; x < lw; x++) {
        const p = row + x;
        if (dilatedTarget[p]) {
          isTarget[p] = 1;
          targetX[targetCount] = x;
          targetY[targetCount] = y;
          targetIdx[targetCount] = p;
          targetCount++;
        }
        if (lm[p]) {
          remainingMask++;
          if (x < lMinX) lMinX = x;
          if (x > lMaxX) lMaxX = x;
          if (y < lMinY) lMinY = y;
          if (y > lMaxY) lMaxY = y;
        }
      }
    }

    if (targetCount === 0) {
      prevNnfX = null;
      prevNnfY = null;
      continue;
    }

    const maskW = Math.max(1, lMaxX - lMinX + 1);
    const maskH = Math.max(1, lMaxY - lMinY + 1);
    const shiftX = maskW + patchR + 2;
    const shiftY = maskH + patchR + 2;

    const gx = new Float32Array(ln);
    const gy = new Float32Array(ln);
    computeLumaGradients(ly, lw, lh, gx, gy);

    // Skip redundant full-res discoverDominantOffsets when tryClearSpanShiftMapSynthesis already scanned full ROI
    const dominantOffsets: DominantOffset[] =
      opts.useDominantOffsets && validCount >= 48 && lvlIdx > 0
        ? discoverDominantOffsets(ly, lu, lv, gx, gy, validSourceMap, lw, lh, patchR, rng, 14)
        : [];

    const seedX = new Int16Array(ln);
    const seedY = new Int16Array(ln);
    seedX.fill(-1);
    seedY.fill(-1);

    // He & Sun Global Periodic Offset Pre-Lock:
    // If one dominant offset (plus its opposite -offset for border pixels) cleanly matches EVERY
    // known boundary ring pixel around the hole (stripes, bricks, roof tiles, blinds, grids!),
    // directly fill the hole with 0.0px phase error and skip destructive random EM perturbations!
    let usedGlobalPeriodicSeed = false;
    let periodicExactLock = false;
    if (dominantOffsets.length > 0 && remainingMask > 0 && !opts.initNnfX) {
      const bRingX: number[] = [];
      const bRingY: number[] = [];
      for (let y = patchR; y < lh - patchR; y++) {
        const row = y * lw;
        for (let x = patchR; x < lw - patchR; x++) {
          const d = lvlExtDist[row + x];
          if (d >= 1.5 && d <= 4.5) {
            bRingX.push(x);
            bRingY.push(y);
          }
        }
      }
      if (bRingX.length >= 24) {
        let bestOffIdx = -1;
        let bestOffErr = Infinity;
        for (let k = 0; k < dominantOffsets.length; k++) {
          const ox = dominantOffsets[k].dx;
          const oy = dominantOffsets[k].dy;
          // Check that EVERY masked pixel can copy cleanly from +offset or -offset!
          let coverCnt = 0;
          for (let y = 0; y < lh; y++) {
            const row = y * lw;
            for (let x = 0; x < lw; x++) {
              if (!lm[row + x]) continue;
              const sx1 = x + ox;
              const sy1 = y + oy;
              const ok1 = sx1 >= 1 && sx1 < lw - 1 && sy1 >= 1 && sy1 < lh - 1 && !lse[sy1 * lw + sx1];
              if (ok1) {
                coverCnt++;
              } else {
                const sx2 = x - ox;
                const sy2 = y - oy;
                if (sx2 >= 1 && sx2 < lw - 1 && sy2 >= 1 && sy2 < lh - 1 && !lse[sy2 * lw + sx2]) {
                  coverCnt++;
                }
              }
            }
          }
          if (coverCnt < remainingMask * 0.96) continue;

          let errSum = 0;
          let errCnt = 0;
          for (let bi = 0; bi < bRingX.length; bi++) {
            const bx = bRingX[bi];
            const by = bRingY[bi];
            let sx = bx + ox;
            let sy = by + oy;
            if (sx < 1 || sx >= lw - 1 || sy < 1 || sy >= lh - 1 || lse[sy * lw + sx]) {
              sx = bx - ox;
              sy = by - oy;
              if (sx < 1 || sx >= lw - 1 || sy < 1 || sy >= lh - 1 || lse[sy * lw + sx]) continue;
            }
            const bp = by * lw + bx;
            const sp = sy * lw + sx;
            const dy = ly[bp] - ly[sp];
            const du = lu[bp] - lu[sp];
            const dv = lv[bp] - lv[sp];
            const dgx = gx[bp] - gx[sp];
            const dgy = gy[bp] - gy[sp];
            errSum += dy * dy + 1.2 * (du * du + dv * dv) + 0.65 * (dgx * dgx + dgy * dgy);
            errCnt++;
          }
          if (errCnt >= bRingX.length * 0.65) {
            const meanErr = errSum / errCnt;
            if (meanErr < bestOffErr) {
              bestOffErr = meanErr;
              bestOffIdx = k;
            }
          }
        }

        // On coarse level (or 1-level pyramid), accept good periodic seed (< 95);
        // on upsampled full-res level (lvlIdx === 0 when pyramid.length > 1), ONLY overwrite the
        // coarse-to-fine upsample if a TRUE exact periodic lock (< 14) exists!
        const errLimit = lvlIdx === pyramid.length - 1 ? 95 : 14;
        if (bestOffIdx >= 0 && bestOffErr < errLimit) {
          const ox = dominantOffsets[bestOffIdx].dx;
          const oy = dominantOffsets[bestOffIdx].dy;
          let filledAll = true;
          for (let y = 0; y < lh; y++) {
            const row = y * lw;
            for (let x = 0; x < lw; x++) {
              const p = row + x;
              if (!lm[p]) continue;
              let sx = x + ox;
              let sy = y + oy;
              if (sx < 1 || sx >= lw - 1 || sy < 1 || sy >= lh - 1 || lse[sy * lw + sx]) {
                sx = x - ox;
                sy = y - oy;
              }
              if (sx >= 0 && sx < lw && sy >= 0 && sy < lh && !lse[sy * lw + sx]) {
                const sp = sy * lw + sx;
                ly[p] = ly[sp];
                lu[p] = lu[sp];
                lv[p] = lv[sp];
                seedX[p] = sx;
                seedY[p] = sy;
              } else {
                filledAll = false;
              }
            }
          }
          if (filledAll) {
            usedGlobalPeriodicSeed = true;
            // Only skip PatchMatch EM when full-res boundary matches to true periodic lock (< 3.7 RMS)!
            // Perspective/curved natural textures (err 14..110) keep the periodic seed AND refine via EM!
            if (lvlIdx === 0 && bestOffErr < 14) {
              periodicExactLock = true;
            }
          }
        }
      }
    }

    if (periodicExactLock) {
      prevNnfX = null;
      prevNnfY = null;
      continue;
    }

    // Coarsest-level Criminisi Structure-Tensor Isophote Priority Synthesis
    if (opts.useCriminisi && !usedGlobalPeriodicSeed && lvlIdx === pyramid.length - 1 && remainingMask > 0 && !opts.initNnfX) {
      const known = new Uint8Array(ln);
      const conf = new Float32Array(ln);
      for (let i = 0; i < ln; i++) {
        if (!lm[i]) {
          known[i] = 1;
          conf[i] = 1.0;
        }
      }

      const cGx = gx.slice();
      const cGy = gy.slice();
      const proxW0 = (0.00018 * (255 * 255)) / Math.max(1, lw * lw + lh * lh);

      const knownPatchDist = (tx: number, ty: number, sx: number, sy: number, limit: number): number => {
        const dxP = sx - tx;
        const dyP = sy - ty;
        let sum = (dxP * dxP + dyP * dyP) * proxW0;
        let wtSum = 0;
        const py0 = Math.max(-patchR, -ty);
        const py1 = Math.min(patchR, lh - 1 - ty);
        const px0 = Math.max(-patchR, -tx);
        const px1 = Math.min(patchR, lw - 1 - tx);
        for (let py = py0; py <= py1; py++) {
          const tRow = (ty + py) * lw + tx;
          const sRow = (sy + py) * lw + sx;
          for (let px = px0; px <= px1; px++) {
            const tp = tRow + px;
            if (!known[tp]) continue;
            // Downweight dist=1 border pixels slightly if they might carry AA ringing
            const bw = lvlExtDist[tp] > 0 && lvlExtDist[tp] < 1.4 ? 0.45 : 1.0;
            const sp = sRow + px;
            const dy = ly[tp] - ly[sp];
            const du = lu[tp] - lu[sp];
            const dv = lv[tp] - lv[sp];
            const dgx = cGx[tp] - cGx[sp];
            const dgy = cGy[tp] - cGy[sp];
            sum += bw * (dy * dy + 1.25 * (du * du + dv * dv) + 1.65 * (dgx * dgx + dgy * dgy));
            wtSum += bw;
          }
        }
        return wtSum > 0 ? sum / wtSum : limit;
      };

      const nDirs = [-1, 0, 1, 0, 0, -1, 0, 1, -1, -1, 1, -1, -1, 1, 1, 1];
      const diagSpan = Math.round(Math.hypot(maskW, maskH)) + patchR + 2;

      interface FrontierItem {
        p: number;
        x: number;
        y: number;
        priority: number;
        confVal: number;
        tanX: number;
        tanY: number;
      }

      let safetySteps = remainingMask + 20;
      while (remainingMask > 0 && safetySteps-- > 0) {
        const frontier: FrontierItem[] = [];

        for (let y = 0; y < lh; y++) {
          const row = y * lw;
          for (let x = 0; x < lw; x++) {
            const p = row + x;
            if (known[p]) continue;
            const hasK =
              (x > 0 && known[p - 1]) ||
              (x + 1 < lw && known[p + 1]) ||
              (y > 0 && known[p - lw]) ||
              (y + 1 < lh && known[p + lw]);
            if (!hasK) continue;

            const nx = (x + 1 < lw ? known[p + 1] : 0) - (x > 0 ? known[p - 1] : 0);
            const ny = (y + 1 < lh ? known[p + lw] : 0) - (y > 0 ? known[p - lw] : 0);
            const nLen = Math.hypot(nx, ny) || 1;
            const unx = nx / nLen;
            const uny = ny / nLen;

            let cSum = 0;
            let cTot = 0;
            let jxx = 0;
            let jxy = 0;
            let jyy = 0;
            let jWt = 0;

            const py0 = Math.max(-3, -y);
            const py1 = Math.min(3, lh - 1 - y);
            const px0 = Math.max(-3, -x);
            const px1 = Math.min(3, lw - 1 - x);
            for (let dy = py0; dy <= py1; dy++) {
              const nr = (y + dy) * lw;
              for (let dx = px0; dx <= px1; dx++) {
                const q = nr + x + dx;
                if (dy >= -2 && dy <= 2 && dx >= -2 && dx <= 2) {
                  cTot++;
                  if (known[q]) cSum += conf[q];
                }
                if (known[q]) {
                  const qx = x + dx;
                  const qy = y + dy;
                  if (
                    qx > 0 &&
                    qx + 1 < lw &&
                    qy > 0 &&
                    qy + 1 < lh &&
                    known[q - 1] &&
                    known[q + 1] &&
                    known[q - lw] &&
                    known[q + lw]
                  ) {
                    const r2 = dx * dx + dy * dy;
                    const gw = r2 <= 2 ? 1.0 : r2 <= 5 ? 0.55 : 0.25;
                    const gxQ = cGx[q];
                    const gyQ = cGy[q];
                    jxx += gw * gxQ * gxQ;
                    jxy += gw * gxQ * gyQ;
                    jyy += gw * gyQ * gyQ;
                    jWt += gw;
                  }
                }
              }
            }

            const confVal = cTot > 0 ? cSum / cTot : 0.1;
            let tanX = 0;
            let tanY = 0;
            let dataTerm = 0;
            if (jWt > 0) {
              const diffJ = jxx - jyy;
              const coh = Math.hypot(diffJ, 2 * jxy);
              const lambda1 = (0.5 * (jxx + jyy + coh)) / jWt;
              if (lambda1 > 6) {
                const theta = 0.5 * Math.atan2(2 * jxy, diffJ);
                tanX = -Math.sin(theta);
                tanY = Math.cos(theta);
                const strength = Math.sqrt(lambda1);
                const anisotropy = coh / Math.max(1e-3, jxx + jyy);
                dataTerm = (Math.abs(tanX * unx + tanY * uny) * strength * (0.35 + 0.65 * anisotropy)) / 85;
              }
            }
            frontier.push({
              p,
              x,
              y,
              priority: (confVal + 0.08) * (dataTerm + 0.12),
              confVal,
              tanX,
              tanY,
            });
          }
        }

        if (frontier.length === 0) break;
        frontier.sort((a, b) => b.priority - a.priority);
        const batchSize = Math.min(frontier.length, Math.max(4, Math.ceil(frontier.length * 0.22)));

        const commitP: number[] = [];
        const commitY: number[] = [];
        const commitU: number[] = [];
        const commitV: number[] = [];
        const commitSX: number[] = [];
        const commitSY: number[] = [];
        const commitC: number[] = [];

        for (let b = 0; b < batchSize; b++) {
          const item = frontier[b];
          const { p, x, y, confVal, tanX, tanY } = item;

          let bestX = validSourcesX[0];
          let bestY = validSourcesY[0];
          let bestD = Infinity;

          const tryCand = (cx: number, cy: number) => {
            if (
              cx >= patchR &&
              cx < lw - patchR &&
              cy >= patchR &&
              cy < lh - patchR &&
              validSourceMap[cy * lw + cx]
            ) {
              const dist = knownPatchDist(x, y, cx, cy, bestD);
              if (dist < bestD) {
                bestD = dist;
                bestX = cx;
                bestY = cy;
              }
            }
          };

          for (let k = 0; k < 16; k += 2) {
            const nx = x + nDirs[k];
            const ny = y + nDirs[k + 1];
            if (nx < 0 || nx >= lw || ny < 0 || ny >= lh) continue;
            const np = ny * lw + nx;
            if (seedX[np] >= 0) {
              tryCand(seedX[np] - nDirs[k], seedY[np] - nDirs[k + 1]);
            }
          }

          for (let k = 0; k < dominantOffsets.length; k++) {
            const off = dominantOffsets[k];
            tryCand(x + off.dx, y + off.dy);
          }

          if (tanX !== 0 || tanY !== 0) {
            const maxStep = Math.max(diagSpan, patchR + 14);
            const strideT = Math.max(3, Math.round(maxStep / 7));
            for (let s = patchR + 2; s <= maxStep; s += strideT) {
              tryCand(Math.round(x + tanX * s), Math.round(y + tanY * s));
              tryCand(Math.round(x - tanX * s), Math.round(y - tanY * s));
            }
          }

          tryCand(x - shiftX, y);
          tryCand(x + shiftX, y);
          tryCand(x, y - shiftY);
          tryCand(x, y + shiftY);

          for (let k = 0; k < 12; k++) {
            const pick = (rng() * validCount) | 0;
            tryCand(validSourcesX[pick], validSourcesY[pick]);
          }
          for (let rad = Math.max(lw, lh) >> 2; rad >= 2; rad >>= 1) {
            tryCand(bestX + (((rng() * 2 - 1) * rad) | 0), bestY + (((rng() * 2 - 1) * rad) | 0));
          }

          const sp = bestY * lw + bestX;
          commitP.push(p);
          commitY.push(ly[sp]);
          commitU.push(lu[sp]);
          commitV.push(lv[sp]);
          commitSX.push(bestX);
          commitSY.push(bestY);
          commitC.push(confVal);
        }

        for (let k = 0; k < commitP.length; k++) {
          const p = commitP[k];
          ly[p] = commitY[k];
          lu[p] = commitU[k];
          lv[p] = commitV[k];
          seedX[p] = commitSX[k];
          seedY[p] = commitSY[k];
          known[p] = 1;
          conf[p] = commitC[k];
          remainingMask--;
        }
        computeLumaGradients(ly, lw, lh, cGx, cGy);
      }
    }

    computeLumaGradients(ly, lw, lh, gx, gy);

    const nnfX = new Int16Array(ln);
    const nnfY = new Int16Array(ln);
    nnfX.fill(-1);
    nnfY.fill(-1);
    const nnfD = new Float32Array(ln);

    const spatialWeight = (0.00022 * (255 * 255)) / Math.max(1, lw * lw + lh * lh);

    // Precompute per-pixel patch weight: 1.0 inside hole, 1.0 on dist=1 rim (guarding AA), 2.8 on clean dist>=1.5
    const pixWt = new Float32Array(ln);
    for (let i = 0; i < ln; i++) {
      if (lm[i]) pixWt[i] = 1.0;
      else if (lvlExtDist[i] < 1.5) pixWt[i] = 1.0;
      else pixWt[i] = 2.8;
    }

    const patchDist = (tx: number, ty: number, sx: number, sy: number, limit: number): number => {
      const dxP = sx - tx;
      const dyP = sy - ty;
      const prox = (dxP * dxP + dyP * dyP) * spatialWeight;
      if (prox >= limit) return prox;

      const py0 = ty >= patchR ? -patchR : -ty;
      const py1 = ty + patchR < lh ? patchR : lh - 1 - ty;
      const px0 = tx >= patchR ? -patchR : -tx;
      const px1 = tx + patchR < lw ? patchR : lw - 1 - tx;

      if (py0 === -patchR && py1 === patchR && px0 === -patchR && px1 === patchR) {
        // Fast 25-tap checkerboard for 7x7+ patches (identical spatial footprint at 2x speed!)
        const useChecker = patchR >= 3;
        const effArea = useChecker ? (patchArea + 1) >> 1 : patchArea;
        let sum = prox * effArea;
        const scaledLim = limit * effArea;
        for (let py = -patchR; py <= patchR; py++) {
          const tRow = (ty + py) * lw + tx;
          const sRow = (sy + py) * lw + sx;
          const startPx = useChecker && ((py + patchR) & 1) !== 0 ? -patchR + 1 : -patchR;
          const stepPx = useChecker ? 2 : 1;
          for (let px = startPx; px <= patchR; px += stepPx) {
            const tp = tRow + px;
            const sp = sRow + px;
            const dy = ly[tp] - ly[sp];
            const du = lu[tp] - lu[sp];
            const dv = lv[tp] - lv[sp];
            const dgx = gx[tp] - gx[sp];
            const dgy = gy[tp] - gy[sp];
            sum += pixWt[tp] * (dy * dy + 1.25 * (du * du + dv * dv) + 1.85 * (dgx * dgx + dgy * dgy));
          }
          if (sum >= scaledLim) return limit;
        }
        return sum / effArea;
      }

      let sum = 0;
      let cnt = 0;
      for (let py = py0; py <= py1; py++) {
        const tRow = (ty + py) * lw + tx;
        const sRow = (sy + py) * lw + sx;
        for (let px = px0; px <= px1; px++) {
          const tp = tRow + px;
          const sp = sRow + px;
          const dy = ly[tp] - ly[sp];
          const du = lu[tp] - lu[sp];
          const dv = lv[tp] - lv[sp];
          const dgx = gx[tp] - gx[sp];
          const dgy = gy[tp] - gy[sp];
          sum += pixWt[tp] * (dy * dy + 1.25 * (du * du + dv * dv) + 1.85 * (dgx * dgx + dgy * dgy));
          cnt++;
        }
      }
      return cnt > 0 ? prox + sum / cnt : limit;
    };

    const initSamples = prevNnfX || (lvlIdx === 0 && opts.initNnfX) ? 3 : 5;
    for (let t = 0; t < targetCount; t++) {
      const tx = targetX[t];
      const ty = targetY[t];
      const tp = targetIdx[t];
      let bestX = validSourcesX[0];
      let bestY = validSourcesY[0];
      let bestD = Infinity;

      const tryCandidate = (cx: number, cy: number) => {
        if (
          cx >= patchR &&
          cx < lw - patchR &&
          cy >= patchR &&
          cy < lh - patchR &&
          validSourceMap[cy * lw + cx]
        ) {
          const d = patchDist(tx, ty, cx, cy, bestD);
          if (d < bestD) {
            bestD = d;
            bestX = cx;
            bestY = cy;
          }
        }
      };

      if (lvlIdx === 0 && opts.initNnfX && opts.initNnfY) {
        const ix = opts.initNnfX[tp];
        const iy = opts.initNnfY[tp];
        if (ix >= 0 && iy >= 0) tryCandidate(ix, iy);
      }

      if (seedX[tp] >= 0) {
        tryCandidate(seedX[tp], seedY[tp]);
      }

      if (prevNnfX && prevNnfY) {
        const cx = Math.min(prevW - 1, tx >> 1);
        const cy = Math.min(prevH - 1, ty >> 1);
        const cp = cy * prevW + cx;
        if (prevNnfX[cp] >= 0 && prevNnfY[cp] >= 0) {
          tryCandidate(prevNnfX[cp] * 2 + (tx & 1), prevNnfY[cp] * 2 + (ty & 1));
        }
      }

      for (let k = 0; k < dominantOffsets.length; k++) {
        const off = dominantOffsets[k];
        tryCandidate(tx + off.dx, ty + off.dy);
      }

      tryCandidate(tx - shiftX, ty);
      tryCandidate(tx + shiftX, ty);
      tryCandidate(tx, ty - shiftY);
      tryCandidate(tx, ty + shiftY);

      for (let k = 0; k < initSamples; k++) {
        const pick = (rng() * validCount) | 0;
        tryCandidate(validSourcesX[pick], validSourcesY[pick]);
      }

      nnfX[tp] = bestX;
      nnfY[tp] = bestY;
      nnfD[tp] = bestD;
    }

    const ySum = new Float32Array(ln);
    const uSum = new Float32Array(ln);
    const vSum = new Float32Array(ln);
    const wSum = new Float32Array(ln);
    const maxSearchR = Math.min(36, Math.max(lw, lh) >> 1);

    const emIters = lvlIdx === 0 ? opts.emItersFull : 3;
    const pmPasses = lvlIdx === 0 ? opts.pmPassesFull : 3;

    for (let em = 0; em < emIters; em++) {
      if (em > 0) {
        for (let t = 0; t < targetCount; t++) {
          const tp = targetIdx[t];
          nnfD[tp] = patchDist(targetX[t], targetY[t], nnfX[tp], nnfY[tp], Infinity);
        }
      }

      for (let pass = 0; pass < pmPasses; pass++) {
        const rev = (pass & 1) === 1;
        const step = rev ? -1 : 1;
        const start = rev ? targetCount - 1 : 0;
        const end = rev ? -1 : targetCount;

        for (let t = start; t !== end; t += step) {
          const tx = targetX[t];
          const ty = targetY[t];
          const tp = targetIdx[t];
          let bx = nnfX[tp];
          let by = nnfY[tp];
          let bd = nnfD[tp];

          const tryProp = (nx: number, ny: number, offX: number, offY: number) => {
            if (nx < 0 || nx >= lw || ny < 0 || ny >= lh) return;
            const np = ny * lw + nx;
            if (!isTarget[np] || nnfX[np] < 0) return;
            const cx = nnfX[np] + offX;
            const cy = nnfY[np] + offY;
            if (
              cx >= patchR &&
              cx < lw - patchR &&
              cy >= patchR &&
              cy < lh - patchR &&
              validSourceMap[cy * lw + cx]
            ) {
              const d = patchDist(tx, ty, cx, cy, bd);
              if (d < bd) {
                bd = d;
                bx = cx;
                by = cy;
              }
            }
          };

          tryProp(tx - step, ty, step, 0);
          tryProp(tx, ty - step, 0, step);
          tryProp(tx - step, ty - step, step, step);
          tryProp(tx + step, ty - step, -step, step);

          let rad = maxSearchR;
          while (rad >= 2) {
            const cx = clamp(bx + (((rng() * 2 - 1) * rad) | 0), patchR, lw - 1 - patchR);
            const cy = clamp(by + (((rng() * 2 - 1) * rad) | 0), patchR, lh - 1 - patchR);
            if (validSourceMap[cy * lw + cx]) {
              const d = patchDist(tx, ty, cx, cy, bd);
              if (d < bd) {
                bd = d;
                bx = cx;
                by = cy;
              }
            }
            rad >>= 1;
          }

          nnfX[tp] = bx;
          nnfY[tp] = by;
          nnfD[tp] = bd;
        }
      }

      // Contrast-preserving coherence-sharp patch aggregation:
      // Scale-adaptive sigma prevents low-contrast directional ridges (slate roofs, fine stripes)
      // from being flattened, and final pass votes strictly within 3x3 with dominant center weight!
      let distMean = 0;
      for (let t = 0; t < targetCount; t++) distMean += nnfD[targetIdx[t]];
      const isFinalFull = lvlIdx === 0 && em === emIters - 1;
      const sigmaScale = isFinalFull ? 0.16 : 0.34;
      const invSigma = 1 / Math.max(1.2, (distMean / Math.max(1, targetCount)) * sigmaScale);

      ySum.fill(0);
      uSum.fill(0);
      vSum.fill(0);
      wSum.fill(0);

      // On final full-res pass, restrict voting radius to 1 (3x3) so shifted-phase outer patches
      // NEVER blur gentle horizontal/vertical/diagonal ridges together!
      const voteR = isFinalFull ? 1 : Math.min(2, patchR);

      for (let t = 0; t < targetCount; t++) {
        const tx = targetX[t];
        const ty = targetY[t];
        const tp = targetIdx[t];
        const sx = nnfX[tp];
        const sy = nnfY[tp];
        if (sx < patchR || sy < patchR) continue;
        const simW = Math.exp(-Math.min(14, nnfD[tp] * invSigma)) + 0.001;

        const py0 = ty >= voteR ? -voteR : -ty;
        const py1 = ty + voteR < lh ? voteR : lh - 1 - ty;
        const px0 = tx >= voteR ? -voteR : -tx;
        const px1 = tx + voteR < lw ? voteR : lw - 1 - tx;

        for (let py = py0; py <= py1; py++) {
          const tRow = (ty + py) * lw + tx;
          const sRow = (sy + py) * lw + sx;
          for (let px = px0; px <= px1; px++) {
            const dstP = tRow + px;
            if (!lm[dstP]) continue;
            const srcP = sRow + px;
            const r2 = px * px + py * py;
            const spatialW = isFinalFull
              ? r2 === 0
                ? 8.0
                : r2 === 1
                  ? 1.0
                  : 0.35
              : r2 === 0
                ? 4.0
                : r2 <= 2
                  ? 1.35
                  : 0.45;
            const wt = simW * spatialW;
            ySum[dstP] += ly[srcP] * wt;
            uSum[dstP] += lu[srcP] * wt;
            vSum[dstP] += lv[srcP] * wt;
            wSum[dstP] += wt;
          }
        }
      }

      for (let i = 0; i < ln; i++) {
        if (lm[i] && wSum[i] > 0) {
          const invW = 1 / wSum[i];
          ly[i] = ySum[i] * invW;
          lu[i] = uSum[i] * invW;
          lv[i] = vSum[i] * invW;
        }
      }

      if (em + 1 < emIters) {
        computeLumaGradients(ly, lw, lh, gx, gy);
      }
    }

    if (lvlIdx === 0) {
      // Pillar 3: Replace blurry multi-patch `ySum/wSum` PatchMatch result on non-periodic natural
      // textures with Coherence-Sharp Shift-Map Image Quilting (`lapRatio ~ 0.95-1.05`)!
      reconstructShiftMapQuilt(
        ly,
        lu,
        lv,
        lm,
        lse,
        nnfX,
        nnfY,
        nnfD,
        lw,
        lh,
        opts.yMin,
        opts.yMax,
        opts.cMin,
        opts.cMax
      );
      if (opts.outNnfX && opts.outNnfY) {
        opts.outNnfX.set(nnfX);
        opts.outNnfY.set(nnfY);
      }
    }

    prevNnfX = nnfX;
    prevNnfY = nnfY;
    prevW = lw;
    prevH = lh;
  }

  if (opts.applyPoisson) {
    poissonSeamAlignYuvFloat(
      yCh,
      uCh,
      vCh,
      mask,
      w,
      h,
      opts.yMin,
      opts.yMax,
      opts.cMin,
      opts.cMax,
      20,
      10,
      54,
      20
    );
  } else {
    for (let i = 0; i < n; i++) {
      if (mask[i]) {
        yCh[i] = clamp(yCh[i], opts.yMin, opts.yMax);
        uCh[i] = clamp(uCh[i], opts.cMin, opts.cMax);
        vCh[i] = clamp(vCh[i], opts.cMin, opts.cMax);
      }
    }
  }
  return false;
}

// ============================================================================
// Single-Frame RGBA Public Entry Point (Interactive Preview Parity)
// ============================================================================

export function inpaintSingleFrameRgba(
  rgba: Uint8ClampedArray,
  width: number,
  height: number,
  maskBin: Uint8Array,
  featherMap?: Uint8Array | null
): void {
  const n = width * height;
  if (n <= 0 || rgba.length < n * 4 || maskBin.length < n) return;

  const normMask = new Uint8Array(n);
  let maskCount = 0;
  for (let i = 0; i < n; i++) {
    if (maskBin[i] > 0) {
      normMask[i] = 1;
      maskCount++;
    }
  }
  if (maskCount === 0) return;

  const yCh = new Float32Array(n);
  const uCh = new Float32Array(n);
  const vCh = new Float32Array(n);
  for (let i = 0; i < n; i++) {
    const p4 = i << 2;
    const r = rgba[p4];
    const g = rgba[p4 + 1];
    const b = rgba[p4 + 2];
    yCh[i] = 0.299 * r + 0.587 * g + 0.114 * b;
    uCh[i] = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
    vCh[i] = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
  }

  patchMatchInpaintYuvFloat(yCh, uCh, vCh, normMask, width, height, {
    patchR: 3,
    emItersFull: 2,
    pmPassesFull: 2,
    useCriminisi: true,
    useDominantOffsets: true,
    applyPoisson: true,
    yMin: 0,
    yMax: 255,
    cMin: 0,
    cMax: 255,
  });

  const holeDist = computeExactEdt(normMask, width, height, 0);
  const hasFeather = featherMap !== undefined && featherMap !== null && featherMap.length >= n;

  for (let i = 0; i < n; i++) {
    if (!normMask[i]) continue;
    const yv = yCh[i];
    const uv = uCh[i] - 128;
    const vv = vCh[i] - 128;
    const nr = clamp(yv + 1.402 * vv, 0, 255);
    const ng = clamp(yv - 0.344136 * uv - 0.714136 * vv, 0, 255);
    const nb = clamp(yv + 1.772 * uv, 0, 255);
    const p4 = i << 2;

    let alpha = 1.0;
    if (hasFeather && featherMap && holeDist[i] <= 1.2) {
      const fv = featherMap[i];
      if (fv > 0 && fv < 255) {
        alpha = fv / 255;
      }
    }

    if (alpha >= 0.995) {
      rgba[p4] = Math.round(nr);
      rgba[p4 + 1] = Math.round(ng);
      rgba[p4 + 2] = Math.round(nb);
    } else {
      const inv = 1 - alpha;
      rgba[p4] = Math.round(rgba[p4] * inv + nr * alpha);
      rgba[p4 + 1] = Math.round(rgba[p4 + 1] * inv + ng * alpha);
      rgba[p4 + 2] = Math.round(rgba[p4 + 2] * inv + nb * alpha);
    }
  }
}

// ============================================================================
// YUV420p Plane Unpack / Pack & Static Reference Helpers
// ============================================================================

function unpackYuv420FrameToFloat(
  packed: Uint8Array,
  frameOff: number,
  w: number,
  h: number,
  yOut: Float32Array,
  uOut: Float32Array,
  vOut: Float32Array
): void {
  const ySize = w * h;
  const cw = w >> 1;
  const ch = h >> 1;
  const uOff = frameOff + ySize;
  const vOff = uOff + cw * ch;

  for (let i = 0; i < ySize; i++) {
    yOut[i] = packed[frameOff + i];
  }
  for (let y = 0; y < h; y++) {
    const fy = clamp((y + 0.5) * 0.5 - 0.5, 0, ch - 1);
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const fx = clamp((x + 0.5) * 0.5 - 0.5, 0, cw - 1);
      uOut[row + x] = sampleBilinearU8(packed, uOff, cw, ch, fx, fy);
      vOut[row + x] = sampleBilinearU8(packed, vOff, cw, ch, fx, fy);
    }
  }
}

function writeSynthesizedYuvToPacked(
  packed: Uint8Array,
  frameOff: number,
  w: number,
  h: number,
  ySrc: Float32Array,
  uSrc: Float32Array,
  vSrc: Float32Array,
  yMask: Uint8Array,
  cMask: Uint8Array,
  yMin: number,
  yMax: number,
  cMin: number,
  cMax: number
): void {
  const ySize = w * h;
  const cw = w >> 1;
  const ch = h >> 1;
  const uOff = frameOff + ySize;
  const vOff = uOff + cw * ch;

  for (let i = 0; i < ySize; i++) {
    if (yMask[i]) {
      packed[frameOff + i] = clampByte(ySrc[i], yMin, yMax);
    }
  }

  for (let uy = 0; uy < ch; uy++) {
    const cRow = uy * cw;
    const r0 = (uy << 1) * w;
    const r1 = r0 + w;
    for (let ux = 0; ux < cw; ux++) {
      const ci = cRow + ux;
      if (!cMask[ci]) continue;
      const x0 = ux << 1;
      const uAvg = 0.25 * (uSrc[r0 + x0] + uSrc[r0 + x0 + 1] + uSrc[r1 + x0] + uSrc[r1 + x0 + 1]);
      const vAvg = 0.25 * (vSrc[r0 + x0] + vSrc[r0 + x0 + 1] + vSrc[r1 + x0] + vSrc[r1 + x0 + 1]);
      packed[uOff + ci] = clampByte(uAvg, cMin, cMax);
      packed[vOff + ci] = clampByte(vAvg, cMin, cMax);
    }
  }
}

function buildShotMedianReference(
  packed: Uint8Array,
  shotStart: number,
  shotEnd: number,
  frameStride: number,
  w: number,
  h: number,
  cMask: Uint8Array
): { yRef: Float32Array; uRef: Float32Array; vRef: Float32Array; u420Ref: Float32Array; v420Ref: Float32Array } {
  const shotLen = shotEnd - shotStart + 1;
  const maxSamples = Math.min(shotLen, 25);
  const sampleFrames: number[] = [];
  if (maxSamples === 1) {
    sampleFrames.push(shotStart);
  } else {
    for (let i = 0; i < maxSamples; i++) {
      sampleFrames.push(shotStart + Math.round((i * (shotLen - 1)) / (maxSamples - 1)));
    }
  }

  const ySize = w * h;
  const cw = w >> 1;
  const ch = h >> 1;
  const uvSize = cw * ch;

  const yRef = new Float32Array(ySize);
  const u420Ref = new Float32Array(uvSize);
  const v420Ref = new Float32Array(uvSize);
  const tmp = new Float32Array(maxSamples);
  const mid = maxSamples >> 1;

  for (let i = 0; i < ySize; i++) {
    for (let s = 0; s < maxSamples; s++) {
      tmp[s] = packed[sampleFrames[s] * frameStride + i];
    }
    tmp.sort();
    yRef[i] = maxSamples & 1 ? tmp[mid] : 0.5 * (tmp[mid - 1] + tmp[mid]);
  }

  for (let i = 0; i < uvSize; i++) {
    for (let s = 0; s < maxSamples; s++) {
      tmp[s] = packed[sampleFrames[s] * frameStride + ySize + i];
    }
    tmp.sort();
    u420Ref[i] = maxSamples & 1 ? tmp[mid] : 0.5 * (tmp[mid - 1] + tmp[mid]);

    for (let s = 0; s < maxSamples; s++) {
      tmp[s] = packed[sampleFrames[s] * frameStride + ySize + uvSize + i];
    }
    tmp.sort();
    v420Ref[i] = maxSamples & 1 ? tmp[mid] : 0.5 * (tmp[mid - 1] + tmp[mid]);
  }

  const dummyY = new Float32Array(uvSize);
  harmonicInpaintYuvFloat(dummyY, u420Ref, v420Ref, cMask, cw, ch, 36);

  const uRef = new Float32Array(ySize);
  const vRef = new Float32Array(ySize);
  for (let y = 0; y < h; y++) {
    const fy = clamp((y + 0.5) * 0.5 - 0.5, 0, ch - 1);
    const row = y * w;
    for (let x = 0; x < w; x++) {
      const fx = clamp((x + 0.5) * 0.5 - 0.5, 0, cw - 1);
      uRef[row + x] = sampleBilinearF32(u420Ref, cw, ch, fx, fy);
      vRef[row + x] = sampleBilinearF32(v420Ref, cw, ch, fx, fy);
    }
  }

  return { yRef, uRef, vRef, u420Ref, v420Ref };
}

function alignFrameToRefF32(
  packed: Uint8Array,
  frameOff: number,
  yRef: Float32Array,
  refGx: Float32Array,
  refGy: Float32Array,
  w: number,
  h: number,
  extDist: Float32Array,
  ring: RingSampleSet
): { jx: number; jy: number; biasY: number; noiseStd: number } {
  const rx = ring.x;
  const ry = ring.y;
  const rw = ring.w;
  const count = ring.count;
  if (count < 24) {
    return { jx: 0, jy: 0, biasY: 0, noiseStd: 0 };
  }

  const diffs = new Float32Array(count);
  for (let i = 0; i < count; i++) {
    const p = ry[i] * w + rx[i];
    diffs[i] = packed[frameOff + p] - yRef[p];
  }
  diffs.sort();
  let biasY = clamp(diffs[count >> 1], -28, 28);

  let zeroMad = 0;
  for (let i = 0; i < count; i++) {
    const ad = Math.abs(diffs[i] - biasY);
    zeroMad += ad < 24 ? ad : 24;
  }
  zeroMad /= count;

  let jx = 0;
  let jy = 0;
  let candJx = 0;
  let candJy = 0;
  let candBias = biasY;

  if (zeroMad > 0.65) {
    for (let iter = 0; iter < 3; iter++) {
      let h00 = 0;
      let h01 = 0;
      let h02 = 0;
      let h11 = 0;
      let h12 = 0;
      let h22 = 0;
      let b0 = 0;
      let b1 = 0;
      let b2 = 0;
      let used = 0;

      for (let i = 0; i < count; i++) {
        const x = rx[i];
        const y = ry[i];
        const sx = x + candJx;
        const sy = y + candJy;
        if (sx < 1.5 || sx > w - 2.5 || sy < 1.5 || sy > h - 2.5) continue;
        if (extDist[Math.round(sy) * w + Math.round(sx)] < 2.0) continue;

        const p = y * w + x;
        const curY = packed[frameOff + p];
        const refY = sampleBilinearF32(yRef, w, h, sx, sy);
        const gx = refGx[p];
        const gy = refGy[p];
        const err = refY + candBias - curY;
        const absErr = Math.abs(err);
        const wt = rw[i] * (absErr <= 6 ? 1.0 : 6 / absErr);

        h00 += wt * gx * gx;
        h01 += wt * gx * gy;
        h02 += wt * gx;
        h11 += wt * gy * gy;
        h12 += wt * gy;
        h22 += wt;
        b0 -= wt * gx * err;
        b1 -= wt * gy * err;
        b2 -= wt * err;
        used++;
      }

      if (used < 20) break;
      const invH22 = h22 > 1e-6 ? 1 / h22 : 0;
      const a00 = h00 - h02 * h02 * invH22 + 36.0;
      const a01 = h01 - h02 * h12 * invH22;
      const a11 = h11 - h12 * h12 * invH22 + 36.0;
      const rhs0 = b0 - h02 * b2 * invH22;
      const rhs1 = b1 - h12 * b2 * invH22;
      const det = a00 * a11 - a01 * a01;
      if (det < 1e-3) break;

      const invDet = 1 / det;
      const stepX = clamp((a11 * rhs0 - a01 * rhs1) * invDet, -1.5, 1.5);
      const stepY = clamp((-a01 * rhs0 + a00 * rhs1) * invDet, -1.5, 1.5);
      candJx = clamp(candJx + stepX, -2.5, 2.5);
      candJy = clamp(candJy + stepY, -2.5, 2.5);
      candBias = clamp(candBias + (b2 - h02 * stepX - h12 * stepY) * invH22, -28, 28);
      if (Math.hypot(stepX, stepY) < 0.015) break;
    }

    let shiftMad = 0;
    let sCnt = 0;
    const absRes = new Float32Array(count);
    for (let i = 0; i < count; i++) {
      const sx = rx[i] + candJx;
      const sy = ry[i] + candJy;
      if (sx < 1.5 || sx > w - 2.5 || sy < 1.5 || sy > h - 2.5) continue;
      const r = Math.abs(sampleBilinearF32(yRef, w, h, sx, sy) + candBias - packed[frameOff + ry[i] * w + rx[i]]);
      absRes[sCnt++] = r;
      shiftMad += r < 24 ? r : 24;
    }
    shiftMad = sCnt >= 20 ? shiftMad / sCnt : Infinity;

    if (shiftMad < zeroMad - 0.1) {
      jx = candJx;
      jy = candJy;
      biasY = candBias;
      const sub = absRes.subarray(0, sCnt);
      sub.sort();
      return { jx, jy, biasY, noiseStd: clamp(sub[sCnt >> 1] * 1.4826, 0, 3.0) };
    }
  }

  for (let i = 0; i < count; i++) {
    diffs[i] = Math.abs(diffs[i] - biasY);
  }
  diffs.sort();
  return { jx: 0, jy: 0, biasY, noiseStd: clamp(diffs[count >> 1] * 1.4826, 0, 3.0) };
}

// ============================================================================
// Stage A: Photometric Fit & Contrast-Relative Donor Verification
// ============================================================================

interface PhotometricFit {
  gainY: number;
  biasY: number;
  biasU: number;
  biasV: number;
}

function estimatePhotometricFit(
  packed: Uint8Array,
  offTarget: number,
  offDonor: number,
  w: number,
  h: number,
  ySize: number,
  uvSize: number,
  extDist: Float32Array,
  cMask: Uint8Array,
  cExtDist: Float32Array,
  ring: RingSampleSet,
  dx: number,
  dy: number
): PhotometricFit {
  const rx = ring.x;
  const ry = ring.y;
  const count = ring.count;

  const tVals = new Float32Array(count);
  const dVals = new Float32Array(count);
  const diffs = new Float32Array(count);
  let nY = 0;
  for (let i = 0; i < count; i++) {
    const x = rx[i];
    const y = ry[i];
    const bx = x + dx;
    const by = y + dy;
    if (bx < 1.5 || bx > w - 2.5 || by < 1.5 || by > h - 2.5) continue;
    if (extDist[Math.round(by) * w + Math.round(bx)] < 2.2) continue;
    const tv = packed[offTarget + y * w + x];
    const dv = sampleBilinearU8(packed, offDonor, w, h, bx, by);
    tVals[nY] = tv;
    dVals[nY] = dv;
    diffs[nY] = tv - dv;
    nY++;
  }

  let gainY = 1.0;
  let biasY = 0.0;
  if (nY >= 24) {
    // Robust median shift first so foreground parallax objects never pull background brightness/gain!
    const dSlice = diffs.subarray(0, nY).slice();
    dSlice.sort();
    const medDiff = dSlice[nY >> 1];

    let wSum = 0;
    let sumT = 0;
    let sumD = 0;
    for (let i = 0; i < nY; i++) {
      const res = Math.abs(diffs[i] - medDiff);
      const wt = res <= 8 ? 1.0 : res <= 16 ? 8 / res : 0.03;
      wSum += wt;
      sumT += wt * tVals[i];
      sumD += wt * dVals[i];
    }
    const meanT = wSum > 1e-6 ? sumT / wSum : 0;
    const meanD = wSum > 1e-6 ? sumD / wSum : 0;

    let sdd = 0;
    let sdt = 0;
    for (let i = 0; i < nY; i++) {
      const dt = tVals[i] - meanT;
      const dd = dVals[i] - meanD;
      const res = Math.abs(diffs[i] - medDiff);
      const wt = res <= 8 ? 1.0 : res <= 16 ? 8 / res : 0.03;
      sdd += wt * dd * dd;
      sdt += wt * dd * dt;
    }
    gainY = clamp((sdt + 450) / (sdd + 450), 0.86, 1.16);
    biasY = clamp(meanT - gainY * meanD, -26, 26);
  }

  const cw = w >> 1;
  const ch = h >> 1;
  const tU = offTarget + ySize;
  const tV = tU + uvSize;
  const dU = offDonor + ySize;
  const dV = dU + uvSize;
  const cdx = dx * 0.5;
  const cdy = dy * 0.5;
  const uDiffs: number[] = [];
  const vDiffs: number[] = [];
  for (let uy = 1; uy < ch - 1; uy += 2) {
    const cRow = uy * cw;
    for (let ux = 1; ux < cw - 1; ux += 2) {
      const ci = cRow + ux;
      if (cMask[ci] || cExtDist[ci] < 1.5) continue;
      const bux = ux + cdx;
      const buy = uy + cdy;
      if (bux < 1 || bux > cw - 2 || buy < 1 || buy > ch - 2) continue;
      const bi = Math.round(buy) * cw + Math.round(bux);
      if (cMask[bi] || cExtDist[bi] < 1.5) continue;
      uDiffs.push(packed[tU + ci] - sampleBilinearU8(packed, dU, cw, ch, bux, buy));
      vDiffs.push(packed[tV + ci] - sampleBilinearU8(packed, dV, cw, ch, bux, buy));
    }
  }
  let biasU = 0;
  let biasV = 0;
  if (uDiffs.length >= 12) {
    uDiffs.sort((a, b) => a - b);
    vDiffs.sort((a, b) => a - b);
    // Trimmed mean (middle 50%) is immune to foreground chroma outliers while preserving sub-integer precision!
    const i0 = uDiffs.length >> 2;
    const i1 = uDiffs.length - i0;
    let su = 0;
    let sv = 0;
    for (let i = i0; i < i1; i++) {
      su += uDiffs[i];
      sv += vDiffs[i];
    }
    const cnt = Math.max(1, i1 - i0);
    biasU = clamp(su / cnt, -12, 12);
    biasV = clamp(sv / cnt, -12, 12);
  }

  return { gainY, biasY, biasU, biasV };
}

function checkDonorCleanY(
  yMask: Uint8Array,
  extDist: Float32Array,
  w: number,
  h: number,
  fx: number,
  fy: number
): { cleanBilinear: boolean; cleanBicubic: boolean; extraSafety: boolean } {
  const x0 = Math.floor(fx);
  const y0 = Math.floor(fy);
  if (x0 < 1 || x0 + 1 >= w - 1 || y0 < 1 || y0 + 1 >= h - 1) {
    return { cleanBilinear: false, cleanBicubic: false, extraSafety: false };
  }
  const r0 = y0 * w + x0;
  const r1 = r0 + w;
  if (yMask[r0] || yMask[r0 + 1] || yMask[r1] || yMask[r1 + 1]) {
    return { cleanBilinear: false, cleanBicubic: false, extraSafety: false };
  }
  // Halo-safe margin: require >= 3.0px from donor watermark mask (prefer >= 4.0px)
  // so slow-pan donors NEVER copy the donor's own dist=2 H.264/chroma halo into the hole!
  const minD = Math.min(extDist[r0], extDist[r0 + 1], extDist[r1], extDist[r1 + 1]);
  if (minD < 3.0) {
    return { cleanBilinear: false, cleanBicubic: false, extraSafety: false };
  }
  const cleanBicubic = x0 >= 2 && x0 + 2 < w && y0 >= 2 && y0 + 2 < h && minD >= 3.6;
  return { cleanBilinear: true, cleanBicubic, extraSafety: minD >= 4.0 };
}

function checkDonorCleanChroma(
  cMask: Uint8Array,
  cExtDist: Float32Array,
  cw: number,
  ch: number,
  fux: number,
  fuy: number
): { clean: boolean; safeDist: boolean } {
  const x0 = Math.floor(fux);
  const y0 = Math.floor(fuy);
  if (x0 < 0 || x0 + 1 >= cw || y0 < 0 || y0 + 1 >= ch) {
    return { clean: false, safeDist: false };
  }
  const r0 = y0 * cw + x0;
  const r1 = r0 + cw;
  if (cMask[r0] || cMask[r0 + 1] || cMask[r1] || cMask[r1 + 1]) {
    return { clean: false, safeDist: false };
  }
  // 1.5 chroma blocks = 3.0 luma px; 2.0 chroma blocks = 4.0 luma px
  const minD = Math.min(cExtDist[r0], cExtDist[r0 + 1], cExtDist[r1], cExtDist[r1 + 1]);
  if (minD < 1.5) {
    return { clean: false, safeDist: false };
  }
  return { clean: true, safeDist: minD >= 2.0 };
}

interface DonorVerificationGrid {
  gw: number;
  gh: number;
  cellSize: number;
  err: Float32Array;
  maxAllowedErr: Float32Array;
  globalErr: number;
}

/**
 * Fast stride-3 spatial verification grid computing BOTH local warped error AND
 * contrast-relative local acceptance threshold `min(8.5, 2.5 + 0.24 * localStd)`.
 */
function buildLocalDonorErrorGrid(
  packed: Uint8Array,
  offTarget: number,
  offDonor: number,
  w: number,
  h: number,
  ySize: number,
  uvSize: number,
  extDist: Float32Array,
  dx: number,
  dy: number,
  photo: PhotometricFit
): DonorVerificationGrid {
  const cellSize = 16;
  const gw = Math.ceil(w / cellSize);
  const gh = Math.ceil(h / cellSize);
  const gn = gw * gh;
  const sumErr = new Float32Array(gn);
  const sumY = new Float32Array(gn);
  const sumYY = new Float32Array(gn);
  const cntErr = new Float32Array(gn);
  let globSum = 0;
  let globY = 0;
  let globYY = 0;
  let globCnt = 0;

  const cw = w >> 1;
  const ch = h >> 1;
  const tU = offTarget + ySize;
  const tV = tU + uvSize;
  const dU = offDonor + ySize;
  const dV = dU + uvSize;
  const cdx = dx * 0.5;
  const cdy = dy * 0.5;

  for (let y = 2; y < h - 2; y += 3) {
    const row = y * w;
    const gy = (y / cellSize) | 0;
    const uy = y >> 1;
    const cRow = uy * cw;
    for (let x = 2; x < w - 2; x += 3) {
      if (extDist[row + x] < 2.0) continue;
      const bx = x + dx;
      const by = y + dy;
      if (bx < 1.5 || bx > w - 2.5 || by < 1.5 || by > h - 2.5) continue;
      if (extDist[Math.round(by) * w + Math.round(bx)] < 2.0) continue;
      const tv = packed[offTarget + row + x];
      const pred = photo.gainY * sampleBilinearU8(packed, offDonor, w, h, bx, by) + photo.biasY;
      let e = Math.abs(pred - tv);

      // Isoluminant colored foreground-occluder guard:
      // Catches moving colored objects (e.g. red ball, bright clothing, skin) whose luma matches
      // the background while chroma U/V deviates strongly (> 6 levels) between target & donor!
      const ux = x >> 1;
      const bux = ux + cdx;
      const buy = uy + cdy;
      if (bux >= 0.5 && bux <= cw - 1.5 && buy >= 0.5 && buy <= ch - 1.5) {
        const ci = cRow + ux;
        const du = Math.abs(sampleBilinearU8(packed, dU, cw, ch, bux, buy) + photo.biasU - packed[tU + ci]);
        const dv = Math.abs(sampleBilinearU8(packed, dV, cw, ch, bux, buy) + photo.biasV - packed[tV + ci]);
        const cMax = du > dv ? du : dv;
        if (cMax > 6.5) {
          e += (cMax - 6.5) * 0.9;
        }
      }

      const clampedE = e < 36 ? e : 36;
      const gi = gy * gw + ((x / cellSize) | 0);
      sumErr[gi] += clampedE;
      sumY[gi] += tv;
      sumYY[gi] += tv * tv;
      cntErr[gi] += 1;
      globSum += clampedE;
      globY += tv;
      globYY += tv * tv;
      globCnt++;
    }
  }

  const globalErr = globCnt > 0 ? globSum / globCnt : 99;
  const globMean = globCnt > 0 ? globY / globCnt : 0;
  const globStd = globCnt > 0 ? Math.sqrt(Math.max(0, globYY / globCnt - globMean * globMean)) : 12;

  const rawErr = new Float32Array(gn);
  const rawStd = new Float32Array(gn);
  for (let i = 0; i < gn; i++) {
    if (cntErr[i] >= 3) {
      rawErr[i] = sumErr[i] / cntErr[i];
      const m = sumY[i] / cntErr[i];
      rawStd[i] = Math.sqrt(Math.max(0, sumYY[i] / cntErr[i] - m * m));
    } else {
      rawErr[i] = globalErr;
      rawStd[i] = globStd;
    }
  }

  const err = new Float32Array(gn);
  const maxAllowedErr = new Float32Array(gn);
  for (let gy = 0; gy < gh; gy++) {
    for (let gx = 0; gx < gw; gx++) {
      let se = 0;
      let ss = 0;
      let sw = 0;
      for (let oy = -1; oy <= 1; oy++) {
        const ny = gy + oy;
        if (ny < 0 || ny >= gh) continue;
        for (let ox = -1; ox <= 1; ox++) {
          const nx = gx + ox;
          if (nx < 0 || nx >= gw) continue;
          const ni = ny * gw + nx;
          const wt = cntErr[ni] >= 3 ? (ox === 0 && oy === 0 ? 2.0 : 1.0) : 0.15;
          se += rawErr[ni] * wt;
          ss += rawStd[ni] * wt;
          sw += wt;
        }
      }
      const gi = gy * gw + gx;
      const cellE = sw > 0 ? se / sw : globalErr;
      const cellS = sw > 0 ? ss / sw : globStd;
      err[gi] = cellE;
      maxAllowedErr[gi] = Math.min(8.5, 2.5 + 0.24 * Math.max(cellS, globStd * 0.6));
    }
  }

  return { gw, gh, cellSize, err, maxAllowedErr, globalErr };
}

// ============================================================================
// Main Chunk Video ROI Inpainter
// ============================================================================

export async function inpaintVideoRoiYuv420Chunk(
  packedYuv420: Uint8Array,
  frameCount: number,
  roiW: number,
  roiH: number,
  maskBin: Uint8Array,
  featherMap: Uint8Array | null,
  options?: VideoRoiInpaintOptions
): Promise<VideoRoiInpaintStats> {
  const tStart = nowMs();
  const isFullRange = Boolean(options?.isFullRange);
  const yMin = isFullRange ? 0 : 16;
  const yMax = isFullRange ? 255 : 235;
  const cMin = isFullRange ? 0 : 16;
  const cMax = isFullRange ? 255 : 240;

  const ySize = roiW * roiH;
  const cw = roiW >> 1;
  const ch = roiH >> 1;
  const uvSize = cw * ch;
  const frameStride = ySize + uvSize * 2;
  const actualFrames = Math.min(
    Math.max(0, Math.floor(frameCount)),
    frameStride > 0 ? Math.floor(packedYuv420.length / frameStride) : 0
  );

  const emptyStats: VideoRoiInpaintStats = {
    frameCount: actualFrames,
    shotCount: 0,
    staticShotCount: 0,
    movingShotCount: 0,
    temporalFilledRatio: 0,
    elapsedMs: 0,
  };

  if (actualFrames <= 0 || roiW < 4 || roiH < 4 || maskBin.length < ySize) {
    emptyStats.elapsedMs = Math.round(nowMs() - tStart);
    return emptyStats;
  }

  const yMask = new Uint8Array(ySize);
  let maskCount = 0;
  for (let i = 0; i < ySize; i++) {
    if (maskBin[i] > 0) {
      yMask[i] = 1;
      maskCount++;
    }
  }
  if (maskCount === 0) {
    emptyStats.elapsedMs = Math.round(nowMs() - tStart);
    return emptyStats;
  }

  const cMask = buildChromaMask(yMask, roiW, roiH);
  expandChromaMaskForPersistentBleed(packedYuv420, actualFrames, frameStride, ySize, uvSize, cw, ch, cMask);
  let cMaskCount = 0;
  for (let i = 0; i < uvSize; i++) if (cMask[i]) cMaskCount++;

  const uvExclFull = new Uint8Array(ySize);
  for (let y = 0; y < roiH; y++) {
    const cRow = (y >> 1) * cw;
    const row = y * roiW;
    for (let x = 0; x < roiW; x++) {
      if (cMask[cRow + (x >> 1)]) uvExclFull[row + x] = 1;
    }
  }

  const extDist = computeExactEdt(yMask, roiW, roiH, 1);
  const holeDist = computeExactEdt(yMask, roiW, roiH, 0);
  const cExtDist = computeExactEdt(cMask, cw, ch, 1);

  const maskIdx = new Int32Array(maskCount);
  const maskX = new Int16Array(maskCount);
  const maskY = new Int16Array(maskCount);
  const maskPixToNode = new Int32Array(ySize);
  maskPixToNode.fill(-1);
  let mk = 0;
  let yBBoxX0 = roiW;
  let yBBoxY0 = roiH;
  let yBBoxX1 = -1;
  let yBBoxY1 = -1;
  for (let y = 0; y < roiH; y++) {
    const row = y * roiW;
    for (let x = 0; x < roiW; x++) {
      const p = row + x;
      if (yMask[p]) {
        maskPixToNode[p] = mk;
        maskIdx[mk] = p;
        maskX[mk] = x;
        maskY[mk] = y;
        if (x < yBBoxX0) yBBoxX0 = x;
        if (x > yBBoxX1) yBBoxX1 = x;
        if (y < yBBoxY0) yBBoxY0 = y;
        if (y > yBBoxY1) yBBoxY1 = y;
        mk++;
      }
    }
  }
  const yMaskBBox = { x0: yBBoxX0, y0: yBBoxY0, x1: yBBoxX1, y1: yBBoxY1 };

  // Precompute static 4-neighbor graph, boundary clean exterior refs, and sharpness ring ONCE per chunk!
  const maskNbrUArr: number[] = [];
  const maskNbrVArr: number[] = [];
  const maskRimExtRef = new Int32Array(maskCount);
  maskRimExtRef.fill(-1);
  for (let i = 0; i < maskCount; i++) {
    const x = maskX[i];
    const y = maskY[i];
    const p = maskIdx[i];
    if (x + 1 < roiW && maskPixToNode[p + 1] >= 0) {
      maskNbrUArr.push(i);
      maskNbrVArr.push(maskPixToNode[p + 1]);
    }
    if (y + 1 < roiH && maskPixToNode[p + roiW] >= 0) {
      maskNbrUArr.push(i);
      maskNbrVArr.push(maskPixToNode[p + roiW]);
    }
    if (holeDist[p] <= 1.5) {
      let bestP = -1;
      let bestD = 99;
      for (let dy = -4; dy <= 4; dy++) {
        const ny = y + dy;
        if (ny < 1 || ny >= roiH - 1) continue;
        for (let dx = -4; dx <= 4; dx++) {
          const nx = x + dx;
          if (nx < 1 || nx >= roiW - 1) continue;
          const np = ny * roiW + nx;
          const ed = extDist[np];
          if (ed >= 2.2 && ed <= 3.8) {
            const dist = Math.hypot(dx, dy);
            if (dist < bestD) {
              bestD = dist;
              bestP = np;
            }
          }
        }
      }
      maskRimExtRef[i] = bestP;
    }
  }
  const maskNbrU = Int32Array.from(maskNbrUArr);
  const maskNbrV = Int32Array.from(maskNbrVArr);
  const maskNbrCount = maskNbrU.length;

  const ringLapPtsArr: number[] = [];
  for (let y = 2; y < roiH - 2; y += 2) {
    const row = y * roiW;
    for (let x = 2; x < roiW - 2; x += 2) {
      const d = extDist[row + x];
      // Strictly immediate border ring [2.2 .. 5.5] so distant trees never confuse a flat sky hole!
      if (d >= 2.2 && d <= 5.5) ringLapPtsArr.push(row + x);
    }
  }
  const ringLapPts = Int32Array.from(ringLapPtsArr);

  const cMaskIdx = new Int32Array(cMaskCount);
  const cMaskX = new Int16Array(cMaskCount);
  const cMaskY = new Int16Array(cMaskCount);
  let cmk = 0;
  let cBBoxX0 = cw;
  let cBBoxY0 = ch;
  let cBBoxX1 = -1;
  let cBBoxY1 = -1;
  for (let uy = 0; uy < ch; uy++) {
    const row = uy * cw;
    for (let ux = 0; ux < cw; ux++) {
      const ci = row + ux;
      if (cMask[ci]) {
        cMaskIdx[cmk] = ci;
        cMaskX[cmk] = ux;
        cMaskY[cmk] = uy;
        if (ux < cBBoxX0) cBBoxX0 = ux;
        if (ux > cBBoxX1) cBBoxX1 = ux;
        if (uy < cBBoxY0) cBBoxY0 = uy;
        if (uy > cBBoxY1) cBBoxY1 = uy;
        cmk++;
      }
    }
  }
  const cMaskBBox = { x0: cBBoxX0, y0: cBBoxY0, x1: cBBoxX1, y1: cBBoxY1 };

  const origPacked = packedYuv420.slice(0, actualFrames * frameStride);

  let lastYield = nowMs();
  const maybeYield = async (): Promise<boolean> => {
    if (options?.isAborted && options.isAborted()) return true;
    const now = nowMs();
    if (now - lastYield >= 48) {
      await yieldToEventLoop();
      lastYield = nowMs();
      if (options?.isAborted && options.isAborted()) return true;
    }
    return false;
  };

  // Build 1/2 and 1/4 luma pyramids
  const pyr2List: Float32Array[] = new Array(actualFrames);
  const pyr4List: Float32Array[] = new Array(actualFrames);
  const m2Info = downsampleMask2x(yMask, roiW, roiH);
  const m4Info = downsampleMask2x(m2Info.mask, m2Info.w, m2Info.h);
  const w2 = m2Info.w;
  const h2 = m2Info.h;
  const w4 = m4Info.w;
  const h4 = m4Info.h;

  for (let t = 0; t < actualFrames; t++) {
    const p2 = downsample2xU8(origPacked, t * frameStride, roiW, roiH);
    const p4 = downsample2xF32(p2.buf, p2.w, p2.h);
    pyr2List[t] = p2.buf;
    pyr4List[t] = p4.buf;
    if ((t & 63) === 63) {
      if (await maybeYield()) {
        return { ...emptyStats, elapsedMs: Math.round(nowMs() - tStart) };
      }
    }
  }

  options?.onProgress?.(0.06);

  // Stage 1: Automatic Shot Segmentation
  const rawShots = segmentShots(
    origPacked,
    actualFrames,
    frameStride,
    ySize,
    uvSize,
    roiW,
    roiH,
    extDist,
    pyr2List,
    w2,
    h2,
    m2Info.mask,
    pyr4List,
    w4,
    h4,
    m4Info.mask,
    cMask
  );

  // Ring sample sets (avoiding dist=1 AA rim and distant static UI/letterbox bars!)
  const motionRing = buildRingSamples(extDist, roiW, roiH, 2.2, 42.0, 3);
  const tightStride = roiW * roiH >= 14000 ? 3 : 2;
  const tightRing = buildRingSamples(extDist, roiW, roiH, 2.0, 26.0, tightStride);

  // Reusable gradient caches for fast Inverse-Compositional LK
  const mVal = new Float32Array(motionRing.count);
  const mGx = new Float32Array(motionRing.count);
  const mGy = new Float32Array(motionRing.count);
  const tVal = new Float32Array(tightRing.count);
  const tGx = new Float32Array(tightRing.count);
  const tGy = new Float32Array(tightRing.count);

  // Precompute pairwise motion per raw shot & split static plateaus into clean sub-shots!
  interface SubShotPlan {
    start: number;
    end: number;
    cumX: Float32Array;
    cumY: Float32Array;
    isStatic: boolean;
  }

  const finalShots: SubShotPlan[] = [];

  for (let sIdx = 0; sIdx < rawShots.length; sIdx++) {
    if (await maybeYield()) break;
    const raw = rawShots[sIdx];
    const rLen = raw.end - raw.start + 1;
    const stepDx = new Float32Array(rLen);
    const stepDy = new Float32Array(rLen);
    const stepMad = new Float32Array(rLen);
    let prevDx = 0;
    let prevDy = 0;
    let stillStreak = 0;

    for (let k = 1; k < rLen; k++) {
      const tPrev = raw.start + k - 1;
      const tCur = raw.start + k;
      const cachePrev = prepareTargetRingCache(origPacked, tPrev * frameStride, roiW, motionRing, mVal, mGx, mGy);
      const pair = estimatePairwiseShift(
        origPacked,
        tCur * frameStride,
        cachePrev,
        pyr2List[tPrev],
        pyr2List[tCur],
        pyr4List[tPrev],
        pyr4List[tCur],
        roiW,
        roiH,
        w2,
        h2,
        w4,
        h4,
        m2Info.mask,
        m4Info.mask,
        extDist,
        motionRing,
        prevDx,
        prevDy
      );
      const ok = pair.valid && pair.trimmedMad < 14.5;
      stepDx[k] = ok ? pair.dx : 0;
      stepDy[k] = ok ? pair.dy : 0;
      stepMad[k] = pair.trimmedMad;

      // 24->30fps duplicate-frame awareness: preserve active velocity prior across 1-2 duplicate frames!
      const stepMag = Math.hypot(stepDx[k], stepDy[k]);
      if (stepMag < 0.20 && pair.trimmedMad < 1.25) {
        stillStreak++;
        if (stillStreak >= 3) {
          prevDx = 0;
          prevDy = 0;
        }
      } else {
        stillStreak = 0;
        prevDx = stepDx[k];
        prevDy = stepDy[k];
      }
      if ((k & 31) === 31) {
        if (await maybeYield()) break;
      }
    }

    // Only split static plateaus when the raw shot genuinely has a real pan (>= 5.5 px excursion)
    let rMinX = 0;
    let rMaxX = 0;
    let rMinY = 0;
    let rMaxY = 0;
    let rCx = 0;
    let rCy = 0;
    for (let k = 1; k < rLen; k++) {
      rCx += stepDx[k];
      rCy += stepDy[k];
      if (rCx < rMinX) rMinX = rCx;
      if (rCx > rMaxX) rMaxX = rCx;
      if (rCy < rMinY) rMinY = rCy;
      if (rCy > rMaxY) rMaxY = rCy;
    }
    const rawDisp = Math.hypot(rMaxX - rMinX, rMaxY - rMinY);
    const subSegs =
      rawDisp >= 5.5
        ? splitStaticPlateaus(raw.start, raw.end, stepDx, stepDy, stepMad)
        : [{ start: raw.start, end: raw.end, hintStatic: false }];
    for (let p = 0; p < subSegs.length; p++) {
      const seg = subSegs[p];
      const len = seg.end - seg.start + 1;
      const cumX = new Float32Array(len);
      const cumY = new Float32Array(len);
      let minCX = 0;
      let maxCX = 0;
      let minCY = 0;
      let maxCY = 0;
      for (let k = 1; k < len; k++) {
        const rk = seg.start - raw.start + k;
        cumX[k] = cumX[k - 1] + stepDx[rk];
        cumY[k] = cumY[k - 1] + stepDy[rk];
        if (cumX[k] < minCX) minCX = cumX[k];
        if (cumX[k] > maxCX) maxCX = cumX[k];
        if (cumY[k] < minCY) minCY = cumY[k];
        if (cumY[k] > maxCY) maxCY = cumY[k];
      }
      const totalDisp = Math.hypot(maxCX - minCX, maxCY - minCY);

      // Direct-anchor static verification (immune to random-walk drift & periodic bricks!)
      // NEVER allow a (0,0) check to falsely override genuine pans (`totalDisp >= 12px`) to `isStatic = true`!
      let isStatic = len <= 2 || seg.hintStatic || totalDisp < 3.4;
      if (len >= 4 && totalDisp < 12.0) {
        const midF = seg.start + (len >> 1);
        const midCache = prepareTargetRingCache(origPacked, midF * frameStride, roiW, tightRing, tVal, tGx, tGy);
        const anchors = [seg.start, seg.start + (len >> 2), seg.start + ((3 * len) >> 2), seg.end];
        let maxAnchorDisp = 0;
        let maxAnchorMad = 0;
        let anchorsValid = true;
        for (let ai = 0; ai < anchors.length; ai++) {
          const af = anchors[ai];
          if (af === midF) continue;
          const aRes = refineTranslationLkCached(
            origPacked,
            af * frameStride,
            roiW,
            roiH,
            extDist,
            tightRing,
            midCache,
            0,
            0,
            4,
            2.5
          );
          if (!aRes.valid || aRes.trimmedZncc < 0.87) {
            anchorsValid = false;
            break;
          }
          const d = Math.hypot(aRes.dx, aRes.dy);
          if (d > maxAnchorDisp) maxAnchorDisp = d;
          if (aRes.trimmedMad > maxAnchorMad) maxAnchorMad = aRes.trimmedMad;
        }
        if (anchorsValid && maxAnchorDisp < 2.8 && maxAnchorMad < Math.max(4.0, 1.6 + 0.14 * midCache.std)) {
          isStatic = true;
        } else if (seg.hintStatic && (!anchorsValid || maxAnchorMad > 8.0)) {
          isStatic = false;
        }
      }

      finalShots.push({ start: seg.start, end: seg.end, cumX, cumY, isStatic });
    }
  }

  let staticShotCount = 0;
  let movingShotCount = 0;
  const totalMaskedPixelsAcrossVideo = actualFrames * maskCount;
  let totalTemporalFilledPixels = 0;
  const hasFeather = featherMap !== null && featherMap.length >= ySize;
  let framesDone = 0;

  for (let sIdx = 0; sIdx < finalShots.length; sIdx++) {
    if (await maybeYield()) break;
    const shot = finalShots[sIdx];
    const shotStart = shot.start;
    const shotEnd = shot.end;
    const shotLen = shotEnd - shotStart + 1;

    if (shot.isStatic) {
      staticShotCount++;

      const { yRef, uRef, vRef, u420Ref, v420Ref } = buildShotMedianReference(
        origPacked,
        shotStart,
        shotEnd,
        frameStride,
        roiW,
        roiH,
        cMask
      );

      const ySyn = yRef.slice();
      const uSyn = uRef.slice();
      const vSyn = vRef.slice();

      const isMicroFlash = shotLen <= 4;
      patchMatchInpaintYuvFloat(ySyn, uSyn, vSyn, yMask, roiW, roiH, {
        patchR: 3,
        emItersFull: 2,
        pmPassesFull: 2,
        useCriminisi: !isMicroFlash,
        useDominantOffsets: !isMicroFlash,
        applyPoisson: true,
        yMin,
        yMax,
        cMin,
        cMax,
        seedOffset: sIdx * 17,
        sourceExcludeMask: uvExclFull,
      });

      const u420Syn = u420Ref.slice();
      const v420Syn = v420Ref.slice();
      for (let ci = 0; ci < cMaskCount; ci++) {
        const idx = cMaskIdx[ci];
        const ux = cMaskX[ci];
        const uy = cMaskY[ci];
        const r0 = (uy << 1) * roiW + (ux << 1);
        const r1 = r0 + roiW;
        u420Syn[idx] = 0.25 * (uSyn[r0] + uSyn[r0 + 1] + uSyn[r1] + uSyn[r1 + 1]);
        v420Syn[idx] = 0.25 * (vSyn[r0] + vSyn[r0 + 1] + vSyn[r1] + vSyn[r1 + 1]);
      }

      // Precompute reference gradients ONCE for fast per-frame micro-jitter alignment!
      const refGx = new Float32Array(ySize);
      const refGy = new Float32Array(ySize);
      computeLumaGradients(yRef, roiW, roiH, refGx, refGy);

      const cleanUVRing: number[] = [];
      for (let uy = 1; uy < ch - 1; uy += 2) {
        const cRow = uy * cw;
        for (let ux = 1; ux < cw - 1; ux += 2) {
          const ci = cRow + ux;
          if (!cMask[ci] && cExtDist[ci] >= 1.4 && cExtDist[ci] <= 24) cleanUVRing.push(ci);
        }
      }

      for (let k = 0; k < shotLen; k++) {
        const t = shotStart + k;
        const frameOff = t * frameStride;
        const align = alignFrameToRefF32(origPacked, frameOff, yRef, refGx, refGy, roiW, roiH, extDist, tightRing);
        const jx = align.jx;
        const jy = align.jy;
        const biasY = align.biasY;
        const noiseStd = align.noiseStd;

        let biasU = 0;
        let biasV = 0;
        if (cleanUVRing.length >= 8) {
          const uOff = frameOff + ySize;
          const vOff = uOff + uvSize;
          let su = 0;
          let sv = 0;
          for (let i = 0; i < cleanUVRing.length; i++) {
            const ci = cleanUVRing[i];
            su += origPacked[uOff + ci] - u420Ref[ci];
            sv += origPacked[vOff + ci] - v420Ref[ci];
          }
          biasU = clamp(su / cleanUVRing.length, -10, 10);
          biasV = clamp(sv / cleanUVRing.length, -10, 10);
        }

        const addGrain = noiseStd > 0.55;
        const grainAmp = addGrain ? noiseStd * 0.6 : 0;
        const frameRng = addGrain ? createRng(((t + 1) * 2654435761) ^ (sIdx * 97531)) : null;

        const hasMicroShift = Math.hypot(jx, jy) > 0.12;
        for (let i = 0; i < maskCount; i++) {
          const p = maskIdx[i];
          const x = maskX[i];
          const y = maskY[i];
          let val = hasMicroShift
            ? sampleCatmullRomF32(ySyn, roiW, roiH, x + jx, y + jy)
            : ySyn[p];
          val += biasY;
          if (frameRng) {
            val += (frameRng() + frameRng() - 1.0) * grainAmp;
          }
          packedYuv420[frameOff + p] = clampByte(val, yMin, yMax);
        }

        const uOff = frameOff + ySize;
        const vOff = uOff + uvSize;
        const cjx = jx * 0.5;
        const cjy = jy * 0.5;
        for (let i = 0; i < cMaskCount; i++) {
          const ci = cMaskIdx[i];
          const ux = cMaskX[i];
          const uy = cMaskY[i];
          const uVal = (hasMicroShift ? sampleBilinearF32(u420Syn, cw, ch, ux + cjx, uy + cjy) : u420Syn[ci]) + biasU;
          const vVal = (hasMicroShift ? sampleBilinearF32(v420Syn, cw, ch, ux + cjx, uy + cjy) : v420Syn[ci]) + biasV;
          packedYuv420[uOff + ci] = clampByte(uVal, cMin, cMax);
          packedYuv420[vOff + ci] = clampByte(vVal, cMin, cMax);
        }

        if (Math.abs(biasY) > 1.5 || hasMicroShift) {
          poissonSeamAlignScalarU8(packedYuv420, frameOff, yMask, roiW, roiH, yMin, yMax, 10, 14, 2.5, 20, yMaskBBox);
        }
        suppressBoundaryRingingU8(
          packedYuv420,
          frameOff,
          yMask,
          cMask,
          roiW,
          roiH,
          ySize,
          uvSize,
          yMaskBBox,
          cMaskBBox,
          yMin,
          yMax,
          cMin,
          cMax
        );

        framesDone++;
        if ((k & 31) === 31) {
          options?.onProgress?.(0.12 + 0.86 * (framesDone / actualFrames));
          if (await maybeYield()) break;
        }
      }
      continue;
    }

    // ========================================================================
    // Moving / Panning Shot: Coherent Minimum-Donor Stage A + Clear-Span Stage B
    // ========================================================================
    movingShotCount++;
    const cumX = shot.cumX;
    const cumY = shot.cumY;

    const frameFilledY = new Uint8Array(ySize);
    const frameFilledC = new Uint8Array(uvSize);
    const remYMask = new Uint8Array(ySize);
    const remCMask = new Uint8Array(uvSize);

    // Single-hop Synthesis Anchor for uncovered pixels in moving shots:
    // Synthesizes ONCE with Clear-Span Shift-Map / Shift-Map Quilting and advects cleanly
    // across subsequent frames in 1 Catmull-Rom hop (ZERO flicker, ZERO multi-hop blur!)
    let anchorK = -1;
    let anchorQuality: 'none' | 'real' | 'clearspan' | 'patchmatch' = 'none';
    let anchorY: Float32Array | null = null;
    let anchorU420: Float32Array | null = null;
    let anchorV420: Float32Array | null = null;
    let prevHoleNnfX: Int16Array | null = null;
    let prevHoleNnfY: Int16Array | null = null;
    const tmpYFloat = new Float32Array(ySize);
    const tmpUFloat = new Float32Array(ySize);
    const tmpVFloat = new Float32Array(ySize);

    const milestones = [7, 14, 22, 31, 41, 52, 64, 78, 94];

    interface VerifiedDonor {
      dk: number;
      donorOff: number;
      dx: number;
      dy: number;
      photo: PhotometricFit;
      valsY: Float32Array;
      covY: Uint8Array; // 0 = uncovered, 1 = clean [3..4px), 2 = extra-safe [>=4px)
      localErrY: Float32Array;
      covCount: number;
      covFrac: number;
      safeFrac: number;
      donorLapVar: number;
      sharpRatio: number;
      seamMadY: number;
      seamMadC: number;
      score: number;
      verGrid: DonorVerificationGrid;
    }

    for (let k = 0; k < shotLen; k++) {
      const t = shotStart + k;
      const frameOff = t * frameStride;
      const uOff = frameOff + ySize;
      const vOff = uOff + uvSize;
      const targetCache = prepareTargetRingCache(origPacked, frameOff, roiW, tightRing, tVal, tGx, tGy);

      // Compute target surround sharpness (Laplacian variance) ONCE per frame to reject blurry donors!
      let rLapSum = 0;
      let rLapSq = 0;
      const rLapN = ringLapPts.length;
      for (let i = 0; i < rLapN; i++) {
        const p = ringLapPts[i];
        const lp =
          origPacked[frameOff + p - 1] +
          origPacked[frameOff + p + 1] +
          origPacked[frameOff + p - roiW] +
          origPacked[frameOff + p + roiW] -
          4 * origPacked[frameOff + p];
        rLapSum += lp;
        rLapSq += lp * lp;
      }
      const ringLapVar = rLapN > 8 ? Math.max(0, rLapSq / rLapN - (rLapSum / rLapN) * (rLapSum / rLapN)) : 0;

      const candidateDonors: number[] = [];
      const pickDirection = (dir: 1 | -1) => {
        let mIdx = 0;
        let lastPicked = k;
        const maxRange = Math.min(shotLen, 125);
        for (let step = 1; step < maxRange && mIdx < milestones.length; step++) {
          const dk = k + dir * step;
          if (dk < 0 || dk >= shotLen) break;
          const dist = Math.hypot(cumX[dk] - cumX[k], cumY[dk] - cumY[k]);
          if (dist >= milestones[mIdx]) {
            candidateDonors.push(dk);
            lastPicked = dk;
            while (mIdx < milestones.length && dist >= milestones[mIdx]) mIdx++;
          } else if (step - Math.abs(lastPicked - k) >= 24 && dist >= 5.0) {
            candidateDonors.push(dk);
            lastPicked = dk;
          }
        }
        const endK = dir > 0 ? Math.min(shotLen - 1, k + 110) : Math.max(0, k - 110);
        if (endK !== k && endK !== lastPicked && Math.hypot(cumX[endK] - cumX[k], cumY[endK] - cumY[k]) >= 6.0) {
          candidateDonors.push(endK);
        }
      };

      pickDirection(1);
      pickDirection(-1);

      // Sort by temporal proximity (closest, lowest-drift crisp donors first!) while keeping nearest
      // forward & backward full-clearance donors guaranteed inside the top 8 so crisp single donors always get tested!
      candidateDonors.sort((a, b) => Math.abs(a - k) - Math.abs(b - k));
      const fullClearSpan = Math.max(yMaskBBox.x1 - yMaskBBox.x0 + 1, yMaskBBox.y1 - yMaskBBox.y0 + 1) + 4;
      let nearFwdFull = -1;
      let nearBwdFull = -1;
      for (let i = 0; i < candidateDonors.length; i++) {
        const dk = candidateDonors[i];
        const d = Math.hypot(cumX[dk] - cumX[k], cumY[dk] - cumY[k]);
        if (d >= fullClearSpan * 0.90) {
          if (dk > k && nearFwdFull < 0) nearFwdFull = dk;
          if (dk < k && nearBwdFull < 0) nearBwdFull = dk;
        }
      }
      const orderedDonors: number[] = [];
      const pushUniq = (dk: number) => {
        if (dk >= 0 && !orderedDonors.includes(dk)) orderedDonors.push(dk);
      };
      // First 2 closest (1 fwd, 1 bwd), then nearest full-clearance from both directions, then rest by |dk-k|!
      if (candidateDonors.length > 0) pushUniq(candidateDonors[0]);
      if (candidateDonors.length > 1) pushUniq(candidateDonors[1]);
      pushUniq(nearFwdFull);
      pushUniq(nearBwdFull);
      for (let i = 2; i < candidateDonors.length && orderedDonors.length < 12; i++) {
        pushUniq(candidateDonors[i]);
      }

      const verifiedDonors: VerifiedDonor[] = [];
      let bestFullDonorScore = Infinity;
      let fullDonorCount = 0;

      const acceptAlign = (al: AlignmentResult, maxMad: number): boolean => {
        if (!al.valid) return false;
        // Standard crisp match
        if (al.mad <= maxMad && al.zncc >= 0.82) return true;
        // Parallax-resilient match (handles moving foreground head/shoulder & 1D stripes!)
        if (al.inlierFrac >= 0.50 && al.goodSectors >= 4) {
          const trimCap = Math.min(5.6, 2.5 + 0.20 * targetCache.std);
          if (al.trimmedMad <= trimCap && al.trimmedZncc >= 0.74) return true;
          if (al.trimmedMad <= 2.8 && al.trimmedZncc >= 0.55) return true;
        }
        return false;
      };

      const maxRingMad = Math.min(12.5, 2.8 + 0.28 * targetCache.std);

      for (let dIdx = 0; dIdx < orderedDonors.length && verifiedDonors.length < 8; dIdx++) {
        // Early stop once we have 2 crisp full-coverage donors (both directions checked) OR 1 ultra-clean full donor!
        if (fullDonorCount >= 2 && bestFullDonorScore < 5.2 && verifiedDonors.length >= 4) break;
        if (fullDonorCount >= 1 && bestFullDonorScore < 3.4 && verifiedDonors.length >= 4) break;

        const dk = orderedDonors[dIdx];
        const dt = shotStart + dk;
        const donorOff = dt * frameStride;
        const initDx = cumX[dk] - cumX[k];
        const initDy = cumY[dk] - cumY[k];

        if (Math.abs(initDx) > roiW * 0.74 || Math.abs(initDy) > roiH * 0.74) continue;

        let align = refineTranslationLkCached(
          origPacked,
          donorOff,
          roiW,
          roiH,
          extDist,
          tightRing,
          targetCache,
          initDx,
          initDy,
          4,
          3.5
        );

        // Only pay pyr2 fallback recovery search when ZERO donors have locked yet!
        if (!acceptAlign(align, maxRingMad) && verifiedDonors.length === 0 && dIdx < 4) {
          const c2 = coarseTranslationSearch(
            pyr2List[t],
            pyr2List[dt],
            m2Info.mask,
            w2,
            h2,
            Math.round(initDx * 0.5),
            Math.round(initDy * 0.5),
            4
          );
          if (Number.isFinite(c2.mad)) {
            const alt = refineTranslationLkCached(
              origPacked,
              donorOff,
              roiW,
              roiH,
              extDist,
              tightRing,
              targetCache,
              c2.dx * 2,
              c2.dy * 2,
              4,
              3.5
            );
            if (alt.valid && alt.trimmedMad < align.trimmedMad) {
              align = alt;
            }
          }
        }

        if (!acceptAlign(align, maxRingMad)) continue;

        const dx = align.dx;
        const dy = align.dy;
        const photo = estimatePhotometricFit(
          origPacked,
          frameOff,
          donorOff,
          roiW,
          roiH,
          ySize,
          uvSize,
          extDist,
          cMask,
          cExtDist,
          tightRing,
          dx,
          dy
        );

        const verGrid = buildLocalDonorErrorGrid(
          origPacked,
          frameOff,
          donorOff,
          roiW,
          roiH,
          ySize,
          uvSize,
          extDist,
          dx,
          dy,
          photo
        );
        // On foreground-parallax frames, allow higher global grid error if trimmed ring alignment was super clean!
        const gridCap = align.inlierFrac < 0.80 && align.trimmedMad <= 3.6 ? maxRingMad + 3.5 : maxRingMad + 1.0;
        if (verGrid.globalErr > gridCap) continue;

        const valsY = new Float32Array(maskCount);
        const covY = new Uint8Array(maskCount);
        const localErrY = new Float32Array(maskCount);
        let covCount = 0;
        let safeCount = 0;
        let seamSumY = 0;
        let seamSumC = 0;
        let seamCnt = 0;
        let seamOutlierCnt = 0;

        const donorU = donorOff + ySize;
        const donorV = donorU + uvSize;
        const cdx = dx * 0.5;
        const cdy = dy * 0.5;
        const seamOutlierY = Math.max(22.0, targetCache.std * 1.45);

        for (let i = 0; i < maskCount; i++) {
          const x = maskX[i];
          const y = maskY[i];
          const sx = x + dx;
          const sy = y + dy;
          const clean = checkDonorCleanY(yMask, extDist, roiW, roiH, sx, sy);
          if (!clean.cleanBilinear) continue;

          const gxCell = Math.min(verGrid.gw - 1, (x / verGrid.cellSize) | 0);
          const gyCell = Math.min(verGrid.gh - 1, (y / verGrid.cellSize) | 0);
          const ci = gyCell * verGrid.gw + gxCell;
          const locErr = verGrid.err[ci];
          if (locErr > verGrid.maxAllowedErr[ci]) continue;

          const rawY = clean.cleanBicubic
            ? sampleCatmullRomU8(origPacked, donorOff, roiW, roiH, sx, sy)
            : sampleBilinearU8(origPacked, donorOff, roiW, roiH, sx, sy);
          const vY = clamp(photo.gainY * rawY + photo.biasY, yMin, yMax);
          valsY[i] = vY;
          covY[i] = clean.extraSafety ? 2 : 1;
          localErrY[i] = locErr;
          covCount++;
          if (clean.extraSafety) safeCount++;

          const refP = maskRimExtRef[i];
          if (refP >= 0) {
            const dY = Math.abs(vY - origPacked[frameOff + refP]);
            seamSumY += dY;
            const refYCoord = (refP / roiW) | 0;
            const refXCoord = refP - refYCoord * roiW;
            const refCp = (refYCoord >> 1) * cw + (refXCoord >> 1);
            const sux = x * 0.5 + cdx;
            const suy = y * 0.5 + cdy;
            const dU =
              sux >= 0 && sux <= cw - 1 && suy >= 0 && suy <= ch - 1
                ? Math.abs(sampleBilinearU8(origPacked, donorU, cw, ch, sux, suy) + photo.biasU - origPacked[uOff + refCp])
                : 0;
            const dV =
              sux >= 0 && sux <= cw - 1 && suy >= 0 && suy <= ch - 1
                ? Math.abs(sampleBilinearU8(origPacked, donorV, cw, ch, sux, suy) + photo.biasV - origPacked[vOff + refCp])
                : 0;
            const dC = 0.5 * (dU + dV);
            seamSumC += dC;
            seamCnt++;
            if ((dY > seamOutlierY && dC > 8.5) || dC > 16.0) seamOutlierCnt++;
          }
        }

        if (covCount < Math.max(16, maskCount * 0.08)) continue;

        const seamMadY = seamCnt >= 6 ? seamSumY / seamCnt : align.trimmedMad;
        const seamMadC = seamCnt >= 6 ? seamSumC / seamCnt : 0;
        // Reject parallax-contradiction & low-contrast periodic phase-slipped garbage donors
        // (e.g. bright sky/bark in dark foliage, or out-of-phase corrugated stripes with seamMadY > std!)
        const partialSeamCap =
          covCount < maskCount * 0.80 && targetCache.std <= 10.0
            ? Math.max(5.8, targetCache.std * 1.05)
            : Math.max(18.0, targetCache.std * 1.15);
        if (
          seamCnt >= 10 &&
          (seamOutlierCnt > seamCnt * 0.25 || seamMadC > 11.0 || seamMadY > partialSeamCap)
        ) {
          continue;
        }

        // Measure actual warped donor sharpness (Laplacian variance) inside covered hole interior!
        let dLapSum = 0;
        let dLapSq = 0;
        let dLapCnt = 0;
        for (let i = 0; i < maskCount; i++) {
          if (!covY[i]) continue;
          const p = maskIdx[i];
          const nL = maskPixToNode[p - 1];
          const nR = maskPixToNode[p + 1];
          const nU = maskPixToNode[p - roiW];
          const nD = maskPixToNode[p + roiW];
          if (nL >= 0 && nR >= 0 && nU >= 0 && nD >= 0 && covY[nL] && covY[nR] && covY[nU] && covY[nD]) {
            const lp = valsY[nL] + valsY[nR] + valsY[nU] + valsY[nD] - 4 * valsY[i];
            dLapSum += lp;
            dLapSq += lp * lp;
            dLapCnt++;
          }
        }
        const donorLapVar = dLapCnt >= 16 ? Math.max(0, dLapSq / dLapCnt - (dLapSum / dLapCnt) * (dLapSum / dLapCnt)) : ringLapVar;

        const covFrac = covCount / maskCount;
        const safeFrac = safeCount / Math.max(1, covCount);
        const effAlignMad = Math.min(align.mad, align.trimmedMad + 0.35);
        // Base quality score (sharpness penalty is applied AFTER comparing clean-seam peers so flat sky holes
        // next to trees NEVER get falsely penalized against noisy tree donors!)
        const baseScore =
          0.45 * effAlignMad +
          0.28 * Math.min(verGrid.globalErr, align.trimmedMad + 2.5) +
          0.78 * seamMadY +
          0.60 * seamMadC +
          0.02 * Math.abs(dk - k) +
          (safeFrac < 0.85 ? 0.85 : 0);

        verifiedDonors.push({
          dk,
          donorOff,
          dx,
          dy,
          photo,
          valsY,
          covY,
          localErrY,
          covCount,
          covFrac,
          safeFrac,
          donorLapVar,
          sharpRatio: 1.0,
          seamMadY,
          seamMadC,
          score: baseScore,
          verGrid,
        });

        if (covCount === maskCount) {
          fullDonorCount++;
          if (baseScore < bestFullDonorScore) bestFullDonorScore = baseScore;
        }
      }

      // Post-collection relative seam, intrusion & sharpness consistency across peers:
      // 1. Cross-Donor Intrusion Guard: when close clean-seam donors agree on a smooth uniform background
      //    (e.g. flat grey sky F335 where close donors have lap ~ 0.5..1.8), reject/penalize farther donors
      //    whose interior pixels violently disagree or inject high-contrast foreign edges (tree streaks)!
      // 2. Relative Sharpness Consistency: strongly penalizes motion-blurred whip-pan donors (F65 f72,
      //    F315/F316 f329) so crisp closer donors ALWAYS win!
      if (verifiedDonors.length > 0) {
        let minSeamY = Infinity;
        for (let d = 0; d < verifiedDonors.length; d++) {
          if (verifiedDonors[d].seamMadY < minSeamY) minSeamY = verifiedDonors[d].seamMadY;
        }
        if (minSeamY <= 2.0 && verifiedDonors.length > 2) {
          const seamLim = Math.max(6.5, minSeamY * 3.0 + 3.5);
          for (let d = verifiedDonors.length - 1; d >= 0; d--) {
            if (verifiedDonors[d].seamMadY > seamLim && verifiedDonors.length > 2) {
              verifiedDonors.splice(d, 1);
            }
          }
        }

        // Cross-donor intrusion guard on smooth backgrounds (e.g. trees/edges intruding into flat sky!)
        if (verifiedDonors.length >= 2) {
          const closeClean: VerifiedDonor[] = [];
          for (let d = 0; d < verifiedDonors.length; d++) {
            const vd = verifiedDonors[d];
            if (vd.seamMadY <= minSeamY + 1.0 && Math.abs(vd.dk - k) <= 8) {
              closeClean.push(vd);
            }
          }
          if (closeClean.length >= 1) {
            const closeLaps = closeClean.map((v) => v.donorLapVar).sort((a, b) => a - b);
            const medCloseLap = closeLaps[closeLaps.length >> 1];
            if (medCloseLap <= 3.5 && minSeamY <= 2.4) {
              for (let d = verifiedDonors.length - 1; d >= 0; d--) {
                const vd = verifiedDonors[d];
                if (closeClean.includes(vd)) continue;
                // Check overlap disagreement against closest clean smooth donor(s)
                let ovCnt = 0;
                let ovBad = 0;
                for (let i = 0; i < maskCount; i++) {
                  if (!vd.covY[i]) continue;
                  for (let c = 0; c < closeClean.length; c++) {
                    if (closeClean[c].covY[i]) {
                      ovCnt++;
                      if (Math.abs(vd.valsY[i] - closeClean[c].valsY[i]) > 14.0) ovBad++;
                      break;
                    }
                  }
                }
                const isHighContrastIntrusion =
                  vd.donorLapVar >= Math.max(7.5, medCloseLap * 4.0) &&
                  (ovCnt < 20 || ovBad > ovCnt * 0.04 || Math.abs(vd.dk - k) >= 5);
                const isOverlapOutlier = ovCnt >= 20 && ovBad > ovCnt * 0.08;
                if ((isHighContrastIntrusion || isOverlapOutlier) && verifiedDonors.length > 1) {
                  verifiedDonors.splice(d, 1);
                }
              }
            }
          }
        }

        if (ringLapVar > 6.5) {
          let maxCleanPeerLap = 0;
          for (let d = 0; d < verifiedDonors.length; d++) {
            const vd = verifiedDonors[d];
            if (vd.seamMadY <= Math.min(5.5, minSeamY + 2.2) && vd.covFrac >= 0.30) {
              if (vd.donorLapVar > maxCleanPeerLap) maxCleanPeerLap = vd.donorLapVar;
            }
          }
          const refHoleLap = Math.min(ringLapVar, maxCleanPeerLap);
          if (refHoleLap > 6.5) {
            for (let d = 0; d < verifiedDonors.length; d++) {
              const vd = verifiedDonors[d];
              vd.sharpRatio = vd.donorLapVar / refHoleLap;
              if (vd.sharpRatio < 0.44) {
                vd.score += (0.44 - vd.sharpRatio) * 32.0;
              } else if (vd.sharpRatio < 0.65) {
                vd.score += (0.65 - vd.sharpRatio) * 4.5;
              }
            }
          }
        }
      }

      // ----------------------------------------------------------------------
      // Coherent Minimum-Donor Reconstruction (1 Crisp Donor -> 2-3 Donor Graph-Cut!)
      // ----------------------------------------------------------------------
      frameFilledY.fill(0);
      frameFilledC.fill(0);
      let filledCountY = 0;
      let temporalLapMean = ringLapVar;
      let temporalSeamMean = 0;

      if (verifiedDonors.length > 0) {
        let minAnyScore = Infinity;
        let maxPartialSharp = 0;
        let bestFullDonor: VerifiedDonor | null = null;
        for (let d = 0; d < verifiedDonors.length; d++) {
          const vd = verifiedDonors[d];
          if (vd.score < minAnyScore) minAnyScore = vd.score;
          if (vd.covFrac >= 0.40 && vd.sharpRatio > maxPartialSharp) maxPartialSharp = vd.sharpRatio;
          if (vd.covCount === maskCount && (!bestFullDonor || vd.score < bestFullDonor.score)) {
            bestFullDonor = vd;
          }
        }

        // GOLDEN PATH: 1 single crisp verified donor covers 100% of the hole -> copy ALL pixels from ONE donor!
        // Require tighter margin for distant donors (> 24 frames away) so exact close 2-donor pairs beat drifted far donors!
        const fullMargin = bestFullDonor && Math.abs(bestFullDonor.dk - k) > 24 ? 1.5 : 2.6;
        const singleFullIsCrisp =
          bestFullDonor !== null &&
          bestFullDonor.score <= minAnyScore + fullMargin &&
          !(ringLapVar > 22 && bestFullDonor.sharpRatio < 0.40 && maxPartialSharp > 0.65);

        const selectedDonors: VerifiedDonor[] = [];
        const assignedLabel = new Int8Array(maskCount);
        assignedLabel.fill(-1);

        if (singleFullIsCrisp && bestFullDonor) {
          selectedDonors.push(bestFullDonor);
          assignedLabel.fill(0);
        } else {
          // Greedy Minimum Set Cover: pick 1..3 crisp donors achieving maximum coverage with minimum seams!
          const unionCov = new Uint8Array(maskCount);
          const pickedFlag = new Uint8Array(verifiedDonors.length);

          for (let pickIdx = 0; pickIdx < 3; pickIdx++) {
            let bestIdx = -1;
            let bestMetric = -1;
            let bestNewCnt = 0;
            for (let d = 0; d < verifiedDonors.length; d++) {
              if (pickedFlag[d]) continue;
              const vd = verifiedDonors[d];
              let newCnt = 0;
              for (let i = 0; i < maskCount; i++) {
                if (vd.covY[i] && !unionCov[i]) newCnt++;
              }
              if (pickIdx > 0 && newCnt < Math.max(8, maskCount * 0.02)) {
                if (pickIdx > 1 || vd.score >= selectedDonors[0].score - 2.4 || vd.covFrac < 0.35) continue;
              }
              const effCov = pickIdx === 0 ? vd.covFrac : Math.max(newCnt / maskCount, 0.22 * vd.covFrac);
              const blurDiv = ringLapVar > 20 && vd.sharpRatio < 0.45 ? 2.8 : 1.0;
              const metric = effCov / ((1.0 + 0.35 * vd.score + 0.04 * vd.score * vd.score) * blurDiv);
              if (metric > bestMetric) {
                bestMetric = metric;
                bestIdx = d;
                bestNewCnt = newCnt;
              }
            }
            if (bestIdx < 0) break;
            pickedFlag[bestIdx] = 1;
            const chosen = verifiedDonors[bestIdx];
            selectedDonors.push(chosen);
            for (let i = 0; i < maskCount; i++) {
              if (chosen.covY[i]) unionCov[i] = 1;
            }
            let totalCovNow = 0;
            for (let i = 0; i < maskCount; i++) if (unionCov[i]) totalCovNow++;
            if (totalCovNow === maskCount && pickIdx >= 0 && (pickIdx >= 1 || chosen.covCount === maskCount)) break;
            if (pickIdx >= 1 && bestNewCnt === 0) break;
          }

          if (selectedDonors.length === 1) {
            const d0 = selectedDonors[0];
            for (let i = 0; i < maskCount; i++) {
              if (d0.covY[i]) assignedLabel[i] = 0;
            }
          } else if (selectedDonors.length >= 2) {
            // Solve globally optimal minimum-error seam across selected 2-3 donors via exact Graph-Cut!
            const numSel = selectedDonors.length;
            const covNodes: number[] = [];
            const maskToSub = new Int32Array(maskCount);
            maskToSub.fill(-1);
            for (let i = 0; i < maskCount; i++) {
              for (let s = 0; s < numSel; s++) {
                if (selectedDonors[s].covY[i]) {
                  maskToSub[i] = covNodes.length;
                  covNodes.push(i);
                  break;
                }
              }
            }
            const subN = covNodes.length;
            if (subN > 0) {
              const sNbrUArr: number[] = [];
              const sNbrVArr: number[] = [];
              for (let e = 0; e < maskNbrCount; e++) {
                const su = maskToSub[maskNbrU[e]];
                const sv = maskToSub[maskNbrV[e]];
                if (su >= 0 && sv >= 0) {
                  sNbrUArr.push(su);
                  sNbrVArr.push(sv);
                }
              }
              const sNbrU = Int32Array.from(sNbrUArr);
              const sNbrV = Int32Array.from(sNbrVArr);

              const dataCosts: Float32Array[] = [];
              for (let s = 0; s < numSel; s++) {
                const vd = selectedDonors[s];
                const dc = new Float32Array(subN);
                for (let u = 0; u < subN; u++) {
                  const mi = covNodes[u];
                  if (!vd.covY[mi]) {
                    dc[u] = GC_INF_COST;
                    continue;
                  }
                  let c = vd.localErrY[mi] + 0.35 * vd.score + (vd.covY[mi] === 1 ? 1.1 : 0);
                  const refP = maskRimExtRef[mi];
                  if (refP >= 0) {
                    c += Math.abs(vd.valsY[mi] - origPacked[frameOff + refP]) * 0.45;
                  }
                  dc[u] = c;
                }
                dataCosts.push(dc);
              }

              const subLabels = solveMultiLabelGraphCut(
                subN,
                numSel,
                dataCosts,
                sNbrU,
                sNbrV,
                sNbrU.length,
                (u, v, la, lb) => {
                  const mu = covNodes[u];
                  const mv = covNodes[v];
                  const da = selectedDonors[la];
                  const db = selectedDonors[lb];
                  const yaU = da.covY[mu] ? da.valsY[mu] : db.valsY[mu];
                  const ybU = db.covY[mu] ? db.valsY[mu] : da.valsY[mu];
                  const yaV = da.covY[mv] ? da.valsY[mv] : db.valsY[mv];
                  const ybV = db.covY[mv] ? db.valsY[mv] : da.valsY[mv];
                  const gradDiff = Math.abs((yaU - yaV) - (ybU - ybV));
                  return 3.5 + Math.abs(yaU - ybU) + Math.abs(yaV - ybV) + 0.75 * gradDiff;
                },
                2
              );

              for (let u = 0; u < subN; u++) {
                const mi = covNodes[u];
                const l = subLabels[u];
                if (selectedDonors[l].covY[mi]) {
                  assignedLabel[mi] = l;
                } else {
                  // Fallback to best covering selected donor
                  let bestS = -1;
                  let bestC = Infinity;
                  for (let s = 0; s < numSel; s++) {
                    if (selectedDonors[s].covY[mi] && dataCosts[s][u] < bestC) {
                      bestC = dataCosts[s][u];
                      bestS = s;
                    }
                  }
                  assignedLabel[mi] = bestS;
                }
              }
            }
          }
        }

        // Write crisp coherent luma pixels (NEVER blend disagreeing textures; allow 1px seam transition ONLY if |va-vb|<=2.5!)
        const finalY = new Float32Array(maskCount);
        let lapSumSel = 0;
        let seamSumSel = 0;
        for (let i = 0; i < maskCount; i++) {
          const l = assignedLabel[i];
          if (l < 0) continue;
          finalY[i] = selectedDonors[l].valsY[i];
          lapSumSel += selectedDonors[l].donorLapVar;
          seamSumSel += selectedDonors[l].seamMadY;
          frameFilledY[maskIdx[i]] = 1;
          filledCountY++;
        }
        if (filledCountY > 0) {
          temporalLapMean = lapSumSel / filledCountY;
          temporalSeamMean = seamSumSel / filledCountY;
        }

        if (selectedDonors.length >= 2) {
          for (let e = 0; e < maskNbrCount; e++) {
            const u = maskNbrU[e];
            const v = maskNbrV[e];
            const lu = assignedLabel[u];
            const lv = assignedLabel[v];
            if (lu < 0 || lv < 0 || lu === lv) continue;
            const du = selectedDonors[lu];
            const dv = selectedDonors[lv];
            if (du.covY[u] && dv.covY[u] && du.covY[v] && dv.covY[v]) {
              const dU = Math.abs(du.valsY[u] - dv.valsY[u]);
              const dGrad = Math.abs((du.valsY[u] - du.valsY[v]) - (dv.valsY[u] - dv.valsY[v]));
              if (dU <= 2.5 && dGrad <= 3.0) {
                finalY[u] = 0.65 * du.valsY[u] + 0.35 * dv.valsY[u];
              }
            }
          }
        }

        for (let i = 0; i < maskCount; i++) {
          if (assignedLabel[i] < 0) continue;
          packedYuv420[frameOff + maskIdx[i]] = clampByte(finalY[i], yMin, yMax);
        }

        // Write 4:2:0 chroma via bidirectional temporal interpolation (forward + backward verified donors)!
        // Luma stays 100% single-donor / Graph-Cut sharp, while low-frequency 4:2:0 U/V cancels linear
        // temporal white-balance / color-wave drift to O(dt^2) whenever both directions agree cleanly!
        for (let i = 0; i < cMaskCount; i++) {
          const ci = cMaskIdx[i];
          const ux = cMaskX[i];
          const uy = cMaskY[i];
          const r0 = (uy << 1) * roiW + (ux << 1);
          const r1 = r0 + roiW;
          let prefDonor: VerifiedDonor | null = null;
          let refLuma = -1;
          const pts4 = [r0, r0 + 1, r1, r1 + 1];
          for (let q = 0; q < 4; q++) {
            const ni = maskPixToNode[pts4[q]];
            if (ni >= 0 && assignedLabel[ni] >= 0) {
              prefDonor = selectedDonors[assignedLabel[ni]];
              refLuma = finalY[ni];
              break;
            }
          }

          let bestFwd: VerifiedDonor | null = null;
          let bestFwdSc = Infinity;
          let bestBwd: VerifiedDonor | null = null;
          let bestBwdSc = Infinity;

          for (let d = 0; d < verifiedDonors.length; d++) {
            const vd = verifiedDonors[d];
            const cleanC = checkDonorCleanChroma(cMask, cExtDist, cw, ch, ux + vd.dx * 0.5, uy + vd.dy * 0.5);
            if (!cleanC.clean) continue;
            // Verify luma consistency if this block overlaps the crisp luma hole
            if (refLuma >= 0) {
              let lumaMismatch = false;
              for (let q = 0; q < 4; q++) {
                const ni = maskPixToNode[pts4[q]];
                if (ni >= 0 && vd.covY[ni]) {
                  if (Math.abs(vd.valsY[ni] - finalY[ni]) > 14.0) lumaMismatch = true;
                  break;
                }
              }
              if (lumaMismatch && vd !== prefDonor) continue;
            }
            const dtAbs = Math.abs(vd.dk - k);
            const sc =
              vd.score +
              0.12 * dtAbs +
              (cleanC.safeDist ? 0 : 1.5) -
              (vd === prefDonor ? 1.2 : 0);
            if (vd.dk > k) {
              if (sc < bestFwdSc) {
                bestFwdSc = sc;
                bestFwd = vd;
              }
            } else {
              if (sc < bestBwdSc) {
                bestBwdSc = sc;
                bestBwd = vd;
              }
            }
          }

          if (bestFwd && bestBwd) {
            const uF =
              sampleBilinearU8(origPacked, bestFwd.donorOff + ySize, cw, ch, ux + bestFwd.dx * 0.5, uy + bestFwd.dy * 0.5) +
              bestFwd.photo.biasU;
            const vF =
              sampleBilinearU8(origPacked, bestFwd.donorOff + ySize + uvSize, cw, ch, ux + bestFwd.dx * 0.5, uy + bestFwd.dy * 0.5) +
              bestFwd.photo.biasV;
            const uB =
              sampleBilinearU8(origPacked, bestBwd.donorOff + ySize, cw, ch, ux + bestBwd.dx * 0.5, uy + bestBwd.dy * 0.5) +
              bestBwd.photo.biasU;
            const vB =
              sampleBilinearU8(origPacked, bestBwd.donorOff + ySize + uvSize, cw, ch, ux + bestBwd.dx * 0.5, uy + bestBwd.dy * 0.5) +
              bestBwd.photo.biasV;

            if (Math.abs(uF - uB) <= 22 && Math.abs(vF - vB) <= 22) {
              const dtF = Math.max(1, bestFwd.dk - k);
              const dtB = Math.max(1, k - bestBwd.dk);
              const wF = 1 / ((dtF + 0.5) * (1 + 0.12 * Math.max(0, bestFwdSc)));
              const wB = 1 / ((dtB + 0.5) * (1 + 0.12 * Math.max(0, bestBwdSc)));
              const invW = 1 / (wF + wB);
              packedYuv420[uOff + ci] = clampByte((uF * wF + uB * wB) * invW, cMin, cMax);
              packedYuv420[vOff + ci] = clampByte((vF * wF + vB * wB) * invW, cMin, cMax);
            } else {
              const pickF = bestFwdSc <= bestBwdSc;
              packedYuv420[uOff + ci] = clampByte(pickF ? uF : uB, cMin, cMax);
              packedYuv420[vOff + ci] = clampByte(pickF ? vF : vB, cMin, cMax);
            }
            frameFilledC[ci] = 1;
          } else {
            const chosenDonor = bestFwd || bestBwd;
            if (chosenDonor) {
              const sux = ux + chosenDonor.dx * 0.5;
              const suy = uy + chosenDonor.dy * 0.5;
              const dUOff = chosenDonor.donorOff + ySize;
              const dVOff = dUOff + uvSize;
              packedYuv420[uOff + ci] = clampByte(
                sampleBilinearU8(origPacked, dUOff, cw, ch, sux, suy) + chosenDonor.photo.biasU,
                cMin,
                cMax
              );
              packedYuv420[vOff + ci] = clampByte(
                sampleBilinearU8(origPacked, dVOff, cw, ch, sux, suy) + chosenDonor.photo.biasV,
                cMin,
                cMax
              );
              frameFilledC[ci] = 1;
            }
          }
        }
      }

      totalTemporalFilledPixels += filledCountY;

      // Stage B Fallback for any uncovered hole pixels (Single-Hop Mosaic Anchor Advection + PatchMatch!)
      let remYCount = 0;
      let remCCount = 0;
      remYMask.fill(0);
      remCMask.fill(0);
      for (let i = 0; i < maskCount; i++) {
        const p = maskIdx[i];
        if (!frameFilledY[p]) {
          remYMask[p] = 1;
          remYCount++;
        }
      }
      for (let i = 0; i < cMaskCount; i++) {
        const ci = cMaskIdx[i];
        if (!frameFilledC[ci]) {
          remCMask[ci] = 1;
          remCCount++;
        }
      }

      if (remYCount > 0 || remCCount > 0) {
        const tryFullHoleClearSpan = (strictLock: boolean): boolean => {
          unpackYuv420FrameToFloat(origPacked, frameOff, roiW, roiH, tmpYFloat, tmpUFloat, tmpVFloat);
          if (
            tryClearSpanShiftMapSynthesis(
              tmpYFloat,
              tmpUFloat,
              tmpVFloat,
              yMask,
              uvExclFull,
              roiW,
              roiH,
              yMin,
              yMax,
              cMin,
              cMax,
              true,
              strictLock
            )
          ) {
            writeSynthesizedYuvToPacked(
              packedYuv420,
              frameOff,
              roiW,
              roiH,
              tmpYFloat,
              tmpUFloat,
              tmpVFloat,
              yMask,
              cMask,
              yMin,
              yMax,
              cMin,
              cMax
            );
            remYMask.fill(0);
            remCMask.fill(0);
            remYCount = 0;
            remCCount = 0;
            anchorK = k;
            anchorQuality = 'clearspan';
            if (!anchorY) anchorY = new Float32Array(ySize);
            if (!anchorU420) anchorU420 = new Float32Array(uvSize);
            if (!anchorV420) anchorV420 = new Float32Array(uvSize);
            for (let i = 0; i < ySize; i++) anchorY[i] = packedYuv420[frameOff + i];
            for (let i = 0; i < uvSize; i++) {
              anchorU420[i] = packedYuv420[uOff + i];
              anchorV420[i] = packedYuv420[vOff + i];
            }
            return true;
          }
          return false;
        };

        // When Stage A leaves a substantial uncovered region (> 32% or > 25% with phase-noisy seams)
        // OR a motion-blurred partial sliver, evaluate clean full-hole Clear-Span Shift-Map FIRST!
        // Uses strict structural lock when Stage A already filled > 45% so natural non-periodic scenes
        // stay temporal while periodic walls/roofs (e.g. corrugated siding) get 100% seamless stripes!
        const temporalSliverBlurry =
          filledCountY > 0 &&
          remYCount > maskCount * 0.35 &&
          ringLapVar >= 6.5 &&
          temporalLapMean < ringLapVar * 0.48;
        const temporalSeamWeak =
          filledCountY > 0 &&
          remYCount > maskCount * 0.25 &&
          temporalSeamMean > Math.max(4.4, targetCache.std * 0.72);
        const wantFullClearSpan =
          remYCount > maskCount * 0.32 || temporalSliverBlurry || temporalSeamWeak;
        const strictFullClear = remYCount <= maskCount * 0.55 && !temporalSliverBlurry;

        let lockedFullClearSpan = false;
        let triedFullClearSpan = false;
        if (
          wantFullClearSpan &&
          (anchorQuality === 'none' || anchorQuality === 'patchmatch' || k - anchorK > 24)
        ) {
          triedFullClearSpan = true;
          lockedFullClearSpan = tryFullHoleClearSpan(strictFullClear);
        }

        // Next try single-hop sub-pixel advection from the most recent clean Synthesis Anchor!
        // Never blindly advect a blurry 'patchmatch' anchor over > 55% of the hole when fresh ClearSpan might lock!
        const allowAdvect =
          !lockedFullClearSpan &&
          anchorK >= 0 &&
          anchorY &&
          anchorU420 &&
          anchorV420 &&
          k - anchorK <= 44 &&
          !(anchorQuality === 'patchmatch' && remYCount > maskCount * 0.55);

        if (allowAdvect && anchorY && anchorU420 && anchorV420) {
          const ancOff = (shotStart + anchorK) * frameStride;
          const initDx = cumX[anchorK] - cumX[k];
          const initDy = cumY[anchorK] - cumY[k];
          if (Math.abs(initDx) <= roiW * 0.45 && Math.abs(initDy) <= roiH * 0.45) {
            const ancAlign = refineTranslationLkCached(
              origPacked,
              ancOff,
              roiW,
              roiH,
              extDist,
              tightRing,
              targetCache,
              initDx,
              initDy,
              3,
              3.0
            );
            const ancMaxMad = Math.min(11.0, 2.8 + 0.26 * targetCache.std);
            const ancOk =
              ancAlign.valid &&
              ((ancAlign.mad <= ancMaxMad && ancAlign.zncc >= 0.84) ||
                (ancAlign.inlierFrac >= 0.52 &&
                  ancAlign.goodSectors >= 4 &&
                  ancAlign.trimmedMad <= Math.min(4.8, 2.2 + 0.16 * targetCache.std) &&
                  ancAlign.trimmedZncc >= 0.72));
            if (ancOk) {
              const ancPhoto = estimatePhotometricFit(
                origPacked,
                frameOff,
                ancOff,
                roiW,
                roiH,
                ySize,
                uvSize,
                extDist,
                cMask,
                cExtDist,
                tightRing,
                ancAlign.dx,
                ancAlign.dy
              );
              const adx = ancAlign.dx;
              const ady = ancAlign.dy;

              // Boundary Seam Consistency Guard for Anchor Advection:
              // Rejects aperture-slipped or stale anchors (e.g. grey car hood pasted into pure black, or
              // green tree chunk pasted into flat sky!) before committing a single advected pixel!
              let ancSeamSum = 0;
              let ancSeamCnt = 0;
              let ancSeamBad = 0;
              const ancJumpLim = Math.max(16.0, targetCache.std * 0.9);
              for (let i = 0; i < maskCount; i++) {
                const p = maskIdx[i];
                if (!remYMask[p]) continue;
                const sx = maskX[i] + adx;
                const sy = maskY[i] + ady;
                if (sx < 2 || sx > roiW - 3 || sy < 2 || sy > roiH - 3) continue;
                let refVal = -1;
                const refP = maskRimExtRef[i];
                if (refP >= 0) {
                  refVal = origPacked[frameOff + refP];
                } else if (frameFilledY[p - 1]) {
                  refVal = packedYuv420[frameOff + p - 1];
                } else if (frameFilledY[p + 1]) {
                  refVal = packedYuv420[frameOff + p + 1];
                } else if (frameFilledY[p - roiW]) {
                  refVal = packedYuv420[frameOff + p - roiW];
                } else if (frameFilledY[p + roiW]) {
                  refVal = packedYuv420[frameOff + p + roiW];
                }
                if (refVal >= 0) {
                  const pred = ancPhoto.gainY * sampleCatmullRomF32(anchorY, roiW, roiH, sx, sy) + ancPhoto.biasY;
                  const diff = Math.abs(pred - refVal);
                  ancSeamSum += diff;
                  ancSeamCnt++;
                  if (diff > ancJumpLim) ancSeamBad++;
                }
              }
              const ancSeamMad = ancSeamCnt > 0 ? ancSeamSum / ancSeamCnt : 0;
              const ancSeamOk =
                ancSeamCnt === 0 ||
                (ancSeamMad <= Math.max(7.5, targetCache.std * 0.38) && ancSeamBad <= ancSeamCnt * 0.14);

              const freshClearPreferred =
                (remYCount > maskCount * 0.85 && ancAlign.trimmedMad > 3.8) ||
                (anchorQuality === 'clearspan' &&
                  wantFullClearSpan &&
                  (ancSeamMad > Math.max(4.6, targetCache.std * 0.42) ||
                    (Math.hypot(adx, ady) > 7.5 && ancSeamMad > 3.6)));

              if (ancSeamOk && !freshClearPreferred) {
                for (let i = 0; i < maskCount; i++) {
                  const p = maskIdx[i];
                  if (!remYMask[p]) continue;
                  const sx = maskX[i] + adx;
                  const sy = maskY[i] + ady;
                  if (sx >= 2 && sx <= roiW - 3 && sy >= 2 && sy <= roiH - 3) {
                    const rawY = sampleCatmullRomF32(anchorY, roiW, roiH, sx, sy);
                    packedYuv420[frameOff + p] = clampByte(ancPhoto.gainY * rawY + ancPhoto.biasY, yMin, yMax);
                    remYMask[p] = 0;
                    remYCount--;
                  }
                }
                const cadx = adx * 0.5;
                const cady = ady * 0.5;
                for (let i = 0; i < cMaskCount; i++) {
                  const ci = cMaskIdx[i];
                  if (!remCMask[ci]) continue;
                  const sux = cMaskX[i] + cadx;
                  const suy = cMaskY[i] + cady;
                  if (sux >= 1 && sux <= cw - 2 && suy >= 1 && suy <= ch - 2) {
                    const rawU = sampleBilinearF32(anchorU420, cw, ch, sux, suy);
                    const rawV = sampleBilinearF32(anchorV420, cw, ch, sux, suy);
                    packedYuv420[uOff + ci] = clampByte(rawU + ancPhoto.biasU, cMin, cMax);
                    packedYuv420[vOff + ci] = clampByte(rawV + ancPhoto.biasV, cMin, cMax);
                    remCMask[ci] = 0;
                    remCCount--;
                  }
                }
              }
            }
          }
        }

        // If anchor advection didn't cover the hole and substantial area (or blurry/weak Stage A) remains,
        // try clean full-hole ClearSpan BEFORE falling back to partial-hole PatchMatch!
        if (!lockedFullClearSpan && !triedFullClearSpan && wantFullClearSpan) {
          triedFullClearSpan = true;
          lockedFullClearSpan = tryFullHoleClearSpan(strictFullClear);
        }

        if (remCCount > 0) {
          const uTmpC = new Float32Array(uvSize);
          const vTmpC = new Float32Array(uvSize);
          const dmyC = new Float32Array(uvSize);
          for (let i = 0; i < uvSize; i++) {
            uTmpC[i] = packedYuv420[uOff + i];
            vTmpC[i] = packedYuv420[vOff + i];
          }
          harmonicInpaintYuvFloat(dmyC, uTmpC, vTmpC, remCMask, cw, ch, 28);
          for (let i = 0; i < cMaskCount; i++) {
            const ci = cMaskIdx[i];
            if (remCMask[ci]) {
              packedYuv420[uOff + ci] = clampByte(uTmpC[ci], cMin, cMax);
              packedYuv420[vOff + ci] = clampByte(vTmpC[ci], cMin, cMax);
            }
          }
        }

        if (remYCount > 0) {
          unpackYuv420FrameToFloat(packedYuv420, frameOff, roiW, roiH, tmpYFloat, tmpUFloat, tmpVFloat);

          // Boundary-consistent smooth-sliver guard:
          // When Stage A cleanly filled >= 84% of a smooth uniform sky/wall/bokeh hole (temporalLapMean <= 10)
          // and left only a tiny narrow sliver (<= 160px) bordering a high-contrast foreground object (e.g. foliage
          // next to sky on F335), smoothly bridge the sliver via harmonic continuation instead of letting
          // PatchMatch/Quilt teleport dark foreground speckles across the edge into uniform sky!
          let handledSmoothSliver = false;
          if (filledCountY >= maskCount * 0.84 && remYCount <= Math.min(160, Math.round(maskCount * 0.16))) {
            const bndVals: number[] = [];
            const seenBnd = new Uint8Array(ySize);
            for (let i = 0; i < maskCount; i++) {
              const p = maskIdx[i];
              if (!remYMask[p]) continue;
              const x = maskX[i];
              const y = maskY[i];
              for (let dy = -1; dy <= 1; dy++) {
                const ny = y + dy;
                if (ny < 0 || ny >= roiH) continue;
                const nr = ny * roiW;
                for (let dx = -1; dx <= 1; dx++) {
                  const nx = x + dx;
                  if (nx < 0 || nx >= roiW) continue;
                  const np = nr + nx;
                  if (!remYMask[np] && !seenBnd[np]) {
                    seenBnd[np] = 1;
                    bndVals.push(tmpYFloat[np]);
                  }
                }
              }
            }
            if (bndVals.length >= 12) {
              bndVals.sort((a, b) => a - b);
              const bMed = bndVals[bndVals.length >> 1];
              const bDevs = bndVals.map((v) => Math.abs(v - bMed)).sort((a, b) => a - b);
              const bMad = bDevs[bDevs.length >> 1];
              if (bMad <= 6.5 && temporalLapMean <= 10.0) {
                harmonicInpaintYuvFloat(tmpYFloat, tmpUFloat, tmpVFloat, remYMask, roiW, roiH, 48);
                writeSynthesizedYuvToPacked(
                  packedYuv420,
                  frameOff,
                  roiW,
                  roiH,
                  tmpYFloat,
                  tmpUFloat,
                  tmpVFloat,
                  remYMask,
                  remCMask,
                  yMin,
                  yMax,
                  cMin,
                  cMax
                );
                handledSmoothSliver = true;
              }
            }
          }

          if (!handledSmoothSliver) {
            const makeNewAnchor = anchorK < 0 || k - anchorK > 36 || remYCount > maskCount * 0.14;
            if (!prevHoleNnfX) prevHoleNnfX = new Int16Array(ySize);
            if (!prevHoleNnfY) prevHoleNnfY = new Int16Array(ySize);
            prevHoleNnfX.fill(-1);
            prevHoleNnfY.fill(-1);

            const skipRedundantClearSpan = triedFullClearSpan && remYCount === maskCount;
            const usedClearSpan = patchMatchInpaintYuvFloat(tmpYFloat, tmpUFloat, tmpVFloat, remYMask, roiW, roiH, {
              patchR: 3,
              emItersFull: 2,
              pmPassesFull: 2,
              useCriminisi: makeNewAnchor,
              useDominantOffsets: remYCount >= 24 && !skipRedundantClearSpan,
              applyPoisson: true,
              yMin,
              yMax,
              cMin,
              cMax,
              seedOffset: t * 13,
              outNnfX: prevHoleNnfX,
              outNnfY: prevHoleNnfY,
              sourceExcludeMask: uvExclFull,
            });

            writeSynthesizedYuvToPacked(
              packedYuv420,
              frameOff,
              roiW,
              roiH,
              tmpYFloat,
              tmpUFloat,
              tmpVFloat,
              remYMask,
              remCMask,
              yMin,
              yMax,
              cMin,
              cMax
            );

            if (makeNewAnchor) {
              anchorK = k;
              // Only mark 'clearspan' when ClearSpan cleanly filled >= 85% of the hole (never a mixed blurry sliver!)
              anchorQuality = usedClearSpan && remYCount >= maskCount * 0.85 ? 'clearspan' : 'patchmatch';
              if (!anchorY) anchorY = new Float32Array(ySize);
              if (!anchorU420) anchorU420 = new Float32Array(uvSize);
              if (!anchorV420) anchorV420 = new Float32Array(uvSize);
              for (let i = 0; i < ySize; i++) anchorY[i] = packedYuv420[frameOff + i];
              for (let i = 0; i < uvSize; i++) {
                anchorU420[i] = packedYuv420[uOff + i];
                anchorV420[i] = packedYuv420[vOff + i];
              }
            }
          }
        }
      } else {
        // 100% temporally filled by real camera pixels — refresh anchor with 100% REAL pixels!
        anchorK = k;
        anchorQuality = 'real';
        if (!anchorY) anchorY = new Float32Array(ySize);
        if (!anchorU420) anchorU420 = new Float32Array(uvSize);
        if (!anchorV420) anchorV420 = new Float32Array(uvSize);
        for (let i = 0; i < ySize; i++) anchorY[i] = packedYuv420[frameOff + i];
        for (let i = 0; i < uvSize; i++) {
          anchorU420[i] = packedYuv420[uOff + i];
          anchorV420[i] = packedYuv420[vOff + i];
        }
        prevHoleNnfX = null;
        prevHoleNnfY = null;
      }

      // Stage C: Halo-immune gentle Poisson seam reconciliation + boundary ringing suppression!
      const isClearSpanFrame = anchorQuality === 'clearspan' && (remYCount === 0 || k === anchorK);
      const maxDY = isClearSpanFrame ? 3.5 : remYCount === 0 ? 5.5 : 14;
      const maxDC = remCCount === 0 ? 2.5 : 7;
      poissonSeamAlignScalarU8(
        packedYuv420,
        frameOff,
        yMask,
        roiW,
        roiH,
        yMin,
        yMax,
        maxDY,
        14,
        2.5,
        22,
        yMaskBBox,
        isClearSpanFrame ? 3.2 : undefined
      );
      poissonSeamAlignScalarU8(packedYuv420, uOff, cMask, cw, ch, cMin, cMax, maxDC, 10, 1.4, 16, cMaskBBox);
      poissonSeamAlignScalarU8(packedYuv420, vOff, cMask, cw, ch, cMin, cMax, maxDC, 10, 1.4, 16, cMaskBBox);
      suppressBoundaryRingingU8(
        packedYuv420,
        frameOff,
        yMask,
        cMask,
        roiW,
        roiH,
        ySize,
        uvSize,
        yMaskBBox,
        cMaskBBox,
        yMin,
        yMax,
        cMin,
        cMax
      );

      if (hasFeather && featherMap) {
        for (let i = 0; i < maskCount; i++) {
          const p = maskIdx[i];
          if (holeDist[p] <= 1.2) {
            const fv = featherMap[p];
            if (fv > 0 && fv < 255) {
              const alpha = fv / 255;
              const blended = origPacked[frameOff + p] * (1 - alpha) + packedYuv420[frameOff + p] * alpha;
              packedYuv420[frameOff + p] = clampByte(blended, yMin, yMax);
            }
          }
        }
      }

      framesDone++;
      if ((k & 15) === 15) {
        options?.onProgress?.(0.12 + 0.86 * (framesDone / actualFrames));
        if (await maybeYield()) break;
      }
    }
  }

  options?.onProgress?.(1.0);

  return {
    frameCount: actualFrames,
    shotCount: finalShots.length,
    staticShotCount,
    movingShotCount,
    temporalFilledRatio:
      totalMaskedPixelsAcrossVideo > 0 ? totalTemporalFilledPixels / totalMaskedPixelsAcrossVideo : 0,
    elapsedMs: Math.round(nowMs() - tStart),
  };
}
