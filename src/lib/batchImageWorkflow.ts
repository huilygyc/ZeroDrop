import { savePreference } from '../lib/preferences';
import { encodeUpngCore } from './compute.worker';
import { toOwnedArrayBuffer, upngEncodeAsync, WORKER_UNAVAILABLE_ERR } from './computeWorkerClient';
import { isCompletePng } from './pngIntegrity';
import { getBaseName, getFileExtension, sanitizeFilename } from './format';
import { detectImageFormat, scrubImageMetadata } from './metadataScrubber';
import { scrubWorkflowPng, type PngPrivacyCheck } from './pixelPrivacy';
import type { ScanFilterId } from './documentScanner';
import type { WatermarkPolarity } from './watermarkRemoverCore';

export type WorkflowStepType =
  | 'resize'
  | 'crop'
  | 'rotate'
  | 'flip'
  | 'aiBgRemove'
  | 'fillBackground'
  | 'mockup'
  | 'adjust'
  | 'docEnhance'
  | 'border'
  | 'watermark'
  | 'autoWatermarkRemove'
  | 'privacyBlur'
  | 'stripMetadata'
  | 'compress'
  | 'convert'
  | 'rename';

export type GradientPresetId =
  | 'cobalt'
  | 'iris'
  | 'dawn'
  | 'emerald'
  | 'obsidian'
  | 'pearl';

export const WORKFLOW_GRADIENTS: ReadonlyArray<{
  id: GradientPresetId;
  zh: string;
  en: string;
  stops: readonly [string, string];
}> = [
  { id: 'cobalt', zh: '钴海蓝', en: 'Cobalt', stops: ['#2563EB', '#06B6D4'] },
  { id: 'iris', zh: '极光紫', en: 'Iris', stops: ['#6366F1', '#EC4899'] },
  { id: 'dawn', zh: '暖阳橙', en: 'Dawn', stops: ['#F43F5E', '#FB923C'] },
  { id: 'emerald', zh: '翡翠绿', en: 'Emerald', stops: ['#059669', '#34D399'] },
  { id: 'obsidian', zh: '深空灰', en: 'Obsidian', stops: ['#0F172A', '#334155'] },
  { id: 'pearl', zh: '珠光白', en: 'Pearl', stops: ['#F8FAFC', '#CBD5E1'] },
] as const;

export interface ResizeStep {
  id: string;
  type: 'resize';
  enabled: boolean;
  mode: 'max-edge' | 'max-width' | 'fit-box' | 'cover-box' | 'percent';
  width: number;
  height: number;
  percent: number;
  noUpscale: boolean;
  bgColor: string;
}

export interface CropStep {
  id: string;
  type: 'crop';
  enabled: boolean;
  ratio: '1:1' | '4:3' | '3:4' | '16:9' | '9:16' | '3:2' | '2:3';
}

export interface RotateStep {
  id: string;
  type: 'rotate';
  enabled: boolean;
  angle: 90 | 180 | 270;
}

export interface FlipStep {
  id: string;
  type: 'flip';
  enabled: boolean;
  direction: 'horizontal' | 'vertical' | 'both';
}

export interface AiBgRemoveStep {
  id: string;
  type: 'aiBgRemove';
  enabled: boolean;
  model: 'isnet_quint8' | 'isnet_fp16';
}

export interface FillBackgroundStep {
  id: string;
  type: 'fillBackground';
  enabled: boolean;
  mode: 'solid' | 'gradient';
  color: string;
  gradientId: GradientPresetId;
}

export interface MockupStep {
  id: string;
  type: 'mockup';
  enabled: boolean;
  gradientId: GradientPresetId;
  paddingPct: number; // 6 .. 22
  radiusPx: number; // 0 .. 32
  shadow: boolean;
  macChrome: boolean;
}

export type AdjustPresetId = 'custom' | 'fresh' | 'film' | 'vivid' | 'bw' | 'vintage';

export interface AdjustStep {
  id: string;
  type: 'adjust';
  enabled: boolean;
  preset: AdjustPresetId;
  brightness: number; // -50 .. +50
  contrast: number; // -50 .. +50
  saturation: number; // -100 .. +100
  grayscale: boolean;
  sharpen: number; // 0 .. 100
}

export interface DocEnhanceStep {
  id: string;
  type: 'docEnhance';
  enabled: boolean;
  filter: Exclude<ScanFilterId, 'original'>;
  strength: number; // 30 .. 100
}

export interface BorderStep {
  id: string;
  type: 'border';
  enabled: boolean;
  style: 'uniform' | 'polaroid';
  paddingPct: number; // 2 .. 20
  bgColor: string;
  radiusPct: number; // 0 .. 25
}

export interface WatermarkStep {
  id: string;
  type: 'watermark';
  enabled: boolean;
  text: string;
  mode: 'corner' | 'tile';
  position: 'br' | 'bl' | 'tr' | 'tl' | 'center';
  fontSizePct: number; // 1.5 .. 8
  color: string;
  opacity: number; // 0.08 .. 1.0
  angle: number; // -45 .. 45
}

export interface AutoWatermarkRemoveStep {
  id: string;
  type: 'autoWatermarkRemove';
  enabled: boolean;
  polarity: WatermarkPolarity;
  sensitivity: number; // 0.35 .. 0.95
}

export interface PrivacyBlurStep {
  id: string;
  type: 'privacyBlur';
  enabled: boolean;
  region: 'top-bar' | 'bottom-bar' | 'top-and-bottom' | 'full';
  style: 'mosaic' | 'blur' | 'solid';
  sizePct: number; // 5 .. 35
  intensity: number; // 6 .. 36
}

export interface StripMetadataStep {
  id: string;
  type: 'stripMetadata';
  enabled: boolean;
}

export interface CompressStep {
  id: string;
  type: 'compress';
  enabled: boolean;
  quality: number; // 0.40 .. 1.00
  pngCompress: boolean;
  maxSizeKb: number; // 0 = unlimited
}

export type WorkflowOutputFormat = 'original' | 'image/webp' | 'image/jpeg' | 'image/png';

export interface ConvertStep {
  id: string;
  type: 'convert';
  enabled: boolean;
  format: WorkflowOutputFormat;
}

export interface RenameStep {
  id: string;
  type: 'rename';
  enabled: boolean;
  mode: 'keep' | 'prefix-suffix' | 'template';
  prefix: string;
  suffix: string;
  template: string;
}

export type StepRule =
  | { field: 'format'; op: 'is' | 'not'; value: string }
  | { field: 'width' | 'height' | 'edge' | 'size'; op: 'gt' | 'lt' | 'eq'; value: number };

export type WorkflowStep = { rules?: StepRule[] } & (
  | ResizeStep
  | CropStep
  | RotateStep
  | FlipStep
  | AiBgRemoveStep
  | FillBackgroundStep
  | MockupStep
  | AdjustStep
  | DocEnhanceStep
  | BorderStep
  | WatermarkStep
  | AutoWatermarkRemoveStep
  | PrivacyBlurStep
  | StripMetadataStep
  | CompressStep
  | ConvertStep
  | RenameStep);

export interface SavedWorkflowPreset {
  id: string;
  name: string;
  nameEn?: string;
  description?: string;
  descriptionEn?: string;
  builtIn?: boolean;
  lastUsedAt?: number;
  updatedAt?: number;
  steps: WorkflowStep[];
}

export const MAX_STEGO_SCAN_PIXELS = 16_777_216;

export type BatchPngPrivacyStatus = PngPrivacyCheck | 'skipped-limit';

export interface BatchImageOutput {
  blob: Blob;
  filename: string;
  width: number;
  height: number;
  originalWidth: number;
  originalHeight: number;
  originalSize: number;
  outputSize: number;
  mime: string;
  losslessPassThrough: boolean;
  pngPrivacy?: BatchPngPrivacyStatus;
  skippedHeavySteps?: boolean;
}

export interface WorkflowRunOptions {
  /** Cache heavy step intermediate canvases/blobs across live-preview tweaks */
  heavyCache?: Map<string, Blob>;
  /** Cache key prefix for the source file (e.g. item.id) */
  fileKey?: string;
  /** When true, skip uncached heavy ML/CV steps during automatic preview (returns skippedHeavySteps=true) */
  skipUncachedHeavy?: boolean;
  /** Allow stripping container metadata only when a static PNG exceeds 16.7MP in strip-only pipelines */
  allowSkipLargeStego?: boolean;
  /** Optional progress callback for heavy steps like local AI cutout */
  onStepProgress?: (stageText: string, percent?: number) => void;
  locale?: 'zh' | 'en';
}

const PNG_SCRUB_META = new WeakMap<Blob, { lossless: boolean; check: PngPrivacyCheck }>();

export const HEAVY_STEP_TYPES: ReadonlySet<WorkflowStepType> = new Set([
  'aiBgRemove',
  'autoWatermarkRemove',
]);

export const SINGLETON_STEP_TYPES: ReadonlySet<WorkflowStepType> = new Set([
  'stripMetadata',
  'compress',
  'convert',
  'rename',
]);

export function makeStepId(type: WorkflowStepType): string {
  return `${type}-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 6)}`;
}

