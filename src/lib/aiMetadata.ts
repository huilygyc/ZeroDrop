// @ts-expect-error pako is a direct runtime dependency of upng-js without bundled .d.ts
import pako from 'pako';
import {
  detectImageFormat,
  containerInfo,
  readBlobBytes,
  type DetectedImageFormat,
} from './metadataScrubber';

export type MetadataChunkCategory =
  | 'ai-prompt'
  | 'ai-workflow'
  | 'c2pa'
  | 'aigc'
  | 'exif'
  | 'other';

export interface MetadataChunkEntry {
  id: string;
  container: 'PNG' | 'JPEG' | 'WebP' | 'AVIF' | 'EXIF';
  chunkType: string;
  key: string;
  sizeBytes: number;
  category: MetadataChunkCategory;
  preview: string;
}

export interface AiMetadataReport {
  format: DetectedImageFormat;
  isLosslessSupported: boolean;
  needsOrientationBake: boolean;
  isClean: boolean;
  container: ReturnType<typeof containerInfo>;
  pixels: import('./pixelPrivacy').PixelReport | null;
  hasAiMetadata: boolean;
  hasPrompt: boolean;
  hasWorkflow: boolean;
  hasC2pa: boolean;
  hasAigcDeclaration: boolean;
  hasExifOrOther: boolean;
  detectedGenerators: string[];
  positivePrompt?: string;
  negativePrompt?: string;
  generationParams: Array<[string, string]>;
  comfyNodeCount?: number;
  comfyWorkflowJson?: string;
  comfyPromptJson?: string;
  c2paSummary?: string;
  aigcSummary?: string;
  software?: string;
  totalMetadataBytes: number;
  exifTagCount: number;
  rawChunks: MetadataChunkEntry[];
}

const PNG_SIG = [0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a];
const ICC_SIGNATURE = [0x49, 0x43, 0x43, 0x5f, 0x50, 0x52, 0x4f, 0x46, 0x49, 0x4c, 0x45, 0x00];
const EXIF_HEADER = [0x45, 0x78, 0x69, 0x66, 0x00, 0x00];
const STRIP_PNG_CHUNKS = new Set(['eXIf', 'tEXt', 'iTXt', 'zTXt', 'tIME', 'caBX', 'c2pa', 'dSIG']);
const KEEP_WEBP_CHUNKS = new Set(['VP8 ', 'VP8L', 'VP8X', 'ICCP', 'ALPH', 'ANIM', 'ANMF']);

const utf8Decoder = new TextDecoder('utf-8', { fatal: false });

function matchBytesAt(bytes: Uint8Array, start: number, sig: number[]): boolean {
  if (start + sig.length > bytes.length) return false;
  for (let i = 0; i < sig.length; i++) {
    if (bytes[start + i] !== sig[i]) return false;
  }
  return true;
}

function readAscii(bytes: Uint8Array, start: number, maxLen: number): string {
  const end = Math.min(bytes.length, start + maxLen);
  let out = '';
  for (let i = start; i < end; i++) {
    out += String.fromCharCode(bytes[i]);
  }
  return out;
}

function decodeLatin1(bytes: Uint8Array): string {
  let out = '';
  const chunkSize = 8192;
  for (let i = 0; i < bytes.length; i += chunkSize) {
    const end = Math.min(bytes.length, i + chunkSize);
    let part = '';
    for (let j = i; j < end; j++) {
      part += String.fromCharCode(bytes[j]);
    }
    out += part;
  }
  return out;
}

async function inflateZlibSafe(data: Uint8Array): Promise<Uint8Array | null> {
  if (typeof DecompressionStream !== 'undefined') {
    try {
      const ds = new DecompressionStream('deflate');
      const writer = ds.writable.getWriter();
      await writer.write(new Uint8Array(data));
      await writer.close();
      const buf = await new Response(ds.readable).arrayBuffer();
      return new Uint8Array(buf);
    } catch {
      // Fall through to pako.inflate (covers Chrome 66-79 WebViews & edge-case zlib headers)
    }
  }
  try {
    const inflated = pako.inflate(data);
    return inflated instanceof Uint8Array ? inflated : new Uint8Array(inflated);
  } catch {
    return null;
  }
}

/**
 * Strictly validates ISO 14496-12 (ISOBMFF: AVIF / HEIC / HEIF / MP4) top-level boxes
 * and `meta` child boxes before calling `exifr.parse`.
 * Prevents an infinite microtask loop in `exifr@7.1.3` on EOF-box (`size === 0`),
 * malformed (`size < 8`), or `meta`-less ISOBMFF containers.
 */
function hasValidIsobmffMetaBox(bytes: Uint8Array): boolean {
  if (bytes.length < 12) return false;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
  let offset = 0;
  let iterations = 0;

  while (offset + 8 <= bytes.length && iterations < 256) {
    iterations++;
    const size = view.getUint32(offset, false);
    const kind = readAscii(bytes, offset + 4, 4);
    // Reject EOF-box (0), 64-bit largesize (1, misread by exifr), invalid (<8), or out-of-bounds
    if (size < 8 || offset + size > bytes.length) {
      return false;
    }
    if (kind === 'meta') {
      // ISO 14496-12 MetaBox is a FullBox: 8-byte header + 4-byte version/flags
      if (size < 12) return false;
      const metaEnd = offset + size;
      let childOffset = offset + 12;
      let childIterations = 0;
      while (childOffset + 8 <= metaEnd && childIterations < 256) {
        childIterations++;
        const childSize = view.getUint32(childOffset, false);
        if (childSize < 8 || childOffset + childSize > metaEnd) {
          return false;
        }
        childOffset += childSize;
      }
      return childIterations < 256;
    }
    offset += size;
  }

  return false;
}

/**
 * Safe wrapper around `exifr.parse()` that guards against infinite loops / hangs
 * on malformed or EOF-box (`size === 0`) AVIF / HEIC ISOBMFF files.
 */
