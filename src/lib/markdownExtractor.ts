import JSZip from 'jszip';
import { getBaseName, getFileExtension } from './format';
import { decodeTextSmart, parseEbookFile } from './ebookConverter';
import { openPdfForRender, renderPdfPageToCanvas } from './pdf';
import { runPaddleOcrOnCanvas } from './ocr';

export interface MarkdownExtractOptions {
  includeFrontmatter?: boolean;
  includePageBreaks?: boolean;
  enableOcr?: boolean;
  locale?: 'zh' | 'en';
  /** Optional 1-based inclusive PDF page range (defaults to all pages, no 15-page cap) */
  pdfPageRange?: { start: number; end: number };
  /** Optional AbortSignal forwarded to mid-page OCR and checked between PDF pages/steps */
  signal?: AbortSignal;
  onProgress?: (percent: number, label: string) => void;
  /** Called immediately after each PDF page completes for real-time page-by-page streaming */
  onPartialMarkdown?: (partialMarkdown: string, completedPages: number, totalPages: number) => void;
}

export interface MarkdownExtractResult {
  markdown: string;
  title: string;
  sourceFormat: string;
  charCount: number;
  wordCount: number;
  usedOcr: boolean;
  warnings: string[];
}

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'bmp', 'avif', 'gif']);
const CODE_LANG_BY_EXT: Record<string, string> = {
  js: 'javascript',
  mjs: 'javascript',
  cjs: 'javascript',
  ts: 'typescript',
  tsx: 'tsx',
  jsx: 'jsx',
  py: 'python',
  java: 'java',
  kt: 'kotlin',
  go: 'go',
  rs: 'rust',
  c: 'c',
  h: 'c',
  cpp: 'cpp',
  cc: 'cpp',
  cs: 'csharp',
  php: 'php',
  rb: 'ruby',
  swift: 'swift',
  sql: 'sql',
  sh: 'bash',
  ps1: 'powershell',
  bat: 'bat',
  css: 'css',
  scss: 'scss',
  xml: 'xml',
  svg: 'xml',
  yaml: 'yaml',
  yml: 'yaml',
  toml: 'toml',
  ini: 'ini',
  env: 'bash',
  conf: 'ini',
  log: 'text',
};

function escapeMdCell(cell: string): string {
  return cell
    .replace(/\r?\n/g, ' ')
    .replace(/\|/g, '\\|')
    .replace(/\s+/g, ' ')
    .trim();
}

function buildMarkdownTable(rows: string[][]): string {
  const nonEmpty = rows.filter((r) => r.some((c) => c.trim().length > 0));
  if (nonEmpty.length === 0) return '';
  const colCount = Math.max(...nonEmpty.map((r) => r.length));
  if (colCount === 0) return '';

  const padRow = (r: string[]) => {
    const cells: string[] = [];
    for (let c = 0; c < colCount; c++) {
      cells.push(escapeMdCell(r[c] ?? ''));
    }
    return `| ${cells.join(' | ')} |`;
  };

  const header = padRow(nonEmpty[0]);
  const sep = `| ${Array(colCount).fill('---').join(' | ')} |`;
  const body = nonEmpty.slice(1).map(padRow);
  return [header, sep, ...body].join('\n');
}

function countWords(text: string): number {
  const cjk = (text.match(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g) || []).length;
  const latin = (text.replace(/[\u4e00-\u9fff\u3040-\u30ff\uac00-\ud7af]/g, ' ').match(/[A-Za-z0-9_]+/g) || []).length;
  return cjk + latin;
}