export function createDefaultStep(type: WorkflowStepType): WorkflowStep {
  const id = makeStepId(type);
  switch (type) {
    case 'resize':
      return {
        id,
        type: 'resize',
        enabled: true,
        mode: 'max-edge',
        width: 1600,
        height: 1600,
        percent: 80,
        noUpscale: true,
        bgColor: '#FFFFFF',
      };
    case 'crop':
      return {
        id,
        type: 'crop',
        enabled: true,
        ratio: '1:1',
      };
    case 'rotate':
      return {
        id,
        type: 'rotate',
        enabled: true,
        angle: 90,
      };
    case 'flip':
      return {
        id,
        type: 'flip',
        enabled: true,
        direction: 'horizontal',
      };
    case 'aiBgRemove':
      return {
        id,
        type: 'aiBgRemove',
        enabled: true,
        model: 'isnet_quint8',
      };
    case 'fillBackground':
      return {
        id,
        type: 'fillBackground',
        enabled: true,
        mode: 'solid',
        color: '#FFFFFF',
        gradientId: 'cobalt',
      };
    case 'mockup':
      return {
        id,
        type: 'mockup',
        enabled: true,
        gradientId: 'iris',
        paddingPct: 12,
        radiusPx: 18,
        shadow: true,
        macChrome: true,
      };
    case 'adjust':
      return {
        id,
        type: 'adjust',
        enabled: true,
        preset: 'fresh',
        brightness: 6,
        contrast: 8,
        saturation: 10,
        grayscale: false,
        sharpen: 15,
      };
    case 'docEnhance':
      return {
        id,
        type: 'docEnhance',
        enabled: true,
        filter: 'magic',
        strength: 65,
      };
    case 'border':
      return {
        id,
        type: 'border',
        enabled: true,
        style: 'uniform',
        paddingPct: 6,
        bgColor: '#FFFFFF',
        radiusPct: 3,
      };
    case 'watermark':
      return {
        id,
        type: 'watermark',
        enabled: true,
        text: '@ZeroDrop',
        mode: 'corner',
        position: 'br',
        fontSizePct: 3,
        color: '#FFFFFF',
        opacity: 0.65,
        angle: -25,
      };
    case 'autoWatermarkRemove':
      return {
        id,
        type: 'autoWatermarkRemove',
        enabled: true,
        polarity: 'auto',
        sensitivity: 0.68,
      };
    case 'privacyBlur':
      return {
        id,
        type: 'privacyBlur',
        enabled: true,
        region: 'bottom-bar',
        style: 'mosaic',
        sizePct: 14,
        intensity: 16,
      };
    case 'stripMetadata':
      return {
        id,
        type: 'stripMetadata',
        enabled: true,
      };
    case 'compress':
      return {
        id,
        type: 'compress',
        enabled: true,
        quality: 0.84,
        pngCompress: true,
        maxSizeKb: 0,
      };
    case 'convert':
      return {
        id,
        type: 'convert',
        enabled: true,
        format: 'image/webp',
      };
    case 'rename':
      return {
        id,
        type: 'rename',
        enabled: true,
        mode: 'template',
        prefix: '',
        suffix: '_edited',
        template: '{name}_{index:02}',
      };
  }
}

export const ADJUST_PRESET_VALUES: Record<
  Exclude<AdjustPresetId, 'custom'>,
  {
    zh: string;
    en: string;
    brightness: number;
    contrast: number;
    saturation: number;
    grayscale: boolean;
    sharpen: number;
  }
> = {
  fresh: {
    zh: '清新通透',
    en: 'Fresh',
    brightness: 6,
    contrast: 8,
    saturation: 10,
    grayscale: false,
    sharpen: 15,
  },
  film: {
    zh: '柔和胶片',
    en: 'Film',
    brightness: 3,
    contrast: 14,
    saturation: -12,
    grayscale: false,
    sharpen: 10,
  },
  vivid: {
    zh: '鲜艳饱满',
    en: 'Vivid',
    brightness: 4,
    contrast: 15,
    saturation: 28,
    grayscale: false,
    sharpen: 22,
  },
  bw: {
    zh: '高对比黑白',
    en: 'B&W Crisp',
    brightness: 4,
    contrast: 22,
    saturation: 0,
    grayscale: true,
    sharpen: 20,
  },
  vintage: {
    zh: '低饱和复古',
    en: 'Vintage',
    brightness: -4,
    contrast: -6,
    saturation: -35,
    grayscale: false,
    sharpen: 0,
  },
};

// These templates belong to the picker only. A new editor always starts empty.
export const DEFAULT_STARTER_WORKFLOWS: SavedWorkflowPreset[] = [
  {
    id: 'builtin-ecom-cutout',
    name: 'AI 抠图换白底 · 电商主图',
    nameEn: 'AI Cutout + White BG (E-Commerce)',
    description: '1:1 居中裁剪 + AI 本地抠图 + 填充纯白底 + 1200px 限边',
    descriptionEn: '1:1 crop + local AI cutout + pure white background + 1200px square',
    builtIn: true,
    steps: [
      { id: 'ec-crop', type: 'crop', enabled: true, ratio: '1:1' },
      { id: 'ec-ai', type: 'aiBgRemove', enabled: true, model: 'isnet_quint8' },
      {
        id: 'ec-bg',
        type: 'fillBackground',
        enabled: true,
        mode: 'solid',
        color: '#FFFFFF',
        gradientId: 'cobalt',
      },
      {
        id: 'ec-resize',
        type: 'resize',
        enabled: true,
        mode: 'max-edge',
        width: 1200,
        height: 1200,
        percent: 100,
        noUpscale: true,
        bgColor: '#FFFFFF',
      },
      { id: 'ec-convert', type: 'convert', enabled: true, format: 'image/jpeg' },
      { id: 'ec-compress', type: 'compress', enabled: true, quality: 0.9, pngCompress: true, maxSizeKb: 500 },
      { id: 'ec-rename', type: 'rename', enabled: true, mode: 'template', prefix: '', suffix: '', template: 'sku_{index:03}' },
    ],
  },
  {
    id: 'builtin-social-pack',
    name: '小红书 / 公众号配图',
    nameEn: 'Social 3:4 + Watermark',
    description: '3:4 竖图裁剪 + 限宽 1242px + 角落水印 + WebP 压缩',
    descriptionEn: '3:4 portrait crop + 1242px width + corner watermark + WebP',
    builtIn: true,
    steps: [
      { id: 'sp-crop', type: 'crop', enabled: true, ratio: '3:4' },
      {
        id: 'sp-resize',
        type: 'resize',
        enabled: true,
        mode: 'max-width',
        width: 1242,
        height: 1660,
        percent: 100,
        noUpscale: true,
        bgColor: '#FFFFFF',
      },
      {
        id: 'sp-wm',
        type: 'watermark',
        enabled: true,
        text: '@ZeroDrop',
        mode: 'corner',
        position: 'br',
        fontSizePct: 3,
        color: '#FFFFFF',
        opacity: 0.65,
        angle: -20,
      },
      { id: 'sp-strip', type: 'stripMetadata', enabled: true },
      { id: 'sp-convert', type: 'convert', enabled: true, format: 'image/webp' },
      { id: 'sp-compress', type: 'compress', enabled: true, quality: 0.86, pngCompress: true, maxSizeKb: 0 },
    ],
  },
  {
    id: 'builtin-screenshot-showcase',
    name: '批量截图套壳美化',
    nameEn: 'Batch Screenshot Mockup',
    description: 'macOS 渐变套壳 + 柔和阴影 + 限制长边 1920px',
    descriptionEn: 'Studio gradient canvas + macOS chrome + shadow + 1920px max edge',
    builtIn: true,
    steps: [
      {
        id: 'ss-mockup',
        type: 'mockup',
        enabled: true,
        gradientId: 'iris',
        paddingPct: 12,
        radiusPx: 18,
        shadow: true,
        macChrome: true,
      },
      {
        id: 'ss-resize',
        type: 'resize',
        enabled: true,
        mode: 'max-edge',
        width: 1920,
        height: 1920,
        percent: 100,
        noUpscale: true,
        bgColor: '#FFFFFF',
      },
      { id: 'ss-convert', type: 'convert', enabled: true, format: 'image/png' },
      { id: 'ss-compress', type: 'compress', enabled: true, quality: 0.92, pngCompress: true, maxSizeKb: 0 },
    ],
  },
  {
    id: 'builtin-doc-batch-clean',
    name: '笔记 / 讲义批量增白扫描',
    nameEn: 'Batch Document Scan Enhance',
    description: '超清增白去阴影（保红章蓝字）+ 限长边 2000px + 压缩',
    descriptionEn: 'Document shadow removal & crisp whitening + 2000px + JPEG compress',
    builtIn: true,
    steps: [
      { id: 'doc-enh', type: 'docEnhance', enabled: true, filter: 'magic', strength: 68 },
      {
        id: 'doc-resize',
        type: 'resize',
        enabled: true,
        mode: 'max-edge',
        width: 2000,
        height: 2000,
        percent: 100,
        noUpscale: true,
        bgColor: '#FFFFFF',
      },
      { id: 'doc-convert', type: 'convert', enabled: true, format: 'image/jpeg' },
      { id: 'doc-compress', type: 'compress', enabled: true, quality: 0.85, pngCompress: true, maxSizeKb: 0 },
      { id: 'doc-rename', type: 'rename', enabled: true, mode: 'template', prefix: '', suffix: '', template: 'scan_{index:03}' },
    ],
  },
  {
    id: 'builtin-ai-lossless-strip',
    name: '清除 AI 元数据与 PNG 隐写',
    nameEn: 'Remove AI metadata and PNG stealth data',
    description: '移除常规元数据，检测并清除静态 PNG 中已知的 Alpha 和 RGB 隐写标记。',
    descriptionEn: 'Remove standard metadata and known Alpha and RGB stealth payloads from still PNGs.',
    builtIn: true,
    steps: [{ id: 'ai-strip', type: 'stripMetadata', enabled: true }],
  },
];

const LEGACY_PRESETS_V2_KEY = 'zerodrop_batch_workflows_v2';
const WORKFLOWS_STORE_V3_KEY = 'zerodrop_batch_workflows_v3';

export function sortWorkflowsByRecent(list: SavedWorkflowPreset[]): SavedWorkflowPreset[] {
  return [...list].sort((a, b) => (b.lastUsedAt || 0) - (a.lastUsedAt || 0));
}

