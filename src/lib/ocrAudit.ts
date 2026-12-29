import type { OcrBoxLine, OcrCharDetail } from './ocr';

export type NumericFieldKind = 'amount' | 'id-card' | 'date' | 'code';
export type NumericRiskLevel = 'high' | 'medium' | 'low';

export interface SuspectCharHint {
  offset: number;
  char: string;
  confidence: number;
  altChar?: string;
  altConfidence?: number;
}

export interface NumericAuditItem {
  id: string;
  lineIndex: number;
  start: number;
  end: number;
  value: string;
  lineText: string;
  kind: NumericFieldKind;
  confidence: number; // 0..1 minimum char confidence inside token
  avgConfidence: number; // 0..1 average char confidence inside token
  risk: NumericRiskLevel;
  reasonsZh: string[];
  reasonsEn: string[];
  suspectChars: SuspectCharHint[];
  box: OcrBoxLine['box'];
  verified?: boolean;
}

const ID_WEIGHTS = [7, 9, 10, 5, 8, 4, 2, 1, 6, 3, 7, 9, 10, 5, 8, 4, 2];
const ID_CHECK_CHARS = '10X98765432';

/**
 * Validates an 18-digit Chinese Resident Identity Card number using GB 11643-1999 mod-11 checksum.
 */
export function verifyChineseIdCard(raw: string): { valid: boolean; expectedCheck?: string } {
  const cleaned = raw.trim().toUpperCase();
  if (!/^[1-9]\d{16}[\dX]$/.test(cleaned)) {
    return { valid: false };
  }
  const year = Number(cleaned.slice(6, 10));
  const month = Number(cleaned.slice(10, 12));
  const day = Number(cleaned.slice(12, 14));
  if (year < 1900 || year > 2099 || month < 1 || month > 12 || day < 1 || day > 31) {
    return { valid: false };
  }
  const dt = new Date(year, month - 1, day);
  if (dt.getFullYear() !== year || dt.getMonth() !== month - 1 || dt.getDate() !== day) {
    return { valid: false };
  }
  let sum = 0;
  for (let i = 0; i < 17; i++) {
    sum += Number(cleaned[i]) * ID_WEIGHTS[i];
  }
  const expectedCheck = ID_CHECK_CHARS[sum % 11];
  return { valid: cleaned[17] === expectedCheck, expectedCheck };
}

const CONFUSABLE_PAIRS: Record<string, string> = {
  '0': 'OODQ869',
  '1': 'Il|7!iL',
  '2': 'Zz7',
  '3': '8B5',
  '4': 'A91',
  '5': 'Ss683',
  '6': '8bG50',
  '7': '12T/',
  '8': '036B9',
  '9': '048qg',
  '.': ',·:',
  ',': '.',
  O: '0D',
  o: '0',
  I: '1l',
  l: '1I',
  S: '5',
  B: '8',
  Z: '2',
};

function isConfusablePair(a: string, b: string): boolean {
  if (!a || !b || a === b) return false;
  return Boolean(CONFUSABLE_PAIRS[a]?.includes(b) || CONFUSABLE_PAIRS[b]?.includes(a));
}

interface RawMatch {
  start: number;
  end: number;
  value: string;
  kind: NumericFieldKind;
  priority: number;
}