function buildFrontmatter(title: string, filename: string, format: string, charCount: number): string {
  const safeTitle = title.replace(/"/g, '\\"');
  const safeFile = filename.replace(/"/g, '\\"');
  return [
    '---',
    `title: "${safeTitle}"`,
    `source_file: "${safeFile}"`,
    `format: "${format}"`,
    `chars: ${charCount}`,
    `extracted_at: "${new Date().toISOString()}"`,
    '---',
    '',
  ].join('\n');
}

// ── 1. PDF → Markdown (Text Layer + Optional Scanned Page OCR) ───────

async function extractPdfToMarkdown(
  file: File,
  options: MarkdownExtractOptions
): Promise<{ body: string; usedOcr: boolean; warnings: string[] }> {
  const isEn = options.locale === 'en';
  const stoppedMsg = (done: number, total: number) =>
    isEn
      ? `Extraction stopped manually — kept ${done}/${total} completed page(s).`
      : `已手动停止提取，保留已完成的前 ${done}/${total} 页。`;

  const bytes = new Uint8Array(await file.arrayBuffer());
  const doc = await openPdfForRender(bytes);
  const warnings: string[] = [];
  let usedOcr = false;

  try {
    const totalPages = doc.numPages;
    const startPage = options.pdfPageRange
      ? Math.max(1, Math.min(totalPages, options.pdfPageRange.start))
      : 1;
    const endPage = options.pdfPageRange
      ? Math.max(startPage, Math.min(totalPages, options.pdfPageRange.end))
      : totalPages;
    const targetCount = endPage - startPage + 1;
    const pageMarkdowns: string[] = [];
    const sep = options.includePageBreaks ? '\n\n---\n\n' : '\n\n';
    let completedCount = 0;

    for (let idx = 0; idx < targetCount; idx++) {
      if (options.signal?.aborted) {
        warnings.push(stoppedMsg(completedCount, targetCount));
        break;
      }
      const p = startPage + idx;
      options.onProgress?.(
        Math.round((idx / Math.max(1, targetCount)) * 92),
        `PDF ${p}/${endPage}`
      );
      const page = await doc.getPage(p);
      let pageText = '';

      try {
        // Use visual viewport (scale 1) so rotated PDFs (/Rotate 90/180/270) sort top-to-bottom & left-to-right!
        const viewport = page.getViewport({ scale: 1 });
        const textContent = await page.getTextContent();
        type LineItem = { x: number; y: number; h: number; w: number; str: string };
        const items: LineItem[] = [];

        for (const raw of textContent.items) {
          if (!('str' in raw)) continue;
          const str = raw.str;
          if (!str) continue;
          const tr = raw.transform || [12, 0, 0, 12, 0, 0];
          const h = Math.max(6, Math.hypot(tr[2], tr[3]) || Math.abs(tr[0]) || 12);
          const [vx, vy] = viewport.convertToViewportPoint(tr[4], tr[5]);
          items.push({
            x: vx,
            y: vy,
            h,
            w: raw.width || str.length * h * 0.5,
            str,
          });
        }

        if (items.length > 0) {
          // Compute median font size for heading detection
          const heights = items.map((i) => i.h).sort((a, b) => a - b);
          const medianH = heights[Math.floor(heights.length / 2)] || 12;

          // Viewport coordinates are top-down: sort ascending by Y (strictly transitive!), then left-to-right X
          items.sort((a, b) => a.y - b.y || a.x - b.x);

          const lines: Array<{ y: number; h: number; items: LineItem[] }> = [];
          for (const it of items) {
            const last = lines[lines.length - 1];
            if (last && Math.abs(last.y - it.y) <= Math.min(last.h, it.h) * 0.6) {
              last.items.push(it);
              last.h = Math.max(last.h, it.h);
            } else {
              lines.push({ y: it.y, h: it.h, items: [it] });
            }
          }

          const mdLines: string[] = [];
          let prevY: number | null = null;

          for (const line of lines) {
            line.items.sort((a, b) => a.x - b.x);
            let joined = '';
            let prevEnd = -Infinity;
            for (const it of line.items) {
              if (joined && it.x - prevEnd > Math.max(2, it.h * 0.25)) {
                joined += ' ';
              }
              joined += it.str;
              prevEnd = it.x + it.w;
            }
            const clean = joined.replace(/[ \t]+/g, ' ').trim();
            if (!clean) continue;

            if (prevY !== null && line.y - prevY > line.h * 1.65 && mdLines.length > 0) {
              mdLines.push('');
            }
            if (line.h >= medianH * 1.45 && clean.length <= 80 && !/[。，；.,;]$/.test(clean)) {
              mdLines.push(`## ${clean}`);
              mdLines.push('');
            } else if (line.h >= medianH * 1.22 && clean.length <= 70 && !/[。，；.,;]$/.test(clean)) {
              mdLines.push(`### ${clean}`);
              mdLines.push('');
            } else {
              mdLines.push(clean);
            }
            prevY = line.y;
          }

          pageText = mdLines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
        }
      } finally {
        page.cleanup();
      }

      // If page appears to be a scanned image and OCR fallback is enabled (no 15-page cap!)
      let abortedDuringOcr = false;
      if (pageText.replace(/\s+/g, '').length < 12 && options.enableOcr) {
        if (options.signal?.aborted) {
          warnings.push(stoppedMsg(completedCount, targetCount));
          break;
        }
        usedOcr = true;
        const { canvas } = await renderPdfPageToCanvas(doc, p, 1.8, 1800);
        try {
          if (options.signal?.aborted) {
            abortedDuringOcr = true;
          } else {
            const res = await runPaddleOcrOnCanvas(
              canvas,
              0.45,
              (pct) => {
                if (options.signal?.aborted) return;
                const overall = Math.round(((idx + pct / 100) / Math.max(1, targetCount)) * 96);
                options.onProgress?.(overall, `OCR ${p}/${endPage}`);
              },
              { preprocessMode: 'auto', signal: options.signal }
            );
            if (res.text.trim()) {
              pageText = res.text.trim();
            }
          }
        } catch (err) {
          if (err instanceof DOMException && err.name === 'AbortError') {
            abortedDuringOcr = true;
          } else {
            throw err;
          }
        } finally {
          canvas.width = 0;
          canvas.height = 0;
        }
      }

      if (abortedDuringOcr) {
        warnings.push(stoppedMsg(completedCount, targetCount));
        break;
      }

      if (pageText) {
        if (options.includePageBreaks && totalPages > 1) {
          pageMarkdowns.push(`<!-- Page ${p} -->\n\n${pageText}`);
        } else {
          pageMarkdowns.push(pageText);
        }
      }

      completedCount = idx + 1;
      if (options.onPartialMarkdown && pageMarkdowns.length > 0) {
        const baseTitle = getBaseName(file.name) || 'Untitled';
        const bodySoFar = pageMarkdowns.join(sep).trim();
        const partialMd = /^#\s+/.test(bodySoFar) ? bodySoFar : `# ${baseTitle}\n\n${bodySoFar}`;
        options.onPartialMarkdown(partialMd, completedCount, targetCount);
      }

      // Yield briefly so UI renders streamed pages and stop button clicks respond immediately
      await new Promise<void>((resolve) => setTimeout(resolve, 0));

      if (options.signal?.aborted) {
        if (completedCount < targetCount) {
          warnings.push(stoppedMsg(completedCount, targetCount));
        }
        break;
      }
    }

    if (pageMarkdowns.length === 0) {
      warnings.push(
        options.enableOcr
          ? isEn
            ? 'No readable text could be extracted from this PDF.'
            : '未能从 PDF 提取到文字内容。'
          : isEn
            ? 'This PDF appears to be scanned images. Enable "Local PaddleOCR for images & scanned PDFs" and re-extract.'
            : '该 PDF 可能是纯图片扫描件，请勾选「启用本地 OCR 识别图片/扫描 PDF」后重新提取。'
      );
    }

    return { body: pageMarkdowns.join(sep), usedOcr, warnings };
  } finally {
    await doc.destroy();
  }
}

// ── 2. DOCX → Markdown (Headings, Bold/Italic, Lists, Links, Tables) ─

function resolveZipRelativePath(baseDir: string, target: string): string {
  const cleaned = target.replace(/\\/g, '/').trim();
  if (!cleaned) return '';
  if (cleaned.startsWith('/')) return cleaned.slice(1);
  const baseParts = baseDir ? baseDir.split('/').filter(Boolean) : [];
  const relParts = cleaned.split('/').filter(Boolean);
  const stack = [...baseParts];
  for (const seg of relParts) {
    if (seg === '.') continue;
    if (seg === '..') stack.pop();
    else stack.push(seg);
  }
  return stack.join('/');
}

function isOoxmlToggleEnabled(rPr: Element | undefined, tagName: string): boolean {
  if (!rPr) return false;
  const localNameOf = (el: Element) => el.localName || el.tagName.split(':').pop() || '';
  const el = Array.from(rPr.children).find((c) => localNameOf(c) === tagName);
  if (!el) return false;
  const raw = (el.getAttribute('w:val') ?? el.getAttribute('val') ?? '').trim().toLowerCase();
  if (raw === '0' || raw === 'false' || raw === 'off' || raw === 'none') return false;
  return true;
}

async function extractDocxToMarkdown(file: File, locale: 'zh' | 'en' = 'zh'): Promise<string> {
  const zip = await JSZip.loadAsync(await file.arrayBuffer());
  const docXmlFile = zip.file('word/document.xml');
  if (!docXmlFile) {
    throw new Error(
      locale === 'en'
        ? 'Invalid DOCX file (missing word/document.xml).'
        : '无效的 DOCX 文件（缺少 word/document.xml）'
    );
  }

  const xmlParser = new DOMParser();
  const docXml = xmlParser.parseFromString(await docXmlFile.async('string'), 'application/xml');

  // Load hyperlink relationship targets if available
  const relMap = new Map<string, string>();
  const relsFile = zip.file('word/_rels/document.xml.rels');
  if (relsFile) {
    const relsDoc = xmlParser.parseFromString(await relsFile.async('string'), 'application/xml');
    for (const rel of Array.from(relsDoc.getElementsByTagName('Relationship'))) {
      const id = rel.getAttribute('Id') || '';
      const target = rel.getAttribute('Target') || '';
      if (id && target) relMap.set(id, target);
    }
  }

  const getLocalName = (el: Element) => el.localName || el.tagName.split(':').pop() || '';
  const directChild = (el: Element, local: string) =>
    Array.from(el.children).find((c) => getLocalName(c) === local);

  const extractRunText = (runEl: Element): string => {
    const rPr = directChild(runEl, 'rPr');
    const isBold = isOoxmlToggleEnabled(rPr, 'b');
    const isItalic = isOoxmlToggleEnabled(rPr, 'i');
    const isStrike = isOoxmlToggleEnabled(rPr, 'strike') || isOoxmlToggleEnabled(rPr, 'dstrike');

    let text = '';
    for (const child of Array.from(runEl.children)) {
      const ln = getLocalName(child);
      if (ln === 't') text += child.textContent || '';
      else if (ln === 'tab') text += '  ';
      else if (ln === 'br') text += '\n';
    }
    if (!text) return '';
    if (!text.trim()) return text;

    const lead = text.match(/^\s*/)?.[0] || '';
    const trail = text.match(/\s*$/)?.[0] || '';
    let core = text.trim();
    if (isStrike) core = `~~${core}~~`;
    if (isBold && isItalic) core = `***${core}***`;
    else if (isBold) core = `**${core}**`;
    else if (isItalic) core = `*${core}*`;
    return `${lead}${core}${trail}`;
  };

  const extractInlineNodes = (container: Element): string => {
    let out = '';
    for (const child of Array.from(container.children)) {
      const ln = getLocalName(child);
      if (ln === 'r') {
        out += extractRunText(child);
      } else if (ln === 'hyperlink') {
        const rId = child.getAttribute('r:id') || child.getAttribute('id') || '';
        const href = relMap.get(rId) || '';
        const linkText = extractInlineNodes(child);
        const cleanLink = linkText.trim();
        if (cleanLink && href && /^https?:\/\//i.test(href)) {
          out += `[${cleanLink}](${href})`;
        } else {
          out += linkText;
        }
      } else if (ln === 'ins' || ln === 'smartTag') {
        out += extractInlineNodes(child);
      } else if (ln === 'sdt') {
        const sdtContent = directChild(child, 'sdtContent');
        if (sdtContent) out += extractInlineNodes(sdtContent);
      }
      // Skip <w:del> (deleted tracked changes) and property nodes
    }
    return out;
  };

  const extractParagraph = (pEl: Element, inTable = false): string => {
    const pPr = directChild(pEl, 'pPr');
    let headingLevel = 0;
    let isList = false;
    let listLevel = 0;

    if (pPr && !inTable) {
      const pStyle = directChild(pPr, 'pStyle');
      const styleVal = pStyle?.getAttribute('w:val') || pStyle?.getAttribute('val') || '';
      const hMatch =
        styleVal.match(/^(?:Heading|标题|Title)\s*([1-6])?$/i) || styleVal.match(/^([1-6])$/);
      if (hMatch) {
        headingLevel = styleVal.toLowerCase() === 'title' ? 1 : Number(hMatch[1] || 1);
      }

      const numPr = directChild(pPr, 'numPr');
      if (numPr) {
        isList = true;
        const ilvl = directChild(numPr, 'ilvl');
        listLevel = Number(ilvl?.getAttribute('w:val') || ilvl?.getAttribute('val') || 0);
      }
    }

    const content = extractInlineNodes(pEl);
    const trimmed = content.trim();
    if (!trimmed) return '';
    if (headingLevel > 0) {
      // Strip redundant bold wrappers around headings
      const plainHeading = trimmed.replace(/^\*\*([\s\S]+)\*\*$/, '$1');
      return `${'#'.repeat(Math.min(6, headingLevel))} ${plainHeading}`;
    }
    if (isList) {
      return `${'  '.repeat(Math.min(4, listLevel))}- ${trimmed}`;
    }
    return trimmed;
  };

  const collectCellParagraphs = (container: Element, parts: string[]): void => {
    for (const cp of Array.from(container.children)) {
      const ln = getLocalName(cp);
      if (ln === 'p') {
        const pt = extractParagraph(cp, true);
        if (pt) parts.push(pt);
      } else if (ln === 'sdt') {
        const sdtContent = directChild(cp, 'sdtContent');
        if (sdtContent) collectCellParagraphs(sdtContent, parts);
      } else if (ln === 'ins') {
        collectCellParagraphs(cp, parts);
      }
    }
  };

  const collectBlocks = (container: Element, blocks: string[]): void => {
    for (const child of Array.from(container.children)) {
      const ln = getLocalName(child);
      if (ln === 'p') {
        const text = extractParagraph(child, false);
        if (text) blocks.push(text);
      } else if (ln === 'tbl') {
        const rows: string[][] = [];
        for (const tr of Array.from(child.children)) {
          if (getLocalName(tr) !== 'tr') continue;
          const rowCells: string[] = [];
          for (const tc of Array.from(tr.children)) {
            if (getLocalName(tc) !== 'tc') continue;
            const cellParts: string[] = [];
            collectCellParagraphs(tc, cellParts);
            rowCells.push(cellParts.join(' '));
          }
          if (rowCells.length > 0) rows.push(rowCells);
        }
        const mdTbl = buildMarkdownTable(rows);
        if (mdTbl) blocks.push(mdTbl);
      } else if (ln === 'sdt') {
        const sdtContent = directChild(child, 'sdtContent');
        if (sdtContent) collectBlocks(sdtContent, blocks);
      } else if (ln === 'ins') {
        collectBlocks(child, blocks);
      }
    }
  };

  const body = Array.from(docXml.getElementsByTagName('*')).find((el) => getLocalName(el) === 'body');
  if (!body) return '';

  const blocks: string[] = [];
  collectBlocks(body, blocks);
  return blocks.join('\n\n');
}

// ── 3. XLSX → Markdown (Multi-Sheet Tables) ──────────────────────────

function colLettersToIndex(letters: string): number {
  let idx = 0;
  for (let i = 0; i < letters.length; i++) {
    idx = idx * 26 + (letters.charCodeAt(i) - 64);
  }
  return Math.max(0, idx - 1);
}

/** Collect visible text from an XLSX <si> or <is> node while skipping <rPh> phonetic ruby runs */
function extractXlsxRichText(container: Element): string {
  const getLocalName = (el: Element) => el.localName || el.tagName.split(':').pop() || '';
  let text = '';
  for (const child of Array.from(container.children)) {
    const ln = getLocalName(child);
    if (ln === 't') {
      text += child.textContent || '';
    } else if (ln === 'r') {
      for (const rc of Array.from(child.children)) {
        if (getLocalName(rc) === 't') {
          text += rc.textContent || '';
        }
      }
    }
    // Intentionally ignore <rPh> (phonetic / furigana ruby text) and <phoneticPr>
  }
  return text;
}

export function resolveXlsxSharedStringCell(vText: string, sharedStrings: string[]): string {
  const trimmed = vText.trim();
  if (!trimmed) return '';
  const idx = Number(trimmed);
  if (!Number.isInteger(idx) || idx < 0 || idx >= sharedStrings.length) return '';
  return sharedStrings[idx] ?? '';
}

async function extractXlsxToMarkdown(file: File): Promise<string> {
  const zip = await JSZip.loadAsync(await file.arrayBuffer());
  const xmlParser = new DOMParser();

  // Read shared strings table (skipping <rPh> ruby annotations)
  const sharedStrings: string[] = [];
  const ssFile = zip.file('xl/sharedStrings.xml');
  if (ssFile) {
    const ssDoc = xmlParser.parseFromString(await ssFile.async('string'), 'application/xml');
    for (const si of Array.from(ssDoc.getElementsByTagName('si'))) {
      sharedStrings.push(extractXlsxRichText(si));
    }
  }

  // Read sheet names + target paths from workbook.xml & workbook.xml.rels
  const sheets: Array<{ name: string; path: string }> = [];
  const wbFile = zip.file('xl/workbook.xml');
  const relsFile = zip.file('xl/_rels/workbook.xml.rels');

  if (wbFile && relsFile) {
    const wbDoc = xmlParser.parseFromString(await wbFile.async('string'), 'application/xml');
    const relsDoc = xmlParser.parseFromString(await relsFile.async('string'), 'application/xml');
    const relMap = new Map<string, string>();
    for (const rel of Array.from(relsDoc.getElementsByTagName('Relationship'))) {
      const id = rel.getAttribute('Id') || '';
      const target = rel.getAttribute('Target') || '';
      if (id && target) {
        const norm = resolveZipRelativePath('xl', target);
        relMap.set(id, norm);
      }
    }
    for (const sh of Array.from(wbDoc.getElementsByTagName('sheet'))) {
      const name = sh.getAttribute('name') || `Sheet ${sheets.length + 1}`;
      const rId = sh.getAttribute('r:id') || sh.getAttribute('id') || '';
      const path = relMap.get(rId);
      if (path && zip.file(path)) sheets.push({ name, path });
    }
  }

  if (sheets.length === 0) {
    const paths = Object.keys(zip.files)
      .filter((k) => /^xl\/worksheets\/sheet\d+\.xml$/i.test(k))
      .sort((a, b) => a.localeCompare(b, undefined, { numeric: true }));
    paths.forEach((p, idx) => sheets.push({ name: `Sheet ${idx + 1}`, path: p }));
  }

  const sections: string[] = [];
  for (const sh of sheets) {
    const f = zip.file(sh.path);
    if (!f) continue;
    const shDoc = xmlParser.parseFromString(await f.async('string'), 'application/xml');
    const rows: string[][] = [];

    const MAX_XLSX_COLS = 256;
    for (const rowEl of Array.from(shDoc.getElementsByTagName('row'))) {
      const rowArr: string[] = [];
      for (const cEl of Array.from(rowEl.getElementsByTagName('c'))) {
        const ref = cEl.getAttribute('r') || '';
        const colMatch = ref.match(/^([A-Z]+)/i);
        const colIdx = colMatch ? colLettersToIndex(colMatch[1].toUpperCase()) : rowArr.length;
        const type = cEl.getAttribute('t') || '';

        let val = '';
        if (type === 'inlineStr') {
          const isNode = Array.from(cEl.children).find(
            (ch) => (ch.localName || ch.tagName.split(':').pop()) === 'is'
          );
          val = isNode
            ? extractXlsxRichText(isNode)
            : Array.from(cEl.getElementsByTagName('t'))
                .map((t) => t.textContent || '')
                .join('');
        } else {
          const vText = cEl.getElementsByTagName('v')[0]?.textContent ?? '';
          if (type === 's') {
            val = resolveXlsxSharedStringCell(vText, sharedStrings);
          } else if (type === 'b') {
            val = vText === '1' ? 'TRUE' : 'FALSE';
          } else {
            val = vText;
          }
        }
        // Ignore empty styled stray cells (e.g. XFD1 at col 16384) and cap absurd widths to prevent OOM/freeze!
        if (!val.trim()) continue;
        if (colIdx >= MAX_XLSX_COLS) continue;
        while (rowArr.length <= colIdx) rowArr.push('');
        rowArr[colIdx] = val;
      }
      if (rowArr.some((cell) => cell.trim().length > 0)) {
        rows.push(rowArr);
      }
    }

    const mdTable = buildMarkdownTable(rows);
    if (mdTable) {
      sections.push(`## ${sh.name}\n\n${mdTable}`);
    }
  }

  return sections.join('\n\n');
}

// ── 4. PPTX → Markdown (Slide Titles, Bullets, Tables, Speaker Notes) ─

/**
 * Resolves true presentation slide order from ppt/presentation.xml (<p:sldIdLst>) + ppt/_rels/presentation.xml.rels,
 * falling back to numeric slideN.xml order only when presentation relationships are absent.
 */
export function resolveOrderedPptxSlides(
  zipFiles: string[],
  presentationXml?: string | null,
  presentationRelsXml?: string | null
): string[] {
  const fileSet = new Set(zipFiles);
  const ordered: string[] = [];
  const seen = new Set<string>();

  if (presentationXml && presentationRelsXml) {
    const relMap = new Map<string, string>();
    const relRe = /<Relationship\b[^>]*>/gi;
    let relMatch: RegExpExecArray | null;
    while ((relMatch = relRe.exec(presentationRelsXml)) !== null) {
      const tag = relMatch[0];
      const id = tag.match(/\bId\s*=\s*["']([^"']+)["']/i)?.[1] || '';
      const target = tag.match(/\bTarget\s*=\s*["']([^"']+)["']/i)?.[1] || '';
      if (id && target) {
        relMap.set(id, resolveZipRelativePath('ppt', target));
      }
    }

    const sldIdLst = presentationXml.match(/<(?:[a-z0-9_]+:)?sldIdLst\b[^>]*>([\s\S]*?)<\/(?:[a-z0-9_]+:)?sldIdLst>/i)?.[1] || presentationXml;
    const sldIdRe = /<(?:[a-z0-9_]+:)?sldId\b[^>]*>/gi;
    let sldMatch: RegExpExecArray | null;
    while ((sldMatch = sldIdRe.exec(sldIdLst)) !== null) {
      const tag = sldMatch[0];
      const rId =
        tag.match(/\b[a-z0-9_]+:id\s*=\s*["']([^"']+)["']/i)?.[1] ||
        tag.match(/\bid\s*=\s*["']([^"']+)["']/i)?.[1] ||
        '';
      const resolved = rId ? relMap.get(rId) : undefined;
      if (resolved && fileSet.has(resolved) && !seen.has(resolved)) {
        seen.add(resolved);
        ordered.push(resolved);
      }
    }
  }

  if (ordered.length > 0) return ordered;

  return zipFiles
    .filter((k) => /^ppt\/slides\/slide\d+\.xml$/i.test(k))
    .sort((a, b) => {
      const na = Number(a.match(/slide(\d+)\.xml/i)?.[1] || 0);
      const nb = Number(b.match(/slide(\d+)\.xml/i)?.[1] || 0);
      return na - nb;
    });
}

export function resolvePptxNotesPath(
  slidePath: string,
  slideRelsXml?: string | null
): string | null {
  if (slideRelsXml) {
    const slideDir = slidePath.includes('/') ? slidePath.slice(0, slidePath.lastIndexOf('/')) : '';
    const relRe = /<Relationship\b[^>]*>/gi;
    let relMatch: RegExpExecArray | null;
    while ((relMatch = relRe.exec(slideRelsXml)) !== null) {
      const tag = relMatch[0];
      const type = tag.match(/\bType\s*=\s*["']([^"']+)["']/i)?.[1] || '';
      const target = tag.match(/\bTarget\s*=\s*["']([^"']+)["']/i)?.[1] || '';
      if (target && (/notesSlide/i.test(type) || /notesSlides\//i.test(target))) {
        return resolveZipRelativePath(slideDir, target);
      }
    }
    return null;
  }
  const slideNum = slidePath.match(/slide(\d+)\.xml/i)?.[1];
  return slideNum ? `ppt/notesSlides/notesSlide${slideNum}.xml` : null;
}

async function extractPptxToMarkdown(file: File): Promise<string> {
  const zip = await JSZip.loadAsync(await file.arrayBuffer());
  const xmlParser = new DOMParser();

  const presXml = await zip.file('ppt/presentation.xml')?.async('string');
  const presRelsXml = await zip.file('ppt/_rels/presentation.xml.rels')?.async('string');
  const slidePaths = resolveOrderedPptxSlides(Object.keys(zip.files), presXml, presRelsXml);

  const getLocalName = (el: Element) => el.localName || el.tagName.split(':').pop() || '';
  const slideBlocks: string[] = [];

  for (let i = 0; i < slidePaths.length; i++) {
    const slidePath = slidePaths[i];
    const displayNum = i + 1;
    const f = zip.file(slidePath);
    if (!f) continue;

    const doc = xmlParser.parseFromString(await f.async('string'), 'application/xml');
    let slideTitle = '';
    const bullets: string[] = [];
    const tables: string[] = [];

    // Extract text shapes
    for (const sp of Array.from(doc.getElementsByTagName('*')).filter((el) => getLocalName(el) === 'sp')) {
      const ph = Array.from(sp.getElementsByTagName('*')).find((el) => getLocalName(el) === 'ph');
      const phType = (ph?.getAttribute('type') || '').toLowerCase();
      const isTitle = phType === 'title' || phType === 'ctrtitle';

      const paras = Array.from(sp.getElementsByTagName('*')).filter((el) => getLocalName(el) === 'p');
      for (const p of paras) {
        const tNodes = Array.from(p.getElementsByTagName('*')).filter((el) => getLocalName(el) === 't');
        const text = tNodes
          .map((t) => t.textContent || '')
          .join('')
          .trim();
        if (!text) continue;

        if (isTitle && !slideTitle) {
          slideTitle = text;
        } else {
          const pPr = Array.from(p.children).find((c) => getLocalName(c) === 'pPr');
          const lvl = Number(pPr?.getAttribute('lvl') || 0);
          bullets.push(`${'  '.repeat(Math.min(4, lvl))}- ${text}`);
        }
      }
    }

    // Extract tables inside slides
    for (const tbl of Array.from(doc.getElementsByTagName('*')).filter((el) => getLocalName(el) === 'tbl')) {
      const rows: string[][] = [];
      for (const tr of Array.from(tbl.children).filter((el) => getLocalName(el) === 'tr')) {
        const rowCells: string[] = [];
        for (const tc of Array.from(tr.children).filter((el) => getLocalName(el) === 'tc')) {
          const tNodes = Array.from(tc.getElementsByTagName('*')).filter((el) => getLocalName(el) === 't');
          rowCells.push(tNodes.map((t) => t.textContent || '').join(' ').trim());
        }
        if (rowCells.length > 0) rows.push(rowCells);
      }
      const mdTbl = buildMarkdownTable(rows);
      if (mdTbl) tables.push(mdTbl);
    }

    // Check matching speaker notes via slide .rels relationship (falls back to slideN heuristic if no .rels)
    const slashIdx = slidePath.lastIndexOf('/');
    const slideDir = slashIdx >= 0 ? slidePath.slice(0, slashIdx) : '';
    const slideBase = slashIdx >= 0 ? slidePath.slice(slashIdx + 1) : slidePath;
    const slideRelsFile = zip.file(`${slideDir}/_rels/${slideBase}.rels`);
    const slideRelsXml = slideRelsFile ? await slideRelsFile.async('string') : null;
    const notesPath = resolvePptxNotesPath(slidePath, slideRelsXml);
    const notesFile = notesPath ? zip.file(notesPath) : null;
    let notesText = '';
    if (notesFile) {
      const nDoc = xmlParser.parseFromString(await notesFile.async('string'), 'application/xml');
      const noteLines = Array.from(nDoc.getElementsByTagName('*'))
        .filter((el) => getLocalName(el) === 'p')
        .map((p) =>
          Array.from(p.getElementsByTagName('*'))
            .filter((el) => getLocalName(el) === 't')
            .map((t) => t.textContent || '')
            .join('')
            .trim()
        )
        .filter((s) => s && !/^\d+$/.test(s));
      notesText = noteLines.join(' ');
    }

    const header = slideTitle ? `## Slide ${displayNum}: ${slideTitle}` : `## Slide ${displayNum}`;
    const parts = [header];
    if (bullets.length > 0) parts.push(bullets.join('\n'));
    if (tables.length > 0) parts.push(tables.join('\n\n'));
    if (notesText) parts.push(`> **Notes**: ${notesText}`);

    if (parts.length > 1 || slideTitle) {
      slideBlocks.push(parts.join('\n\n'));
    }
  }

  return slideBlocks.join('\n\n---\n\n');
}

// ── 5. HTML → Markdown Recursive Converter ───────────────────────────

function htmlNodeToMd(node: Node, listDepth = 0): string {
  if (node.nodeType === Node.TEXT_NODE) {
    return (node.textContent || '').replace(/\s+/g, ' ');
  }
  if (node.nodeType !== Node.ELEMENT_NODE) return '';

  const el = node as Element;
  const tag = el.tagName.toLowerCase();
  if (['script', 'style', 'noscript', 'svg', 'iframe', 'head', 'meta', 'link'].includes(tag)) {
    return '';
  }

  const inner = () =>
    Array.from(el.childNodes)
      .map((c) => htmlNodeToMd(c, listDepth))
      .join('');

  if (/^h[1-6]$/.test(tag)) {
    const level = Number(tag[1]);
    const text = inner().trim();
    return text ? `\n\n${'#'.repeat(level)} ${text}\n\n` : '';
  }
  if (tag === 'p') {
    const text = inner().trim();
    return text ? `\n\n${text}\n\n` : '';
  }
  if (tag === 'br') return '  \n';
  if (tag === 'hr') return '\n\n---\n\n';
  if (tag === 'strong' || tag === 'b') {
    const text = inner().trim();
    return text ? `**${text}**` : '';
  }
  if (tag === 'em' || tag === 'i') {
    const text = inner().trim();
    return text ? `*${text}*` : '';
  }
  if (tag === 'del' || tag === 's') {
    const text = inner().trim();
    return text ? `~~${text}~~` : '';
  }
  if (tag === 'code') {
    if (el.parentElement?.tagName.toLowerCase() === 'pre') return el.textContent || '';
    const text = (el.textContent || '').trim();
    return text ? `\`${text}\`` : '';
  }
  if (tag === 'pre') {
    const code = (el.textContent || '').replace(/\n$/, '');
    return `\n\n\`\`\`\n${code}\n\`\`\`\n\n`;
  }
  if (tag === 'a') {
    const text = inner().trim();
    const href = el.getAttribute('href')?.trim() || '';
    if (!text) return '';
    if (href && !href.startsWith('javascript:')) return `[${text}](${href})`;
    return text;
  }
  if (tag === 'blockquote') {
    const text = inner().trim();
    if (!text) return '';
    return `\n\n${text
      .split('\n')
      .map((l) => `> ${l}`)
      .join('\n')}\n\n`;
  }
  if (tag === 'ul' || tag === 'ol') {
    let idx = 1;
    const lines: string[] = [];
    for (const child of Array.from(el.children)) {
      if (child.tagName.toLowerCase() !== 'li') continue;
      const prefix = tag === 'ol' ? `${idx++}. ` : '- ';
      const itemText = Array.from(child.childNodes)
        .map((c) => htmlNodeToMd(c, listDepth + 1))
        .join('')
        .replace(/\n{2,}/g, '\n')
        .trim();
      if (itemText) lines.push(`${'  '.repeat(listDepth)}${prefix}${itemText}`);
    }
    return lines.length > 0 ? `\n\n${lines.join('\n')}\n\n` : '';
  }
  if (tag === 'table') {
    const rows: string[][] = [];
    for (const tr of Array.from(el.querySelectorAll('tr'))) {
      const cells = Array.from(tr.children)
        .filter((c) => ['th', 'td'].includes(c.tagName.toLowerCase()))
        .map((c) => (c.textContent || '').replace(/\s+/g, ' ').trim());
      if (cells.length > 0) rows.push(cells);
    }
    const mdTbl = buildMarkdownTable(rows);
    return mdTbl ? `\n\n${mdTbl}\n\n` : '';
  }

  return inner();
}

function extractHtmlToMarkdown(htmlStr: string): { title: string; body: string } {
  const parser = new DOMParser();
  const doc = parser.parseFromString(htmlStr, 'text/html');
  const title = doc.querySelector('title')?.textContent?.trim() || '';
  const body = htmlNodeToMd(doc.body || doc.documentElement)
    .replace(/[ \t]+\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  return { title, body };
}

// ── 6. CSV / TSV RFC-4180 Parser → Markdown Table ────────────────────

function parseDelimitedText(text: string, delimiter: string): string[][] {
  const rows: string[][] = [];
  let row: string[] = [];
  let cell = '';
  let inQuotes = false;

  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (inQuotes) {
      if (ch === '"') {
        if (text[i + 1] === '"') {
          cell += '"';
          i++;
        } else {
          inQuotes = false;
        }
      } else {
        cell += ch;
      }
    } else if (ch === '"') {
      inQuotes = true;
    } else if (ch === delimiter) {
      row.push(cell);
      cell = '';
    } else if (ch === '\r') {
      if (text[i + 1] === '\n') i++;
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else if (ch === '\n') {
      row.push(cell);
      rows.push(row);
      row = [];
      cell = '';
    } else {
      cell += ch;
    }
  }
  if (cell.length > 0 || row.length > 0) {
    row.push(cell);
    rows.push(row);
  }
  return rows;
}

// ── 7. RTF Stripper → Clean Text ─────────────────────────────────────

function stripRtfToText(rtf: string): string {
  return rtf
    .replace(/\\par[d]?/g, '\n')
    .replace(/\\line\b/g, '\n')
    .replace(/\\tab\b/g, '  ')
    .replace(/\\'([0-9a-fA-F]{2})/g, (_, hex) => String.fromCharCode(parseInt(hex, 16)))
    .replace(/\\u(-?\d+)\??/g, (_, num) => {
      const code = Number(num);
      return String.fromCharCode(code < 0 ? code + 65536 : code);
    })
    .replace(/\{\\\*?[^{}]*\}/g, '')
    .replace(/\\[a-zA-Z]+-?\d* ?/g, '')
    .replace(/[{}]/g, '')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
}

// ── 8. Image → Markdown via Local PaddleOCR v4 ───────────────────────

async function extractImageToMarkdown(
  file: File,
  options: MarkdownExtractOptions
): Promise<string> {
  const isEn = options.locale === 'en';
  const url = URL.createObjectURL(file);
  const canvas = document.createElement('canvas');
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () =>
        reject(new Error(isEn ? 'Unable to decode this image format.' : '无法解码该图片格式'));
      el.src = url;
    });
    const maxSide =
      typeof window !== 'undefined' && window.innerWidth <= 768 ? 2400 : 3200;
    const scale = Math.max(img.naturalWidth, img.naturalHeight) > maxSide
      ? maxSide / Math.max(img.naturalWidth, img.naturalHeight)
      : 1;
    canvas.width = Math.max(1, Math.round(img.naturalWidth * scale));
    canvas.height = Math.max(1, Math.round(img.naturalHeight * scale));
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    if (!ctx) throw new Error('Canvas 2D context unavailable');
    ctx.drawImage(img, 0, 0, canvas.width, canvas.height);

    if (options.signal?.aborted) {
      throw new DOMException('OCR aborted', 'AbortError');
    }
    const res = await runPaddleOcrOnCanvas(
      canvas,
      0.45,
      (pct, stage) => {
        if (options.signal?.aborted) return;
        options.onProgress?.(pct, stage);
      },
      { preprocessMode: 'auto', signal: options.signal }
    );
    return res.text.trim();
  } finally {
    URL.revokeObjectURL(url);
    canvas.width = 0;
    canvas.height = 0;
  }
}

// ── Public Entry Point ───────────────────────────────────────────────

export async function extractFileToMarkdown(
  file: File,
  options: MarkdownExtractOptions = {}
): Promise<MarkdownExtractResult> {
  const locale = options.locale ?? 'zh';
  const isEn = locale === 'en';
  const ext = getFileExtension(file.name);
  const baseTitle = getBaseName(file.name) || 'Untitled';
  const warnings: string[] = [];
  let title = baseTitle;
  let body = '';
  let usedOcr = false;
  let sourceFormat = (ext || 'TEXT').toUpperCase();

  options.onProgress?.(10, 'reading');

  if (ext === 'pdf' || file.type === 'application/pdf') {
    sourceFormat = 'PDF';
    const pdfRes = await extractPdfToMarkdown(file, options);
    body = pdfRes.body;
    usedOcr = pdfRes.usedOcr;
    warnings.push(...pdfRes.warnings);
  } else if (ext === 'docx') {
    sourceFormat = 'DOCX';
    options.onProgress?.(45, 'parsing');
    body = await extractDocxToMarkdown(file, locale);
  } else if (ext === 'doc') {
    throw new Error(
      isEn
        ? 'Legacy binary .doc files are not supported. Please save as .docx in Word/WPS first.'
        : '暂不支持旧版二进制 .doc 格式，请先在 Word/WPS 中另存为 .docx 后提取。'
    );
  } else if (ext === 'xlsx') {
    sourceFormat = 'XLSX';
    options.onProgress?.(45, 'parsing');
    body = await extractXlsxToMarkdown(file);
  } else if (ext === 'xls') {
    throw new Error(
      isEn
        ? 'Legacy binary .xls files are not supported. Please save as .xlsx or .csv first.'
        : '暂不支持旧版二进制 .xls 格式，请另存为 .xlsx 或 .csv 后提取。'
    );
  } else if (ext === 'pptx') {
    sourceFormat = 'PPTX';
    options.onProgress?.(45, 'parsing');
    body = await extractPptxToMarkdown(file);
  } else if (['epub', 'mobi', 'azw', 'azw3', 'prc'].includes(ext)) {
    sourceFormat = ext.toUpperCase();
    options.onProgress?.(45, 'parsing');
    const book = await parseEbookFile(file, true);
    title = book.title || baseTitle;
    const parts: string[] = [];
    if (book.author) parts.push(`> Author: ${book.author}`);
    for (const ch of book.chapters) {
      if (book.chapters.length > 1 || (ch.title && ch.title !== title)) {
        parts.push(`## ${ch.title}`);
      }
      for (const p of ch.paragraphs) {
        if (p.trim()) parts.push(p);
      }
    }
    body = parts.join('\n\n');
  } else if (ext === 'html' || ext === 'htm' || ext === 'xhtml' || file.type === 'text/html') {
    sourceFormat = 'HTML';
    const text = decodeTextSmart(new Uint8Array(await file.arrayBuffer()));
    const res = extractHtmlToMarkdown(text);
    if (res.title) title = res.title;
    body = res.body;
  } else if (ext === 'csv' || ext === 'tsv') {
    sourceFormat = ext.toUpperCase();
    const text = decodeTextSmart(new Uint8Array(await file.arrayBuffer()));
    const rows = parseDelimitedText(text, ext === 'tsv' ? '\t' : ',');
    body = buildMarkdownTable(rows);
  } else if (ext === 'json') {
    sourceFormat = 'JSON';
    const text = decodeTextSmart(new Uint8Array(await file.arrayBuffer()));
    try {
      const pretty = JSON.stringify(JSON.parse(text), null, 2);
      body = `\`\`\`json\n${pretty}\n\`\`\``;
    } catch {
      body = `\`\`\`json\n${text.trim()}\n\`\`\``;
    }
  } else if (ext === 'rtf') {
    sourceFormat = 'RTF';
    const text = decodeTextSmart(new Uint8Array(await file.arrayBuffer()));
    body = stripRtfToText(text);
  } else if (ext === 'md' || ext === 'markdown') {
    sourceFormat = 'MD';
    body = decodeTextSmart(new Uint8Array(await file.arrayBuffer())).replace(/\r\n/g, '\n').trim();
  } else if (CODE_LANG_BY_EXT[ext]) {
    sourceFormat = ext.toUpperCase();
    const text = decodeTextSmart(new Uint8Array(await file.arrayBuffer())).replace(/\r\n/g, '\n').trim();
    body = `\`\`\`${CODE_LANG_BY_EXT[ext]}\n${text}\n\`\`\``;
  } else if (IMAGE_EXTS.has(ext) || file.type.startsWith('image/')) {
    sourceFormat = (ext || 'IMAGE').toUpperCase();
    if (!options.enableOcr) {
      throw new Error(
        isEn
          ? 'Enable "Local PaddleOCR for images & scanned PDFs" to extract text from images.'
          : '提取图片中的文字需要开启「启用本地 OCR 识别图片/扫描 PDF」选项。'
      );
    }
    usedOcr = true;
    body = await extractImageToMarkdown(file, options);
  } else {
    // Plain text / unknown text-based file (smart UTF-8 / GB18030 detection)
    const rawBytes = new Uint8Array(await file.arrayBuffer());
    // Detect obvious binary files (NUL bytes in first 1KB)
    const sampleLen = Math.min(1024, rawBytes.length);
    let nulCount = 0;
    for (let i = 0; i < sampleLen; i++) {
      if (rawBytes[i] === 0) nulCount++;
    }
    if (sampleLen > 32 && nulCount > sampleLen * 0.08) {
      throw new Error(
        isEn
          ? `Binary file format (.${ext || 'bin'}) cannot be extracted directly as Markdown.`
          : `暂不支持直接解析此二进制文件格式 (.${ext || 'bin'})。`
      );
    }
    const text = decodeTextSmart(rawBytes).replace(/\r\n/g, '\n').trim();
    body = text;
  }

  options.onProgress?.(100, 'done');

  const bodyClean = body.trim();
  const hasTopH1 = /^#\s+/.test(bodyClean);
  let finalMd = hasTopH1 || ext === 'md' || ext === 'markdown'
    ? bodyClean
    : `# ${title}\n\n${bodyClean}`;

  const charCount = finalMd.length;
  if (options.includeFrontmatter) {
    finalMd = `${buildFrontmatter(title, file.name, sourceFormat, charCount)}${finalMd}`;
  }

  return {
    markdown: finalMd.trim() + '\n',
    title,
    sourceFormat,
    charCount,
    wordCount: countWords(finalMd),
    usedOcr,
    warnings,
  };
}