export function loadSavedWorkflows(): SavedWorkflowPreset[] {
  try {
    const rawV3 = localStorage.getItem(WORKFLOWS_STORE_V3_KEY);
    if (rawV3) {
      const parsed = JSON.parse(rawV3);
      if (Array.isArray(parsed)) {
        const valid = parsed.filter(
          (item): item is SavedWorkflowPreset =>
            Boolean(
              item &&
                typeof item.id === 'string' &&
                typeof item.name === 'string' &&
                Array.isArray(item.steps)
            )
        );
        // Refresh the old lossless-only description without renaming user edits.
        const strip = DEFAULT_STARTER_WORKFLOWS.find(w => w.id === 'builtin-ai-lossless-strip');
        return sortWorkflowsByRecent(valid.map(w =>
          strip && w.builtIn && w.id === strip.id && w.name === 'AI 制图无损去元数据'
            ? { ...w, name: strip.name, nameEn: strip.nameEn,
                description: strip.description, descriptionEn: strip.descriptionEn }
            : w
        ));
      }
    }
  } catch {
    // fall through to seed
  }

  // First launch or migration from v2: seed starter templates + migrate any v2 custom presets on top
  const now = Date.now();
  let migratedUser: SavedWorkflowPreset[] = [];
  try {
    const rawV2 = localStorage.getItem(LEGACY_PRESETS_V2_KEY);
    if (rawV2) {
      const parsed = JSON.parse(rawV2);
      if (Array.isArray(parsed)) {
        migratedUser = parsed
          .filter(
            (item): item is SavedWorkflowPreset =>
              Boolean(
                item &&
                  typeof item.id === 'string' &&
                  typeof item.name === 'string' &&
                  Array.isArray(item.steps)
              )
          )
          .map((item, idx) => ({
            ...item,
            builtIn: false,
            lastUsedAt: item.lastUsedAt || now - idx * 1000,
            updatedAt: item.updatedAt || now - idx * 1000,
          }));
      }
    }
  } catch {
    // ignore
  }

  const seededStarters: SavedWorkflowPreset[] = DEFAULT_STARTER_WORKFLOWS.map((p, idx) => ({
    ...p,
    steps: cloneSteps(p.steps),
    lastUsedAt: now - (migratedUser.length + idx + 1) * 60_000,
    updatedAt: now - (migratedUser.length + idx + 1) * 60_000,
  }));

  const combined = sortWorkflowsByRecent([...migratedUser, ...seededStarters]);
  saveSavedWorkflows(combined);
  return combined;
}

export function saveSavedWorkflows(workflows: SavedWorkflowPreset[]): boolean {
  try {
    savePreference(WORKFLOWS_STORE_V3_KEY, JSON.stringify(workflows));
  } catch {
    return false;
  }
  return true;
}

export function restoreMissingStarterWorkflows(
  current: SavedWorkflowPreset[]
): SavedWorkflowPreset[] {
  const existingIds = new Set(current.map((w) => w.id));
  const minTs = current.reduce(
    (min, w) => Math.min(min, w.lastUsedAt || Date.now()),
    Date.now()
  );
  const toAdd: SavedWorkflowPreset[] = [];
  DEFAULT_STARTER_WORKFLOWS.forEach((starter, idx) => {
    if (!existingIds.has(starter.id)) {
      toAdd.push({
        ...starter,
        steps: cloneSteps(starter.steps),
        lastUsedAt: minTs - (idx + 1) * 60_000,
        updatedAt: Date.now(),
      });
    }
  });
  const next = sortWorkflowsByRecent([...current, ...toAdd]);
  return next;
}

export function serializeStepsForCompare(steps: WorkflowStep[]): string {
  return JSON.stringify(
    steps.map((s) => {
      const { id: _ignore, ...rest } = s;
      return rest;
    })
  );
}

export function cloneSteps(steps: WorkflowStep[]): WorkflowStep[] {
  return steps.map((s) => ({
    ...s,
    ...(s.rules ? { rules: s.rules.map((r) => ({ ...r })) } : {}),
    id: makeStepId(s.type),
  }));
}

export function getStepSummary(step: WorkflowStep, locale: 'zh' | 'en'): string {
  const zh = locale === 'zh';
  switch (step.type) {
    case 'resize':
      if (step.mode === 'max-edge') return `${step.width} px`;
      if (step.mode === 'max-width') return zh ? `限宽 ${step.width} px` : `Max W ${step.width}px`;
      if (step.mode === 'percent') return `${step.percent}%`;
      if (step.mode === 'cover-box') return `${step.width}×${step.height} ${zh ? '裁切' : 'Cover'}`;
      return `${step.width}×${step.height} ${zh ? '适应' : 'Fit'}`;
    case 'crop':
      return step.ratio;
    case 'rotate':
      return `${step.angle}°`;
    case 'flip':
      return step.direction === 'horizontal'
        ? zh
          ? '左右'
          : 'Horizontal'
        : step.direction === 'vertical'
          ? zh
            ? '上下'
            : 'Vertical'
          : zh
            ? '左右 + 上下'
            : 'Both';
    case 'aiBgRemove':
      return step.model === 'isnet_fp16'
        ? zh
          ? '精细 · FP16'
          : 'HQ · FP16'
        : zh
          ? '快速 · Quint8'
          : 'Fast · Quint8';
    case 'fillBackground': {
      if (step.mode === 'solid') {
        const known: Record<string, string> = {
          '#FFFFFF': zh ? '纯白' : 'White',
          '#0F1115': zh ? '深黑' : 'Black',
          '#DC2626': zh ? '证件红' : 'ID Red',
          '#2563EB': zh ? '证件蓝' : 'ID Blue',
        };
        const label = known[step.color.toUpperCase()];
        return label ? `${label} ${step.color.toUpperCase()}` : step.color.toUpperCase();
      }
      const g = WORKFLOW_GRADIENTS.find((x) => x.id === step.gradientId);
      return `${zh ? '渐变' : 'Gradient'} · ${g ? (zh ? g.zh : g.en) : step.gradientId}`;
    }
    case 'mockup': {
      const g = WORKFLOW_GRADIENTS.find((x) => x.id === step.gradientId);
      const name = g ? (zh ? g.zh : g.en) : step.gradientId;
      return `${name}${step.macChrome ? ' · macOS' : ''}`;
    }
    case 'adjust': {
      if (step.preset !== 'custom') {
        const p = ADJUST_PRESET_VALUES[step.preset];
        return zh ? p.zh : p.en;
      }
      const parts: string[] = [];
      if (step.brightness !== 0) parts.push(`${zh ? '亮' : 'B'}${step.brightness > 0 ? '+' : ''}${step.brightness}`);
      if (step.contrast !== 0) parts.push(`${zh ? '对比' : 'C'}${step.contrast > 0 ? '+' : ''}${step.contrast}`);
      if (step.grayscale) parts.push(zh ? '黑白' : 'B&W');
      else if (step.saturation !== 0) parts.push(`${zh ? '饱和' : 'S'}${step.saturation > 0 ? '+' : ''}${step.saturation}`);
      if (step.sharpen > 0) parts.push(`${zh ? '锐化' : 'Sharp'} ${step.sharpen}`);
      return parts.length > 0 ? parts.join(' · ') : zh ? '原图参数' : 'Neutral';
    }
    case 'docEnhance': {
      const map: Record<DocEnhanceStep['filter'], { zh: string; en: string }> = {
        magic: { zh: '超清增白', en: 'Magic Enhance' },
        bw: { zh: '白底黑字', en: 'Crisp B&W' },
        photocopy: { zh: '试卷强对比', en: 'High Contrast' },
        gray: { zh: '灰度文档', en: 'Grayscale' },
        lighten: { zh: '柔和提亮', en: 'Soft Lighten' },
      };
      return `${zh ? map[step.filter].zh : map[step.filter].en} · ${step.strength}%`;
    }
    case 'border':
      return `${step.style === 'polaroid' ? (zh ? '拍立得' : 'Polaroid') : zh ? '均匀边框' : 'Uniform'} · ${step.paddingPct}%`;
    case 'watermark':
      return `${step.mode === 'tile' ? (zh ? '满屏斜纹' : 'Tiled') : zh ? '角落' : 'Corner'} · ${(step.text || '@ZeroDrop').slice(0, 14)}`;
    case 'autoWatermarkRemove': {
      const polMap: Record<WatermarkPolarity, { zh: string; en: string }> = {
        auto: { zh: '自动检测', en: 'Auto' },
        light: { zh: '浅色水印', en: 'Light' },
        dark: { zh: '深色水印', en: 'Dark' },
        color: { zh: '彩色水印', en: 'Color' },
      };
      return `${zh ? polMap[step.polarity].zh : polMap[step.polarity].en} · ${Math.round(step.sensitivity * 100)}%`;
    }
    case 'privacyBlur': {
      const regMap: Record<PrivacyBlurStep['region'], { zh: string; en: string }> = {
        'top-bar': { zh: '顶部栏', en: 'Top Bar' },
        'bottom-bar': { zh: '底部栏', en: 'Bottom Bar' },
        'top-and-bottom': { zh: '上下栏', en: 'Top & Bottom' },
        full: { zh: '全图', en: 'Full Image' },
      };
      const stMap: Record<PrivacyBlurStep['style'], { zh: string; en: string }> = {
        mosaic: { zh: '马赛克', en: 'Mosaic' },
        blur: { zh: '高斯模糊', en: 'Blur' },
        solid: { zh: '纯黑遮挡', en: 'Solid' },
      };
      const reg = zh ? regMap[step.region].zh : regMap[step.region].en;
      const st = zh ? stMap[step.style].zh : stMap[step.style].en;
      return step.region === 'full' ? `${reg} · ${st}` : `${reg} ${step.sizePct}% · ${st}`;
    }
    case 'stripMetadata':
      return zh ? 'EXIF / GPS + AI 标识' : 'EXIF / GPS + AI Tags';
    case 'compress': {
      const pct = Math.round(step.quality * 100);
      return step.maxSizeKb > 0
        ? zh
          ? `画质 ${pct}% · 限 ${step.maxSizeKb} KB`
          : `Q${pct}% · ≤${step.maxSizeKb} KB`
        : zh
          ? `画质 ${pct}%`
          : `Quality ${pct}%`;
    }
    case 'convert': {
      if (step.format === 'original') return zh ? '保持原格式' : 'Keep original';
      if (step.format === 'image/webp') return '→ WebP';
      if (step.format === 'image/jpeg') return '→ JPG';
      return '→ PNG';
    }
    case 'rename':
      if (step.mode === 'keep') return zh ? '保持原名' : 'Keep original';
      if (step.mode === 'prefix-suffix') {
        const pre = step.prefix || '';
        const suf = step.suffix || '';
        return `${pre}{name}${suf}` || '{name}';
      }
      return step.template || '{name}_{index:02}';
  }
}