const MATCH_PATTERNS: Array<{ kind: NumericFieldKind; priority: number; regex: RegExp }> = [
  // 18-digit Chinese ID card (highest priority so it isn't split into code/date)
  {
    kind: 'id-card',
    priority: 4,
    regex: /(?<![0-9A-Za-z])[1-9]\d{5}(?:19|20)\d{2}(?:0[1-9]|1[0-2])(?:0[1-9]|[12]\d|3[01])\d{3}[\dXx](?![0-9A-Za-z])/g,
  },
  // Currency amounts (¥/￥/$/€/£/RMB/CNY prefixed, or Yuan/USD suffixed, or formatted decimals)
  {
    kind: 'amount',
    priority: 3,
    regex:
      /(?:[¥￥$€£]|RMB|CNY|USD|HKD)\s*-?\d{1,3}(?:,\d{3})*(?:\.\d{1,4})?|(?:[¥￥$€£]|RMB|CNY|USD|HKD)\s*-?\d+(?:\.\d{1,4})?|-?\d{1,3}(?:,\d{3})+(?:\.\d{1,4})?|-?\d+\.\d{1,4}(?:\s*(?:元|万元|块|角|分|%|％))?|-?\d+(?:\s*(?:元|万元|块))/g,
  },
  // Dates (2-digit day/month branches MUST precede single-digit 0?[1-9] so "15" isn't truncated to "1"!)
  {
    kind: 'date',
    priority: 2,
    regex:
      /(?:19|20)\d{2}[-/.年](?:1[0-2]|0?[1-9])[-/.月](?:3[01]|[12]\d|0?[1-9])日?(?!\d)/g,
  },
  // Long numeric codes (invoice/order/bank/phone/serial numbers >= 6 digits)
  {
    kind: 'code',
    priority: 1,
    regex: /(?<![0-9.-])\d{6,}(?![0-9.])/g,
  },
];

function findMatchesInLine(text: string): RawMatch[] {
  const candidates: RawMatch[] = [];
  for (const pat of MATCH_PATTERNS) {
    pat.regex.lastIndex = 0;
    let m: RegExpExecArray | null;
    while ((m = pat.regex.exec(text)) !== null) {
      const value = m[0].trim();
      if (!value) continue;
      const leadTrim = m[0].indexOf(value);
      const start = m.index + Math.max(0, leadTrim);
      const end = start + value.length;
      candidates.push({
        start,
        end,
        value,
        kind: pat.kind,
        priority: pat.priority,
      });
    }
  }

  // Sort by priority desc, then length desc, then start asc; keep non-overlapping matches
  candidates.sort(
    (a, b) => b.priority - a.priority || (b.end - b.start) - (a.end - a.start) || a.start - b.start
  );

  const selected: RawMatch[] = [];
  for (const c of candidates) {
    const overlaps = selected.some((s) => !(c.end <= s.start || c.start >= s.end));
    if (!overlaps) selected.push(c);
  }
  selected.sort((a, b) => a.start - b.start);
  return selected;
}

function sliceCharsForSpan(
  line: OcrBoxLine,
  start: number,
  end: number
): OcrCharDetail[] {
  if (!line.chars || line.chars.length === 0) return [];
  if (line.chars.length === line.text.length) {
    return line.chars.slice(start, end);
  }
  // Approximate alignment fallback if post-processing slightly shifted length
  const ratio = line.chars.length / Math.max(1, line.text.length);
  const s = Math.max(0, Math.min(line.chars.length, Math.floor(start * ratio)));
  const e = Math.max(s, Math.min(line.chars.length, Math.ceil(end * ratio)));
  return line.chars.slice(s, e);
}

/**
 * Extracts all numeric/amount/date/ID fields from OCR lines and ranks them by proofreading risk.
 */
