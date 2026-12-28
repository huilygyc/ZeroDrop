import {
  createDefaultStep, MAX_STEGO_SCAN_PIXELS, plannedFilename, resolveOutputMimeFromSteps, SINGLETON_STEP_TYPES,
  WORKFLOW_GRADIENTS, type StepRule, type WorkflowStep, type WorkflowStepType,
} from './batchImageWorkflow';
import { getFileExtension } from './format';
import { portableName, uniqueOutputNames } from './localSave';

export const formats = ['png', 'jpeg', 'webp', 'avif', 'bmp', 'gif'];
export type Source = { file: File; width?: number; height?: number; animated?: boolean };

function formatOf(file: File) {
  const raw = (file.type.split('/')[1] || getFileExtension(file.name)).toLowerCase();
  if (raw === 'jpg' || raw === 'pjpeg') return 'jpeg';
  if (raw === 'x-ms-bmp') return 'bmp';
  if (raw === 'apng') return 'png';
  return raw;
}

export function matches(rule: StepRule, source: Source) {
  if (rule.field === 'format') return (formatOf(source.file) === rule.value) === (rule.op === 'is');
  const { width = 0, height = 0 } = source;
  const n = { width, height, edge: Math.max(width, height), size: source.file.size / 1048576 }[rule.field];
  if (rule.op === 'gt') return n > rule.value;
  if (rule.op === 'lt') return n < rule.value;
  return rule.field === 'size' ? Math.abs(n - rule.value) < 0.01 : n === rule.value;
}

export function planBatch(
  items: Source[],
  steps: WorkflowStep[],
  allowFlatten = false,
  allowSkipLargeStego = false
) {
  const enabled = steps.filter(s => s.enabled);
  const rows = items.map((item, index) => {
    const { file, width, height } = item;
    const readable = !!width && !!height;
    const fmt = formatOf(file);
    const active = readable ? enabled.filter(s => s.rules?.every(r => matches(r, item)) ?? true) : [];
    const hasStrip = active.some(s => s.type === 'stripMetadata');
    const converts = active.some(s => s.type !== 'rename');
    const convertStep = [...active].reverse().find(s => s.type === 'convert');
    const isStripOnly = hasStrip &&
      active.every(s =>
        s.type === 'stripMetadata' ||
        s.type === 'rename' ||
        (s.type === 'convert' && (s.format === 'original' || s.format === `image/${fmt}`))
      ) &&
      ['png', 'jpeg', 'webp'].includes(fmt);

    const byteSafe = active.every(s =>
      s.type === 'rename' ||
      (s.type === 'stripMetadata' && ['png', 'webp'].includes(fmt)) ||
      (s.type === 'convert' && hasStrip && ['png', 'webp'].includes(fmt) &&
        (s.format === 'original' || s.format === `image/${fmt}`))
    );
    const animation = readable && active.length > 0 && !!item.animated && !byteSafe;
    const blocked = animation && !allowFlatten;

    const largePngStego = readable && !item.animated && hasStrip && fmt === 'png' &&
      (width! * height! > MAX_STEGO_SCAN_PIXELS);
    const largePngBlocked = largePngStego && isStripOnly && !allowSkipLargeStego;
    const largePngAutoFallback = largePngStego && !isStripOnly;

    const ready = readable && item.animated !== undefined && active.length > 0 && !blocked && !largePngBlocked;
    const name = plannedFilename(file, index, active);
    const jpeg = converts && resolveOutputMimeFromSteps(file, active) === 'image/jpeg';
    let mayHaveAlpha = fmt !== 'jpeg' && fmt !== 'bmp';
    for (const step of active) {
      if (step.type === 'aiBgRemove') mayHaveAlpha = true;
      if (step.type === 'fillBackground' || step.type === 'mockup' || step.type === 'border') {
        mayHaveAlpha = false;
      }
    }
    const alpha = jpeg && mayHaveAlpha;
    const fallback = converts && !['png', 'jpeg', 'webp'].includes(fmt) &&
      !(convertStep && convertStep.format !== 'original');
    const privacySkipped = enabled.some(s =>
      (s.type === 'stripMetadata' || s.type === 'privacyBlur') && !active.includes(s));

    return {
      active, ready, name, alpha, animation, blocked,
      largePngStego, largePngBlocked, largePngAutoFallback,
      fallback, privacySkipped, skipped: enabled.length - active.length,
    };
  });
  const names = uniqueOutputNames(rows.filter(r => r.ready).map(r => r.name));
  let next = 0;
  return rows.map(row => {
    const filename = row.ready ? names[next++] : row.name;
    const safe = portableName(row.name);
    return { ...row, filename, shortened: safe !== row.name, conflict: filename !== safe };
  });
}