function releaseCanvas(canvas: HTMLCanvasElement | null | undefined): void {
  if (!canvas) return;
  canvas.width = 0;
  canvas.height = 0;
}

function yieldFrame(): Promise<void> {
  return new Promise((resolve) => setTimeout(resolve, 0));
}

function clampByte(v: number): number {
  return v < 0 ? 0 : v > 255 ? 255 : Math.round(v);
}

async function decodeImageSource(
  blob: Blob
): Promise<{ source: CanvasImageSource; width: number; height: number; close: () => void }> {
  if (typeof createImageBitmap === 'function') {
    try {
      const bmp = await createImageBitmap(blob);
      return {
        source: bmp,
        width: bmp.width,
        height: bmp.height,
        close: () => bmp.close(),
      };
    } catch {
      // Fallback for older WebViews
    }
  }
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      el.onload = () => resolve(el);
      el.onerror = () => reject(new Error('Failed to decode image'));
      el.src = url;
    });
    return {
      source: img,
      width: img.naturalWidth || img.width,
      height: img.naturalHeight || img.height,
      close: () => {},
    };
  } finally {
    URL.revokeObjectURL(url);
  }
}

function parseRatio(ratio: CropStep['ratio']): number {
  const [a, b] = ratio.split(':').map(Number);
  return a > 0 && b > 0 ? a / b : 1;
}

function drawRoundedRectPath(
  ctx: CanvasRenderingContext2D,
  x: number,
  y: number,
  w: number,
  h: number,
  r: number
): void {
  const radius = Math.max(0, Math.min(r, w / 2, h / 2));
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h, radius);
  ctx.arcTo(x + w, y + h, x, y + h, radius);
  ctx.arcTo(x, y + h, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

function fillGradientRect(
  ctx: CanvasRenderingContext2D,
  w: number,
  h: number,
  gradientId: GradientPresetId
): void {
  const preset = WORKFLOW_GRADIENTS.find((g) => g.id === gradientId) || WORKFLOW_GRADIENTS[0];
  const grad = ctx.createLinearGradient(0, 0, w, h);
  grad.addColorStop(0, preset.stops[0]);
  grad.addColorStop(1, preset.stops[1]);
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, w, h);
}

function applyCropStep(src: HTMLCanvasElement, step: CropStep): HTMLCanvasElement {
  const targetRatio = parseRatio(step.ratio);
  const srcRatio = src.width / src.height;
  let sx = 0;
  let sy = 0;
  let sw = src.width;
  let sh = src.height;

  if (Math.abs(srcRatio - targetRatio) > 0.002) {
    if (srcRatio > targetRatio) {
      sw = Math.max(1, Math.round(src.height * targetRatio));
      sx = Math.floor((src.width - sw) / 2);
    } else {
      sh = Math.max(1, Math.round(src.width / targetRatio));
      sy = Math.floor((src.height - sh) / 2);
    }
  }

  const out = document.createElement('canvas');
  out.width = sw;
  out.height = sh;
  const ctx = out.getContext('2d');
  if (ctx) {
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, sx, sy, sw, sh, 0, 0, sw, sh);
  }
  return out;
}

function applyResizeStep(src: HTMLCanvasElement, step: ResizeStep): HTMLCanvasElement {
  const MAX_SIDE = 8192;
  const MAX_PIXELS = 33_554_432;
  const clampBox = (w: number, h: number): [number, number] => {
    let cw = Math.max(1, Math.min(MAX_SIDE, Math.round(w)));
    let ch = Math.max(1, Math.min(MAX_SIDE, Math.round(h)));
    if (cw * ch > MAX_PIXELS) {
      const s = Math.sqrt(MAX_PIXELS / (cw * ch));
      cw = Math.max(1, Math.floor(cw * s));
      ch = Math.max(1, Math.floor(ch * s));
    }
    return [cw, ch];
  };

  const sw = src.width;
  const sh = src.height;
  let tw = sw;
  let th = sh;

  if (step.mode === 'max-edge') {
    const limit = Math.max(32, Math.min(MAX_SIDE, Math.round(step.width || 1600)));
    const maxDim = Math.max(sw, sh);
    if (maxDim > limit || (!step.noUpscale && maxDim !== limit)) {
      const scale = limit / maxDim;
      tw = Math.max(1, Math.round(sw * scale));
      th = Math.max(1, Math.round(sh * scale));
    }
  } else if (step.mode === 'max-width') {
    const limitW = Math.max(32, Math.min(MAX_SIDE, Math.round(step.width || 1200)));
    if (sw > limitW || (!step.noUpscale && sw !== limitW)) {
      const scale = limitW / sw;
      tw = limitW;
      th = Math.max(1, Math.round(sh * scale));
    }
  } else if (step.mode === 'percent') {
    const pct = Math.max(10, Math.min(200, step.percent || 80)) / 100;
    const effective = step.noUpscale ? Math.min(1, pct) : pct;
    tw = Math.max(1, Math.round(sw * effective));
    th = Math.max(1, Math.round(sh * effective));
  } else if (step.mode === 'fit-box') {
    const boxW = Math.max(32, Math.min(MAX_SIDE, Math.round(step.width || 1200)));
    const boxH = Math.max(32, Math.min(MAX_SIDE, Math.round(step.height || 1200)));
    let scale = Math.min(boxW / sw, boxH / sh);
    if (step.noUpscale) scale = Math.min(1, scale);
    tw = Math.max(1, Math.round(sw * scale));
    th = Math.max(1, Math.round(sh * scale));
  } else if (step.mode === 'cover-box') {
    const [boxW, boxH] = clampBox(
      Math.max(32, Math.round(step.width || 1080)),
      Math.max(32, Math.round(step.height || 1080))
    );
    const out = document.createElement('canvas');
    out.width = boxW;
    out.height = boxH;
    const ctx = out.getContext('2d');
    if (ctx) {
      ctx.imageSmoothingEnabled = true;
      ctx.imageSmoothingQuality = 'high';
      const scale = Math.max(boxW / sw, boxH / sh);
      const drawW = sw * scale;
      const drawH = sh * scale;
      ctx.drawImage(src, (boxW - drawW) / 2, (boxH - drawH) / 2, drawW, drawH);
    }
    return out;
  }

  [tw, th] = clampBox(tw, th);

  if (tw === sw && th === sh) {
    const copy = document.createElement('canvas');
    copy.width = sw;
    copy.height = sh;
    copy.getContext('2d')?.drawImage(src, 0, 0);
    return copy;
  }

  const out = document.createElement('canvas');
  out.width = tw;
  out.height = th;
  const ctx = out.getContext('2d');
  if (ctx) {
    ctx.imageSmoothingEnabled = true;
    ctx.imageSmoothingQuality = 'high';
    ctx.drawImage(src, 0, 0, tw, th);
  }
  return out;
}

function applyRotateStep(src: HTMLCanvasElement, step: RotateStep): HTMLCanvasElement {
  const swap = step.angle === 90 || step.angle === 270;
  const out = document.createElement('canvas');
  out.width = swap ? src.height : src.width;
  out.height = swap ? src.width : src.height;
  const ctx = out.getContext('2d');
  if (ctx) {
    ctx.save();
    ctx.translate(out.width / 2, out.height / 2);
    ctx.rotate((step.angle * Math.PI) / 180);
    ctx.drawImage(src, -src.width / 2, -src.height / 2);
    ctx.restore();
  }
  return out;
}

function applyFlipStep(src: HTMLCanvasElement, step: FlipStep): HTMLCanvasElement {
  const out = document.createElement('canvas');
  out.width = src.width;
  out.height = src.height;
  const ctx = out.getContext('2d');
  if (ctx) {
    const sx = step.direction === 'horizontal' || step.direction === 'both' ? -1 : 1;
    const sy = step.direction === 'vertical' || step.direction === 'both' ? -1 : 1;
    ctx.save();
    ctx.translate(out.width / 2, out.height / 2);
    ctx.scale(sx, sy);
    ctx.drawImage(src, -src.width / 2, -src.height / 2);
    ctx.restore();
  }
  return out;
}

function applyFillBackgroundStep(
  src: HTMLCanvasElement,
  step: FillBackgroundStep
): HTMLCanvasElement {
  const out = document.createElement('canvas');
  out.width = src.width;
  out.height = src.height;
  const ctx = out.getContext('2d');
  if (ctx) {
    if (step.mode === 'solid') {
      ctx.fillStyle = step.color || '#FFFFFF';
      ctx.fillRect(0, 0, out.width, out.height);
    } else {
      fillGradientRect(ctx, out.width, out.height, step.gradientId);
    }
    ctx.drawImage(src, 0, 0);
  }
  return out;
}

