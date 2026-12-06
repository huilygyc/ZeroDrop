import JSZip from 'jszip';
import type { OcrBoxLine } from './ocr';

export interface TableGridLines {
  horizontal: number[];
  vertical: number[];
}

export interface TableReconstructionResult {
  rows: string[][];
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

/**
 * Pure-TypeScript visual ruling-line detector for table screenshots, scans, and PDFs.
 * Detects both dark borders on light backgrounds and light borders on dark UIs, while
 * ignoring thick solid header fills via edge/thin-line continuity checks.
 */
export function detectTableGridLines(sourceCanvas: HTMLCanvasElement): TableGridLines {
  const srcW = sourceCanvas.width;
  const srcH = sourceCanvas.height;
  if (srcW < 40 || srcH < 40) return { horizontal: [], vertical: [] };

  const maxWorkSide = 1000;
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

    // Grayscale luminance array
    const gray = new Uint8Array(w * h);
    for (let i = 0, p = 0; i < gray.length; i++, p += 4) {
      gray[i] = (data[p] * 77 + data[p + 1] * 150 + data[p + 2] * 29) >> 8;
    }

    const minHRun = Math.max(48, Math.round(w * 0.34));
    const minVRun = Math.max(40, Math.round(h * 0.28));
    const edgeThresh = 16;

    // 1. Horizontal lines: scan rows for long contiguous vertical-edge runs (catches thin borders + zebra/header boundaries)
    const rawH: number[] = [];
    for (let y = 2; y < h - 2; y++) {
      let run = 0;
      let bestRun = 0;
      let gap = 0;
      const rowOff = y * w;
      const upOff = (y - 2) * w;
      const dnOff = (y + 2) * w;

      for (let x = 2; x < w - 2; x++) {
        const g = gray[rowOff + x];
        const dUp = Math.abs(g - gray[upOff + x]);
        const dDn = Math.abs(g - gray[dnOff + x]);
        if (dUp >= edgeThresh || dDn >= edgeThresh) {
          run++;
          gap = 0;
          if (run > bestRun) bestRun = run;
        } else {
          gap++;
          if (gap > 2) {
            run = 0;
          }
        }
      }
      if (bestRun >= minHRun) {
        rawH.push(y / scale);
      }
    }

    // 2. Vertical lines: scan columns for long contiguous horizontal-edge runs
    const rawV: number[] = [];
    for (let x = 2; x < w - 2; x++) {
      let run = 0;
      let bestRun = 0;
      let gap = 0;

      for (let y = 2; y < h - 2; y++) {
        const off = y * w + x;
        const g = gray[off];
        const dL = Math.abs(g - gray[off - 2]);
        const dR = Math.abs(g - gray[off + 2]);
        if (dL >= edgeThresh || dR >= edgeThresh) {
          run++;
          gap = 0;
          if (run > bestRun) bestRun = run;
        } else {
          gap++;
          if (gap > 2) {
            run = 0;
          }
        }
      }
      if (bestRun >= minVRun) {
        rawV.push(x / scale);
      }
    }

    const clusterTol = Math.max(5, Math.round(6 / scale));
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
      if (!isNewSubLine && CJK_RE.test(prevChar) && CJK_RE.test(nextChar)) {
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
 * `colGapSensitivity` (0.4 .. 2.0, default 1.0) tunes borderless column splitting instantaneously
 * without re-running OCR.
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
        confidence: l.confidence,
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

  const medH = Math.max(12, median(boxes.map((b) => b.h)));
  const minX = Math.min(...boxes.map((b) => b.x0));
  const maxX = Math.max(...boxes.map((b) => b.x1));
  const minY = Math.min(...boxes.map((b) => b.y0));
  const maxY = Math.max(...boxes.map((b) => b.y1));

  // Filter visual grid lines to strictly INTERIOR dividers that do not slice through text box centers
  const cleanInteriorV: number[] = [];
  if (useDetectedBorders && gridLines?.vertical.length) {
    for (const vx of gridLines.vertical) {
      if (vx <= minX + 4 || vx >= maxX - 4) continue;
      let crossed = 0;
      for (const b of boxes) {
        const margin = Math.min(4, b.w * 0.15);
        if (vx > b.x0 + margin && vx < b.x1 - margin) {
          crossed++;
        }
      }
      if (crossed <= Math.max(1, Math.floor(boxes.length * 0.1))) {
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
        const margin = Math.min(3, b.h * 0.2);
        if (hy > b.y0 + margin && hy < b.y1 - margin) {
          crossed++;
        }
      }
      if (crossed <= Math.max(1, Math.floor(boxes.length * 0.1))) {
        cleanInteriorH.push(hy);
      }
    }
  }

  // ── Step 1: Row Clustering ─────────────────────────────────────────────
  // First cluster boxes naturally by Y overlap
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
          Math.abs(b.cy - g.cy) <= Math.max(8, medH * 0.52);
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
    // Partition by horizontal ruling lines; if a band has multiple clearly distinct vertical rows
    // (common in 3-line academic tables where only header & bottom lines exist!), sub-cluster inside the band!
    const bands = new Map<number, NormBox[]>();
    for (const b of sortedByY) {
      const idx = assignIndexFromDividers(b.cy, cleanInteriorH);
      const arr = bands.get(idx);
      if (arr) arr.push(b);
      else bands.set(idx, [b]);
    }

    rowGroups = [];
    const bandKeys = [...bands.keys()].sort((a, b) => a - b);
    for (const key of bandKeys) {
      const bandBoxes = bands.get(key)!;
      const subGroups = clusterByY(bandBoxes);
      // If we have true dense horizontal borders (grid table), keep multiline cell wraps together
      // ONLY when vertical gap between sub-lines is tight (< 0.45 * medH); otherwise treat as separate rows
      if (cleanInteriorH.length >= 2 && subGroups.length > 1) {
        const avgBandSpan =
          cleanInteriorH.length >= 2
            ? (cleanInteriorH[cleanInteriorH.length - 1] - cleanInteriorH[0]) /
              (cleanInteriorH.length - 1)
            : imgH;
        const bandHeight =
          Math.max(...bandBoxes.map((b) => b.y1)) - Math.min(...bandBoxes.map((b) => b.y0));
        if (bandHeight <= Math.max(medH * 2.8, avgBandSpan * 1.15)) {
          rowGroups.push({
            boxes: bandBoxes,
            y0: Math.min(...bandBoxes.map((b) => b.y0)),
            y1: Math.max(...bandBoxes.map((b) => b.y1)),
            cy: bandBoxes.reduce((s, b) => s + b.cy, 0) / bandBoxes.length,
          });
          continue;
        }
      }
      rowGroups.push(...subGroups);
    }

    rowDividers = [];
    for (let i = 0; i < rowGroups.length - 1; i++) {
      rowDividers.push((rowGroups[i].y1 + rowGroups[i + 1].y0) / 2);
    }
  } else {
    rowGroups = clusterByY(sortedByY);
    for (let i = 0; i < rowGroups.length - 1; i++) {
      rowDividers.push((rowGroups[i].y1 + rowGroups[i + 1].y0) / 2);
    }
  }

  // ── Step 2: Column Boundary Detection (Hybrid Borders + X-Occupancy Valleys) ──
  const sens = Math.max(0.35, Math.min(2.2, colGapSensitivity));
  const minGutterPx = Math.max(3, Math.round((medH * 0.65) / sens));

  // Build 1D horizontal occupancy histogram across [0..imgW]
  const histW = Math.max(1, Math.ceil(imgW) + 1);
  const occupancy = new Uint16Array(histW);
  for (const b of boxes) {
    // Slightly inset each box horizontally so tightly spaced columns still produce a crisp valley
    const inset = Math.min(3, b.w * 0.08);
    const sx = Math.max(0, Math.floor(b.x0 + inset));
    const ex = Math.min(histW - 1, Math.ceil(b.x1 - inset));
    for (let x = sx; x <= ex; x++) {
      occupancy[x]++;
    }
  }

  // Allow up to ~12% spanning title/footer rows not to block true column gutters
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

  // Merge visual vertical borders with valley dividers (keep visual borders authoritative, add
  // valley dividers only when they are well away from an existing visual vertical border)
  const mergedCols: number[] = [...cleanInteriorV];
  const minColSpacing = Math.max(10, medH * 0.65);

  for (const vx of valleyDividers) {
    const nearExisting = mergedCols.some((existing) => Math.abs(existing - vx) < minColSpacing);
    if (!nearExisting) {
      mergedCols.push(vx);
    }
  }
  mergedCols.sort((a, b) => a - b);

  // Fallback: if no global vertical divider was found (e.g. staggered or wide-title table),
  // check pairwise intra-row horizontal gaps to detect obvious 2+ column splits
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
      // If a box spans across multiple columns (like a merged title), place it at its left-anchor column
      // Otherwise use its horizontal center for best precision
      const leftCol = assignIndexFromDividers(b.x0 + Math.min(8, b.w * 0.2), mergedCols);
      const rightCol = assignIndexFromDividers(b.x1 - Math.min(8, b.w * 0.2), mergedCols);
      const colIdx =
        rightCol - leftCol >= 2
          ? leftCol
          : assignIndexFromDividers(b.cx, mergedCols);
      grid[r][Math.max(0, Math.min(rawColCount - 1, colIdx))].push(b);
    }
  }

  // Convert cell box arrays to joined strings & clean full-width numbers
  let rows: string[][] = grid.map((rowCells) =>
    rowCells.map((cellBoxes) => normalizeTableCellText(joinCellTokens(cellBoxes)))
  );

  // Remove completely empty columns (keep divider mapping consistent)
  const nonEmptyColIndices: number[] = [];
  for (let c = 0; c < rawColCount; c++) {
    if (rows.some((r) => r[c] && r[c].trim().length > 0)) {
      nonEmptyColIndices.push(c);
    }
  }

  if (nonEmptyColIndices.length > 0 && nonEmptyColIndices.length < rawColCount) {
    rows = rows.map((r) => nonEmptyColIndices.map((c) => r[c]));
  }

  // Remove completely empty rows
  rows = rows.filter((r) => r.some((cell) => cell.trim().length > 0));

  return {
    rows,
    colDividers: mergedCols,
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

  // Erase horizontal ruling lines using pixels directly above/below
  for (const rawY of gridLines.horizontal) {
    const cy = Math.round(rawY);
    const yUp = Math.max(0, cy - sampleOff);
    const yDn = Math.min(h - 1, cy + sampleOff);
    const y0 = Math.max(0, cy - halfBand);
    const y1 = Math.min(h - 1, cy + halfBand);

    for (let x = 0; x < w; x++) {
      const pUp = (yUp * w + x) * 4;
      const pDn = (yDn * w + x) * 4;
      // Pick the lighter (background-like) sample between above and below so text isn't smeared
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

  // Erase vertical ruling lines using pixels directly left/right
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
  // Strip accidental single-pipe border artifacts on edges
  s = s.replace(/^[|｜]+|[|｜]+$/g, '').trim();
  // Normalize pure full-width numbers (e.g. "５" -> "5", "１,２５０．５" -> "1,250.5")
  const fw = normalizeFullWidthDigits(s);
  if (/^-?[\d,]+(\.\d+)?%?$/.test(fw)) {
    return fw;
  }
  return s;
}

// ── Export Helpers: .XLSX (OOXML), .CSV (UTF-8 BOM), TSV (Clipboard) ──────

function escapeXml(str: string): string {
  // Strip illegal XML 1.0 control characters so Excel / WPS / openpyxl never report corruption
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

/**
 * Parses clean numeric cell text into a real IEEE number while protecting leading-zero codes
 * (e.g. "00123") and long IDs/phone numbers (12+ digits) from scientific-notation corruption.
 */
function tryParseExcelNumber(raw: string): number | null {
  const trimmed = normalizeFullWidthDigits(raw.trim());
  if (!trimmed) return null;

  // Allow plain number or comma-grouped thousands (e.g. "1,234.56", "-89.5")
  const isCommaNum = /^-?\d{1,3}(,\d{3})+(\.\d+)?$/.test(trimmed);
  const isPlainNum = /^-?\d+(\.\d+)?$/.test(trimmed);
  if (!isCommaNum && !isPlainNum) return null;

  const normalized = trimmed.replace(/,/g, '');
  const unsigned = normalized.startsWith('-') ? normalized.slice(1) : normalized;
  const intPart = unsigned.split('.')[0];

  // Protect leading-zero codes ("0012", "0755") and 12+ digit order/phone/ID numbers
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

/**
 * Generates a 100% spec-compliant Office Open XML (.xlsx) workbook using JSZip.
 * Features header highlight styling, crisp thin cell borders, frozen top row, CJK-aware
 * auto-fitted column widths, optional alternating row tinting, and true numeric cell values.
 */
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

  // Deduplicated shared strings table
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

  // Compute CJK-aware column widths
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

  // Build <sheetData>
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

  // OpenXML styles.xml (strict element ordering: fonts -> fills -> borders -> cellStyleXfs -> cellXfs -> cellStyles)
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

/**
 * Generates an RFC-4180 CSV Blob with UTF-8 BOM so Microsoft Excel & WPS open Chinese cleanly.
 */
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

/**
 * Generates clean tab-separated text (TSV) that pastes directly into Excel, WPS, Feishu, and Google Sheets.
 */
export function buildTsvText(rows: string[][]): string {
  return rows
    .map((row) =>
      row
        .map((cell) => (cell ?? '').replace(/\t/g, ' ').replace(/\r?\n/g, ' ').trim())
        .join('\t')
    )
    .join('\n');
}