export function extractNumericAuditItems(lines: OcrBoxLine[]): NumericAuditItem[] {
  const items: NumericAuditItem[] = [];

  lines.forEach((line, lineIndex) => {
    const matches = findMatchesInLine(line.text);
    for (const m of matches) {
      const spanChars = sliceCharsForSpan(line, m.start, m.end);
      let minConf = line.confidence;
      let avgConf = line.confidence;
      const suspectChars: SuspectCharHint[] = [];

      if (spanChars.length > 0) {
        let sum = 0;
        let minC = 1;
        spanChars.forEach((c, idx) => {
          // Full-width ￥ and half-width ¥ are identical RMB currency symbols — combine their probs instead of false-alarming!
          const isYenPair =
            (c.char === '￥' && c.altChar === '¥') || (c.char === '¥' && c.altChar === '￥');
          const effConf = isYenPair
            ? Math.min(1, c.confidence + (c.altConfidence ?? 0))
            : c.confidence;
          sum += effConf;
          if (effConf < minC) minC = effConf;
          const isLow = effConf < 0.86;
          const closeAlt =
            !isYenPair &&
            Boolean(c.altChar) &&
            typeof c.altConfidence === 'number' &&
            c.altConfidence >= 0.08 &&
            (effConf - c.altConfidence < 0.35 || isConfusablePair(c.char, c.altChar!));
          if (isLow || closeAlt) {
            suspectChars.push({
              offset: idx,
              char: c.char,
              confidence: effConf,
              altChar: isYenPair ? undefined : c.altChar,
              altConfidence: isYenPair ? undefined : c.altConfidence,
            });
          }
        });
        minConf = minC;
        avgConf = sum / spanChars.length;
      }

      const reasonsZh: string[] = [];
      const reasonsEn: string[] = [];
      let risk: NumericRiskLevel = 'low';

      if (m.kind === 'id-card') {
        const check = verifyChineseIdCard(m.value);
        if (!check.valid) {
          risk = 'high';
          reasonsZh.push(
            check.expectedCheck
              ? `身份证校验位不符（理论末位 ${check.expectedCheck}）`
              : '身份证号码格式或日期校验未通过'
          );
          reasonsEn.push(
            check.expectedCheck
              ? `ID checksum mismatch (expected ${check.expectedCheck})`
              : 'ID card format/date check failed'
          );
        }
      }

      // Flag suspicious letter-inside-number patterns (e.g. O/I/l/S mixed into digits)
      if ((m.kind === 'amount' || m.kind === 'code') && /[OolIS]/.test(m.value)) {
        if (risk !== 'high') risk = 'medium';
        reasonsZh.push('包含易混字母（如 O/I/l）');
        reasonsEn.push('Contains look-alike letter (O/I/l)');
      }

      if (minConf < 0.72) {
        risk = 'high';
        reasonsZh.push(`个别数字置信度偏低（最低 ${Math.round(minConf * 100)}%）`);
        reasonsEn.push(`Low digit confidence (min ${Math.round(minConf * 100)}%)`);
      } else if (minConf < 0.88 || suspectChars.length > 0) {
        if (risk === 'low') risk = 'medium';
        const topSuspect = suspectChars[0];
        if (topSuspect?.altChar) {
          reasonsZh.push(
            `「${topSuspect.char}」与「${topSuspect.altChar}」接近，建议核对`
          );
          reasonsEn.push(
            `"${topSuspect.char}" close to "${topSuspect.altChar}" — verify`
          );
        } else {
          reasonsZh.push(`建议复核（最低置信度 ${Math.round(minConf * 100)}%）`);
          reasonsEn.push(`Review suggested (min ${Math.round(minConf * 100)}%)`);
        }
      }

      items.push({
        id: `num-${lineIndex}-${m.start}-${m.end}`,
        lineIndex,
        start: m.start,
        end: m.end,
        value: m.value,
        lineText: line.text,
        kind: m.kind,
        confidence: minConf,
        avgConfidence: avgConf,
        risk,
        reasonsZh,
        reasonsEn,
        suspectChars,
        box: line.box,
      });
    }
  });

  // Sort high risk -> medium risk -> low risk, preserving reading order within same risk
  const riskOrder: Record<NumericRiskLevel, number> = { high: 0, medium: 1, low: 2 };
  items.sort((a, b) => riskOrder[a.risk] - riskOrder[b.risk] || a.lineIndex - b.lineIndex || a.start - b.start);
  return items;
}

/**
 * Renders a crisp zoomed crop of an OCR bounding box from the source canvas so users can
 * visually inspect raw receipt/invoice pixels next to editable numeric fields.
 */