function applyMockupStep(src: HTMLCanvasElement, step: MockupStep): HTMLCanvasElement {
  const baseSide = Math.max(src.width, src.height);
  const pad = Math.max(16, Math.round((baseSide * Math.max(4, Math.min(28, step.paddingPct))) / 100));
  const chromeH = step.macChrome ? Math.max(24, Math.round(Math.min(44, src.width * 0.036))) : 0;
  const frameW = src.width;
  const frameH = src.height + chromeH;
  const outW = frameW + pad * 2;
  const outH = frameH + pad * 2;
  const radius = Math.max(0, Math.min(Math.round(step.radiusPx * (baseSide / 1000)), Math.min(frameW, frameH) / 4));

  const out = document.createElement('canvas');
  out.width = outW;
  out.height = outH;
  const ctx = out.getContext('2d');
  if (!ctx) return out;

  fillGradientRect(ctx, outW, outH, step.gradientId);

  if (step.shadow) {
    ctx.save();
    ctx.shadowColor = 'rgba(15, 23, 42, 0.34)';
    ctx.shadowBlur = Math.max(20, Math.round(pad * 0.65));
    ctx.shadowOffsetX = 0;
    ctx.shadowOffsetY = Math.max(10, Math.round(pad * 0.28));
    drawRoundedRectPath(ctx, pad, pad, frameW, frameH, radius);
    ctx.fillStyle = '#0F172A';
    ctx.fill();
    ctx.restore();
  }

  ctx.save();
  drawRoundedRectPath(ctx, pad, pad, frameW, frameH, radius);
  ctx.clip();

  if (step.macChrome && chromeH > 0) {
    ctx.fillStyle = '#F1F5F9';
    ctx.fillRect(pad, pad, frameW, chromeH);
    ctx.fillStyle = 'rgba(15, 23, 42, 0.08)';
    ctx.fillRect(pad, pad + chromeH - 1, frameW, 1);

    const dotR = Math.max(4, Math.round(chromeH * 0.19));
    const dotY = pad + chromeH / 2;
    const dotStartX = pad + Math.round(chromeH * 0.55);
    const dotGap = Math.round(dotR * 3.1);
    const colors = ['#FF5F56', '#FFBD2E', '#27C93F'];
    colors.forEach((c, idx) => {
      ctx.beginPath();
      ctx.arc(dotStartX + idx * dotGap, dotY, dotR, 0, Math.PI * 2);
      ctx.fillStyle = c;
      ctx.fill();
    });
  }

  ctx.drawImage(src, pad, pad + chromeH);
  ctx.restore();

  // Subtle glass highlight border
  ctx.save();
  drawRoundedRectPath(ctx, pad + 0.5, pad + 0.5, frameW - 1, frameH - 1, radius);
  ctx.strokeStyle = 'rgba(255,255,255,0.35)';
  ctx.lineWidth = 1;
  ctx.stroke();
  ctx.restore();

  return out;
}

function applyAdjustStep(src: HTMLCanvasElement, step: AdjustStep): HTMLCanvasElement {
  const out = document.createElement('canvas');
  out.width = src.width;
  out.height = src.height;
  const ctx = out.getContext('2d', { willReadFrequently: true });
  if (!ctx) return out;
  ctx.drawImage(src, 0, 0);

  const hasColorAdjust =
    step.brightness !== 0 || step.contrast !== 0 || step.saturation !== 0 || step.grayscale;
  const hasSharpen = step.sharpen > 0;
  if (!hasColorAdjust && !hasSharpen) return out;

  const imgData = ctx.getImageData(0, 0, out.width, out.height);
  const data = imgData.data;

  if (hasColorAdjust) {
    const bOffset = (step.brightness / 50) * 65;
    const cFactor = Math.pow((step.contrast + 100) / 100, 1.35);
    const sFactor = step.grayscale ? 0 : Math.max(0, 1 + step.saturation / 100);

    for (let i = 0; i < data.length; i += 4) {
      let r = data[i];
      let g = data[i + 1];
      let b = data[i + 2];

      r = (r - 128) * cFactor + 128 + bOffset;
      g = (g - 128) * cFactor + 128 + bOffset;
      b = (b - 128) * cFactor + 128 + bOffset;

      if (sFactor !== 1) {
        const lum = 0.299 * r + 0.587 * g + 0.114 * b;
        r = lum + (r - lum) * sFactor;
        g = lum + (g - lum) * sFactor;
        b = lum + (b - lum) * sFactor;
      }

      data[i] = clampByte(r);
      data[i + 1] = clampByte(g);
      data[i + 2] = clampByte(b);
    }
  }

  if (hasSharpen && out.width >= 3 && out.height >= 3) {
    const amount = (step.sharpen / 100) * 1.15;
    const copy = new Uint8ClampedArray(data);
    const w = out.width;
    const h = out.height;
    for (let y = 1; y < h - 1; y++) {
      const row = y * w;
      for (let x = 1; x < w - 1; x++) {
        const idx = (row + x) * 4;
        const up = idx - w * 4;
        const dn = idx + w * 4;
        const lt = idx - 4;
        const rt = idx + 4;
        for (let c = 0; c < 3; c++) {
          const center = copy[idx + c];
          const blur = (copy[up + c] + copy[dn + c] + copy[lt + c] + copy[rt + c]) * 0.25;
          data[idx + c] = clampByte(center + (center - blur) * amount);
        }
      }
    }
  }

  ctx.putImageData(imgData, 0, 0);
  return out;
}

function applyBorderStep(src: HTMLCanvasElement, step: BorderStep): HTMLCanvasElement {
  const baseSide = Math.max(src.width, src.height);
  const pad = Math.round((baseSide * Math.max(0, Math.min(25, step.paddingPct))) / 100);
  const bottomPad =
    step.style === 'polaroid' ? Math.max(pad * 2 + 12, Math.round(baseSide * 0.18)) : pad;
  const radius = Math.round((Math.min(src.width, src.height) * Math.max(0, Math.min(25, step.radiusPct))) / 100);

  const out = document.createElement('canvas');
  out.width = src.width + pad * 2;
  out.height = src.height + pad + bottomPad;
  const ctx = out.getContext('2d');
  if (!ctx) return out;

  ctx.fillStyle = step.bgColor || '#FFFFFF';
  ctx.fillRect(0, 0, out.width, out.height);

  ctx.save();
  if (radius > 0) {
    drawRoundedRectPath(ctx, pad, pad, src.width, src.height, radius);
    ctx.clip();
  }
  ctx.drawImage(src, pad, pad);
  ctx.restore();
  return out;
}

function applyWatermarkStep(src: HTMLCanvasElement, step: WatermarkStep): HTMLCanvasElement {
  const text = step.text.trim();
  const out = document.createElement('canvas');
  out.width = src.width;
  out.height = src.height;
  const ctx = out.getContext('2d');
  if (!ctx) return out;
  ctx.drawImage(src, 0, 0);
  if (!text) return out;

  const minSide = Math.min(out.width, out.height);
  const fontSize = Math.max(12, Math.round((minSide * Math.max(1.2, Math.min(10, step.fontSizePct))) / 100));
  ctx.save();
  ctx.font = `600 ${fontSize}px -apple-system, BlinkMacSystemFont, "PingFang SC", "Microsoft YaHei", sans-serif`;
  ctx.fillStyle = step.color || '#FFFFFF';
  ctx.globalAlpha = Math.max(0.05, Math.min(1, step.opacity));

  if (step.mode === 'corner') {
    const margin = Math.max(12, Math.round(minSide * 0.032));
    ctx.shadowColor = 'rgba(0,0,0,0.35)';
    ctx.shadowBlur = Math.max(3, Math.round(fontSize * 0.16));
    ctx.shadowOffsetY = 1;

    let x = out.width - margin;
    let y = out.height - margin;
    ctx.textAlign = 'right';
    ctx.textBaseline = 'bottom';

    if (step.position === 'bl') {
      x = margin;
      ctx.textAlign = 'left';
    } else if (step.position === 'tr') {
      y = margin;
      ctx.textBaseline = 'top';
    } else if (step.position === 'tl') {
      x = margin;
      y = margin;
      ctx.textAlign = 'left';
      ctx.textBaseline = 'top';
    } else if (step.position === 'center') {
      x = out.width / 2;
      y = out.height / 2;
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
    }

    ctx.fillText(text, x, y);
  } else {
    const metrics = ctx.measureText(text);
    const stepX = Math.max(Math.round(metrics.width + fontSize * 3), Math.round(out.width * 0.24));
    const stepY = Math.max(Math.round(fontSize * 4.2), Math.round(out.height * 0.18));
    const diag = Math.hypot(out.width, out.height);

    ctx.translate(out.width / 2, out.height / 2);
    ctx.rotate(((step.angle || -25) * Math.PI) / 180);
    ctx.textAlign = 'center';
    ctx.textBaseline = 'middle';

    for (let y = -diag; y <= diag; y += stepY) {
      const offset = Math.round(y / stepY) % 2 === 0 ? 0 : stepX / 2;
      for (let x = -diag; x <= diag; x += stepX) {
        ctx.fillText(text, x + offset, y);
      }
    }
  }

  ctx.restore();
  return out;
}