const enums: Record<string, string[]> = {
  'resize.mode': ['max-edge', 'max-width', 'fit-box', 'cover-box', 'percent'],
  'fillBackground.mode': ['solid', 'gradient'], 'watermark.mode': ['corner', 'tile'],
  'rename.mode': ['keep', 'prefix-suffix', 'template'],
  'border.style': ['uniform', 'polaroid'], 'privacyBlur.style': ['mosaic', 'blur', 'solid'],
  ratio: ['1:1','4:3','3:4','16:9','9:16','3:2','2:3'],
  direction: ['horizontal','vertical','both'], model: ['isnet_quint8','isnet_fp16'],
  gradientId: WORKFLOW_GRADIENTS.map(g => g.id), preset: ['custom','fresh','film','vivid','bw','vintage'],
  filter: ['magic','bw','photocopy','gray','lighten'], position: ['br','bl','tr','tl','center'],
  polarity: ['auto','light','dark','color'], region: ['top-bar','bottom-bar','top-and-bottom','full'],
  format: ['original','image/jpeg','image/png','image/webp'],
};
const bounds: Record<string, [number, number]> = {
  width: [32,8192], height: [32,8192], percent: [10,200], paddingPct: [2,22], radiusPx: [0,32],
  brightness: [-50,50], contrast: [-50,50], saturation: [-100,100], sharpen: [0,100],
  strength: [30,100], radiusPct: [0,25], fontSizePct: [1.5,8], opacity: [0.08,1], angle: [-60,60],
  sensitivity: [0.35,0.95], sizePct: [5,35], intensity: [6,36], quality: [0.4,1], maxSizeKb: [0,20000],
};

function validRule(rule: StepRule) {
  if (!rule || Object.keys(rule).length !== 3) return false;
  if (rule.field === 'format') return ['is','not'].includes(rule.op) && formats.includes(rule.value);
  return ['width','height','size','edge'].includes(rule.field) && ['gt','lt','eq'].includes(rule.op)
    && Number.isFinite(rule.value) && rule.value >= 0 && rule.value <= 1000000;
}

function validField(type: string, key: string, value: unknown, fallback: unknown) {
  if (typeof value !== typeof fallback) return false;
  if (typeof value === 'boolean') return true;
  if (typeof value === 'number') {
    if (type === 'rotate') return [90,180,270].includes(value);
    const range = bounds[key];
    return range && value >= range[0] && value <= range[1];
  }
  if (typeof value !== 'string') return false;
  if (key === 'color' || key === 'bgColor') return /^#[0-9a-f]{6}$/i.test(value);
  const options = enums[type + '.' + key] ?? enums[key];
  return options ? options.includes(value) : value.length <= 4096;
}

export function encodeWorkflow(name: string, steps: WorkflowStep[]) {
  return JSON.stringify({ kind: 'zerodrop-image-workflow', version: 1, name,
    steps: steps.map(({ id: _id, ...options }) => options) }, null, 2);
}

export function decodeWorkflow(json: string) {
  const data = JSON.parse(json);
  if (data?.kind !== 'zerodrop-image-workflow' || data.version !== 1 ||
      typeof data.name !== 'string' || data.name.length > 256 ||
      !Array.isArray(data.steps) || !data.steps.length || data.steps.length > 100) throw Error('INVALID');
  const seen = new Set<WorkflowStepType>();
  const steps = data.steps.map((raw: Record<string, unknown>): WorkflowStep => {
    if (!raw || typeof raw !== 'object' || Array.isArray(raw)) throw Error('INVALID');
    const type = raw.type as WorkflowStepType;
    const step = createDefaultStep(type);
    if (!step || (SINGLETON_STEP_TYPES.has(type) && seen.has(type))) throw Error('INVALID');
    seen.add(type);
    for (const key of Object.keys(raw)) {
      if (key === 'type') continue;
      if (key === 'rules') {
        if (!Array.isArray(raw.rules) || raw.rules.length > 6 || !raw.rules.every(validRule)) throw Error('INVALID');
        if (raw.rules.length) step.rules = raw.rules;
        continue;
      }
      if (key === 'id' || !Object.prototype.hasOwnProperty.call(step, key) ||
          !validField(type, key, raw[key], step[key as keyof WorkflowStep])) throw Error('INVALID');
      Object.assign(step, { [key]: raw[key] });
    }
    return step;
  });
  return { name: data.name as string, steps: steps as WorkflowStep[] };
}