export async function safeExifrParse(
  input: Blob | Uint8Array | ArrayBuffer,
  options?: Record<string, unknown>
): Promise<Record<string, unknown> | null> {
  try {
    let bytes: Uint8Array;
    if (input instanceof Uint8Array) {
      bytes = input;
    } else if (input instanceof ArrayBuffer) {
      bytes = new Uint8Array(input);
    } else {
      bytes = await readBlobBytes(input);
    }

    if (bytes.length < 12) return null;

    if (readAscii(bytes, 4, 4) === 'ftyp' && !hasValidIsobmffMetaBox(bytes)) {
      return null;
    }

    const exifr = await import('exifr');
    const parsed = await exifr.parse(bytes, options).catch(() => null);
    return parsed && typeof parsed === 'object' ? (parsed as Record<string, unknown>) : null;
  } catch {
    return null;
  }
}

function sanitizePreview(text: string, maxLen = 200): string {
  const cleaned = text.replace(/\0/g, '').replace(/\s+/g, ' ').trim();
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen)}…`;
}

/**
 * Decodes EXIF UserComment (ASCII / UNICODE UTF-16BE or UTF-16LE / plain string)
 * commonly used by Stable Diffusion WebUI / Forge / ComfyUI when saving JPEG or WebP.
 */
function decodeExifUserComment(raw: unknown): string {
  if (typeof raw === 'string') {
    return raw.replace(/^(ASCII|UNICODE)\0+/i, '').replace(/\0/g, '').trim();
  }
  if (!(raw instanceof Uint8Array) && !ArrayBuffer.isView(raw)) {
    return '';
  }
  const bytes =
    raw instanceof Uint8Array
      ? raw
      : new Uint8Array(raw.buffer, raw.byteOffset, raw.byteLength);
  if (bytes.length === 0) return '';

  const prefix = readAscii(bytes, 0, Math.min(8, bytes.length));
  if (prefix.startsWith('UNICODE')) {
    const payload = bytes.subarray(8);
    if (payload.length < 2) return '';
    // Heuristic: count zero high-bytes to distinguish UTF-16BE vs UTF-16LE for ASCII-heavy prompts
    let evenZeros = 0;
    let oddZeros = 0;
    const sample = Math.min(payload.length - 1, 128);
    for (let i = 0; i < sample; i += 2) {
      if (payload[i] === 0) evenZeros++;
      if (payload[i + 1] === 0) oddZeros++;
    }
    const encoding = oddZeros > evenZeros ? 'utf-16le' : 'utf-16be';
    try {
      return new TextDecoder(encoding).decode(payload).replace(/\0/g, '').trim();
    } catch {
      return utf8Decoder.decode(payload).replace(/\0/g, '').trim();
    }
  }
  if (prefix.startsWith('ASCII')) {
    return utf8Decoder.decode(bytes.subarray(8)).replace(/\0/g, '').trim();
  }
  return utf8Decoder.decode(bytes).replace(/\0/g, '').trim();
}

function extractReadableStrings(bytes: Uint8Array, maxBytes = 128 * 1024): string {
  const limit = Math.min(bytes.length, maxBytes);
  let out = '';
  let run = '';
  for (let i = 0; i < limit; i++) {
    const b = bytes[i];
    if ((b >= 0x20 && b <= 0x7e) || b === 0x0a || b === 0x09) {
      run += String.fromCharCode(b);
    } else {
      if (run.length >= 4) out += `${run} `;
      run = '';
    }
  }
  if (run.length >= 4) out += run;
  return out;
}

function detectC2paClaimHints(rawText: string): { generators: string[]; summary: string } {
  const generators: string[] = [];
  const rules: Array<[RegExp, string]> = [
    [/ChatGPT|gpt-image/i, 'OpenAI ChatGPT'],
    [/DALL[·\-\s]?E/i, 'OpenAI DALL·E'],
    [/\bSora\b/i, 'OpenAI Sora'],
    [/\bOpenAI\b/i, 'OpenAI'],
    [/Adobe\s*Firefly/i, 'Adobe Firefly'],
    [/Adobe\s*Photoshop/i, 'Adobe Photoshop (C2PA)'],
    [/Google\s*(Imagen|Gemini|DeepMind)|Imagen\s*[234]/i, 'Google Imagen / Gemini'],
    [/\bMidjourney\b/i, 'Midjourney'],
    [/\bTruepic\b/i, 'Truepic (C2PA)'],
    [/\bLeica\b|\bSony\b|\bNikon\b/i, 'Camera C2PA'],
  ];

  for (const [re, label] of rules) {
    if (re.test(rawText) && !generators.includes(label)) {
      generators.push(label);
    }
  }

  const parts: string[] = [];
  if (generators.length > 0) parts.push(generators.join(' / '));
  if (/trainedAlgorithmicMedia/i.test(rawText)) parts.push('trainedAlgorithmicMedia');
  else if (/c2pa\.created/i.test(rawText)) parts.push('c2pa.created');
  else if (/c2pa\.actions/i.test(rawText)) parts.push('c2pa.actions');

  return {
    generators,
    summary: parts.length > 0 ? parts.join(' · ') : 'C2PA / JUMBF Content Credentials',
  };
}

function parseSdParametersText(text: string): {
  positive?: string;
  negative?: string;
  params: Array<[string, string]>;
  generatorHint?: string;
} {
  const normalized = text.replace(/\r\n/g, '\n').trim();
  if (!normalized) return { params: [] };

  const lines = normalized.split('\n');
  let paramLineIdx = -1;
  for (let i = lines.length - 1; i >= 0; i--) {
    if (/(?:Steps|Sampler|CFG scale|Seed|Model|Size)\s*:/i.test(lines[i])) {
      paramLineIdx = i;
      break;
    }
  }

  const headLines = paramLineIdx >= 0 ? lines.slice(0, paramLineIdx) : lines;
  const paramLine = paramLineIdx >= 0 ? lines.slice(paramLineIdx).join(', ') : '';

  const headText = headLines.join('\n').trim();
  let positive = headText;
  let negative: string | undefined;

  const negMatch = headText.match(/(?:^|\n)Negative prompt:\s*([\s\S]*)$/i);
  if (negMatch) {
    positive = headText.slice(0, negMatch.index).trim();
    negative = negMatch[1].trim();
  }

  const params: Array<[string, string]> = [];
  if (paramLine) {
    const tokenRe = /([A-Za-z0-9_ .-]+?):\s*("[^"]*"|[^,]+)(?:,\s*|$)/g;
    let m: RegExpExecArray | null;
    while ((m = tokenRe.exec(paramLine)) !== null) {
      const k = m[1].trim();
      const v = m[2].trim().replace(/^"|"$/g, '');
      if (k && v && params.length < 24) {
        params.push([k, v]);
      }
    }
  }

  let generatorHint: string | undefined;
  const versionEntry = params.find(([k]) => /^version$/i.test(k));
  if (versionEntry) {
    if (/forge/i.test(versionEntry[1])) generatorHint = 'SD WebUI Forge';
    else if (/fooocus/i.test(versionEntry[1])) generatorHint = 'Fooocus';
    else if (/comfy/i.test(versionEntry[1])) generatorHint = 'ComfyUI';
    else generatorHint = `SD WebUI (${versionEntry[1]})`;
  } else if (params.length > 0 || negative !== undefined) {
    generatorHint = 'Stable Diffusion WebUI';
  }

  return {
    positive: positive || undefined,
    negative: negative || undefined,
    params,
    generatorHint,
  };
}

function parseComfyPromptJson(rawJson: string): {
  positive?: string;
  negative?: string;
  params: Array<[string, string]>;
  nodeCount?: number;
} {
  try {
    const parsed = JSON.parse(rawJson) as Record<string, unknown>;
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return { params: [] };

    const entries = Object.values(parsed);
    const params: Array<[string, string]> = [];
    const textPrompts: string[] = [];
    let checkpoint: string | undefined;
    let sampler: string | undefined;
    let steps: string | undefined;
    let cfg: string | undefined;
    let seed: string | undefined;

    let validNodeCount = 0;
    for (const nodeVal of entries) {
      if (!nodeVal || typeof nodeVal !== 'object' || Array.isArray(nodeVal)) continue;
      const node = nodeVal as { class_type?: unknown; inputs?: unknown };
      if (typeof node.class_type !== 'string' || !node.class_type.trim()) continue;
      if (!node.inputs || typeof node.inputs !== 'object' || Array.isArray(node.inputs)) continue;
      validNodeCount++;
      const cls = node.class_type;
      const inputs = node.inputs as Record<string, unknown>;

      if (/CLIPTextEncode|Prompt|Text/i.test(cls) && typeof inputs.text === 'string') {
        const cleaned = inputs.text.trim();
        if (cleaned && !textPrompts.includes(cleaned)) {
          textPrompts.push(cleaned);
        }
      }
      if (/CheckpointLoader|UNETLoader|DiffusionModel/i.test(cls)) {
        const ckpt = inputs.ckpt_name || inputs.unet_name || inputs.model_name;
        if (typeof ckpt === 'string' && !checkpoint) checkpoint = ckpt;
      }
      if (/KSampler|SamplerCustom/i.test(cls)) {
        if (inputs.steps !== undefined && !steps) steps = String(inputs.steps);
        if (inputs.cfg !== undefined && !cfg) cfg = String(inputs.cfg);
        if (inputs.sampler_name !== undefined && !sampler) sampler = String(inputs.sampler_name);
        if (inputs.seed !== undefined && !seed) seed = String(inputs.seed);
        if (inputs.noise_seed !== undefined && !seed) seed = String(inputs.noise_seed);
      }
    }

    if (validNodeCount === 0) return { params: [] };

    if (checkpoint) params.push(['Model', checkpoint]);
    if (steps) params.push(['Steps', steps]);
    if (sampler) params.push(['Sampler', sampler]);
    if (cfg) params.push(['CFG', cfg]);
    if (seed) params.push(['Seed', seed]);

    return {
      positive: textPrompts[0],
      negative: textPrompts.length > 1 ? textPrompts[1] : undefined,
      params,
      nodeCount: validNodeCount,
    };
  } catch {
    return { params: [] };
  }
}

function isStableDiffusionParamsText(trimmed: string): boolean {
  if (!trimmed) return false;
  if (/(?:^|\n)Negative prompt:\s*/i.test(trimmed)) return true;
  if (
    /(?:Steps:\s*\d+\s*,\s*(?:Sampler|Schedule type|CFG scale|Seed|Size|Model|Denoising strength)|Sampler:\s*[^,\n]+,\s*(?:Schedule type|CFG scale|Steps|Seed)|CFG scale:\s*[\d.]+\s*,\s*Seed:\s*\d+)/i.test(
      trimmed
    )
  ) {
    return true;
  }
  if (trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      if (
        obj &&
        typeof obj === 'object' &&
        !Array.isArray(obj) &&
        ('sd-metadata' in obj ||
          'invokeai_metadata' in obj ||
          (typeof obj.cfg_scale === 'number' && typeof obj.steps === 'number') ||
          (typeof obj.positive_prompt === 'string' && typeof obj.steps === 'number'))
      ) {
        return true;
      }
    } catch {
      // Not JSON
    }
  }
  return false;
}

function inspectTextPayload(
  key: string,
  text: string,
  state: {
    generators: Set<string>;
    hasPrompt: boolean;
    hasWorkflow: boolean;
    hasC2pa: boolean;
    hasAigc: boolean;
    positivePrompt?: string;
    negativePrompt?: string;
    generationParams: Array<[string, string]>;
    comfyNodeCount?: number;
    comfyWorkflowJson?: string;
    comfyPromptJson?: string;
    c2paSummary?: string;
    aigcSummary?: string;
    software?: string;
  }
): MetadataChunkCategory {
  const lowerKey = key.toLowerCase();
  const trimmed = text.trim();

  // 1. ComfyUI workflow JSON
  if ((lowerKey === 'workflow' || lowerKey === 'usercomment') && trimmed.startsWith('{')) {
    try {
      const wf = JSON.parse(trimmed) as { nodes?: unknown[]; last_node_id?: unknown };
      const looksLikeComfyWorkflow =
        Array.isArray(wf.nodes) &&
        (lowerKey === 'workflow' ||
          (wf.nodes.length > 0 &&
            (typeof wf.last_node_id === 'number' ||
              wf.nodes.some(
                (n) =>
                  Boolean(n) &&
                  typeof n === 'object' &&
                  typeof (n as Record<string, unknown>).type === 'string' &&
                  ('widgets_values' in (n as object) || 'inputs' in (n as object))
              ))));
      if (looksLikeComfyWorkflow && Array.isArray(wf.nodes)) {
        state.generators.add('ComfyUI');
        state.hasWorkflow = true;
        state.comfyNodeCount = wf.nodes.length;
        state.comfyWorkflowJson = trimmed;
        return 'ai-workflow';
      }
    } catch {
      // Fall through
    }
  }

  // 2. ComfyUI prompt graph JSON
  if ((lowerKey === 'prompt' || lowerKey === 'usercomment') && trimmed.startsWith('{')) {
    const comfy = parseComfyPromptJson(trimmed);
    if (comfy.nodeCount && comfy.nodeCount > 0) {
      state.generators.add('ComfyUI');
      state.hasWorkflow = true;
      state.comfyPromptJson = trimmed;
      if (!state.comfyNodeCount) state.comfyNodeCount = comfy.nodeCount;
      if (comfy.positive && !state.positivePrompt) {
        state.positivePrompt = comfy.positive;
        state.hasPrompt = true;
      }
      if (comfy.negative && !state.negativePrompt) {
        state.negativePrompt = comfy.negative;
      }
      if (state.generationParams.length === 0 && comfy.params.length > 0) {
        state.generationParams.push(...comfy.params);
      }
      return 'ai-workflow';
    }
  }

  // 3. Stable Diffusion WebUI / Forge / Fooocus / InvokeAI parameters
  if (
    lowerKey === 'parameters' ||
    lowerKey === 'sd-metadata' ||
    lowerKey === 'invokeai_metadata' ||
    lowerKey === 'dream' ||
    isStableDiffusionParamsText(trimmed)
  ) {
    const sd = parseSdParametersText(trimmed);
    if (sd.generatorHint) state.generators.add(sd.generatorHint);
    else state.generators.add('Stable Diffusion');
    if (sd.positive && !state.positivePrompt) {
      state.positivePrompt = sd.positive;
      state.hasPrompt = true;
    }
    if (sd.negative && !state.negativePrompt) {
      state.negativePrompt = sd.negative;
    }
    if (sd.params.length > 0 && state.generationParams.length === 0) {
      state.generationParams.push(...sd.params);
    }
    return 'ai-prompt';
  }

  // 4. China AIGC implicit metadata JSON or XMP DigitalSourceType / AIGC tags
  if (
    lowerKey === 'aigc' ||
    /"AIGC"\s*:/i.test(trimmed) ||
    /"ContentProducer"\s*:/i.test(trimmed) ||
    /trainedAlgorithmicMedia|compositeWithTrainedAlgorithmicMedia|algorithmicMedia/i.test(trimmed)
  ) {
    state.hasAigc = true;
    const summaryParts: string[] = [];
    const producerMatch = trimmed.match(/"ContentProducer"\s*:\s*"([^"]+)"/i);
    if (producerMatch) summaryParts.push(`Producer: ${producerMatch[1]}`);
    const labelMatch = trimmed.match(/"Label"\s*:\s*"?([^",}]+)"?/i);
    if (labelMatch) summaryParts.push(`Label: ${labelMatch[1]}`);
    if (/trainedAlgorithmicMedia/i.test(trimmed)) summaryParts.push('DigitalSourceType: AI');
    if (/doubao|豆包/i.test(trimmed)) state.generators.add('豆包 / Doubao');
    if (/jimeng|dreamina|即梦/i.test(trimmed)) state.generators.add('即梦 / Dreamina');
    if (/kling|可灵/i.test(trimmed)) state.generators.add('可灵 / Kling');
    if (/firefly/i.test(trimmed)) state.generators.add('Adobe Firefly');
    if (/midjourney/i.test(trimmed)) state.generators.add('Midjourney');
    if (/openai|chatgpt|dall/i.test(trimmed)) state.generators.add('OpenAI');
    if (/google|imagen|gemini/i.test(trimmed)) state.generators.add('Google Imagen / Gemini');
    if (state.generators.size === 0) state.generators.add('AIGC 隐式标识');
    state.aigcSummary = summaryParts.join(' · ') || 'AIGC / DigitalSourceType Metadata';
    return 'aigc';
  }

  // 5. NovelAI / Midjourney / generic AI software signatures
  if (lowerKey === 'software' || lowerKey === 'source' || lowerKey === 'creator' || lowerKey === 'author') {
    if (!state.software) state.software = trimmed.slice(0, 100);
    if (/novelai/i.test(trimmed)) {
      state.generators.add('NovelAI');
      return 'ai-prompt';
    }
    if (/midjourney/i.test(trimmed)) {
      state.generators.add('Midjourney');
      return 'ai-prompt';
    }
    if (/comfyui/i.test(trimmed)) {
      state.generators.add('ComfyUI');
      return 'ai-workflow';
    }
    if (/stable\s*diffusion|automatic1111|forge|fooocus|invokeai|draw\s*things|flux/i.test(trimmed)) {
      state.generators.add(trimmed.slice(0, 40));
      return 'ai-prompt';
    }
  }

  if ((lowerKey === 'comment' || lowerKey === 'usercomment') && trimmed.startsWith('{')) {
    try {
      const obj = JSON.parse(trimmed) as Record<string, unknown>;
      const isNovelAi =
        (typeof obj.prompt === 'string' &&
          (typeof obj.uc === 'string' || typeof obj.steps === 'number' || typeof obj.sampler === 'string')) ||
        (typeof obj.uc === 'string' && typeof obj.steps === 'number');
      if (isNovelAi) {
        state.generators.add('NovelAI');
        if (typeof obj.prompt === 'string' && !state.positivePrompt) {
          state.positivePrompt = obj.prompt;
          state.hasPrompt = true;
        }
        if (typeof obj.uc === 'string' && !state.negativePrompt) {
          state.negativePrompt = obj.uc;
        }
        for (const k of ['steps', 'sampler', 'seed', 'scale', 'cfg_rescale']) {
          if (obj[k] !== undefined) state.generationParams.push([k, String(obj[k])]);
        }
        return 'ai-prompt';
      }
    } catch {
      // ignore non-JSON comment
    }
  }

  if (lowerKey === 'description' && trimmed.length > 0) {
    if (/Job ID:|--v\s+\d|--ar\s+\d+:\d+|--stylize|--chaos/i.test(trimmed)) {
      state.generators.add('Midjourney');
      if (!state.positivePrompt) {
        state.positivePrompt = trimmed;
        state.hasPrompt = true;
      }
      return 'ai-prompt';
    }
    if (state.generators.has('NovelAI') && !state.positivePrompt) {
      state.positivePrompt = trimmed;
      state.hasPrompt = true;
      return 'ai-prompt';
    }
  }

  // 6. C2PA reference inside XMP
  if (/c2pa|dcterms:provenance|contentcredentials/i.test(trimmed)) {
    state.hasC2pa = true;
    const hints = detectC2paClaimHints(trimmed);
    for (const g of hints.generators) state.generators.add(g);
    if (!state.c2paSummary) state.c2paSummary = hints.summary;
    return 'c2pa';
  }

  // 7. XMP CreatorTool check
  if (lowerKey.includes('xmp')) {
    const toolMatch = trimmed.match(/<xmp:CreatorTool>([^<]+)<\/xmp:CreatorTool>/i);
    if (toolMatch && !state.software) {
      state.software = toolMatch[1].trim();
    }
    return 'exif';
  }

  if (lowerKey === 'usercomment') {
    return 'exif';
  }

  return 'other';
}

export async function inspectAiImageMetadata(
  input: File | Blob,
  filename = '',
  signal?: AbortSignal
): Promise<AiMetadataReport> {
  if (signal?.aborted) throw new Error('ABORTED');
  const bytes = await readBlobBytes(input);
  if (signal?.aborted) throw new Error('ABORTED');
  const resolvedName = filename || (input instanceof File ? input.name : '');
  const format = detectImageFormat(bytes, input.type, resolvedName);

  const container = containerInfo(bytes, format);
  const needsOrientationBake = container.orientation !== 1;
  const isLosslessSupported = !needsOrientationBake && ['png', 'webp', 'jpeg'].includes(format);
  const { inspectPixels } = await import('./pixelPrivacy');
  const pixels = await inspectPixels(input, format, container, signal);
  if (signal?.aborted) throw new Error('ABORTED');

  const rawChunks: MetadataChunkEntry[] = [];
  const state = {
    generators: new Set<string>(),
    hasPrompt: false,
    hasWorkflow: false,
    hasC2pa: false,
    hasAigc: false,
    positivePrompt: undefined as string | undefined,
    negativePrompt: undefined as string | undefined,
    generationParams: [] as Array<[string, string]>,
    comfyNodeCount: undefined as number | undefined,
    comfyWorkflowJson: undefined as string | undefined,
    comfyPromptJson: undefined as string | undefined,
    c2paSummary: undefined as string | undefined,
    aigcSummary: undefined as string | undefined,
    software: undefined as string | undefined,
  };

  let chunkSeq = 0;
  let totalMetadataBytes = 0;
  const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);

  // --- 1. Container-native binary scanning ---
  if (format === 'png' && bytes.length >= 8 && matchBytesAt(bytes, 0, PNG_SIG)) {
    let offset = 8;
    while (offset + 12 <= bytes.length) {
      const length = view.getUint32(offset, false);
      const chunkEnd = offset + 12 + length;
      if (chunkEnd > bytes.length) break;

      const type = readAscii(bytes, offset + 4, 4);
      const payload = bytes.subarray(offset + 8, offset + 8 + length);

      if (STRIP_PNG_CHUNKS.has(type)) {
        totalMetadataBytes += 12 + length;

        if (type === 'tEXt') {
          const nul = payload.indexOf(0);
          const key = nul >= 0 ? decodeLatin1(payload.subarray(0, nul)) : 'tEXt';
          const text = nul >= 0 ? decodeLatin1(payload.subarray(nul + 1)) : decodeLatin1(payload);
          const category = inspectTextPayload(key, text, state);
          rawChunks.push({
            id: `png-${chunkSeq++}`,
            container: 'PNG',
            chunkType: 'tEXt',
            key,
            sizeBytes: 12 + length,
            category,
            preview: sanitizePreview(text),
          });
        } else if (type === 'iTXt') {
          const nul1 = payload.indexOf(0);
          const key = nul1 >= 0 ? decodeLatin1(payload.subarray(0, nul1)) : 'iTXt';
          let text = '';
          if (nul1 >= 0 && nul1 + 3 <= payload.length) {
            const compFlag = payload[nul1 + 1];
            const nul2 = payload.indexOf(0, nul1 + 3);
            const nul3 = nul2 >= 0 ? payload.indexOf(0, nul2 + 1) : -1;
            const rawTextBytes = nul3 >= 0 ? payload.subarray(nul3 + 1) : payload.subarray(nul1 + 3);
            if (compFlag === 1) {
              const inflated = await inflateZlibSafe(rawTextBytes);
              text = inflated ? utf8Decoder.decode(inflated) : `[Compressed iTXt ${rawTextBytes.length} B]`;
            } else {
              text = utf8Decoder.decode(rawTextBytes);
            }
          }
          const category = inspectTextPayload(key, text, state);
          rawChunks.push({
            id: `png-${chunkSeq++}`,
            container: 'PNG',
            chunkType: 'iTXt',
            key,
            sizeBytes: 12 + length,
            category,
            preview: sanitizePreview(text),
          });
        } else if (type === 'zTXt') {
          const nul = payload.indexOf(0);
          const key = nul >= 0 ? decodeLatin1(payload.subarray(0, nul)) : 'zTXt';
          const compBytes = nul >= 0 && nul + 2 <= payload.length ? payload.subarray(nul + 2) : new Uint8Array(0);
          const inflated = await inflateZlibSafe(compBytes);
          const text = inflated ? decodeLatin1(inflated) : `[Compressed zTXt ${compBytes.length} B]`;
          const category = inspectTextPayload(key, text, state);
          rawChunks.push({
            id: `png-${chunkSeq++}`,
            container: 'PNG',
            chunkType: 'zTXt',
            key,
            sizeBytes: 12 + length,
            category,
            preview: sanitizePreview(text),
          });
        } else if (type === 'caBX' || type === 'c2pa' || type === 'dSIG') {
          state.hasC2pa = true;
          const readable = extractReadableStrings(payload);
          const hints = detectC2paClaimHints(readable);
          for (const g of hints.generators) state.generators.add(g);
          state.c2paSummary = hints.summary;
          rawChunks.push({
            id: `png-${chunkSeq++}`,
            container: 'PNG',
            chunkType: type,
            key: type === 'dSIG' ? 'Digital Signature' : 'C2PA Content Credentials',
            sizeBytes: 12 + length,
            category: 'c2pa',
            preview: sanitizePreview(hints.summary),
          });
        } else if (type === 'eXIf') {
          rawChunks.push({
            id: `png-${chunkSeq++}`,
            container: 'PNG',
            chunkType: 'eXIf',
            key: 'Embedded EXIF',
            sizeBytes: 12 + length,
            category: 'exif',
            preview: `${length} B binary EXIF block`,
          });
        } else if (type === 'tIME') {
          rawChunks.push({
            id: `png-${chunkSeq++}`,
            container: 'PNG',
            chunkType: 'tIME',
            key: 'Last Modified Time',
            sizeBytes: 12 + length,
            category: 'other',
            preview: 'PNG modification timestamp',
          });
        }
      }

      offset = chunkEnd;
      if (type === 'IEND') {
        if (offset < bytes.length) {
          const trailingLen = bytes.length - offset;
          totalMetadataBytes += trailingLen;
          const trailingText = extractReadableStrings(bytes.subarray(offset), 4096);
          const cat = /c2pa|jumb/i.test(trailingText)
            ? 'c2pa'
            : /aigc|prompt|workflow/i.test(trailingText)
              ? 'aigc'
              : 'other';
          if (cat === 'c2pa') state.hasC2pa = true;
          if (cat === 'aigc') state.hasAigc = true;
          rawChunks.push({
            id: `png-${chunkSeq++}`,
            container: 'PNG',
            chunkType: 'Trailing',
            key: 'Post-IEND Data',
            sizeBytes: trailingLen,
            category: cat,
            preview: sanitizePreview(trailingText || `${trailingLen} B trailing bytes`),
          });
        }
        break;
      }
    }
  } else if (format === 'jpeg' && bytes.length >= 4 && bytes[0] === 0xff && bytes[1] === 0xd8) {
    let offset = 2;
    while (offset < bytes.length) {
      if (bytes[offset] !== 0xff) break;
      const markerStart = offset;
      while (offset < bytes.length && bytes[offset] === 0xff) offset++;
      if (offset >= bytes.length) break;
      const marker = bytes[offset++];

      if (marker === 0xd9) {
        if (offset < bytes.length) {
          const trailingLen = bytes.length - offset;
          totalMetadataBytes += trailingLen;
          const trailingText = extractReadableStrings(bytes.subarray(offset), 4096);
          rawChunks.push({
            id: `jpg-${chunkSeq++}`,
            container: 'JPEG',
            chunkType: 'Trailing',
            key: 'Post-EOI Data',
            sizeBytes: trailingLen,
            category: /c2pa|jumb/i.test(trailingText) ? 'c2pa' : 'other',
            preview: sanitizePreview(trailingText || `${trailingLen} B trailing bytes`),
          });
        }
        break;
      }
      if ((marker >= 0xd0 && marker <= 0xd7) || marker === 0x01) continue;
      if (offset + 2 > bytes.length) break;
      const segLen = (bytes[offset] << 8) | bytes[offset + 1];
      if (segLen < 2 || offset + segLen > bytes.length) break;
      const segEnd = offset + segLen;

      if (marker === 0xda) {
        let scanPos = segEnd;
        let nextMarkerOffset = -1;
        while (scanPos < bytes.length) {
          if (bytes[scanPos] !== 0xff) {
            scanPos++;
            continue;
          }
          const ffPos = scanPos;
          while (scanPos < bytes.length && bytes[scanPos] === 0xff) scanPos++;
          if (scanPos >= bytes.length) break;
          const code = bytes[scanPos];
          if (code === 0x00 || (code >= 0xd0 && code <= 0xd7)) {
            scanPos++;
            continue;
          }
          nextMarkerOffset = ffPos;
          break;
        }
        if (nextMarkerOffset === -1) break;
        offset = nextMarkerOffset;
        continue;
      }

      const payload = bytes.subarray(offset + 2, segEnd);
      const totalSegSize = segEnd - markerStart;

      if (marker === 0xe1) {
        totalMetadataBytes += totalSegSize;
        const head = readAscii(payload, 0, Math.min(40, payload.length));
        if (matchBytesAt(payload, 0, EXIF_HEADER)) {
          rawChunks.push({
            id: `jpg-${chunkSeq++}`,
            container: 'JPEG',
            chunkType: 'APP1',
            key: 'EXIF',
            sizeBytes: totalSegSize,
            category: 'exif',
            preview: `${payload.length} B EXIF metadata`,
          });
        } else if (head.startsWith('http://ns.adobe.com/xap/1.0/') || head.startsWith('http://ns.adobe.com/xmp/extension/')) {
          const nul = payload.indexOf(0);
          const xmlText = utf8Decoder.decode(nul >= 0 ? payload.subarray(nul + 1) : payload);
          const cat = inspectTextPayload('XML:com.adobe.xmp', xmlText, state);
          rawChunks.push({
            id: `jpg-${chunkSeq++}`,
            container: 'JPEG',
            chunkType: 'APP1',
            key: 'XMP',
            sizeBytes: totalSegSize,
            category: cat,
            preview: sanitizePreview(xmlText),
          });
        } else {
          const txt = extractReadableStrings(payload, 4096);
          const cat = inspectTextPayload('APP1', txt, state);
          rawChunks.push({
            id: `jpg-${chunkSeq++}`,
            container: 'JPEG',
            chunkType: 'APP1',
            key: 'Metadata',
            sizeBytes: totalSegSize,
            category: cat,
            preview: sanitizePreview(txt || `${payload.length} B binary`),
          });
        }
      } else if (marker === 0xe2 && !matchBytesAt(payload, 0, ICC_SIGNATURE)) {
        totalMetadataBytes += totalSegSize;
        rawChunks.push({
          id: `jpg-${chunkSeq++}`,
          container: 'JPEG',
          chunkType: 'APP2',
          key: 'Non-ICC Metadata',
          sizeBytes: totalSegSize,
          category: 'other',
          preview: sanitizePreview(extractReadableStrings(payload, 2048) || `${payload.length} B binary`),
        });
      } else if (marker === 0xeb) {
        totalMetadataBytes += totalSegSize;
        const readable = extractReadableStrings(payload);
        const isC2pa = /jumb|c2pa|ContentCredentials|OpenAI|Firefly|trainedAlgorithmicMedia/i.test(readable) || readAscii(payload, 0, 2) === 'JP';
        if (isC2pa) {
          state.hasC2pa = true;
          const hints = detectC2paClaimHints(readable);
          for (const g of hints.generators) state.generators.add(g);
          state.c2paSummary = hints.summary;
        }
        rawChunks.push({
          id: `jpg-${chunkSeq++}`,
          container: 'JPEG',
          chunkType: 'APP11',
          key: isC2pa ? 'C2PA / JUMBF' : 'APP11 Metadata',
          sizeBytes: totalSegSize,
          category: isC2pa ? 'c2pa' : 'other',
          preview: sanitizePreview(isC2pa ? state.c2paSummary || readable : readable || `${payload.length} B binary`),
        });
      } else if (marker === 0xed) {
        totalMetadataBytes += totalSegSize;
        rawChunks.push({
          id: `jpg-${chunkSeq++}`,
          container: 'JPEG',
          chunkType: 'APP13',
          key: 'IPTC / Photoshop',
          sizeBytes: totalSegSize,
          category: 'exif',
          preview: sanitizePreview(extractReadableStrings(payload, 2048) || `${payload.length} B IPTC`),
        });
      } else if (marker >= 0xe3 && marker <= 0xef && marker !== 0xee) {
        totalMetadataBytes += totalSegSize;
        rawChunks.push({
          id: `jpg-${chunkSeq++}`,
          container: 'JPEG',
          chunkType: `APP${marker - 0xe0}`,
          key: 'Application Segment',
          sizeBytes: totalSegSize,
          category: 'other',
          preview: sanitizePreview(extractReadableStrings(payload, 2048) || `${payload.length} B`),
        });
      } else if (marker === 0xfe) {
        totalMetadataBytes += totalSegSize;
        const comment = utf8Decoder.decode(payload);
        const cat = inspectTextPayload('Comment', comment, state);
        rawChunks.push({
          id: `jpg-${chunkSeq++}`,
          container: 'JPEG',
          chunkType: 'COM',
          key: 'Comment',
          sizeBytes: totalSegSize,
          category: cat,
          preview: sanitizePreview(comment),
        });
      }

      offset = segEnd;
    }
  } else if (
    format === 'webp' &&
    bytes.length >= 12 &&
    readAscii(bytes, 0, 4) === 'RIFF' &&
    readAscii(bytes, 8, 4) === 'WEBP'
  ) {
    const declaredRiffSize = view.getUint32(4, true);
    const riffEnd = Math.min(bytes.length, 8 + declaredRiffSize);
    let offset = 12;
    while (offset + 8 <= riffEnd) {
      const type = readAscii(bytes, offset, 4);
      const chunkSize = view.getUint32(offset + 4, true);
      const paddedEnd = offset + 8 + chunkSize + (chunkSize & 1);
      if (paddedEnd > bytes.length) break;

      if (!KEEP_WEBP_CHUNKS.has(type)) {
        const payload = bytes.subarray(offset + 8, offset + 8 + chunkSize);
        const totalChunkSize = paddedEnd - offset;
        totalMetadataBytes += totalChunkSize;

        if (type === 'XMP ') {
          const xmlText = utf8Decoder.decode(payload);
          const cat = inspectTextPayload('XML:com.adobe.xmp', xmlText, state);
          rawChunks.push({
            id: `webp-${chunkSeq++}`,
            container: 'WebP',
            chunkType: 'XMP',
            key: 'WebP XMP',
            sizeBytes: totalChunkSize,
            category: cat,
            preview: sanitizePreview(xmlText),
          });
        } else if (type === 'C2PA' || type === 'JUMB') {
          state.hasC2pa = true;
          const readable = extractReadableStrings(payload);
          const hints = detectC2paClaimHints(readable);
          for (const g of hints.generators) state.generators.add(g);
          state.c2paSummary = hints.summary;
          rawChunks.push({
            id: `webp-${chunkSeq++}`,
            container: 'WebP',
            chunkType: type.trim(),
            key: 'C2PA Content Credentials',
            sizeBytes: totalChunkSize,
            category: 'c2pa',
            preview: sanitizePreview(hints.summary),
          });
        } else if (type === 'EXIF') {
          rawChunks.push({
            id: `webp-${chunkSeq++}`,
            container: 'WebP',
            chunkType: 'EXIF',
            key: 'WebP EXIF',
            sizeBytes: totalChunkSize,
            category: 'exif',
            preview: `${chunkSize} B EXIF metadata`,
          });
        } else {
          const readable = extractReadableStrings(payload, 2048);
          const cat = inspectTextPayload(type.trim(), readable, state);
          rawChunks.push({
            id: `webp-${chunkSeq++}`,
            container: 'WebP',
            chunkType: type.trim() || 'META',
            key: 'Custom Chunk',
            sizeBytes: totalChunkSize,
            category: cat,
            preview: sanitizePreview(readable || `${chunkSize} B`),
          });
        }
      }
      offset = paddedEnd;
    }

    if (bytes.length > riffEnd) {
      const trailingLen = bytes.length - riffEnd;
      totalMetadataBytes += trailingLen;
      rawChunks.push({
        id: `webp-${chunkSeq++}`,
        container: 'WebP',
        chunkType: 'Trailing',
        key: 'Post-RIFF Data',
        sizeBytes: trailingLen,
        category: 'other',
        preview: `${trailingLen} B trailing bytes`,
      });
    }
  } else {
    // AVIF or other container: lightweight signature check
    const headText = extractReadableStrings(bytes, Math.min(bytes.length, 64 * 1024));
    if (/c2pa|jumb|ContentCredentials/i.test(headText)) {
      state.hasC2pa = true;
      const hints = detectC2paClaimHints(headText);
      for (const g of hints.generators) state.generators.add(g);
      state.c2paSummary = hints.summary;
      rawChunks.push({
        id: `other-${chunkSeq++}`,
        container: format === 'avif' ? 'AVIF' : 'EXIF',
        chunkType: 'C2PA',
        key: 'C2PA / JUMBF Box',
        sizeBytes: 0,
        category: 'c2pa',
        preview: sanitizePreview(hints.summary),
      });
    }
    if (/trainedAlgorithmicMedia|"AIGC"|"ContentProducer"/i.test(headText)) {
      inspectTextPayload('AIGC', headText, state);
      rawChunks.push({
        id: `other-${chunkSeq++}`,
        container: format === 'avif' ? 'AVIF' : 'EXIF',
        chunkType: 'AIGC',
        key: 'AIGC / XMP Metadata',
        sizeBytes: 0,
        category: 'aigc',
        preview: sanitizePreview(state.aigcSummary || 'AIGC Metadata'),
      });
    }
  }

  // --- 2. Deep EXIF/XMP/IPTC scan via safeExifrParse (catches JPEG/WebP/PNG-eXIf SD UserComment & ComfyUI EXIF fields!) ---
  if (signal?.aborted) throw new Error('ABORTED');
  let exifTagCount = 0;
  try {
    const allTags = await safeExifrParse(bytes, {
      ihdr: false,
      jfif: false,
      icc: false,
      tiff: true,
      exif: true,
      gps: true,
      iptc: true,
      xmp: true,
      userComment: true,
    });

    if (allTags) {
      const record = allTags;
      const keys = Object.keys(record).filter(
        (k) => k !== 'errors' && record[k] !== undefined && record[k] !== null
      );
      exifTagCount = keys.length;

      // SD WebUI / ComfyUI / Forge frequently store full prompt or JSON inside EXIF UserComment,
      // while phone cameras (Xiaomi / Samsung / Huawei) store benign telemetry or copyright text.
      // Note: exifr@7 exposes EXIF tag 0x9286 as `record.userComment` (lowercase) when `userComment: true`.
      const commentText = decodeExifUserComment(record.UserComment ?? record.userComment);
      if (commentText) {
        const cat = inspectTextPayload('UserComment', commentText, state);
        if (cat === 'ai-prompt' || cat === 'ai-workflow' || cat === 'aigc' || cat === 'c2pa') {
          rawChunks.push({
            id: `exif-${chunkSeq++}`,
            container: 'EXIF',
            chunkType: 'UserComment',
            key: 'EXIF UserComment',
            sizeBytes: commentText.length,
            category: cat,
            preview: sanitizePreview(commentText),
          });
        }
      }

      for (const field of ['ImageDescription', 'Make', 'Model', 'Software', 'CreatorTool', 'XPComment']) {
        const val = record[field];
        if (!val) continue;
        const textVal = typeof val === 'string' ? val.trim() : decodeExifUserComment(val);
        if (!textVal) continue;
        // ComfyUI saves "Prompt: {...}" in Make and "Workflow: {...}" in ImageDescription for JPEG/WebP!
        if (/^Workflow:\s*\{/i.test(textVal)) {
          const jsonBody = textVal.replace(/^Workflow:\s*/i, '');
          inspectTextPayload('workflow', jsonBody, state);
        } else if (/^Prompt:\s*\{/i.test(textVal)) {
          const jsonBody = textVal.replace(/^Prompt:\s*/i, '');
          inspectTextPayload('prompt', jsonBody, state);
        } else {
          inspectTextPayload(field, textVal, state);
        }
      }

      if (typeof record.Software === 'string' && !state.software) {
        state.software = record.Software.trim();
      }
      if (typeof record.DigitalSourceType === 'string' && /algorithmic/i.test(record.DigitalSourceType)) {
        state.hasAigc = true;
        if (!state.aigcSummary) state.aigcSummary = `DigitalSourceType: ${record.DigitalSourceType}`;
      }
    }
  } catch {
    // Ignore exifr parse failures on non-EXIF binaries
  }

  const hasAiMetadata =
    state.hasPrompt ||
    state.hasWorkflow ||
    state.hasC2pa ||
    state.hasAigc ||
    state.generators.size > 0;

  const hasExifOrOther =
    exifTagCount > 0 ||
    rawChunks.some((c) => c.category === 'exif' || c.category === 'other');

  const isClean = rawChunks.length === 0 && exifTagCount === 0 && !!pixels && !pixels.signatures.length;

  return {
    format,
    isLosslessSupported,
    needsOrientationBake,
    isClean,
    pixels,
    container,
    hasAiMetadata: hasAiMetadata || !!pixels?.signatures.length,
    hasPrompt: state.hasPrompt,
    hasWorkflow: state.hasWorkflow,
    hasC2pa: state.hasC2pa,
    hasAigcDeclaration: state.hasAigc,
    hasExifOrOther,
    detectedGenerators: Array.from(state.generators),
    positivePrompt: state.positivePrompt,
    negativePrompt: state.negativePrompt,
    generationParams: state.generationParams,
    comfyNodeCount: state.comfyNodeCount,
    comfyWorkflowJson: state.comfyWorkflowJson,
    comfyPromptJson: state.comfyPromptJson,
    c2paSummary: state.c2paSummary,
    aigcSummary: state.aigcSummary,
    software: state.software,
    totalMetadataBytes,
    exifTagCount,
    rawChunks,
  };
}