function boxBlurRegionRgba(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  rx: number,
  ry: number,
  rw: number,
  rh: number,
  radius: number
): void {
  const safeRx = Math.max(0, Math.min(w, rx));
  const safeRy = Math.max(0, Math.min(h, ry));
  const safeRw = Math.max(0, Math.min(w - safeRx, rw));
  const safeRh = Math.max(0, Math.min(h - safeRy, rh));
  if (safeRw <= 0 || safeRh <= 0) return;
  rx = safeRx;
  ry = safeRy;
  rw = safeRw;
  rh = safeRh;
  const r = Math.max(2, Math.min(28, Math.round(radius)));
  const buf = new Uint8ClampedArray(rw * rh * 4);
  const tmp = new Uint8ClampedArray(rw * rh * 4);

  for (let y = 0; y < rh; y++) {
    const srcOff = ((ry + y) * w + rx) * 4;
    buf.set(data.subarray(srcOff, srcOff + rw * 4), y * rw * 4);
  }

  // 2-pass separable box blur (fast, Android WebView safe, zero GPU black-box)
  for (let pass = 0; pass < 2; pass++) {
    // Horizontal
    for (let y = 0; y < rh; y++) {
      let sr = 0, sg = 0, sb = 0, sa = 0;
      const win = r * 2 + 1;
      for (let k = -r; k <= r; k++) {
        const cx = Math.max(0, Math.min(rw - 1, k));
        const idx = (y * rw + cx) * 4;
        sr += buf[idx];
        sg += buf[idx + 1];
        sb += buf[idx + 2];
        sa += buf[idx + 3];
      }
      for (let x = 0; x < rw; x++) {
        const outIdx = (y * rw + x) * 4;
        tmp[outIdx] = sr / win;
        tmp[outIdx + 1] = sg / win;
        tmp[outIdx + 2] = sb / win;
        tmp[outIdx + 3] = sa / win;

        const addX = Math.min(rw - 1, x + r + 1);
        const subX = Math.max(0, x - r);
        const addIdx = (y * rw + addX) * 4;
        const subIdx = (y * rw + subX) * 4;
        sr += buf[addIdx] - buf[subIdx];
        sg += buf[addIdx + 1] - buf[subIdx + 1];
        sb += buf[addIdx + 2] - buf[subIdx + 2];
        sa += buf[addIdx + 3] - buf[subIdx + 3];
      }
    }
    // Vertical
    for (let x = 0; x < rw; x++) {
      let sr = 0, sg = 0, sb = 0, sa = 0;
      const win = r * 2 + 1;
      for (let k = -r; k <= r; k++) {
        const cy = Math.max(0, Math.min(rh - 1, k));
        const idx = (cy * rw + x) * 4;
        sr += tmp[idx];
        sg += tmp[idx + 1];
        sb += tmp[idx + 2];
        sa += tmp[idx + 3];
      }
      for (let y = 0; y < rh; y++) {
        const outIdx = (y * rw + x) * 4;
        buf[outIdx] = sr / win;
        buf[outIdx + 1] = sg / win;
        buf[outIdx + 2] = sb / win;
        buf[outIdx + 3] = sa / win;

        const addY = Math.min(rh - 1, y + r + 1);
        const subY = Math.max(0, y - r);
        const addIdx = (addY * rw + x) * 4;
        const subIdx = (subY * rw + x) * 4;
        sr += tmp[addIdx] - tmp[subIdx];
        sg += tmp[addIdx + 1] - tmp[subIdx + 1];
        sb += tmp[addIdx + 2] - tmp[subIdx + 2];
        sa += tmp[addIdx + 3] - tmp[subIdx + 3];
      }
    }
  }

  for (let y = 0; y < rh; y++) {
    const dstOff = ((ry + y) * w + rx) * 4;
    data.set(buf.subarray(y * rw * 4, (y + 1) * rw * 4), dstOff);
  }
}

function applyPrivacyBlurStep(src: HTMLCanvasElement, step: PrivacyBlurStep): HTMLCanvasElement {
  const out = document.createElement('canvas');
  out.width = src.width;
  out.height = src.height;
  const ctx = out.getContext('2d', { willReadFrequently: true });
  if (!ctx) return out;
  ctx.drawImage(src, 0, 0);

  const w = out.width;
  const h = out.height;
  const bandH = Math.max(1, Math.min(h, Math.round((h * Math.max(4, Math.min(45, step.sizePct))) / 100)));
  const regions: Array<{ x: number; y: number; w: number; h: number }> = [];

  if (step.region === 'top-bar') {
    regions.push({ x: 0, y: 0, w, h: bandH });
  } else if (step.region === 'bottom-bar') {
    regions.push({ x: 0, y: Math.max(0, h - bandH), w, h: Math.min(h, bandH) });
  } else if (step.region === 'top-and-bottom') {
    regions.push({ x: 0, y: 0, w, h: bandH });
    regions.push({ x: 0, y: Math.max(0, h - bandH), w, h: Math.min(h, bandH) });
  } else {
    regions.push({ x: 0, y: 0, w, h });
  }

  if (step.style === 'solid') {
    ctx.fillStyle = '#0F172A';
    for (const r of regions) {
      ctx.fillRect(r.x, r.y, r.w, r.h);
    }
    return out;
  }

  const imgData = ctx.getImageData(0, 0, w, h);
  const data = imgData.data;

  if (step.style === 'mosaic') {
    const block = Math.max(6, Math.round((Math.min(w, h) / 600) * Math.max(6, step.intensity)));
    for (const r of regions) {
      for (let y = r.y; y < r.y + r.h; y += block) {
        const bh = Math.min(block, r.y + r.h - y);
        for (let x = r.x; x < r.x + r.w; x += block) {
          const bw = Math.min(block, r.x + r.w - x);
          let sr = 0, sg = 0, sb = 0, cnt = 0;
          for (let dy = 0; dy < bh; dy++) {
            const row = (y + dy) * w;
            for (let dx = 0; dx < bw; dx++) {
              const idx = (row + x + dx) * 4;
              sr += data[idx];
              sg += data[idx + 1];
              sb += data[idx + 2];
              cnt++;
            }
          }
          const ar = sr / cnt;
          const ag = sg / cnt;
          const ab = sb / cnt;
          for (let dy = 0; dy < bh; dy++) {
            const row = (y + dy) * w;
            for (let dx = 0; dx < bw; dx++) {
              const idx = (row + x + dx) * 4;
              data[idx] = ar;
              data[idx + 1] = ag;
              data[idx + 2] = ab;
            }
          }
        }
      }
    }
  } else {
    const blurRadius = Math.max(3, Math.round((Math.min(w, h) / 700) * Math.max(6, step.intensity)));
    for (const r of regions) {
      boxBlurRegionRgba(data, w, h, r.x, r.y, r.w, r.h, blurRadius);
    }
  }

  ctx.putImageData(imgData, 0, 0);
  return out;
}

function canvasToBlob(canvas: HTMLCanvasElement, mime: string, quality?: number): Promise<Blob> {
  return new Promise((resolve, reject) => {
    canvas.toBlob(
      (blob) => {
        if (blob) resolve(blob);
        else reject(new Error(`Failed to encode ${mime}`));
      },
      mime,
      quality
    );
  });
}

async function encodePngQuantizedAsync(canvas: HTMLCanvasElement, quality: number): Promise<Blob | null> {
  const ctx = canvas.getContext('2d', { willReadFrequently: true });
  if (!ctx) throw new Error('Canvas 2D context unavailable');
  const rgba = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
  const cnum = quality >= 0.96 ? 0 : Math.max(32, Math.min(256, Math.round(quality * 256)));
  let encoded: ArrayBuffer;
  try {
    encoded = await upngEncodeAsync(rgba, canvas.width, canvas.height, cnum);
  } catch (err) {
    if (err instanceof Error && err.message === WORKER_UNAVAILABLE_ERR) {
      await yieldFrame();
      const retryRgba = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      encoded = encodeUpngCore(toOwnedArrayBuffer(retryRgba), canvas.width, canvas.height, cnum);
    } else {
      throw err;
    }
  }
  if (!isCompletePng(encoded, canvas.width, canvas.height)) return null;
  return new Blob([encoded], { type: 'image/png' });
}