export function renderBoxZoomDataUrl(
  sourceCanvas: HTMLCanvasElement | null,
  box: OcrBoxLine['box'],
  maxDisplayWidth = 360
): string | null {
  if (!sourceCanvas || sourceCanvas.width === 0 || sourceCanvas.height === 0) return null;
  const xs = box.map((p) => p[0]);
  const ys = box.map((p) => p[1]);
  const minX = Math.min(...xs);
  const maxX = Math.max(...xs);
  const minY = Math.min(...ys);
  const maxY = Math.max(...ys);
  const bw = Math.max(4, maxX - minX);
  const bh = Math.max(4, maxY - minY);

  const padX = Math.max(8, Math.round(bh * 0.45));
  const padY = Math.max(6, Math.round(bh * 0.35));
  const sx = Math.max(0, Math.floor(minX - padX));
  const sy = Math.max(0, Math.floor(minY - padY));
  const sw = Math.min(sourceCanvas.width - sx, Math.ceil(bw + padX * 2));
  const sh = Math.min(sourceCanvas.height - sy, Math.ceil(bh + padY * 2));
  if (sw < 2 || sh < 2) return null;

  const zoom = Math.min(2.6, Math.max(1.2, maxDisplayWidth / sw));
  const outW = Math.max(24, Math.min(maxDisplayWidth, Math.round(sw * zoom)));
  const outH = Math.max(20, Math.min(120, Math.round(sh * (outW / sw))));

  const crop = document.createElement('canvas');
  crop.width = outW;
  crop.height = outH;
  try {
    const ctx = crop.getContext('2d');
    if (!ctx) return null;
    ctx.fillStyle = '#FFFFFF';
    ctx.fillRect(0, 0, outW, outH);
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(sourceCanvas, sx, sy, sw, sh, 0, 0, outW, outH);
    return crop.toDataURL('image/png');
  } finally {
    crop.width = 0;
    crop.height = 0;
  }
}

/**
 * Checks whether a spreadsheet cell text looks numeric/currency/date/ID and returns its audit risk.
 */
export function auditSpreadsheetCell(
  text: string,
  confidence: number | undefined
): { isNumeric: boolean; risk: NumericRiskLevel | null; hintZh?: string; hintEn?: string } {
  const trimmed = text.trim();
  if (!trimmed) return { isNumeric: false, risk: null };
  const isNumeric =
    /^[¥￥$€£]?\s*-?\d[\d,.]*\s*(?:%|％|元|万元)?$/.test(trimmed) ||
    /^\d{6,}$/.test(trimmed) ||
    /^[1-9]\d{16}[\dXx]$/.test(trimmed);
  if (!isNumeric) {
    if (typeof confidence === 'number' && confidence < 0.72) {
      return {
        isNumeric: false,
        risk: 'medium',
        hintZh: `识别置信度较低 (${Math.round(confidence * 100)}%)`,
        hintEn: `Low OCR confidence (${Math.round(confidence * 100)}%)`,
      };
    }
    return { isNumeric: false, risk: null };
  }

  if (/^[1-9]\d{16}[\dXx]$/.test(trimmed)) {
    const check = verifyChineseIdCard(trimmed);
    if (!check.valid) {
      return {
        isNumeric: true,
        risk: 'high',
        hintZh: check.expectedCheck
          ? `身份证校验位不符（应为 ${check.expectedCheck}）`
          : '身份证校验未通过',
        hintEn: check.expectedCheck
          ? `ID checksum mismatch (expected ${check.expectedCheck})`
          : 'Invalid ID checksum',
      };
    }
  }

  if (typeof confidence === 'number') {
    if (confidence < 0.75) {
      return {
        isNumeric: true,
        risk: 'high',
        hintZh: `数值置信度偏低 (${Math.round(confidence * 100)}%)，建议核对原图`,
        hintEn: `Low numeric confidence (${Math.round(confidence * 100)}%) — verify`,
      };
    }
    if (confidence < 0.88) {
      return {
        isNumeric: true,
        risk: 'medium',
        hintZh: `数值建议复核 (${Math.round(confidence * 100)}%)`,
        hintEn: `Numeric review suggested (${Math.round(confidence * 100)}%)`,
      };
    }
  }
  return { isNumeric: true, risk: null };
}