async function encodeCanvasWithTarget(
  canvas: HTMLCanvasElement,
  mime: string,
  quality: number,
  pngCompress: boolean,
  maxSizeKb: number
): Promise<{ blob: Blob; width: number; height: number }> {
  let targetCanvas = canvas;
  let ownsCanvas = false;

  if (mime === 'image/jpeg') {
    const flat = document.createElement('canvas');
    flat.width = canvas.width;
    flat.height = canvas.height;
    const fctx = flat.getContext('2d');
    if (fctx) {
      fctx.fillStyle = '#FFFFFF';
      fctx.fillRect(0, 0, flat.width, flat.height);
      fctx.drawImage(canvas, 0, 0);
    }
    targetCanvas = flat;
    ownsCanvas = true;
  }

  const encodeSingleCanvas = async (
    srcCanvas: HTMLCanvasElement,
    q: number,
    maxBytes: number
  ): Promise<Blob> => {
    const encodeOnce = async (qv: number): Promise<Blob> => {
      if (mime === 'image/png') {
        if (pngCompress && qv < 0.98) {
          try {
            const quant = await encodePngQuantizedAsync(srcCanvas, qv);
            const raw = await canvasToBlob(srcCanvas, 'image/png');
            return quant && quant.size < raw.size ? quant : raw;
          } catch {
            return canvasToBlob(srcCanvas, 'image/png');
          }
        }
        return canvasToBlob(srcCanvas, 'image/png');
      }
      return canvasToBlob(srcCanvas, mime, qv);
    };

    let best = await encodeOnce(q);
    if (maxBytes <= 0 || best.size <= maxBytes) return best;

    if (mime === 'image/png') {
      if (!pngCompress) return best;
      const ctx = srcCanvas.getContext('2d', { willReadFrequently: true });
      if (ctx) {
        const rgba = ctx.getImageData(0, 0, srcCanvas.width, srcCanvas.height).data;
        for (const cnum of [128, 64, 32, 16]) {
          await yieldFrame();
          try {
            let encoded: ArrayBuffer;
            try {
              // Slice a fresh copy so `rgba` stays intact across successive palette probes
              encoded = await upngEncodeAsync(
                rgba.slice().buffer,
                srcCanvas.width,
                srcCanvas.height,
                cnum
              );
            } catch (err) {
              if (err instanceof Error && err.message === WORKER_UNAVAILABLE_ERR) {
                encoded = encodeUpngCore(
                  rgba.slice().buffer,
                  srcCanvas.width,
                  srcCanvas.height,
                  cnum
                );
              } else {
                throw err;
              }
            }
            if (!isCompletePng(encoded, srcCanvas.width, srcCanvas.height)) continue;
            const probe = new Blob([encoded], { type: 'image/png' });
            if (probe.size < best.size) best = probe;
            if (best.size <= maxBytes) break;
          } catch {
            break;
          }
        }
      }
      return best;
    }

    let lo = 0.08;
    let hi = Math.max(0.12, q);
    let candidate = best;
    for (let iter = 0; iter < 7; iter++) {
      const mid = (lo + hi) / 2;
      const probe = await encodeOnce(mid);
      if (probe.size <= maxBytes) {
        candidate = probe;
        lo = mid;
      } else {
        hi = mid;
        if (probe.size < candidate.size) candidate = probe;
      }
    }
    return candidate;
  };

  try {
    const maxBytes = maxSizeKb > 0 ? maxSizeKb * 1024 : 0;
    let bestBlob = await encodeSingleCanvas(targetCanvas, quality, maxBytes);
    let finalW = targetCanvas.width;
    let finalH = targetCanvas.height;

    // If even minimum quality/palette still exceeds maxSizeKb, gently downscale until target KB is honored
    if (maxBytes > 0 && bestBlob.size > maxBytes) {
      // Round the short edge first to preserve long-strip aspect ratios, while enforcing a proportional
      // minimum floor (longEdge >= min(origLongEdge, 64), shortEdge >= 1) so normal photos hit
      // SIZE_LIMIT_UNREACHABLE instead of being crushed to unreadable tiny smudges.
      const shortEdge = Math.min(targetCanvas.width, targetCanvas.height);
      const longEdge = Math.max(targetCanvas.width, targetCanvas.height);
      const minLongEdge = Math.min(longEdge, 64);
      const minShortEdge = Math.max(1, Math.ceil((minLongEdge / longEdge) * shortEdge));
      let nextEdge = shortEdge;
      for (let pass = 0; pass < 24 && nextEdge > minShortEdge && bestBlob.size > maxBytes; pass++) {
        await yieldFrame();
        const estRatio = Math.sqrt(maxBytes / Math.max(1, bestBlob.size)) * 0.94;
        const stepScale = Math.min(0.84, Math.max(0.28, estRatio));
        nextEdge = Math.max(minShortEdge, Math.min(nextEdge - 1, Math.round(nextEdge * stepScale)));
        const scale = nextEdge / shortEdge;
        const sw = Math.max(1, Math.round(targetCanvas.width * scale));
        const sh = Math.max(1, Math.round(targetCanvas.height * scale));
        const scaled = document.createElement('canvas');
        scaled.width = sw;
        scaled.height = sh;
        try {
          const sctx = scaled.getContext('2d', { willReadFrequently: mime === 'image/png' && pngCompress });
          if (!sctx) throw new Error('Canvas 2D context unavailable');
          sctx.imageSmoothingEnabled = true;
          sctx.imageSmoothingQuality = 'high';
          sctx.drawImage(targetCanvas, 0, 0, sw, sh);
          const probe = await encodeSingleCanvas(scaled, Math.min(quality, 0.75), maxBytes);
          if (probe.size < bestBlob.size) {
            bestBlob = probe;
            finalW = sw;
            finalH = sh;
          }
        } finally {
          releaseCanvas(scaled);
        }
      }
    }

    if (maxBytes > 0 && bestBlob.size > maxBytes) throw new Error('SIZE_LIMIT_UNREACHABLE');
    return { blob: bestBlob, width: finalW, height: finalH };
  } finally {
    if (ownsCanvas) releaseCanvas(targetCanvas);
  }
}

export function resolveOutputMimeFromSteps(
  file: File,
  steps: WorkflowStep[]
): string {
  const active = steps.filter((s) => s.enabled);
  let chosenFormat: WorkflowOutputFormat = 'original';
  for (const s of active) {
    if (s.type === 'convert') chosenFormat = s.format;
  }

  if (chosenFormat !== 'original') return chosenFormat;

  // If AI cutout ran without an opaque background step after it, preserve alpha with PNG!
  let hasAlphaPending = false;
  for (const s of active) {
    if (s.type === 'aiBgRemove') hasAlphaPending = true;
    else if (s.type === 'fillBackground' || s.type === 'mockup' || s.type === 'border') {
      hasAlphaPending = false;
    }
  }
  if (hasAlphaPending) return 'image/png';

  const mime = (file.type || '').toLowerCase();
  if (mime === 'image/png' || mime === 'image/jpeg' || mime === 'image/webp') {
    return mime;
  }
  const ext = getFileExtension(file.name);
  if (ext === 'png') return 'image/png';
  if (ext === 'webp') return 'image/webp';
  return 'image/jpeg';
}

export function extForMime(mime: string): string {
  if (mime === 'image/png') return 'png';
  if (mime === 'image/webp') return 'webp';
  return 'jpg';
}

export function formatWorkflowFilenameFromSteps(
  originalName: string,
  index: number,
  outputMime: string,
  steps: WorkflowStep[]
): string {
  const base = getBaseName(originalName) || 'image';
  const ext = extForMime(outputMime);
  const now = new Date();
  const dateStr = `${now.getFullYear()}${String(now.getMonth() + 1).padStart(2, '0')}${String(
    now.getDate()
  ).padStart(2, '0')}`;

  const activeRenames = steps.filter(
    (s): s is RenameStep => s.enabled && s.type === 'rename'
  );
  const renameStep = activeRenames[activeRenames.length - 1];

  let stem = base;
  if (renameStep) {
    if (renameStep.mode === 'prefix-suffix') {
      stem = `${renameStep.prefix || ''}${base}${renameStep.suffix || ''}`;
    } else if (renameStep.mode === 'template') {
      const tpl = (renameStep.template || '{name}_{index:02}').trim() || '{name}_{index:02}';
      // Substitute once so $&, {date} and {index} in a source name stay literal.
      stem = tpl.replace(/\{(name|date|index(?::(\d+))?)\}/gi, (_m, token: string, padStr?: string) => {
        if (token.toLowerCase() === 'name') return base;
        if (token.toLowerCase() === 'date') return dateStr;
        const pad = padStr ? Math.max(1, Math.min(6, Number(padStr) || 1)) : 1;
        return String(index + 1).padStart(pad, '0');
      });
    }
  }

  return sanitizeFilename(`${stem}.${ext}`);
}

export function plannedFilename(file: File, index: number, steps: WorkflowStep[]) {
  const active = steps.filter((s) => s.enabled);
  const mime = resolveOutputMimeFromSteps(file, active);
  const name = formatWorkflowFilenameFromSteps(file.name, index, mime, active);
  if (!active.every(s => s.type === 'rename')) return name;
  const dot = file.name.lastIndexOf('.');
  return sanitizeFilename(active.length
    ? name.slice(0, name.lastIndexOf('.')) + (dot > 0 ? file.name.slice(dot) : '')
    : file.name);
}

export function workflowHasHeavySteps(steps: WorkflowStep[]): boolean {
  return steps.some((s) => s.enabled && HEAVY_STEP_TYPES.has(s.type));
}

export async function runImageWorkflowOnFile(
  file: File,
  index: number,
  steps: WorkflowStep[],
  options: WorkflowRunOptions = {}
): Promise<BatchImageOutput> {
  const activeSteps = steps.filter((s) => s.enabled);
  const outputMime = resolveOutputMimeFromSteps(file, activeSteps);
  const filename = plannedFilename(file, index, activeSteps);

  if (activeSteps.every(step => step.type === 'rename')) {
    const decoded = await decodeImageSource(file);
    const { width, height } = decoded;
    decoded.close();
    return {
      blob: file, filename,
      width, height, originalWidth: width, originalHeight: height,
      originalSize: file.size, outputSize: file.size, mime: file.type || outputMime,
      losslessPassThrough: true,
    };
  }

  const pixelSteps = activeSteps.filter(
    (s) =>
      s.type !== 'stripMetadata' &&
      s.type !== 'compress' &&
      s.type !== 'convert' &&
      s.type !== 'rename'
  );
  const hasStripStep = activeSteps.some((s) => s.type === 'stripMetadata');
  const compressStep = [...activeSteps]
    .reverse()
    .find((s): s is CompressStep => s.type === 'compress');
  const convertStep = [...activeSteps]
    .reverse()
    .find((s): s is ConvertStep => s.type === 'convert');

  const inputExt = getFileExtension(file.name);
  const inputMimeNorm =
    file.type === 'image/png' || inputExt === 'png'
      ? 'image/png'
      : file.type === 'image/webp' || inputExt === 'webp'
        ? 'image/webp'
        : file.type === 'image/jpeg' || inputExt === 'jpg' || inputExt === 'jpeg'
          ? 'image/jpeg'
          : null;

  const stripOnly =
    pixelSteps.length === 0 &&
    hasStripStep &&
    !compressStep &&
    inputMimeNorm !== null &&
    (!convertStep || convertStep.format === 'original' || convertStep.format === inputMimeNorm);

  // Detect PNG by signature as well, including files with an incorrect extension.
  let png: Awaited<ReturnType<typeof scrubWorkflowPng>> | undefined;
  let pngPrivacyStatus: BatchPngPrivacyStatus | undefined;
  if (hasStripStep) {
    const header = new Uint8Array(await new Response(file.slice(0, 12)).arrayBuffer());
    if (detectImageFormat(header) === 'png') {
      const pngCacheKey = options.fileKey ? `png::${options.fileKey}` : '';
      const cachedPngBlob = pngCacheKey && options.heavyCache ? options.heavyCache.get(pngCacheKey) : undefined;
      const cachedPngMeta = cachedPngBlob ? PNG_SCRUB_META.get(cachedPngBlob) : undefined;
      if (cachedPngBlob && cachedPngMeta) {
        png = { blob: cachedPngBlob, lossless: cachedPngMeta.lossless, check: cachedPngMeta.check };
        pngPrivacyStatus = png.check;
      } else {
        try {
          png = await scrubWorkflowPng(file);
          pngPrivacyStatus = png.check;
          if (pngCacheKey && options.heavyCache) {
            if (options.heavyCache.size >= 24) {
              const oldest = options.heavyCache.keys().next().value;
              if (oldest !== undefined) options.heavyCache.delete(oldest);
            }
            PNG_SCRUB_META.set(png.blob, { lossless: png.lossless, check: png.check });
            options.heavyCache.set(pngCacheKey, png.blob);
          }
        } catch (error) {
          const tooLarge = error instanceof Error && error.message === 'PIXEL_LIMIT';
          if (tooLarge && (!stripOnly || options.allowSkipLargeStego)) {
            const containerScrubbed = await scrubImageMetadata(file);
            png = {
              blob: containerScrubbed.blob,
              lossless: containerScrubbed.lossless,
              check: 'no-marker',
            };
            pngPrivacyStatus = 'skipped-limit';
          } else {
            throw new Error(options.locale === 'en'
              ? (tooLarge ? 'PNG exceeds the 16,777,216-pixel scan limit. No output saved.' : 'PNG privacy check failed. No output saved.')
              : (tooLarge ? 'PNG 超过隐写检测上限（16,777,216 像素），未导出。' : 'PNG 隐写检查未通过，未导出。'));
          }
        }
      }
    }
  }

  if (stripOnly) {
    const scrubbed = png ?? await scrubImageMetadata(file);
    const decodedOut = await decodeImageSource(scrubbed.blob);
    const outW = decodedOut.width;
    const outH = decodedOut.height;
    decodedOut.close();

    const actualMime = scrubbed.blob.type || outputMime;
    const actualFilename = formatWorkflowFilenameFromSteps(
      file.name,
      index,
      actualMime,
      activeSteps
    );
    return {
      blob: scrubbed.blob,
      filename: actualFilename,
      width: outW,
      height: outH,
      originalWidth: outW,
      originalHeight: outH,
      originalSize: file.size,
      outputSize: scrubbed.blob.size,
      mime: actualMime,
      losslessPassThrough: scrubbed.lossless,
      pngPrivacy: pngPrivacyStatus,
    };
  }

  const decoded = await decodeImageSource(png?.blob ?? file);
  const originalWidth = decoded.width;
  const originalHeight = decoded.height;

  let current = document.createElement('canvas');
  current.width = originalWidth;
  current.height = originalHeight;
  let skippedHeavySteps = false;
  // A cached AI result from the uncleaned source can contain the original low bits.
  const sourceKey = png && !png.lossless ? 'clean:' + options.fileKey : options.fileKey;

  try {
    const ctx = current.getContext('2d');
    if (ctx) ctx.drawImage(decoded.source, 0, 0);
  } finally {
    decoded.close();
  }

  try {
    for (let stepIdx = 0; stepIdx < pixelSteps.length; stepIdx++) {
      const step = pixelSteps[stepIdx];
      let next: HTMLCanvasElement | null = null;

      if (step.type === 'crop') {
        next = applyCropStep(current, step);
      } else if (step.type === 'resize') {
        next = applyResizeStep(current, step);
      } else if (step.type === 'rotate') {
        next = applyRotateStep(current, step);
      } else if (step.type === 'flip') {
        next = applyFlipStep(current, step);
      } else if (step.type === 'fillBackground') {
        next = applyFillBackgroundStep(current, step);
      } else if (step.type === 'mockup') {
        next = applyMockupStep(current, step);
      } else if (step.type === 'adjust') {
        next = applyAdjustStep(current, step);
      } else if (step.type === 'border') {
        next = applyBorderStep(current, step);
      } else if (step.type === 'watermark') {
        next = applyWatermarkStep(current, step);
      } else if (step.type === 'privacyBlur') {
        next = applyPrivacyBlurStep(current, step);
      } else if (step.type === 'docEnhance') {
        await yieldFrame();
        const { applyScanFilterAsync } = await import('./documentScanner');
        next = await applyScanFilterAsync(current, step.filter, step.strength, undefined, false);
      } else if (step.type === 'aiBgRemove') {
        const upstreamSig = serializeStepsForCompare(pixelSteps.slice(0, stepIdx));
        const cacheKey = options.fileKey
          ? `ai::${sourceKey}::${step.model}::${upstreamSig}`
          : '';
        let cutoutBlob = cacheKey && options.heavyCache ? options.heavyCache.get(cacheKey) : undefined;

        if (!cutoutBlob && options.skipUncachedHeavy) {
          skippedHeavySteps = true;
          continue;
        }

        if (!cutoutBlob) {
          await yieldFrame();
          options.onStepProgress?.(
            options.locale === 'en' ? 'Running local AI cutout…' : '正在本地 AI 抠图…',
            15
          );
          const inputPng = await canvasToBlob(current, 'image/png');
          try {
            const { removeBackground } = await import('@imgly/background-removal');
            cutoutBlob = await removeBackground(inputPng, {
              model: step.model,
              output: { format: 'image/png', quality: 1 },
              progress: (key: string, curr: number, total: number) => {
                const pct = total > 0 ? Math.max(10, Math.min(98, Math.round((curr / total) * 100))) : 50;
                const msg = key.includes('fetch')
                  ? options.locale === 'en'
                    ? 'Loading local AI model…'
                    : '首次加载本地 AI 抠图模型…'
                  : options.locale === 'en'
                    ? 'Running local AI cutout…'
                    : '正在本地 AI 抠图…';
                options.onStepProgress?.(msg, pct);
              },
            });
          } catch (aiErr) {
            const rawMsg = aiErr instanceof Error ? aiErr.message : String(aiErr);
            const looksNetwork = /fetch|network|failed|offline|load/i.test(rawMsg);
            if (looksNetwork) {
              throw new Error(
                options.locale === 'en'
                  ? 'Local AI cutout model needs a one-time download while online (cached offline afterward).'
                  : '首次使用本地 AI 抠图需联网下载一次模型（之后可永久离线使用）。'
              );
            }
            throw aiErr;
          }
          if (cacheKey && options.heavyCache) {
            if (options.heavyCache.size >= 24) {
              const oldest = options.heavyCache.keys().next().value;
              if (oldest !== undefined) options.heavyCache.delete(oldest);
            }
            options.heavyCache.set(cacheKey, cutoutBlob);
          }
        }

        const dec = await decodeImageSource(cutoutBlob);
        try {
          const outC = document.createElement('canvas');
          outC.width = dec.width;
          outC.height = dec.height;
          outC.getContext('2d')?.drawImage(dec.source, 0, 0);
          next = outC;
        } finally {
          dec.close();
        }
      } else if (step.type === 'autoWatermarkRemove') {
        const upstreamSig = serializeStepsForCompare(pixelSteps.slice(0, stepIdx));
        const cacheKey = options.fileKey
          ? `wmrm::${sourceKey}::${step.polarity}::${step.sensitivity.toFixed(2)}::${upstreamSig}`
          : '';
        let cleanedBlob = cacheKey && options.heavyCache ? options.heavyCache.get(cacheKey) : undefined;

        if (!cleanedBlob && options.skipUncachedHeavy) {
          skippedHeavySteps = true;
          continue;
        }

        if (cleanedBlob) {
          const dec = await decodeImageSource(cleanedBlob);
          try {
            const outC = document.createElement('canvas');
            outC.width = dec.width;
            outC.height = dec.height;
            outC.getContext('2d')?.drawImage(dec.source, 0, 0);
            next = outC;
          } finally {
            dec.close();
          }
        } else {
          await yieldFrame();
          options.onStepProgress?.(
            options.locale === 'en' ? 'Sweeping tiled watermarks…' : '正在自动消除平铺水印…',
            45
          );
          const { removeFullImageTiledWatermarkAsync } = await import('./watermarkRemover');
          const MAX_WM_SIDE = 2800;
          const longest = Math.max(current.width, current.height);
          const wmScale = longest > MAX_WM_SIDE ? MAX_WM_SIDE / longest : 1;
          const outC = document.createElement('canvas');
          outC.width = Math.max(1, Math.round(current.width * wmScale));
          outC.height = Math.max(1, Math.round(current.height * wmScale));
          try {
            const octx = outC.getContext('2d', { willReadFrequently: true });
            if (octx) {
              octx.imageSmoothingEnabled = true;
              octx.imageSmoothingQuality = 'high';
              octx.drawImage(current, 0, 0, outC.width, outC.height);
              await removeFullImageTiledWatermarkAsync(outC, step.polarity, step.sensitivity);
            }
            if (cacheKey && options.heavyCache) {
              if (options.heavyCache.size >= 24) {
                const oldest = options.heavyCache.keys().next().value;
                if (oldest !== undefined) options.heavyCache.delete(oldest);
              }
              options.heavyCache.set(cacheKey, await canvasToBlob(outC, 'image/png'));
            }
            next = outC;
          } catch (err) {
            releaseCanvas(outC);
            throw err;
          }
        }
      }

      if (next) {
        releaseCanvas(current);
        current = next;
      }
      await yieldFrame();
    }

    const effQuality = compressStep ? compressStep.quality : 0.9;
    const effPngCompress = compressStep ? compressStep.pngCompress : false;
    const effMaxKb = compressStep ? compressStep.maxSizeKb : 0;

    const encoded = await encodeCanvasWithTarget(
      current,
      outputMime,
      effQuality,
      effPngCompress,
      effMaxKb
    );

    return {
      blob: encoded.blob,
      filename,
      width: encoded.width,
      height: encoded.height,
      originalWidth,
      originalHeight,
      originalSize: file.size,
      outputSize: encoded.blob.size,
      mime: encoded.blob.type || outputMime,
      losslessPassThrough: false,
      pngPrivacy: pngPrivacyStatus,
      skippedHeavySteps,
    };
  } finally {
    releaseCanvas(current);
  }
}
