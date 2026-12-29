import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { Conditions, WorkflowFiles } from './WorkflowControls';
import { planBatch, matches } from '../../lib/workflowPlan';
import { BeforeAfterSlider } from '../../components/BeforeAfterSlider';
import { createPortal } from 'react-dom';
import { emptyWorkflow, useWorkflowHistory } from './useWorkflowHistory';
import { hasAnimation } from '../../lib/workflowAnimation';
import JSZip from 'jszip';
import {
  AlertTriangle,
  Undo2,
  Redo2,
  AppWindow,
  Archive,
  ArrowDown,
  ArrowLeftRight,
  ArrowUp,
  Check,
  CheckCircle2,
  ChevronDown,
  ChevronUp,
  Clock,
  CopyPlus,
  Crop,
  Download,
  Eraser,
  Eye,
  EyeOff,
  FlipHorizontal2,
  FolderPlus,
  Frame,
  GripVertical,
  ImageDown,
  Loader2,
  Maximize2,
  PaintBucket,
  Pencil,
  Play,
  Plus,
  RotateCcw,
  RotateCw,
  Save,
  ScanLine,
  Settings,
  ShieldOff,
  SlidersHorizontal,
  Sparkles,
  Square,
  Stamp,
  Trash2,
  Type,
  X,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import { FileDropArea } from '../../components/FileDropArea';
import { ProgressBar } from '../../components/ProgressBar';
import { SaveToLocalButton } from '../../components/MobileSaveToVaultButton';
import { requestOpenSettings } from '../../components/SettingsModal';
import { downloadBlob, formatBytes } from '../../lib/format';
import { createDownscaledThumb, revokeThumbUrl } from '../../lib/thumbnail';
import { getBatchConcurrency, runBoundedPool } from '../../lib/concurrency';
import {
  buildBatchFolderName,
  uniqueOutputNames,
  clipName,
  sanitizeFolderSegment,
  getSaveLocationSummarySync,
  loadLocalSaveSettings,
  subscribeLocalSaveSettings,
  type LocalSaveSettings,
} from '../../lib/localSave';
import {
  ADJUST_PRESET_VALUES,
  DEFAULT_STARTER_WORKFLOWS,
  SINGLETON_STEP_TYPES,
  WORKFLOW_GRADIENTS,
  cloneSteps,
  createDefaultStep,
  plannedFilename,
  getStepSummary,
  loadSavedWorkflows,
  restoreMissingStarterWorkflows,
  runImageWorkflowOnFile,
  saveSavedWorkflows,
  serializeStepsForCompare,
  sortWorkflowsByRecent,
  workflowHasHeavySteps,
  type AdjustPresetId,
  type AdjustStep,
  type AiBgRemoveStep,
  type AutoWatermarkRemoveStep,
  type BatchImageOutput,
  type BorderStep,
  type CompressStep,
  type ConvertStep,
  type CropStep,
  type DocEnhanceStep,
  type FillBackgroundStep,
  type FlipStep,
  type GradientPresetId,
  type MockupStep,
  type PrivacyBlurStep,
  type RenameStep,
  type ResizeStep,
  type RotateStep,
  type SavedWorkflowPreset,
  type WatermarkStep,
  type WorkflowStep,
  type WorkflowStepType,
} from '../../lib/batchImageWorkflow';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';

interface QueueItem {
  id: string;
  file: File;
  thumbUrl: string;
  animated?: boolean;
  width?: number;
  height?: number;
  limitMissed?: boolean;
  status: 'skipped' | 'idle' | 'processing' | 'done' | 'error';
  output?: BatchImageOutput;
  error?: string;
}

const IMAGE_EXT_RE = /\.(png|jpe?g|webp|avif|bmp|gif)$/i;

const CONTINUOUS_STEP_KEYS = new Set([
  'text', 'prefix', 'suffix', 'template', 'width', 'height', 'maxSizeKb', 'percent',
  'brightness', 'contrast', 'opacity', 'sensitivity', 'saturation', 'intensity', 'strength',
  'fontSizePct', 'radiusPct', 'radiusPx', 'paddingPct', 'sharpen', 'sizePct',
  'quality', 'angle', 'color', 'bgColor', 'rules',
]);

interface StepCatalogItem {
  type: WorkflowStepType;
  zh: string;
  en: string;
  icon: typeof Maximize2;
  badgeZh?: string;
  badgeEn?: string;
}

const STEP_CATALOG: StepCatalogItem[] = [
  { type: 'resize', zh: '限制长边', en: 'Resize', icon: Maximize2 },
  { type: 'crop', zh: '居中裁剪', en: 'Center Crop', icon: Crop },
  { type: 'rotate', zh: '旋转', en: 'Rotate', icon: RotateCw },
  { type: 'flip', zh: '翻转', en: 'Flip', icon: FlipHorizontal2 },
  { type: 'aiBgRemove', zh: 'AI 抠图', en: 'AI Cutout', icon: Sparkles },
  { type: 'fillBackground', zh: '填充背景', en: 'Fill BG', icon: PaintBucket },
  { type: 'mockup', zh: '截图套壳', en: 'Mockup', icon: AppWindow },
  { type: 'adjust', zh: '滤镜调色', en: 'Tone & Filter', icon: SlidersHorizontal },
  { type: 'docEnhance', zh: '文档增白', en: 'Doc Scan', icon: ScanLine },
  { type: 'border', zh: '加边框', en: 'Border', icon: Frame },
  { type: 'watermark', zh: '文字水印', en: 'Watermark', icon: Stamp },
  { type: 'autoWatermarkRemove', zh: '自动去水印', en: 'Remove WM', icon: Eraser },
  { type: 'privacyBlur', zh: '隐私打码', en: 'Privacy Blur', icon: EyeOff },
  { type: 'stripMetadata', zh: '清除定位/AI', en: 'Strip EXIF/AI', icon: ShieldOff },
  { type: 'compress', zh: '压缩', en: 'Compress', icon: ImageDown },
  { type: 'convert', zh: '转格式', en: 'Convert', icon: ArrowLeftRight },
  { type: 'rename', zh: '批量命名', en: 'Batch Rename', icon: Type },
];

const SOLID_BG_SWATCHES = [
  { color: '#FFFFFF', zh: '纯白', en: 'White' },
  { color: '#0F1115', zh: '深黑', en: 'Black' },
  { color: '#DC2626', zh: '证件红', en: 'Red' },
  { color: '#2563EB', zh: '证件蓝', en: 'Blue' },
  { color: '#F1F5F9', zh: '浅灰', en: 'Gray' },
  { color: '#10B981', zh: '薄荷绿', en: 'Mint' },
];

function getStepMeta(type: WorkflowStepType): StepCatalogItem {
  return STEP_CATALOG.find((c) => c.type === type) || STEP_CATALOG[0];
}

export default function BatchImageWorkflowTool({
  initialFiles,
  onConsumeInitialFiles,
}: ToolComponentProps) {
  const { locale } = useLanguage();
  const zh = locale === 'zh';

  // Queue state
  const [items, setItems] = useState<QueueItem[]>([]);
  const [selectedId, setSelectedId] = useState<string | null>(null);
  const itemsRef = useRef<QueueItem[]>([]);
  itemsRef.current = items;
  const addInputRef = useRef<HTMLInputElement>(null);

  // Saved workflows (all editable, deletable & sorted by most recently used)
  const [savedWorkflows, setSavedWorkflows] = useState<SavedWorkflowPreset[]>(() =>
    loadSavedWorkflows()
  );
  const [running, setRunning] = useState(false);
  const [zipping, setZipping] = useState(false);
  const busy = running || zipping;
  const editor = useWorkflowHistory(busy);
  const { present: { id: activeWorkflowId, name: workflowName, steps },
    setSteps, setName: setWorkflowName, replace, associate, detachId } = editor;
  useEffect(() => {
    // Remove the obsolete automatic snapshot only, never the saved workflow list.
    try {
      localStorage.removeItem('zerodrop_batch_draft_v1');
    } catch {
      // Storage can be unavailable in a private browsing session.
    }
  }, []);
  const [saveFailed, setSaveFailed] = useState(false);
  const [allowFlatten, setAllowFlatten] = useState(false);
  const [allowSkipLargeStego, setAllowSkipLargeStego] = useState(false);
  const previewSection = useRef<HTMLDivElement>(null);
  const preflightSection = useRef<HTMLElement>(null);
  const actionSection = useRef<HTMLDivElement>(null);
  const queueSection = useRef<HTMLDivElement>(null);
  const uploadSection = useRef<HTMLDivElement>(null);
  const [typing, setTyping] = useState(false);
  useEffect(() => {
    const EDITABLE = 'input:not([type]),input[type=text],input[type=number],input[type=search],textarea';
    let rafId: number | null = null;
    const sync = (e?: FocusEvent) => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      const candidate = e?.type === 'focusout' ? e.relatedTarget : e?.target ?? document.activeElement;
      if (candidate instanceof Element) {
        setTyping(candidate.matches(EDITABLE));
        return;
      }
      rafId = requestAnimationFrame(() => {
        rafId = null;
        setTyping(!!document.activeElement?.matches(EDITABLE));
      });
    };
    document.addEventListener('focusin', sync);
    document.addEventListener('focusout', sync);
    return () => {
      if (rafId !== null) cancelAnimationFrame(rafId);
      document.removeEventListener('focusin', sync);
      document.removeEventListener('focusout', sync);
    };
  }, []);
  const [expandedStepIds, setExpandedStepIds] = useState<Record<string, boolean>>({});
  const [dragStepIndex, setDragStepIndex] = useState<number | null>(null);
  const [dragOverIndex, setDragOverIndex] = useState<number | null>(null);
  const [workflowMenuOpen, setWorkflowMenuOpen] = useState(false);
  const [saveFeedback, setSaveFeedback] = useState<string>('');
  const workflowMenuRef = useRef<HTMLDivElement>(null);
  const nameInputRef = useRef<HTMLInputElement>(null);

  // Live preview state + heavy ML/CV cache
  const heavyCacheRef = useRef<Map<string, Blob>>(new Map());
  const [selectedSourceUrl, setSelectedSourceUrl] = useState<string | null>(null);
  const selectedSourceUrlRef = useRef<string | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const previewUrlRef = useRef<string | null>(null);
  const [previewInfo, setPreviewInfo] = useState<{
    width: number;
    height: number;
    size: number;
    origSize: number;
    lossless: boolean;
    skippedHeavy: boolean;
  } | null>(null);
  const [compare, setCompare] = useState(false);
  const [previewError, setPreviewError] = useState(false);
  const [previewLoading, setPreviewLoading] = useState(false);
  const [previewStageText, setPreviewStageText] = useState('');
  const [previewNonce, setPreviewNonce] = useState(0);
  const forceHeavyPreviewRef = useRef(false);

  // Batch run state
  const [progress, setProgress] = useState(0);
  const [runStageText, setRunStageText] = useState('');
  const [lastRunSig, setLastRunSig] = useState<string | null>(null);
  const cancelRef = useRef(false);
  const batchAbortRef = useRef<AbortController | null>(null);
  const runningRef = useRef(false);
  runningRef.current = running;
  const zippingRef = useRef(false);
  zippingRef.current = zipping;
  const queueEpochRef = useRef(0);
  const unmountedRef = useRef(false);
  const removedIdsRef = useRef<Set<string>>(new Set());
  const lastPreviewItemIdRef = useRef<string | null>(null);
  const [batchFolderName, setBatchFolderName] = useState<string>(() =>
    buildBatchFolderName('批处理')
  );
  const [saveSettings, setSaveSettings] = useState<LocalSaveSettings | null>(null);

  useEffect(() => {
    let active = true;
    const refresh = () => {
      void loadLocalSaveSettings().then((s) => {
        if (active) setSaveSettings(s);
      });
    };
    refresh();
    const unsub = subscribeLocalSaveSettings(refresh);
    return () => {
      active = false;
      unsub();
    };
  }, []);

  useUnmountCleanup(() => {
    unmountedRef.current = true;
    queueEpochRef.current++;
    cancelRef.current = true;
    batchAbortRef.current?.abort();
    runningRef.current = false;
    for (const item of itemsRef.current) {
      revokeThumbUrl(item.thumbUrl);
    }
    if (selectedSourceUrlRef.current) URL.revokeObjectURL(selectedSourceUrlRef.current);
    if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
    heavyCacheRef.current.clear();
  });

  const addFiles = useCallback((incoming: File[]) => {
    const valid = incoming.filter(
      (f) => f.type.startsWith('image/') || IMAGE_EXT_RE.test(f.name)
    );
    if (valid.length === 0) return;

    const created: QueueItem[] = valid.map((file, idx) => ({
      id: `${Date.now()}-${idx}-${Math.random().toString(36).slice(2, 7)}`,
      file,
      thumbUrl: '',
      status: 'idle',
    }));

    const epoch = queueEpochRef.current;
    setAllowFlatten(false);
    setAllowSkipLargeStego(false);
    // Bound concurrent header & 192px thumbnail reads in small yielded chunks so 50+ photos
    // never decode full-res queue bitmaps or trigger 50 cascading <img onLoad> re-renders.
    void (async () => {
      const CHUNK_SIZE = 4;
      for (let i = 0; i < created.length; i += CHUNK_SIZE) {
        if (unmountedRef.current || queueEpochRef.current !== epoch) break;
        const group = created.slice(i, i + CHUNK_SIZE);
        const batchData = new Map<
          string,
          { animated: boolean; thumbUrl: string; width: number; height: number }
        >();

        for (const item of group) {
          if (unmountedRef.current || queueEpochRef.current !== epoch) break;
          if (removedIdsRef.current.has(item.id)) continue;
          const [animated, thumb] = await Promise.all([
            hasAnimation(item.file),
            createDownscaledThumb(item.file, 192),
          ]);
          if (
            unmountedRef.current ||
            queueEpochRef.current !== epoch ||
            removedIdsRef.current.has(item.id)
          ) {
            revokeThumbUrl(thumb.thumbUrl);
            continue;
          }
          // If decode failed completely, revoke fallback URL and mark unreadable (0x0)
          if (thumb.isFallback && thumb.width === 0) {
            revokeThumbUrl(thumb.thumbUrl);
            batchData.set(item.id, { animated, thumbUrl: '', width: 0, height: 0 });
          } else {
            batchData.set(item.id, {
              animated,
              thumbUrl: thumb.thumbUrl,
              width: thumb.width,
              height: thumb.height,
            });
          }
        }

        if (unmountedRef.current || queueEpochRef.current !== epoch) {
          for (const entry of batchData.values()) revokeThumbUrl(entry.thumbUrl);
          break;
        }
        if (batchData.size > 0) {
          setItems((prev) =>
            prev.map((item) => {
              const info = batchData.get(item.id);
              return info
                ? {
                    ...item,
                    animated: info.animated,
                    thumbUrl: info.thumbUrl,
                    width: info.width,
                    height: info.height,
                  }
                : item;
            })
          );
        }
        if (i + CHUNK_SIZE < created.length) {
          await new Promise<void>((resolve) => setTimeout(resolve, 0));
        }
      }
    })();
    setItems((prev) => {
      const next = [...prev, ...created];
      setSelectedId((cur) => cur || created[0].id);
      return next;
    });
  }, []);

  useInitialFiles(initialFiles, onConsumeInitialFiles, addFiles);

  // Clipboard Ctrl+V paste support
  useEffect(() => {
    const handlePaste = (e: ClipboardEvent) => {
      if (runningRef.current || zippingRef.current) return;
      const activeTag = document.activeElement?.tagName;
      if (activeTag === 'INPUT' || activeTag === 'TEXTAREA') return;
      const files = Array.from(e.clipboardData?.files || []).filter(
        (f) => f.type.startsWith('image/') || IMAGE_EXT_RE.test(f.name)
      );
      if (files.length > 0) {
        addFiles(files);
      }
    };
    window.addEventListener('paste', handlePaste);
    return () => window.removeEventListener('paste', handlePaste);
  }, [addFiles]);

  const removeItem = useCallback((id: string) => {
    removedIdsRef.current.add(id);
    const current = itemsRef.current;
    const target = current.find((i) => i.id === id);
    const next = current.filter((i) => i.id !== id);
    if (target) {
      revokeThumbUrl(target.thumbUrl);
    }
    for (const key of Array.from(heavyCacheRef.current.keys())) {
      if (key.includes(id)) {
        heavyCacheRef.current.delete(key);
      }
    }
    setItems(next);
    setSelectedId((cur) => (cur === id ? next[0]?.id || null : cur));
    if (next.length === 0) setLastRunSig(null);
  }, []);

  const clearAllItems = useCallback(() => {
    queueEpochRef.current++;
    removedIdsRef.current.clear();
    for (const item of itemsRef.current) {
      revokeThumbUrl(item.thumbUrl);
    }
    heavyCacheRef.current.clear();
    setItems([]);
    setSelectedId(null);
    setAllowFlatten(false);
    setAllowSkipLargeStego(false);
    if (selectedSourceUrlRef.current) {
      URL.revokeObjectURL(selectedSourceUrlRef.current);
      selectedSourceUrlRef.current = null;
    }
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    lastPreviewItemIdRef.current = null;
    setSelectedSourceUrl(null);
    setPreviewUrl(null);
    setPreviewInfo(null);
    setLastRunSig(null);
  }, []);

  const selectedItem = useMemo(
    () => items.find((i) => i.id === selectedId) || items[0] || null,
    [items, selectedId]
  );

  // Lazily keep full-res object URL ONLY for the single selected preview / BeforeAfterSlider
  useEffect(() => {
    const file = selectedItem?.file;
    if (!file) {
      if (selectedSourceUrlRef.current) {
        const old = selectedSourceUrlRef.current;
        selectedSourceUrlRef.current = null;
        setTimeout(() => URL.revokeObjectURL(old), 200);
      }
      setSelectedSourceUrl(null);
      return;
    }
    const nextUrl = URL.createObjectURL(file);
    const old = selectedSourceUrlRef.current;
    selectedSourceUrlRef.current = nextUrl;
    setSelectedSourceUrl(nextUrl);
    if (old) setTimeout(() => URL.revokeObjectURL(old), 200);
  }, [selectedItem?.id, selectedItem?.file]);

  // Pipeline manipulation
  const addStep = useCallback(
    (type: WorkflowStepType) => {
      if (SINGLETON_STEP_TYPES.has(type)) {
        const existing = steps.find((s) => s.type === type);
        if (existing) {
          setSteps((prev) =>
            prev.map((s) => (s.id === existing.id ? { ...s, enabled: true } : s))
          );
          setExpandedStepIds({ [existing.id]: true });
          return;
        }
      }
      const fresh = createDefaultStep(type);
      setSteps((prev) => [...prev, fresh]);
      setExpandedStepIds({ [fresh.id]: true });
    },
    [steps]
  );

  const updateStep = useCallback((id: string, patch: Partial<WorkflowStep>) => {
    const keys = Object.keys(patch);
    const isPresetApply =
      keys.length > 2 && 'preset' in patch && (patch as Partial<AdjustStep>).preset !== 'custom';
    const continuousKey = isPresetApply ? undefined : keys.find((k) => CONTINUOUS_STEP_KEYS.has(k));
    setSteps(
      (prev) => prev.map((s) => (s.id === id ? ({ ...s, ...patch } as WorkflowStep) : s)),
      continuousKey ? `${id}:${continuousKey}` : undefined
    );
  }, [setSteps]);

  const removeStep = useCallback((id: string) => {
    setSteps((prev) => prev.filter((s) => s.id !== id));
    setExpandedStepIds((prev) => {
      const next = { ...prev };
      delete next[id];
      return next;
    });
  }, []);

  const clearAllSteps = useCallback(() => {
    if (!window.confirm(zh ? '清空全部步骤？可以通过撤销找回。' : 'Clear every step? You can undo this.')) return;
    setSteps([]);
    setExpandedStepIds({});
  }, [zh, setSteps]);

  const moveStep = useCallback((fromIdx: number, toIdx: number) => {
    setSteps((prev) => {
      if (fromIdx < 0 || fromIdx >= prev.length || toIdx < 0 || toIdx >= prev.length || fromIdx === toIdx) {
        return prev;
      }
      const next = [...prev];
      const [moved] = next.splice(fromIdx, 1);
      next.splice(toIdx, 0, moved);
      return next;
    });
  }, []);

  const toggleExpandStep = useCallback((id: string) => {
    setExpandedStepIds((prev) => ({ ...prev, [id]: !prev[id] }));
  }, []);

  // Close workflow dropdown on outside click or Escape
  useEffect(() => {
    if (!workflowMenuOpen) return;
    const handleOutside = (e: MouseEvent) => {
      if (workflowMenuRef.current && !workflowMenuRef.current.contains(e.target as Node)) {
        setWorkflowMenuOpen(false);
      }
    };
    const handleEsc = (e: KeyboardEvent) => {
      if (e.key === 'Escape') setWorkflowMenuOpen(false);
    };
    document.addEventListener('mousedown', handleOutside);
    window.addEventListener('keydown', handleEsc);
    return () => {
      document.removeEventListener('mousedown', handleOutside);
      window.removeEventListener('keydown', handleEsc);
    };
  }, [workflowMenuOpen]);

  const flashSaveFeedback = useCallback((msg: string) => {
    setSaveFeedback(msg);
    window.setTimeout(() => {
      setSaveFeedback((cur) => (cur === msg ? '' : cur));
    }, 2200);
  }, []);

  const getDisplayWorkflowName = useCallback(
    (wf: SavedWorkflowPreset) => (zh ? wf.name : wf.nameEn || wf.name),
    [zh]
  );

  const activeSavedWorkflow = useMemo(
    () => (activeWorkflowId ? savedWorkflows.find((w) => w.id === activeWorkflowId) || null : null),
    [activeWorkflowId, savedWorkflows]
  );

  const isCurrentDirty = useMemo(() => {
    if (!activeSavedWorkflow) return steps.length > 0 || workflowName.trim().length > 0;
    const savedName = getDisplayWorkflowName(activeSavedWorkflow).trim();
    if (workflowName.trim() !== savedName) return true;
    return (
      serializeStepsForCompare(steps) !== serializeStepsForCompare(activeSavedWorkflow.steps)
    );
  }, [activeSavedWorkflow, getDisplayWorkflowName, workflowName, steps]);

  const hasMissingStarters = useMemo(() => {
    const ids = new Set(savedWorkflows.map((w) => w.id));
    return DEFAULT_STARTER_WORKFLOWS.some((s) => !ids.has(s.id));
  }, [savedWorkflows]);

  const persist = useCallback((next: SavedWorkflowPreset[]) => {
    const success = saveSavedWorkflows(next);
    setSaveFailed(!success);
    setSaveFeedback('');
    if (success) setSavedWorkflows(next);
    return success;
  }, []);
  const touchWorkflowInList = useCallback((id: string) => {
    const now = Date.now();
    persist(sortWorkflowsByRecent(savedWorkflows.map(w => w.id === id ? { ...w, lastUsedAt: now } : w)));
  }, [persist, savedWorkflows]);

  const canSwitch = useCallback(() => {
    if (!isCurrentDirty) return true;
    return window.confirm(zh ? '当前修改尚未保存为流程。切换后可通过撤销找回，继续吗？'
      : 'Switch workflows with unsaved changes? You can undo this switch.');
  }, [isCurrentDirty, zh]);

  const handleSelectWorkflow = useCallback(
    (wf: SavedWorkflowPreset) => {
      if (!canSwitch()) return;
      setAllowFlatten(false);
      setAllowSkipLargeStego(false);
      replace({ id: wf.id, name: getDisplayWorkflowName(wf), steps: cloneSteps(wf.steps) });
      setExpandedStepIds({});
      setWorkflowMenuOpen(false);
      touchWorkflowInList(wf.id);
    },
    [getDisplayWorkflowName, touchWorkflowInList, replace, canSwitch]
  );

  const handleStartNewWorkflow = useCallback(() => {
    if (!canSwitch()) return;
    setAllowFlatten(false);
    setAllowSkipLargeStego(false);
    if (activeWorkflowId || steps.length || workflowName) replace(emptyWorkflow());
    setExpandedStepIds({});
    setWorkflowMenuOpen(false);
    window.setTimeout(() => {
      nameInputRef.current?.focus();
      nameInputRef.current?.select();
    }, 30);
  }, [activeWorkflowId, steps.length, workflowName, replace, canSwitch]);

  const handleSaveCurrentWorkflow = useCallback(() => {
    if (steps.length === 0) return;
    const trimmed = workflowName.trim() || (zh ? `自定义流程 ${savedWorkflows.length + 1}` : `Workflow ${savedWorkflows.length + 1}`);
    const now = Date.now();
    if (activeWorkflowId && savedWorkflows.some((w) => w.id === activeWorkflowId)) {
      const next = sortWorkflowsByRecent(
        savedWorkflows.map((w) =>
          w.id === activeWorkflowId
            ? {
                ...w,
                name: trimmed,
                nameEn: trimmed,
                builtIn: false,
                steps: cloneSteps(steps),
                lastUsedAt: now,
                updatedAt: now,
              }
            : w
        )
      );
      if (!persist(next)) return;
      associate(activeWorkflowId, trimmed);
      flashSaveFeedback(zh ? '已保存修改' : 'Saved changes');
    } else {
      const created: SavedWorkflowPreset = {
        id: `user-${now.toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
        name: trimmed,
        builtIn: false,
        steps: cloneSteps(steps),
        lastUsedAt: now,
        updatedAt: now,
      };
      const next = sortWorkflowsByRecent([created, ...savedWorkflows]);
      if (!persist(next)) return;
      associate(created.id, trimmed);
      flashSaveFeedback(zh ? '已保存流程' : 'Workflow saved');
    }
  }, [activeWorkflowId, associate, flashSaveFeedback, persist, savedWorkflows, steps, workflowName, zh]);

  const handleSaveAsNewWorkflow = useCallback(() => {
    if (steps.length === 0) return;
    const baseName = workflowName.trim() || (zh ? '自定义流程' : 'Custom Workflow');
    const existingNames = new Set(savedWorkflows.map((w) => getDisplayWorkflowName(w).trim()));
    let finalName = baseName;
    if (existingNames.has(finalName)) {
      let n = 2;
      while (existingNames.has(`${baseName} (${n})`)) n++;
      finalName = `${baseName} (${n})`;
    }
    const now = Date.now();
    const created: SavedWorkflowPreset = {
      id: `user-${now.toString(36)}-${Math.random().toString(36).slice(2, 5)}`,
      name: finalName,
      builtIn: false,
      steps: cloneSteps(steps),
      lastUsedAt: now,
      updatedAt: now,
    };
    const next = sortWorkflowsByRecent([created, ...savedWorkflows]);
    if (!persist(next)) return;
    associate(created.id, finalName);
    flashSaveFeedback(zh ? '已另存为新流程' : 'Saved as new');
  }, [associate, flashSaveFeedback, getDisplayWorkflowName, persist, savedWorkflows, steps, workflowName, zh]);

  const handleDeleteWorkflowById = useCallback(
    (id: string) => {
      const next = savedWorkflows.filter((w) => w.id !== id);
      if (!persist(next)) return;
      detachId(id);
    },
    [detachId, persist, savedWorkflows]
  );

  const handleRestoreStarters = useCallback(() => {
    const next = restoreMissingStarterWorkflows(savedWorkflows);
    if (!persist(next)) return;
    flashSaveFeedback(zh ? '已恢复推荐流程' : 'Starters restored');
  }, [flashSaveFeedback, persist, savedWorkflows, zh]);

  const currentRunSig = useMemo(
    () => `${allowFlatten}|${allowSkipLargeStego}|${serializeStepsForCompare(steps)}|${items.map((i) => i.id).join(',')}`,
    [steps, items, allowFlatten, allowSkipLargeStego]
  );
  const resultsAreStale = useMemo(
    () => lastRunSig !== null && lastRunSig !== currentRunSig,
    [lastRunSig, currentRunSig]
  );

  const plans = useMemo(
    () => planBatch(items, steps, allowFlatten, allowSkipLargeStego),
    [items, steps, allowFlatten, allowSkipLargeStego]
  );
  const selectedIndex = selectedItem ? items.indexOf(selectedItem) : -1;
  const selectedPlan = plans[selectedIndex];
  const checking = items.some(i => i.width === undefined || i.animated === undefined);
  const readyCount = plans.filter(p => p.ready).length;
  const unreadable = items.filter(i => i.width === 0).length;
  const conflicts = plans.filter(p => p.ready && p.conflict).length;
  const previewSteps = useMemo(() => steps.filter(step => step.enabled && selectedItem &&
    (step.rules?.every(r => matches(r, selectedItem)) ?? true)), [steps, selectedItem]);

  // Live debounced preview on selected image
  useEffect(() => {
    setPreviewError(false);
    setPreviewLoading(false);
    if (!selectedItem?.width || !selectedPlan?.ready || !previewSteps.length || running) {
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current);
        previewUrlRef.current = null;
      }
      lastPreviewItemIdRef.current = null;
      setPreviewUrl(null);
      setPreviewInfo(null);
      return;
    }

    if (!resultsAreStale && selectedItem.status === 'error') {
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current);
        previewUrlRef.current = null;
      }
      lastPreviewItemIdRef.current = selectedItem.id;
      setPreviewUrl(null);
      setPreviewInfo(null);
      setPreviewError(true);
      return;
    }

    // Clear stale preview only when switching to a different image, not on parameter tweaks
    // (preserves <BeforeAfterSlider> position and eliminates flicker while editing sliders).
    if (lastPreviewItemIdRef.current !== selectedItem.id) {
      if (previewUrlRef.current) {
        URL.revokeObjectURL(previewUrlRef.current);
        previewUrlRef.current = null;
      }
      lastPreviewItemIdRef.current = selectedItem.id;
      setPreviewUrl(null);
      setPreviewInfo(null);
    }

    setPreviewLoading(true);
    let cancelled = false;
    const runHeavy = forceHeavyPreviewRef.current;
    forceHeavyPreviewRef.current = false;

    const timer = window.setTimeout(
      async () => {
        setPreviewStageText('');
        try {
          const out = (!resultsAreStale && selectedItem.output) ||
            await runImageWorkflowOnFile(selectedItem.file, selectedIndex, previewSteps, {
            heavyCache: heavyCacheRef.current,
            fileKey: selectedItem.id,
            skipUncachedHeavy: !runHeavy,
            allowSkipLargeStego,
            locale,
            onStepProgress: (msg) => {
              if (!cancelled) setPreviewStageText(msg);
            },
          });
          if (cancelled) return;
          const nextUrl = URL.createObjectURL(out.blob);
          if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
          previewUrlRef.current = nextUrl;
          setPreviewUrl(nextUrl);
          setPreviewInfo({
            width: out.width,
            height: out.height,
            size: out.outputSize,
            origSize: out.originalSize,
            lossless: out.losslessPassThrough,
            skippedHeavy: Boolean(out.skippedHeavySteps),
          });
        } catch {
          if (!cancelled) {
            if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
            previewUrlRef.current = null;
            setPreviewUrl(null);
            setPreviewInfo(null);
            setPreviewError(true);
          }
        } finally {
          if (!cancelled) {
            setPreviewLoading(false);
            setPreviewStageText('');
          }
        }
      },
      runHeavy ? 10 : 220
    );

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [selectedItem, selectedIndex, previewSteps, locale, previewNonce, running, resultsAreStale, selectedPlan?.ready, allowSkipLargeStego]);

  const triggerHeavyPreview = useCallback(() => {
    forceHeavyPreviewRef.current = true;
    setPreviewNonce((n) => n + 1);
  }, []);

  // Run batch across all queued files (bounded Desktop multi-core parallelism; serialized on mobile or heavy AI/CV steps)
  const handleRunBatch = useCallback(async (resume = false) => {
    if (runningRef.current || zippingRef.current || checking || !readyCount || itemsRef.current.length === 0) return;
    runningRef.current = true;
    cancelRef.current = false;
    const controller = new AbortController();
    batchAbortRef.current = controller;
    setRunning(true);
    setProgress(0);
    setRunStageText('');
    const folderPrefix = workflowName.trim() || (zh ? '批处理' : 'Batch');
    if (!resume) setBatchFolderName(buildBatchFolderName(folderPrefix));
    if (activeWorkflowId) {
      touchWorkflowInList(activeWorkflowId);
    }

    const snapshot = [...items];
    setLastRunSig(null);
    const shouldRun = (item: QueueItem) => !resume || item.status === 'idle' || item.status === 'error';
    const work = snapshot.map((item, idx) => ({ item, idx })).filter(row => shouldRun(row.item));
    const total = work.length;
    setItems(prev => prev.map(item => shouldRun(item)
      ? { ...item, status: 'idle', limitMissed: false, output: undefined, error: undefined }
      : item));

    const hasHeavyActive = work.some(({ idx }) => plans[idx]?.ready && workflowHasHeavySteps(plans[idx].active));
    const concurrency = getBatchConcurrency(hasHeavyActive);
    let completedCount = 0;

    try {
      await runBoundedPool(
        work,
        concurrency,
        async ({ item, idx }, pos) => {
          if (cancelRef.current || controller.signal.aborted || unmountedRef.current) return;
          const plan = plans[idx];
          if (!plan.ready) {
            setItems(prev => prev.map(x => x.id === item.id ? {
              ...x, status: item.width ? 'skipped' : 'error',
              error: item.width ? undefined : (zh ? '无法读取图片' : 'Cannot read image'),
            } : x));
            completedCount++;
            setProgress(Math.round((completedCount / total) * 100));
            return;
          }
          setItems((prev) =>
            prev.map((x) => (x.id === item.id ? { ...x, status: 'processing', error: undefined } : x))
          );

          try {
            const output = await runImageWorkflowOnFile(item.file, idx, plan.active, {
              heavyCache: heavyCacheRef.current,
              fileKey: item.id,
              skipUncachedHeavy: false,
              allowSkipLargeStego,
              locale,
              onStepProgress: (msg, stepPct) => {
                if (unmountedRef.current) return;
                setRunStageText(msg);
                if (concurrency === 1 && typeof stepPct === 'number') {
                  const frac = Math.max(0, Math.min(0.99, stepPct / 100));
                  setProgress(Math.max(1, Math.min(99, Math.round(((pos + frac) / total) * 100))));
                }
              },
            });
            if (output.filename === plan.name) output.filename = plan.filename;
            if (unmountedRef.current || (cancelRef.current && !runningRef.current)) return;
            setItems((prev) =>
              prev.map((x) =>
                x.id === item.id ? { ...x, status: 'done', output } : x
              )
            );
          } catch (err) {
            if (unmountedRef.current) return;
            const reason = err instanceof Error ? err.message : String(err);
            const msg = reason === 'SIZE_LIMIT_UNREACHABLE'
              ? (zh ? '无法压到指定体积，请提高上限或改用其他格式' : 'Size limit unreachable. Raise the limit or change format.')
              : reason === 'ANIMATED_IMAGE'
                ? (zh ? '带旋转方向的动图暂不支持保留动画清理，请勾选允许导出为静态图或改用仅重命名。' : 'Rotated animated images cannot preserve animation during metadata stripping. Enable still-image export or rename only.')
                : reason;
            setItems((prev) =>
              prev.map((x) => (x.id === item.id ? { ...x, status: 'error', error: msg, limitMissed: reason === 'SIZE_LIMIT_UNREACHABLE' } : x))
            );
          }

          if (!unmountedRef.current) {
            completedCount++;
            setProgress(Math.round((completedCount / total) * 100));
          }
        },
        controller.signal
      );

      if (!unmountedRef.current) {
        setLastRunSig(currentRunSig);
      }
    } catch (err) {
      if (err instanceof DOMException && err.name === 'AbortError') {
        if (!unmountedRef.current) {
          setLastRunSig(currentRunSig);
        }
      } else {
        throw err;
      }
    } finally {
      if (batchAbortRef.current === controller) {
        batchAbortRef.current = null;
      }
      runningRef.current = false;
      if (!unmountedRef.current) {
        setRunning(false);
        setRunStageText('');
      }
    }
  }, [items, checking, readyCount, plans, currentRunSig, allowSkipLargeStego, locale, zh, workflowName, activeWorkflowId, touchWorkflowInList]);

  const doneItems = useMemo(
    () => items.filter((i): i is QueueItem & { output: BatchImageOutput } => i.status === 'done' && Boolean(i.output)),
    [items]
  );

  const outputFolder = sanitizeFolderSegment(
    clipName(sanitizeFolderSegment(batchFolderName, 'ZeroDrop-Batch'), 60),
    'ZeroDrop-Batch'
  );
  const latestSig = useRef(currentRunSig);
  latestSig.current = currentRunSig;
  const handleDownloadZip = useCallback(async () => {
    if (doneItems.length === 0 || zipping || running || resultsAreStale) return;
    setZipping(true);
    try {
      const zip = new JSZip();
      const folderName = outputFolder;
      const folder = zip.folder(folderName) || zip;
      const names = uniqueOutputNames(doneItems.map(item => item.output.filename));
      doneItems.forEach((item, i) => folder.file(names[i], item.output.blob));

      const blob = await zip.generateAsync({ type: 'blob' });
      if (latestSig.current !== lastRunSig) return;
      downloadBlob(blob, `${folderName}.zip`);
    } finally {
      setZipping(false);
    }
  }, [doneItems, outputFolder, zipping, running, resultsAreStale, lastRunSig]);

  const stepCounts = useMemo(() => {
    const map = new Map<WorkflowStepType, number>();
    for (const s of steps) {
      map.set(s.type, (map.get(s.type) || 0) + 1);
    }
    return map;
  }, [steps]);

  const saveLocationText = useMemo(() => {
    if (!saveSettings) return '';
    return getSaveLocationSummarySync(saveSettings, locale);
  }, [saveSettings, locale]);

  const totalOrigBytes = useMemo(
    () => doneItems.reduce((acc, i) => acc + i.output.originalSize, 0),
    [doneItems]
  );
  const totalOutBytes = useMemo(
    () => doneItems.reduce((acc, i) => acc + i.output.outputSize, 0),
    [doneItems]
  );
  const totalSavedPct =
    totalOrigBytes > 0 ? Math.round(((totalOutBytes - totalOrigBytes) / totalOrigBytes) * 100) : 0;

  const sampleFilename = selectedPlan?.filename ?? plannedFilename(
    new File([], 'photo.jpg', { type: 'image/jpeg' }), 0, steps.filter(s => s.enabled)
  );

  const hasHeavyStep = useMemo(() => workflowHasHeavySteps(steps), [steps]);

  const cleanedPngs = doneItems.filter(i => i.output.pngPrivacy === 'removed').length;
  const unscannedAnimations = doneItems.filter(i => i.output.pngPrivacy === 'animated').length;
  const skippedLimitPngs = doneItems.filter(i => i.output.pngPrivacy === 'skipped-limit').length;
  const failed = items.filter(i => i.status === 'error');
  const missed = failed.filter(i => i.limitMissed).length;
  const skipped = items.filter(i => i.status === 'skipped').length;
  const pending = items.filter(i => i.status === 'idle').length;
  const alphaRisk = plans.filter(p => p.ready && p.alpha).length;
  const fallbackCount = plans.filter(p => p.ready && p.fallback).length;
  const privacySkipped = plans.filter(p => p.ready && p.privacySkipped).length;
  const animatedRisk = plans.filter(p => p.animation).length;
  const blockedCount = plans.filter(p => p.blocked).length;
  const largePngBlockedCount = plans.filter(p => p.largePngBlocked).length;
  const largePngStripOnlyCount = plans.filter(p => p.largePngStego && !p.largePngAutoFallback).length;
  const largePngAutoCount = plans.filter(p => p.ready && p.largePngAutoFallback).length;
  const shortened = plans.filter(p => p.ready && p.shortened).length;
  const skippedCount = plans.filter((p, idx) => !!items[idx].width && !p.ready && !p.blocked && !p.largePngBlocked).length;
  const saved = totalOrigBytes - totalOutBytes;
  const exportReport = () => {
    const report = items.map((i, index) => ({
      source: i.file.name,
      sourceBytes: i.file.size,
      status: i.status,
      steps: plans[index].active.map(s => s.type),
      skippedSteps: plans[index].skipped,
      output: i.output?.filename,
      bytes: i.output?.outputSize,
      pngPrivacy: i.output?.pngPrivacy,
      width: i.output?.width,
      height: i.output?.height,
      reason: i.status === 'error'
        ? (i.limitMissed ? 'SIZE_LIMIT_UNREACHABLE' : i.error)
        : plans[index].blocked
          ? 'ANIMATION_PROTECTED'
          : plans[index].largePngBlocked
            ? 'PNG_STEGO_PIXEL_LIMIT'
            : i.status === 'skipped'
              ? 'NO_MATCHING_STEPS'
              : i.status === 'idle'
                ? 'UNPROCESSED'
                : undefined,
    }));
    downloadBlob(new Blob([JSON.stringify(report, null, 2)], { type: 'application/json' }),
      outputFolder + '.report.json');
  };

  const goTo = (el: HTMLElement | null) => el?.scrollIntoView({ block: 'start', behavior: 'smooth' });
  const hasResults = !!lastRunSig && !resultsAreStale && !running;
  const hasDownloadableResults = hasResults && doneItems.length > 0;
  const mobileNeedsReview = !readyCount || blockedCount > 0 || largePngBlockedCount > 0 || privacySkipped > 0;
  const historyButton = 'inline-flex items-center gap-1.5 rounded-lg border border-slate-500/20 px-2.5 py-1.5 text-xs font-semibold hover:bg-blue-500/10 disabled:opacity-40';
  return (
    <div className="space-y-4 pb-20 lg:pb-0">
      {/* Top Bar: 我的流程 (Recent-sorted dropdown + direct rename + save/save-as + delete) */}
      <div className="zd-panel p-3.5 sm:p-4">
        <div className="flex flex-col gap-2.5 lg:flex-row lg:items-center">
          {/* Left: Label + Recent-Sorted Workflow Picker Dropdown */}
          <div ref={workflowMenuRef} className="relative flex items-center gap-2.5">
            <span className="shrink-0 text-sm font-bold text-slate-900 dark:text-white">
              {zh ? '我的流程' : 'My Flows'}
            </span>

            <div className="min-w-0 flex-1 lg:w-64 lg:flex-none">
              <button
                type="button"
                disabled={busy}
                onClick={() => setWorkflowMenuOpen((v) => !v)}
                aria-expanded={workflowMenuOpen}
                aria-label={zh ? '切换已保存流程（按最近使用排序）' : 'Switch saved workflow'}
                className={`flex w-full items-center justify-between gap-2 rounded-xl border px-3 py-2 text-left text-xs font-semibold transition-colors ${
                  workflowMenuOpen
                    ? 'border-blue-500/60 bg-blue-50/40 text-slate-950 dark:border-blue-400/60 dark:bg-blue-500/10 dark:text-white'
                    : 'border-slate-900/10 bg-well-light text-slate-800 hover:border-blue-500/40 dark:border-white/10 dark:bg-well-dark dark:text-slate-100'
                }`}
              >
                <span className="flex min-w-0 items-center gap-1.5">
                  <Clock className="h-3.5 w-3.5 shrink-0 text-blue-500" />
                  <span className="truncate">
                    {activeSavedWorkflow
                      ? getDisplayWorkflowName(activeSavedWorkflow)
                      : isCurrentDirty
                        ? (zh ? '未保存的流程' : 'Unsaved Flow')
                        : (zh ? '新建自定义流程' : 'New Custom Flow')}
                  </span>
                </span>
                <ChevronDown
                  className={`h-3.5 w-3.5 shrink-0 text-slate-400 transition-transform ${
                    workflowMenuOpen ? 'rotate-180' : ''
                  }`}
                />
              </button>

              {/* Rich Custom Popover Menu: Strictly sorted by most recently used */}
              {workflowMenuOpen && (
                <div
                  role="listbox"
                  className="absolute left-0 right-0 top-full z-40 mt-1.5 overflow-hidden rounded-2xl border border-slate-900/12 bg-white shadow-xl dark:border-white/12 dark:bg-[#151821] sm:right-auto sm:w-[370px]"
                >
                  <div className="flex items-center justify-between gap-2 border-b border-slate-900/[0.07] bg-well-light/70 px-3 py-2 dark:border-white/[0.07] dark:bg-white/[0.03]">
                    <span className="inline-flex items-center gap-1 text-[11px] font-semibold text-slate-500 dark:text-slate-400">
                      <Clock className="h-3 w-3 text-blue-500" />
                      <span>
                        {zh
                          ? `最近使用排序 (${savedWorkflows.length})`
                          : `Sorted by Recent (${savedWorkflows.length})`}
                      </span>
                    </span>
                    <button
                      type="button"
                      onClick={handleStartNewWorkflow}
                      className="inline-flex items-center gap-1 rounded-lg bg-blue-600 px-2 py-1 text-[11px] font-semibold text-white hover:bg-blue-700"
                    >
                      <Plus className="h-3 w-3" />
                      <span>{zh ? '新建自定义流程' : 'New Flow'}</span>
                    </button>
                  </div>

                  <div className="max-h-[300px] divide-y divide-slate-900/[0.05] overflow-y-auto dark:divide-white/[0.05]">
                    {savedWorkflows.length === 0 ? (
                      <div className="px-4 py-6 text-center text-xs text-slate-500 dark:text-slate-400">
                        {zh
                          ? '暂无已保存流程，编辑上方名称并点击「保存流程」即可收藏。'
                          : 'No saved workflows yet. Name your flow and click Save.'}
                      </div>
                    ) : (
                      savedWorkflows.map((wf, idx) => {
                        const isSelected = wf.id === activeWorkflowId;
                        const stepNames = wf.steps
                          .filter((s) => s.enabled)
                          .slice(0, 4)
                          .map((s) => {
                            const m = getStepMeta(s.type);
                            return zh ? m.zh : m.en;
                          })
                          .join(' → ');
                        const extraSteps = wf.steps.filter((s) => s.enabled).length - 4;

                        return (
                          <div
                            key={wf.id}
                            className={`flex items-center gap-2 px-3 py-2.5 transition-colors ${
                              isSelected
                                ? 'bg-blue-500/[0.08] dark:bg-blue-500/15'
                                : 'hover:bg-slate-50 dark:hover:bg-white/[0.04]'
                            }`}
                          >
                            <button
                              type="button"
                              onClick={() => handleSelectWorkflow(wf)}
                              className="min-w-0 flex-1 text-left"
                            >
                              <div className="flex items-center gap-1.5">
                                {isSelected && (
                                  <Check className="h-3.5 w-3.5 shrink-0 text-blue-600 dark:text-blue-400" />
                                )}
                                <span
                                  className={`truncate text-xs font-bold ${
                                    isSelected
                                      ? 'text-blue-700 dark:text-blue-300'
                                      : 'text-slate-900 dark:text-white'
                                  }`}
                                >
                                  {getDisplayWorkflowName(wf)}
                                </span>
                                {idx === 0 && (
                                  <span className="shrink-0 rounded bg-emerald-500/12 px-1.5 py-0.5 text-[9px] font-semibold text-emerald-700 dark:text-emerald-300">
                                    {zh ? '最近' : 'Recent'}
                                  </span>
                                )}
                                <span className="ml-auto shrink-0 font-mono text-[10px] text-slate-500 dark:text-slate-400">
                                  {wf.steps.length} {zh ? '步' : wf.steps.length === 1 ? 'step' : 'steps'}
                                </span>
                              </div>
                              <p className="mt-0.5 truncate text-[10px] text-slate-500 dark:text-slate-400">
                                {stepNames || (zh ? '空白流程' : 'Empty workflow')}
                                {extraSteps > 0 ? ` +${extraSteps}` : ''}
                              </p>
                            </button>

                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                handleDeleteWorkflowById(wf.id);
                              }}
                              aria-label={
                                zh
                                  ? `删除流程 ${getDisplayWorkflowName(wf)}`
                                  : `Delete ${getDisplayWorkflowName(wf)}`
                              }
                              title={zh ? '删除该流程' : 'Delete workflow'}
                              className="shrink-0 rounded-lg p-1.5 text-slate-500 transition-colors hover:bg-rose-500/10 hover:text-rose-500 dark:text-slate-400"
                            >
                              <Trash2 className="h-3.5 w-3.5" />
                            </button>
                          </div>
                        );
                      })
                    )}
                  </div>

                  {hasMissingStarters && (
                    <div className="border-t border-slate-900/[0.07] bg-well-light/50 px-3 py-2 dark:border-white/[0.07] dark:bg-white/[0.02]">
                      <button
                        type="button"
                        onClick={handleRestoreStarters}
                        className="inline-flex items-center gap-1 text-[11px] font-medium text-slate-500 hover:text-blue-600 dark:text-slate-400 dark:hover:text-blue-400"
                      >
                        <RotateCcw className="h-3 w-3" />
                        <span>{zh ? '恢复已删除的默认推荐流程' : 'Restore starter workflows'}</span>
                      </button>
                    </div>
                  )}
                </div>
              )}
            </div>
          </div>

          {/* Right: Direct Inline Workflow Naming + Save / Save-As / Delete */}
          <div className="flex min-w-0 flex-1 flex-wrap items-center gap-2">
            <div className="relative min-w-[160px] flex-1">
              <Pencil className="pointer-events-none absolute left-2.5 top-1/2 h-3.5 w-3.5 -translate-y-1/2 text-slate-400" />
              <input
                ref={nameInputRef}
                type="text"
                maxLength={256}
                disabled={busy}
                value={workflowName}
                onChange={(e) => setWorkflowName(e.target.value)}
                onKeyDown={(e) => {
                  if (e.key === 'Enter' && !e.nativeEvent.isComposing && steps.length > 0 && !busy) handleSaveCurrentWorkflow();
                }}
                aria-label={zh ? '当前流程名称' : 'Workflow name'}
                placeholder={zh ? '给当前流程命名，如：电商白底主图…' : 'Name this workflow…'}
                className="w-full rounded-xl border border-slate-900/10 bg-white py-2 pl-8 pr-3 text-xs font-semibold text-slate-900 outline-none transition-colors focus:border-blue-500/50 disabled:opacity-50 dark:border-white/10 dark:bg-[#13151A] dark:text-white"
              />
            </div>

            <div className="flex flex-wrap items-center gap-1.5">
              <button
                type="button"
                onClick={handleSaveCurrentWorkflow}
                disabled={steps.length === 0 || busy}
                className={`inline-flex items-center gap-1.5 rounded-xl px-3 py-2 text-xs font-semibold transition-colors disabled:opacity-45 ${
                  isCurrentDirty
                    ? 'bg-blue-600 text-white hover:bg-blue-700'
                    : 'border border-slate-900/10 bg-white text-slate-700 hover:border-blue-500/40 hover:text-blue-600 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-200'
                }`}
              >
                <Save className="h-3.5 w-3.5" />
                <span>
                  {activeSavedWorkflow
                    ? zh
                      ? '保存修改'
                      : 'Save Changes'
                    : zh
                      ? '保存为我的流程'
                      : 'Save Flow'}
                </span>
              </button>

              {activeSavedWorkflow && (
                <button
                  type="button"
                  disabled={steps.length === 0 || busy}
                  onClick={handleSaveAsNewWorkflow}
                  title={zh ? '保留原流程，另存为一条新的自定义流程' : 'Save as a new workflow copy'}
                  className="inline-flex items-center gap-1 rounded-xl border border-slate-900/10 bg-white px-2.5 py-2 text-xs font-semibold text-slate-600 transition-colors hover:border-blue-500/40 hover:text-blue-600 disabled:opacity-45 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-300 dark:hover:text-blue-400"
                >
                  <CopyPlus className="h-3.5 w-3.5" />
                  <span>{zh ? '另存新流程' : 'Save As'}</span>
                </button>
              )}

              {activeSavedWorkflow && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={() => handleDeleteWorkflowById(activeSavedWorkflow.id)}
                  aria-label={zh ? '删除当前流程' : 'Delete current workflow'}
                  title={zh ? '删除当前流程' : 'Delete current workflow'}
                  className="inline-flex h-8 w-8 items-center justify-center rounded-xl border border-rose-500/20 bg-rose-500/5 text-rose-500 transition-colors hover:bg-rose-500/15 disabled:opacity-45"
                >
                  <Trash2 className="h-3.5 w-3.5" />
                </button>
              )}

              {saveFeedback && (
                <span className="inline-flex items-center gap-1 rounded-full bg-emerald-500/15 px-2.5 py-1 text-[11px] font-semibold text-emerald-700 dark:text-emerald-300">
                  <Check className="h-3 w-3" />
                  <span>{saveFeedback}</span>
                </span>
              )}
            </div>
          </div>
        </div>
        <div className="mt-3 flex flex-wrap items-center gap-2">
          <button type="button" className={historyButton} disabled={!editor.canUndo || running || zipping}
            onClick={editor.undo} title="Ctrl+Z" aria-keyshortcuts="Control+z Meta+z">
            <Undo2 size={15}/>{zh ? '撤销' : 'Undo'}
          </button>
          <button type="button" className={historyButton} disabled={!editor.canRedo || running || zipping}
            onClick={editor.redo} title="Ctrl+Y / Ctrl+Shift+Z" aria-keyshortcuts="Control+y Control+Shift+z Meta+Shift+z">
            <Redo2 size={15}/>{zh ? '恢复' : 'Redo'}
          </button>
        </div>
        {saveFailed && <p role="alert" className="mt-2 rounded-lg bg-rose-500/10 p-2 text-xs text-rose-700 dark:text-rose-300">
          {zh ? '流程列表写入失败，修改未保存到列表。请检查存储空间，或导出 JSON 备份。'
            : 'Could not update saved workflows. Check storage space or export a JSON backup.'}
        </p>}
        <WorkflowFiles key={activeWorkflowId} zh={zh} name={workflowName} steps={steps} disabled={busy}
          apply={workflow => {
            setAllowFlatten(false);
            setAllowSkipLargeStego(false);
            replace({ id: null, name: workflow.name, steps: workflow.steps });
            setExpandedStepIds({});
            setWorkflowMenuOpen(false);
          }}/>
      </div>

      {/* Main Responsive 2-Column Workbench */}
      <div className="grid grid-cols-1 gap-5 lg:grid-cols-12">
        {/* LEFT COLUMN: 添加步骤 (All 17 Photo Tools) + 处理顺序 (Draggable Collapsible Pipeline) */}
        <div className="space-y-4 lg:col-span-7">
          {/* 1. Always-visible All-Tools Step Palette */}
          <div className="zd-panel p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                {zh ? '添加步骤' : 'Add Steps'}
              </h3>
              <span className="text-[11px] text-slate-500 dark:text-slate-400">
                {zh
                  ? `点击任意工具加入流水线（共 ${STEP_CATALOG.length} 项本地能力）`
                  : `Click any tool to append (${STEP_CATALOG.length} local tools)`}
              </span>
            </div>

            <div className="flex flex-wrap gap-2">
              {STEP_CATALOG.map((item) => {
                const Icon = item.icon;
                const count = stepCounts.get(item.type) || 0;
                const active = count > 0;
                return (
                  <button
                    key={item.type}
                    type="button"
                    disabled={busy}
                    onClick={() => addStep(item.type)}
                    className={`group inline-flex items-center gap-1.5 rounded-xl border px-3 py-2 text-xs font-semibold transition-all active:scale-[0.98] disabled:opacity-45 ${
                      active
                        ? 'border-blue-500/45 bg-blue-500/[0.06] text-slate-900 shadow-sm hover:border-blue-500/70 dark:border-blue-400/45 dark:bg-blue-500/15 dark:text-white'
                        : 'border-slate-900/[0.09] bg-white text-slate-700 hover:border-blue-500/40 hover:bg-blue-50/40 hover:text-slate-950 dark:border-white/[0.09] dark:bg-[#13151A] dark:text-slate-200 dark:hover:border-blue-400/40 dark:hover:bg-white/[0.04]'
                    }`}
                  >
                    <Icon
                      className={`h-3.5 w-3.5 shrink-0 ${
                        active
                          ? 'text-blue-600 dark:text-blue-400'
                          : 'text-violet-500 transition-colors group-hover:text-blue-600 dark:text-violet-400 dark:group-hover:text-blue-400'
                      }`}
                    />
                    <span className="whitespace-nowrap">{zh ? item.zh : item.en}</span>
                    {count > 0 && (
                      <span className="ml-0.5 inline-flex h-4 min-w-[16px] items-center justify-center rounded-full bg-blue-600 px-1 font-mono text-[10px] font-bold text-white">
                        {count}
                      </span>
                    )}
                  </button>
                );
              })}
            </div>
          </div>

          {/* 2. Ordered Pipeline: 处理顺序 · N */}
          <div className="zd-panel p-4">
            <div className="mb-3 flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <h3 className="text-sm font-bold text-slate-900 dark:text-white">
                  {zh ? `处理顺序 · ${steps.length}` : `Pipeline Order · ${steps.length}`}
                </h3>
                {steps.length > 1 && (
                  <span className="hidden text-[11px] text-slate-500 dark:text-slate-400 sm:inline">
                    {zh ? '可拖动左侧手柄或点箭头调整执行顺序' : 'Drag handle or use arrows to reorder'}
                  </span>
                )}
              </div>
              {steps.length > 0 && (
                <button
                  type="button"
                  disabled={busy}
                  onClick={clearAllSteps}
                  className="text-xs font-medium text-slate-500 transition-colors hover:text-rose-500 disabled:opacity-35 dark:text-slate-400 dark:hover:text-rose-400"
                >
                  {zh ? '清空步骤' : 'Clear All'}
                </button>
              )}
            </div>

            {steps.length === 0 ? (
              <div className="rounded-xl border border-dashed border-slate-900/15 bg-well-light/40 px-4 py-6 text-center dark:border-white/15 dark:bg-well-dark/30">
                <p className="text-xs font-medium text-slate-600 dark:text-slate-300">
                  {zh
                    ? '流程为空。点击上方工具添加步骤，或一键套用下方常用模板：'
                    : 'No steps yet. Add a tool above, or start from a 1-click template:'}
                </p>
                <div className="mt-3 flex flex-wrap justify-center gap-1.5">
                  {DEFAULT_STARTER_WORKFLOWS.map((tpl) => {
                    const existing = savedWorkflows.find((w) => w.id === tpl.id);
                    const target = existing || tpl;
                    return (
                      <button
                        key={tpl.id}
                        type="button"
                        disabled={busy}
                        onClick={() => {
                          if (existing) {
                            handleSelectWorkflow(existing);
                          } else {
                            if (!canSwitch()) return;
                            setAllowFlatten(false);
                            setAllowSkipLargeStego(false);
                            replace({ id: null, name: getDisplayWorkflowName(tpl), steps: cloneSteps(tpl.steps) });
                            setExpandedStepIds({});
                            setWorkflowMenuOpen(false);
                          }
                        }}
                        className="inline-flex items-center gap-1 rounded-xl border border-slate-900/10 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 transition-colors hover:border-blue-500/45 hover:bg-blue-50/50 hover:text-blue-700 disabled:opacity-45 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-200 dark:hover:border-blue-400/45 dark:hover:text-blue-300"
                      >
                        <Sparkles className="h-3 w-3 shrink-0 text-violet-500" />
                        <span>{getDisplayWorkflowName(target)}</span>
                      </button>
                    );
                  })}
                </div>
              </div>
            ) : (
              <div className="space-y-2">
                {steps.map((step, index) => {
                  const meta = getStepMeta(step.type);
                  const expanded = Boolean(expandedStepIds[step.id]);
                  const summary = getStepSummary(step, locale);
                  const matchCount = !checking && items.length
                    ? items.filter(i => i.width && (!step.rules || step.rules.every(r => matches(r, i)))).length + '/' + items.length
                    : '';
                  const isDragOver = dragOverIndex === index && dragStepIndex !== index;

                  return (
                    <div
                      key={step.id}
                      onDragOver={(e) => {
                        if (busy) return;
                        e.preventDefault();
                        if (dragOverIndex !== index) setDragOverIndex(index);
                      }}
                      onDragLeave={() => {
                        if (dragOverIndex === index) setDragOverIndex(null);
                      }}
                      onDrop={(e) => {
                        e.preventDefault();
                        if (!busy && dragStepIndex !== null && dragStepIndex !== index) {
                          moveStep(dragStepIndex, index);
                        }
                        setDragStepIndex(null);
                        setDragOverIndex(null);
                      }}
                      className={`rounded-2xl border transition-all ${
                        isDragOver
                          ? 'border-blue-500 bg-blue-50/40 ring-2 ring-blue-500/20 dark:bg-blue-500/10'
                          : expanded
                            ? 'border-violet-500/35 bg-white shadow-sm dark:border-violet-400/35 dark:bg-[#171A22]'
                            : 'border-slate-900/[0.08] bg-well-light/55 hover:border-slate-900/15 dark:border-white/[0.08] dark:bg-well-dark/50'
                      } ${!step.enabled ? 'opacity-55' : ''}`}
                    >
                      {/* Step Header Row ONLY is draggable so sliders & text inputs in expanded body NEVER trigger DnD */}
                      <div
                        draggable={!busy}
                        onDragStart={(e) => {
                          if (busy) {
                            e.preventDefault();
                            return;
                          }
                          setDragStepIndex(index);
                          e.dataTransfer.effectAllowed = 'move';
                        }}
                        onDragEnd={() => {
                          setDragStepIndex(null);
                          setDragOverIndex(null);
                        }}
                        className="flex items-center gap-1.5 px-2 py-2.5 sm:gap-2 sm:px-3"
                      >
                        <span
                          title={zh ? '拖拽排序' : 'Drag to reorder'}
                          className="hidden cursor-grab sm:inline text-slate-300 hover:text-slate-500 active:cursor-grabbing dark:text-slate-600 dark:hover:text-slate-400"
                        >
                          <GripVertical className="h-4 w-4" />
                        </span>

                        <button
                          type="button"
                          disabled={busy}
                          onClick={() => updateStep(step.id, { enabled: !step.enabled })}
                          role="switch"
                          aria-checked={step.enabled}
                          aria-label={(zh ? '启用' + meta.zh : 'Enable ' + meta.en) + ' ' + (index + 1)}
                          className={'flex h-5 w-9 shrink-0 items-center rounded-full p-0.5 transition-colors ' +
                            (step.enabled ? 'bg-violet-600' : 'bg-slate-400 dark:bg-slate-600')}
                        >
                          <span className={'h-4 w-4 rounded-full bg-white shadow transition-transform ' + (step.enabled ? 'translate-x-4' : '')}/>
                        </button>

                        <button
                          type="button"
                          onClick={() => toggleExpandStep(step.id)}
                          aria-expanded={expanded}
                          className="min-w-0 flex-1 text-left"
                        >
                          <div className="flex items-center gap-1.5">
                            <span className="truncate text-xs font-bold text-slate-900 dark:text-white">
                              {index + 1}. {zh ? meta.zh : meta.en}
                            </span>
                            {step.enabled && !!step.rules?.length && <span className="shrink-0 rounded bg-violet-500/10 px-1 text-[10px] text-violet-700 dark:text-violet-300">
                              {zh ? '条件' : 'If'} {matchCount || step.rules.length}
                            </span>}
                            {!step.enabled && (
                              <span className="hidden shrink-0 rounded bg-slate-200/80 px-1.5 py-0.5 sm:inline text-[10px] font-medium text-slate-500 dark:bg-white/10 dark:text-slate-400">
                                {zh ? '已跳过' : 'Muted'}
                              </span>
                            )}
                          </div>
                          <p className="truncate text-[11px] text-slate-500 dark:text-slate-400">
                            {summary}
                          </p>
                        </button>

                        <div className="flex shrink-0 items-center gap-0.5">
                          <button
                            type="button"
                            onClick={() => toggleExpandStep(step.id)}
                            aria-label={expanded ? (zh ? '收起参数' : 'Collapse') : zh ? '展开参数' : 'Expand'}
                            className="rounded-lg p-1.5 text-slate-500 transition-colors hover:bg-slate-200/60 hover:text-slate-700 dark:text-slate-400 dark:hover:bg-white/10 dark:hover:text-slate-200"
                          >
                            {expanded ? (
                              <ChevronUp className="h-3.5 w-3.5" />
                            ) : (
                              <ChevronDown className="h-3.5 w-3.5" />
                            )}
                          </button>
                          <button
                            type="button"
                            onClick={() => moveStep(index, index - 1)}
                            disabled={busy || index === 0}
                            aria-label={zh ? '上移' : 'Move up'}
                            className="rounded-lg p-1.5 text-slate-500 transition-colors hover:bg-slate-200/60 hover:text-slate-700 disabled:opacity-25 dark:text-slate-400 dark:hover:bg-white/10 dark:hover:text-slate-200"
                          >
                            <ArrowUp className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            onClick={() => moveStep(index, index + 1)}
                            disabled={busy || index === steps.length - 1}
                            aria-label={zh ? '下移' : 'Move down'}
                            className="rounded-lg p-1.5 text-slate-500 transition-colors hover:bg-slate-200/60 hover:text-slate-700 disabled:opacity-25 dark:text-slate-400 dark:hover:bg-white/10 dark:hover:text-slate-200"
                          >
                            <ArrowDown className="h-3.5 w-3.5" />
                          </button>
                          <button
                            type="button"
                            disabled={busy}
                            onClick={() => removeStep(step.id)}
                            aria-label={zh ? '移除步骤' : 'Remove step'}
                            className="rounded-lg p-1.5 text-slate-500 transition-colors hover:bg-rose-500/10 hover:text-rose-500 disabled:opacity-25 dark:text-slate-400"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>

                      {/* Expanded Inline Parameter Editor */}
                      {expanded && (
                        <div
                          className={`border-t border-slate-900/[0.06] px-3.5 pb-3.5 pt-3 dark:border-white/[0.06] ${
                            busy ? 'pointer-events-none opacity-60' : ''
                          }`}
                        >
                          <fieldset disabled={busy} className="min-w-0">
                          <StepConfigEditor
                            step={step}
                            locale={locale}
                            sampleFilename={sampleFilename}
                            onChange={(patch) => updateStep(step.id, patch)}
                          />
                          <Conditions zh={zh} rules={step.rules} count={matchCount}
                            change={rules => updateStep(step.id, { rules: rules.length ? rules : undefined })}/>
                          </fieldset>
                        </div>
                      )}
                    </div>
                  );
                })}
              </div>
            )}
          </div>
        </div>

        {/* RIGHT COLUMN: Upload + Live Preview + Queue + Run & Save */}
        <div className="space-y-4 lg:col-span-5">
          {items.length === 0 ? (
            <div ref={uploadSection} className="space-y-3">
              <FileDropArea
                accept="image/png,image/jpeg,image/webp,image/avif,image/bmp,image/gif"
                multiple
                onFiles={addFiles}
                title={zh ? '拖入多张图片开始批处理' : 'Drop multiple images to start'}
                subtitle={
                  zh
                    ? '支持一次导入几十张 JPG / PNG / WebP / AVIF，也支持 Ctrl+V 直接粘贴截图'
                    : 'Import dozens of images at once, or paste with Ctrl+V'
                }
              />
              <div className="zd-panel p-3.5 text-xs text-slate-500 dark:text-slate-400">
                <div className="flex items-center justify-between gap-2">
                  <span className="font-semibold text-slate-700 dark:text-slate-200">
                    {zh ? '当前输出保存路径' : 'Local Save Folder'}
                  </span>
                  <button
                    type="button"
                    onClick={requestOpenSettings}
                    className="inline-flex items-center gap-1 font-semibold text-blue-600 hover:underline dark:text-blue-400"
                  >
                    <Settings className="h-3 w-3" />
                    <span>{zh ? '修改' : 'Change'}</span>
                  </button>
                </div>
                <p className="mt-1 truncate font-mono text-[11px] text-slate-500 dark:text-slate-400">
                  {saveLocationText || (zh ? '系统下载/ZeroDrop' : 'Downloads/ZeroDrop')}
                </p>
                <p className="mt-1 text-[11px] text-slate-500 dark:text-slate-400">
                  {zh
                    ? '处理完成后不会自动落盘，点击「保存到本地同目录」才会统一归档到同一个子文件夹。'
                    : 'Nothing writes automatically — click Save to Local Folder to group outputs into one subfolder.'}
                </p>
              </div>
            </div>
          ) : (
            <>
              {/* 1. Live Preview Card */}
              {selectedItem && (
                <div ref={previewSection} className="zd-panel scroll-mt-20 p-4">
                  <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                    <div className="flex min-w-0 items-center gap-1.5">
                      <Eye className="h-4 w-4 shrink-0 text-blue-500" />
                      <span className="text-xs font-bold text-slate-900 dark:text-white">
                        {zh ? '实时效果预览' : 'Live Preview'}
                      </span>
                      <span className="truncate max-w-[130px] rounded-md bg-well-light px-1.5 py-0.5 font-mono text-[10px] text-slate-500 dark:bg-well-dark dark:text-slate-400">
                        {selectedItem.file.name}
                      </span>
                    </div>
                    {previewInfo && (
                      <div className="flex flex-wrap items-center gap-1.5 font-mono text-[10px]">
                        <span className="rounded bg-well-light px-1.5 py-0.5 text-slate-600 dark:bg-well-dark dark:text-slate-300">
                          {previewInfo.width}×{previewInfo.height}
                        </span>
                        <span className="rounded bg-blue-500/10 px-1.5 py-0.5 font-semibold text-blue-700 dark:text-blue-300">
                          {formatBytes(previewInfo.origSize)} → {formatBytes(previewInfo.size)}
                        </span>
                        {previewInfo.lossless && (
                          <span className="rounded bg-emerald-500/15 px-1.5 py-0.5 font-semibold text-emerald-700 dark:text-emerald-300">
                            {zh ? '无损' : 'Lossless'}
                          </span>
                        )}
                      </div>
                    )}
                  </div>

                  <div className="mb-2 flex flex-wrap items-center justify-between gap-2 text-xs">
                    <span className="text-slate-500 dark:text-slate-400">
                      {!selectedItem.width ? (selectedItem.width === 0 ? (zh ? '无法读取图片' : 'Cannot read image') : (zh ? '读取中…' : 'Reading…'))
                        : selectedPlan?.blocked ? (zh ? '动图已保护，当前显示原图' : 'Animation protected. Showing original.')
                        : selectedPlan?.largePngBlocked ? (zh ? '超过 16.7MP 隐写扫描上限，当前显示原图' : 'Exceeds 16.7MP scan limit. Showing original.')
                        : !previewSteps.length ? (zh ? '无匹配步骤，显示原图' : 'No matching steps. Showing original.')
                        : previewError ? (zh ? '预览失败，显示原图。请检查参数或体积限制。' : 'Preview failed. Showing original. Check settings or size limit.')
                        : (zh ? '匹配 ' + previewSteps.length + ' 步' : previewSteps.length + (previewSteps.length === 1 ? ' matching step' : ' matching steps')) +
                          ' · ' + selectedItem.width + '×' + selectedItem.height}
                    </span>
                    {!selectedPlan?.ready && readyCount > 0 && !checking &&
                      <button type="button" className="font-semibold text-violet-700 dark:text-violet-300"
                        onClick={() => setSelectedId(items[plans.findIndex(p => p.ready)].id)}>
                        {zh ? '预览首张匹配图片' : 'Preview first match'}
                      </button>}
                    {previewUrl && <button type="button" aria-pressed={compare}
                      className="rounded-lg bg-violet-500/10 px-2 py-1 font-semibold text-violet-700 dark:text-violet-300"
                      onClick={() => setCompare(v => !v)}>
                      {compare ? (zh ? '仅看效果' : 'Result only') : (zh ? '对比原图' : 'Compare original')}
                    </button>}
                  </div>
                  {/* Heavy AI / Watermark step on-demand preview bar */}
                  {previewInfo?.skippedHeavy && hasHeavyStep && !previewLoading && (
                    <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2 rounded-xl border border-violet-500/25 bg-violet-500/[0.06] px-3 py-2 text-[11px]">
                      <span className="text-violet-700 dark:text-violet-300">
                        {zh
                          ? '含 AI 抠图 / 自动去水印步骤，点击可生成完整预览（结果将缓存）'
                          : 'Contains AI Cutout / Watermark Removal — click to render full preview'}
                      </span>
                      <button
                        type="button"
                        onClick={triggerHeavyPreview}
                        className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-violet-600 px-2.5 py-1 text-[11px] font-semibold text-white hover:bg-violet-700"
                      >
                        <Sparkles className="h-3 w-3" />
                        <span>{zh ? '生成含 AI 预览' : 'Render AI Preview'}</span>
                      </button>
                    </div>
                  )}

                  <div className="checkerboard relative flex min-h-[200px] max-h-[300px] items-center justify-center overflow-hidden rounded-xl border border-slate-900/[0.06] p-2.5 dark:border-white/[0.06]">
                    {previewUrl && compare && selectedSourceUrl ? (
                      <BeforeAfterSlider beforeSrc={selectedSourceUrl} afterSrc={previewUrl}
                        beforeLabel={zh ? '原图' : 'Original'} afterLabel={zh ? '效果' : 'Result'} className="max-h-[270px]"/>
                    ) : previewUrl ? (
                      <img
                        src={previewUrl}
                        alt={selectedItem.file.name}
                        className="max-h-[280px] max-w-full rounded-md object-contain shadow-sm"
                      />
                    ) : (selectedSourceUrl || selectedItem.thumbUrl) ? (
                      <img
                        src={selectedSourceUrl || selectedItem.thumbUrl}
                        alt={selectedItem.file.name}
                        className="max-h-[280px] max-w-full rounded-md object-contain opacity-65"
                      />
                    ) : null}
                    {previewLoading && (
                      <div className="absolute inset-0 flex flex-col items-center justify-center gap-1.5 bg-white/55 backdrop-blur-[1px] dark:bg-slate-950/55">
                        <Loader2 className="h-5 w-5 animate-spin text-blue-600 dark:text-blue-400" />
                        {previewStageText && (
                          <span className="rounded-lg bg-slate-900/80 px-2.5 py-1 text-[11px] font-medium text-white">
                            {previewStageText}
                          </span>
                        )}
                      </div>
                    )}
                  </div>
                </div>
              )}

              {/* 2. Queue List Card */}
              <div ref={queueSection} className="zd-panel scroll-mt-20 p-4">
                <div className="mb-2.5 flex flex-wrap items-center justify-between gap-2">
                  <div className="flex flex-wrap items-center gap-2">
                    <span className="text-xs font-bold text-slate-900 dark:text-white">
                      {zh ? `待处理图片 (${items.length} 张)` : `Images (${items.length})`}
                    </span>
                    {!resultsAreStale && doneItems.length > 0 && (
                      <span className="rounded-full bg-emerald-500/15 px-2 py-0.5 font-mono text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                        {doneItems.length}/{items.length}
                        {totalOrigBytes > 0
                          ? ` · ${totalSavedPct <= 0 ? `${totalSavedPct}%` : `+${totalSavedPct}%`}`
                          : ''}
                      </span>
                    )}
                  </div>
                  <div className="flex items-center gap-1.5">
                    <button
                      type="button"
                      disabled={busy}
                      onClick={() => addInputRef.current?.click()}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-white px-2.5 py-1 text-[11px] font-semibold text-slate-700 hover:bg-slate-50 disabled:opacity-40 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-200"
                    >
                      <Plus className="h-3 w-3" />
                      <span>{zh ? '加图' : 'Add'}</span>
                    </button>
                    <button
                      type="button"
                      onClick={clearAllItems}
                      disabled={busy}
                      className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-white px-2 py-1 text-[11px] font-medium text-slate-500 hover:text-rose-500 disabled:opacity-40 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-400"
                    >
                      <Trash2 className="h-3 w-3" />
                      <span>{zh ? '清空' : 'Clear'}</span>
                    </button>
                  </div>
                  <input
                    ref={addInputRef}
                    type="file"
                    accept="image/png,image/jpeg,image/webp,image/avif,image/bmp,image/gif"
                    multiple
                    className="hidden"
                    onChange={(e) => {
                      const files = Array.from(e.target.files || []);
                      if (files.length > 0) addFiles(files);
                      e.target.value = '';
                    }}
                  />
                </div>

                <div className="max-h-[220px] space-y-1.5 overflow-y-auto pr-0.5">
                  {items.map((item, idx) => {
                    const isSelected = selectedItem?.id === item.id;
                    const plan = plans[idx];
                    const expectedName = (!resultsAreStale && item.output?.filename) ||
                      (plan.ready ? plan.filename : item.file.name);

                    return (
                      <div
                        key={item.id}
                        onClick={() => setSelectedId(item.id)}
                        className={`flex cursor-pointer items-center gap-2.5 rounded-xl border p-2 transition-colors ${
                          isSelected
                            ? 'border-blue-500/40 bg-blue-50/50 dark:border-blue-400/40 dark:bg-blue-500/10'
                            : 'border-slate-900/[0.06] bg-well-light/50 hover:bg-well-light dark:border-white/[0.06] dark:bg-well-dark/50'
                        }`}
                      >
                        {item.thumbUrl ? (
                          <img
                            src={item.thumbUrl}
                            alt={item.file.name}
                            className="h-10 w-10 shrink-0 rounded-lg border border-slate-900/10 object-cover dark:border-white/10"
                          />
                        ) : (
                          <div className="h-10 w-10 shrink-0 rounded-lg border border-slate-900/10 bg-slate-200/70 dark:border-white/10 dark:bg-white/10" />
                        )}
                        <div className="min-w-0 flex-1">
                          <p className="truncate text-xs font-semibold text-slate-900 dark:text-white">
                            {expectedName}
                          </p>
                          <div className="mt-0.5 flex flex-wrap items-center gap-1.5 font-mono text-[10px] text-slate-500 dark:text-slate-400">
                            {item.width === 0 && item.status !== 'error' && <span className="text-rose-500">{zh ? '无法读取' : 'Unreadable'}</span>}
                            {plan.blocked && <span className="text-amber-600">{zh ? '动图保护 · 跳过' : 'Animation protected'}</span>}
                            {plan.largePngBlocked && <span className="text-amber-600">{zh ? '超 16.7MP 隐写上限 · 跳过' : '>16.7MP scan limit'}</span>}
                            {!!item.width && !checking && !plan.ready && !plan.blocked && !plan.largePngBlocked && <span>{zh ? '无匹配，跳过' : 'No match · skipped'}</span>}
                            {plan.ready && (item.status === 'idle' || resultsAreStale) &&
                              <span>{zh ? '执行 ' + plan.active.length + ' 步' : plan.active.length + (plan.active.length === 1 ? ' step' : ' steps')}</span>}
                            {item.status === 'processing' && (
                              <span className="inline-flex items-center gap-1 text-blue-600 dark:text-blue-400">
                                <Loader2 className="h-3 w-3 animate-spin" />
                                {zh ? '处理中…' : 'Running…'}
                              </span>
                            )}
                            {!resultsAreStale && item.status === 'done' && item.output && (
                              <span className="text-emerald-600 dark:text-emerald-400">
                                {formatBytes(item.output.originalSize)} → {formatBytes(item.output.outputSize)} ·{' '}
                                {item.output.width}×{item.output.height}
                              </span>
                            )}
                            {(item.status === 'idle' || resultsAreStale) && <span>{formatBytes(item.file.size)}</span>}
                            {!resultsAreStale && item.status === 'error' && (
                              <span className="text-rose-500">{item.error || 'Error'}</span>
                            )}
                          </div>
                        </div>

                        <div className="flex shrink-0 items-center gap-1">
                          {!resultsAreStale && item.status === 'done' && item.output && (
                            <button
                              type="button"
                              onClick={(e) => {
                                e.stopPropagation();
                                const outName = item.output!.filename;
                                const hasRenameStep = steps.some((s) => s.enabled && s.type === 'rename');
                                let downloadName = outName;
                                if (
                                  !hasRenameStep &&
                                  outName.trim().toLowerCase() === item.file.name.trim().toLowerCase()
                                ) {
                                  const dot = outName.lastIndexOf('.');
                                  downloadName =
                                    dot > 0
                                      ? `${outName.slice(0, dot)}-zerodrop${outName.slice(dot)}`
                                      : `${outName}-zerodrop`;
                                }
                                downloadBlob(item.output!.blob, downloadName);
                              }}
                              title={zh ? '下载单张（不覆盖原文件）' : 'Download (never overwrites original)'}
                              className="rounded-lg border border-slate-900/10 bg-white p-1.5 text-slate-600 hover:text-blue-600 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-300"
                            >
                              <Download className="h-3.5 w-3.5" />
                            </button>
                          )}
                          <button
                            type="button"
                            onClick={(e) => {
                              e.stopPropagation();
                              removeItem(item.id);
                            }}
                            disabled={busy}
                            className="rounded-lg p-1.5 text-slate-400 hover:bg-rose-500/10 hover:text-rose-500 disabled:opacity-30"
                          >
                            <X className="h-3.5 w-3.5" />
                          </button>
                        </div>
                      </div>
                    );
                  })}
                </div>
              </div>

              {!running && <section ref={preflightSection} className="zd-panel scroll-mt-20 space-y-2 p-4 text-xs" aria-live="polite">
                <h3 className="flex flex-wrap items-center justify-between gap-2 font-bold">
                  <span>{zh ? '执行前检查' : 'Preflight'}</span>
                  <span className="rounded-lg bg-violet-500/10 px-2 py-1 text-violet-700 dark:text-violet-300">
                    {checking ? (zh ? '读取图片中…' : 'Reading images…')
                      : (zh ? '可处理 ' : 'Ready ') + readyCount + ' / ' + items.length}
                  </span>
                </h3>
                {!checking && <div className="space-y-1.5 leading-relaxed text-slate-600 dark:text-slate-300">
                  {!steps.some(s => s.enabled) && <p>{zh ? '请至少启用一个步骤。' : 'Enable at least one step.'}</p>}
                  {skippedCount > 0 && <p>{zh ? skippedCount + ' 张未匹配任何步骤，将跳过且不导出。'
                    : `${skippedCount} unmatched ${skippedCount === 1 ? 'image' : 'images'} will be skipped and excluded from export.`}</p>}
                  {unreadable > 0 && <p className="text-rose-600 dark:text-rose-400">{zh ? unreadable + ' 张无法读取，请检查文件。'
                    : `${unreadable} unreadable ${unreadable === 1 ? 'image' : 'images'}. Check the ${unreadable === 1 ? 'file' : 'files'}.`}</p>}
                  {conflicts > 0 && <p>{zh ? conflicts + ' 个重名文件已自动编号，保留全部结果。'
                    : `${conflicts} naming ${conflicts === 1 ? 'conflict' : 'conflicts'} resolved. All copies kept.`}</p>}
                  {alphaRisk > 0 && <p className="text-amber-700 dark:text-amber-300">{zh
                    ? alphaRisk + ' 张将输出 JPEG，透明区域可能变白。需要透明背景时请选择 PNG 或 WebP。'
                    : `${alphaRisk} JPEG ${alphaRisk === 1 ? 'output' : 'outputs'} may lose transparency. Use PNG or WebP to keep it.`}</p>}
                  {privacySkipped > 0 && <p className="text-amber-700 dark:text-amber-300">{zh
                    ? privacySkipped + ' 张仍会导出，但跳过了清除元数据或隐私打码。请核对执行条件。'
                    : `${privacySkipped} ${privacySkipped === 1 ? 'output skips' : 'outputs skip'} a metadata or redaction step. Check conditions before sharing.`}</p>}
                  {fallbackCount > 0 && <p className="text-amber-700 dark:text-amber-300">{zh
                    ? fallbackCount + ' 张原格式不支持直接编码，将转为其他格式，请核对扩展名。'
                    : `${fallbackCount} ${fallbackCount === 1 ? 'image needs' : 'images need'} a different output format. Check the ${fallbackCount === 1 ? 'extension' : 'extensions'}.`}</p>}
                  {shortened > 0 && <p>{zh ? shortened + ' 个过长文件名已缩短，扩展名与重名编号保留。'
                    : `${shortened} long ${shortened === 1 ? 'name' : 'names'} shortened. Extensions and copy numbers are preserved.`}</p>}
                  {largePngAutoCount > 0 && <p className="text-amber-700 dark:text-amber-300">{zh
                    ? `${largePngAutoCount} 张超 16.7MP 静态 PNG 将跳过原始像素隐写扫描，改为清除容器元数据后继续执行后续处理。`
                    : `${largePngAutoCount} >16.7MP still ${largePngAutoCount === 1 ? 'PNG skips' : 'PNGs skip'} raw stealth pixel scanning; container metadata is stripped before downstream transforms.`}</p>}
                  {largePngStripOnlyCount > 0 && <div className="space-y-2 rounded-lg bg-amber-500/10 p-3 text-amber-800 dark:text-amber-300">
                    <p>{zh
                      ? `${largePngStripOnlyCount} 张静态 PNG 超过 16,777,216 像素隐写扫描上限，仅清除元数据模式默认跳过。`
                      : `${largePngStripOnlyCount} still ${largePngStripOnlyCount === 1 ? 'PNG exceeds' : 'PNGs exceed'} the 16,777,216-pixel stealth scan limit and ${largePngStripOnlyCount === 1 ? 'is' : 'are'} skipped by default in metadata-only mode.`}</p>
                    <label className="flex cursor-pointer items-center gap-2 font-semibold">
                      <input type="checkbox" disabled={busy} checked={allowSkipLargeStego}
                        onChange={e => setAllowSkipLargeStego(e.target.checked)} />
                      {zh ? '跳过超大图隐写扫描，仅清除常规容器元数据并导出'
                        : 'Skip stealth pixel scan on >16.7MP PNGs (strip container metadata only)'}
                    </label>
                  </div>}
                  {animatedRisk > 0 && <div className="space-y-2 rounded-lg bg-amber-500/10 p-3 text-amber-800 dark:text-amber-300">
                    <p>{zh ? animatedRisk + ' 张动图执行当前流程会丢失动画，默认跳过。仅重命名或动图 PNG/WebP 仅去元数据可保留动画。'
                      : `${animatedRisk} animated ${animatedRisk === 1 ? 'image' : 'images'} would lose frames and ${animatedRisk === 1 ? 'is' : 'are'} skipped by default. Rename-only (or metadata-only on APNG/WebP) keeps animation.`}</p>
                    <label className="flex cursor-pointer items-center gap-2 font-semibold">
                      <input type="checkbox" disabled={busy} checked={allowFlatten} onChange={e => setAllowFlatten(e.target.checked)} />
                      {zh ? '允许将这些动图导出为静态图' : 'Export these animations as still images'}
                    </label>
                  </div>}
                  {readyCount > 0 && <details>
                    <summary className="cursor-pointer font-medium text-violet-700 dark:text-violet-300">
                      {zh ? '查看各图执行步骤与输出名' : 'Review steps and output names'}
                    </summary>
                    <div className="max-h-52 divide-y divide-slate-500/15 overflow-auto">
                      {items.map((item, idx) => <div key={item.id} className="break-all py-2">
                        <div>{item.file.name} → {plans[idx].ready ? plans[idx].filename : (zh ? '不导出' : 'No output')}</div>
                        {plans[idx].ready && <div className="text-[11px]">{plans[idx].active.map(s =>
                          zh ? getStepMeta(s.type).zh : getStepMeta(s.type).en).join(' · ')}</div>}
                      </div>)}
                    </div>
                  </details>}
                </div>}
              </section>}

              {/* 3. Run + Grouped Local Folder Save / ZIP Card */}
              <div ref={actionSection} className="zd-panel scroll-mt-20 space-y-3 p-4">
                {running ? (
                  <div className="space-y-2.5">
                    <ProgressBar
                      percent={progress}
                      label={
                        runStageText
                          ? `${runStageText} (${doneItems.length}/${items.length})`
                          : zh
                            ? `正在本地批量处理 (${doneItems.length}/${items.length})…`
                            : `Processing locally (${doneItems.length}/${items.length})…`
                      }
                    />
                    <button
                      type="button"
                      onClick={() => {
                        cancelRef.current = true;
                        batchAbortRef.current?.abort();
                      }}
                      className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-rose-500/30 bg-rose-500/10 px-4 py-2 text-xs font-semibold text-rose-600 hover:bg-rose-500/15 dark:text-rose-400"
                    >
                      <Square className="h-3.5 w-3.5 fill-current" />
                      <span>{zh ? '停止处理' : 'Stop'}</span>
                    </button>
                  </div>
                ) : (
                  <button
                    type="button"
                    onClick={() => void handleRunBatch()}
                    disabled={checking || !readyCount || zipping}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-3 py-3 text-sm font-bold text-white transition-colors hover:bg-blue-700 disabled:cursor-not-allowed disabled:opacity-45"
                  >
                    <Play className="h-4 w-4 fill-current" />
                    <span>
                      {resultsAreStale
                        ? zh
                          ? `流程已变动 · 重新批量处理 (${readyCount} 张)`
                          : `Re-run Updated Workflow (${readyCount} images)`
                        : zh
                          ? `开始批量处理 (${readyCount} 张)`
                          : `Run Workflow (${readyCount} images)`}
                    </span>
                  </button>
                )}

                {!running && lastRunSig && !resultsAreStale && (
                  <section className="space-y-2 rounded-xl border border-slate-500/15 p-3 text-xs" aria-live="polite">
                    <div className="flex flex-wrap items-center justify-between gap-2">
                      <h3 className="font-bold">{zh ? '处理报告' : 'Run report'}</h3>
                      <button type="button" onClick={exportReport} className="font-semibold text-violet-700 dark:text-violet-300">
                        {zh ? '导出报告' : 'Export report'}
                      </button>
                    </div>
                    <div className="grid grid-cols-3 gap-2 text-center">
                      {[[zh ? '成功' : 'Done', doneItems.length], [zh ? '跳过' : 'Skipped', skipped],
                        [zh ? '失败' : 'Failed', failed.length]].map(([label, count]) =>
                        <div key={label} className="rounded-lg bg-slate-500/10 p-2">
                          <strong className="block text-base">{count}</strong>{label}
                        </div>)}
                    </div>
                    {cleanedPngs > 0 && <p>{zh
                      ? `${cleanedPngs} 张 PNG 已清除已知隐写信息并通过复检。`
                      : `Known stealth data removed and rechecked in ${cleanedPngs} PNG ${cleanedPngs === 1 ? 'file' : 'files'}.`}</p>}
                    {skippedLimitPngs > 0 && <p className="text-amber-700 dark:text-amber-300">{zh
                      ? `${skippedLimitPngs} 张超 16.7MP PNG 已清理容器元数据，未进行原始像素隐写扫描。`
                      : `${skippedLimitPngs} >16.7MP ${skippedLimitPngs === 1 ? 'PNG' : 'PNGs'} had container metadata removed without raw pixel stealth scanning.`}</p>}
                    {unscannedAnimations > 0 && <p className="text-amber-700 dark:text-amber-300">{zh
                      ? `${unscannedAnimations} 张动态 PNG 仅清理了常规元数据，未检查帧内隐写。`
                      : `${unscannedAnimations} animated ${unscannedAnimations === 1 ? 'PNG' : 'PNGs'} had metadata removed without scanning frames for stealth data.`}</p>}
                    {pending > 0 && <p>{zh ? '已停止，未处理 ' + pending + ' 张' : 'Stopped with ' + pending + ' unprocessed'}</p>}
                    {doneItems.length > 0 && <p>{formatBytes(totalOrigBytes)} → {formatBytes(totalOutBytes)} · {
                      saved < 0 ? (zh ? '增加 ' : 'Added ') : (zh ? '节省 ' : 'Saved ')}{formatBytes(Math.abs(saved))}</p>}
                    {missed > 0 && <p className="text-amber-700 dark:text-amber-300">{zh
                      ? missed + ' 张未达到体积要求，已列为失败。' : missed + ' failed to meet the size limit.'}</p>}
                    {(pending > 0 || failed.some(i => i.width)) &&
                      <button type="button" disabled={zipping} onClick={() => void handleRunBatch(true)}
                        className="rounded-lg bg-violet-500/10 px-3 py-2 font-semibold text-violet-700 disabled:opacity-45 dark:text-violet-300">
                        {zh ? '仅重试失败和未完成项' : 'Retry failed and unfinished'}
                      </button>}
                    {failed.length > 0 && <div className="max-h-32 space-y-1 overflow-auto break-all text-rose-600 dark:text-rose-400">
                      {failed.map(i => <p key={i.id}>{i.file.name} · {i.error}</p>)}
                    </div>}
                  </section>
                )}

                {resultsAreStale && !running && (
                  <div className="flex items-center gap-2 rounded-xl bg-amber-500/10 p-3 text-xs text-amber-800 dark:text-amber-300">
                    <AlertTriangle className="h-4 w-4 shrink-0" />
                    {zh ? '设置或图片已变动。请重新处理后再导出，避免误用旧结果。'
                      : 'Settings or images changed. Run again before exporting.'}
                  </div>
                )}
                {doneItems.length > 0 && !running && !resultsAreStale && (
                  <div className="space-y-2.5 rounded-2xl border border-emerald-500/20 bg-emerald-500/[0.04] p-3 dark:border-emerald-400/20">
                    <div className="flex items-center justify-between gap-2">
                      <span className="inline-flex items-center gap-1.5 text-xs font-bold text-emerald-700 dark:text-emerald-300">
                        <CheckCircle2 className="h-4 w-4" />
                        <span>
                          {zh
                            ? `已完成 ${doneItems.length} 张 (${formatBytes(totalOutBytes)})`
                            : `Ready: ${doneItems.length} files (${formatBytes(totalOutBytes)})`}
                        </span>
                      </span>
                      <button
                        type="button"
                        onClick={requestOpenSettings}
                        className="inline-flex items-center gap-1 text-[11px] font-semibold text-blue-600 hover:underline dark:text-blue-400"
                      >
                        <Settings className="h-3 w-3" />
                        <span>{zh ? '修改保存路径' : 'Save Path'}</span>
                      </button>
                    </div>

                    <div>
                      <label className="mb-1 flex items-center gap-1 text-[11px] font-medium text-slate-600 dark:text-slate-300">
                        <FolderPlus className="h-3.5 w-3.5 text-emerald-600 dark:text-emerald-400" />
                        <span>
                          {zh
                            ? '本次批处理独立文件夹名（集中归档不杂乱）'
                            : 'Dedicated Batch Subfolder Name'}
                        </span>
                      </label>
                      <input
                        type="text"
                        value={batchFolderName}
                        onChange={(e) => setBatchFolderName(e.target.value)}
                        className="w-full rounded-xl border border-slate-900/10 bg-white px-2.5 py-1.5 font-mono text-xs text-slate-900 outline-none focus:border-blue-500/50 dark:border-white/10 dark:bg-[#13151A] dark:text-white"
                      />
                      {outputFolder !== batchFolderName && <p className="mt-1 break-all text-xs text-amber-700 dark:text-amber-300">
                        {zh ? '实际输出目录 ' : 'Output folder '}{outputFolder}
                      </p>}
                      {saveLocationText && (
                        <p className="mt-1 truncate text-[10px] text-slate-500 dark:text-slate-400">
                          {zh ? '目标目录：' : 'Target: '}
                          {saveLocationText}/{outputFolder}
                        </p>
                      )}
                    </div>

                    <div className="grid grid-cols-1 gap-2">
                      <button
                        type="button"
                        onClick={() => void handleDownloadZip()}
                        disabled={zipping}
                        className="inline-flex w-full items-center justify-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-2.5 text-xs font-semibold text-white transition-colors hover:bg-emerald-700 disabled:opacity-50"
                      >
                        {zipping ? (
                          <Loader2 className="h-4 w-4 animate-spin" />
                        ) : (
                          <Archive className="h-4 w-4" />
                        )}
                        <span>
                          {zh
                            ? `打包 ZIP (${doneItems.length})`
                            : `Download ZIP (${doneItems.length})`}
                        </span>
                      </button>

                      <SaveToLocalButton
                        sourceToolId="batch-image-workflow"
                        subfolderName={outputFolder}
                        forceSubfolder
                        resetKey={`${doneItems.length}-${batchFolderName}-${lastRunSig ?? ''}`}
                        labelZh={`保存到本地同目录 (${doneItems.length})`}
                        labelEn={`Save All to Same Folder (${doneItems.length})`}
                        getFiles={async () =>
                          doneItems.map((i) => ({
                            blob: i.output.blob,
                            filename: i.output.filename,
                          }))
                        }
                        className="w-full"
                      />
                    </div>
                  </div>
                )}
              </div>
            </>
          )}
        </div>
      </div>
      {!typing && createPortal(
        <nav aria-label={zh ? '批处理快捷操作' : 'Batch actions'}
          className="fixed inset-x-0 bottom-0 z-30 flex items-center justify-between gap-2 border-t border-slate-500/15 bg-white px-3 pt-2.5 text-xs shadow-[0_-4px_18px_rgba(0,0,0,0.06)] dark:bg-[#13151A] lg:hidden"
          style={{ paddingBottom: 'calc(10px + env(safe-area-inset-bottom, 0px))' }}>
          <button type="button" disabled={!items.length} onClick={() => goTo(previewSection.current)}
            className="inline-flex min-h-10 items-center gap-1 rounded-xl px-2 font-semibold disabled:opacity-40">
            <Eye size={16}/>{zh ? '预览' : 'Preview'}
          </button>
          <button type="button" className="min-h-10 text-slate-600 dark:text-slate-300"
            onClick={() => goTo(queueSection.current || uploadSection.current)}>
            {running ? progress + '%' : zh ? '已选 ' + items.length + ' 张' : items.length + ' selected'}
          </button>
          <button type="button" disabled={checking || zipping}
            className={'inline-flex min-h-10 items-center justify-center gap-1 rounded-xl px-3 font-bold text-white disabled:opacity-50 ' +
              (running ? 'bg-rose-600' : hasDownloadableResults ? 'bg-emerald-600' : 'bg-blue-600')}
            onClick={() => {
              if (!items.length) return uploadSection.current?.querySelector<HTMLInputElement>('input[type=file]')?.click();
              if (running) { cancelRef.current = true; batchAbortRef.current?.abort(); return; }
              if (hasResults) return goTo(actionSection.current);
              if (mobileNeedsReview) {
                return goTo(preflightSection.current);
              }
              void handleRunBatch();
              goTo(actionSection.current);
            }}>
            {!items.length ? (zh ? '添加图片' : 'Add images') : running ? (zh ? '停止' : 'Stop batch')
              : hasDownloadableResults ? (zh ? '查看结果' : 'Results')
              : hasResults ? (zh ? '查看报告' : 'Report')
              : checking ? (zh ? '检查中' : 'Checking')
              : mobileNeedsReview
                ? (zh ? '查看检查项' : 'Review')
                : (zh ? '开始处理' : 'Start') + ' (' + readyCount + ')'}
          </button>
        </nav>, document.body)}
    </div>
  );
}

/* ============================================================================
 * Per-Step Parameter Config Editor (covers all 17 photo tools cleanly)
 * ==========================================================================*/

interface StepConfigEditorProps {
  step: WorkflowStep;
  locale: 'zh' | 'en';
  sampleFilename: string;
  onChange: (patch: Partial<WorkflowStep>) => void;
}

function StepConfigEditor({ step, locale, sampleFilename, onChange }: StepConfigEditorProps) {
  const zh = locale === 'zh';

  if (step.type === 'resize') {
    const s = step as ResizeStep;
    return (
      <div className="space-y-2.5 text-xs">
        <div className="grid grid-cols-1 gap-2 sm:grid-cols-2">
          <select
            value={s.mode}
            onChange={(e) => onChange({ mode: e.target.value as ResizeStep['mode'] })}
            className="rounded-xl border border-slate-900/10 bg-white px-2.5 py-1.5 text-xs dark:border-white/10 dark:bg-[#13151A]"
          >
            <option value="max-edge">{zh ? '限制最长边' : 'Limit Max Edge'}</option>
            <option value="max-width">{zh ? '限制宽度' : 'Limit Width'}</option>
            <option value="fit-box">{zh ? '等比适应宽高' : 'Fit Within Box'}</option>
            <option value="cover-box">{zh ? '裁切填满固定尺寸' : 'Cover Fixed Size'}</option>
            <option value="percent">{zh ? '按百分比缩放' : 'Scale by %'}</option>
          </select>

          {s.mode === 'percent' ? (
            <div className="flex items-center gap-1.5">
              <input
                type="number"
                min={10}
                max={200}
                value={s.percent === 0 ? '' : s.percent}
                onChange={(e) => {
                  const raw = e.target.value;
                  onChange({
                    percent: raw === '' ? 0 : Math.max(0, Math.min(200, Math.round(Number(raw) || 0))),
                  });
                }}
                onBlur={() => {
                  if (s.percent < 10) onChange({ percent: 80 });
                }}
                className="w-full rounded-xl border border-slate-900/10 bg-white px-2.5 py-1.5 font-mono text-xs dark:border-white/10 dark:bg-[#13151A]"
              />
              <span className="text-slate-500 dark:text-slate-400">%</span>
            </div>
          ) : s.mode === 'fit-box' || s.mode === 'cover-box' ? (
            <div className="flex items-center gap-1.5">
              <input
                type="number"
                min={32}
                max={8192}
                value={s.width === 0 ? '' : s.width}
                onChange={(e) => {
                  const raw = e.target.value;
                  onChange({
                    width: raw === '' ? 0 : Math.max(0, Math.min(8192, Math.round(Number(raw) || 0))),
                  });
                }}
                onBlur={() => {
                  if (s.width < 32) onChange({ width: 1200 });
                }}
                className="w-full rounded-xl border border-slate-900/10 bg-white px-2 py-1.5 font-mono text-xs dark:border-white/10 dark:bg-[#13151A]"
              />
              <span className="text-slate-500 dark:text-slate-400">×</span>
              <input
                type="number"
                min={32}
                max={8192}
                value={s.height === 0 ? '' : s.height}
                onChange={(e) => {
                  const raw = e.target.value;
                  onChange({
                    height: raw === '' ? 0 : Math.max(0, Math.min(8192, Math.round(Number(raw) || 0))),
                  });
                }}
                onBlur={() => {
                  if (s.height < 32) onChange({ height: 1200 });
                }}
                className="w-full rounded-xl border border-slate-900/10 bg-white px-2 py-1.5 font-mono text-xs dark:border-white/10 dark:bg-[#13151A]"
              />
            </div>
          ) : (
            <div className="flex items-center gap-1.5">
              <input
                type="number"
                min={32}
                max={8192}
                value={s.width === 0 ? '' : s.width}
                onChange={(e) => {
                  const raw = e.target.value;
                  onChange({
                    width: raw === '' ? 0 : Math.max(0, Math.min(8192, Math.round(Number(raw) || 0))),
                  });
                }}
                onBlur={() => {
                  if (s.width < 32) onChange({ width: 1600 });
                }}
                className="w-full rounded-xl border border-slate-900/10 bg-white px-2.5 py-1.5 font-mono text-xs dark:border-white/10 dark:bg-[#13151A]"
              />
              <span className="text-slate-500 dark:text-slate-400">px</span>
            </div>
          )}
        </div>

        <div className="flex flex-wrap items-center justify-between gap-2">
          {s.mode !== 'percent' && (
            <div className="flex flex-wrap gap-1.5">
              {[800, 1200, 1600, 1920, 2560].map((px) => (
                <button
                  key={px}
                  type="button"
                  onClick={() => onChange({ width: px, height: px })}
                  className={`rounded-lg px-2 py-0.5 font-mono text-[11px] ${
                    s.width === px
                      ? 'bg-blue-600 text-white'
                      : 'bg-well-light text-slate-600 hover:bg-slate-200/70 dark:bg-well-dark dark:text-slate-300'
                  }`}
                >
                  {px}px
                </button>
              ))}
            </div>
          )}
          {s.mode !== 'cover-box' && (
            <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-300">
              <input
                type="checkbox"
                checked={s.noUpscale}
                onChange={(e) => onChange({ noUpscale: e.target.checked })}
                className="h-3.5 w-3.5 rounded text-blue-600"
              />
              <span>{zh ? '小图不强行放大' : 'Do not upscale'}</span>
            </label>
          )}
        </div>
      </div>
    );
  }

  if (step.type === 'crop') {
    const s = step as CropStep;
    const ratios: CropStep['ratio'][] = ['1:1', '3:4', '4:3', '16:9', '9:16', '3:2', '2:3'];
    return (
      <div className="flex flex-wrap gap-1.5">
        {ratios.map((r) => (
          <button
            key={r}
            type="button"
            onClick={() => onChange({ ratio: r })}
            className={`rounded-xl px-3 py-1.5 font-mono text-xs font-semibold transition-colors ${
              s.ratio === r
                ? 'bg-blue-600 text-white'
                : 'border border-slate-900/10 bg-white text-slate-600 hover:border-blue-500/40 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-300'
            }`}
          >
            {r}
          </button>
        ))}
      </div>
    );
  }

  if (step.type === 'rotate') {
    const s = step as RotateStep;
    return (
      <div className="flex flex-wrap gap-1.5">
        {([90, 180, 270] as const).map((deg) => (
          <button
            key={deg}
            type="button"
            onClick={() => onChange({ angle: deg })}
            className={`rounded-xl px-3.5 py-1.5 font-mono text-xs font-semibold ${
              s.angle === deg
                ? 'bg-blue-600 text-white'
                : 'border border-slate-900/10 bg-white text-slate-600 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-300'
            }`}
          >
            {zh ? `顺时针 ${deg}°` : `CW ${deg}°`}
          </button>
        ))}
      </div>
    );
  }

  if (step.type === 'flip') {
    const s = step as FlipStep;
    const opts: Array<{ id: FlipStep['direction']; zh: string; en: string }> = [
      { id: 'horizontal', zh: '左右水平翻转', en: 'Horizontal' },
      { id: 'vertical', zh: '上下垂直翻转', en: 'Vertical' },
      { id: 'both', zh: '水平 + 垂直', en: 'Both' },
    ];
    return (
      <div className="flex flex-wrap gap-1.5">
        {opts.map((o) => (
          <button
            key={o.id}
            type="button"
            onClick={() => onChange({ direction: o.id })}
            className={`rounded-xl px-3 py-1.5 text-xs font-semibold ${
              s.direction === o.id
                ? 'bg-blue-600 text-white'
                : 'border border-slate-900/10 bg-white text-slate-600 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-300'
            }`}
          >
            {zh ? o.zh : o.en}
          </button>
        ))}
      </div>
    );
  }

  if (step.type === 'aiBgRemove') {
    const s = step as AiBgRemoveStep;
    return (
      <div className="space-y-2 text-xs">
        <select
          value={s.model}
          onChange={(e) => onChange({ model: e.target.value as AiBgRemoveStep['model'] })}
          className="w-full rounded-xl border border-slate-900/10 bg-white px-3 py-2 text-xs font-medium text-slate-800 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-100"
        >
          <option value="isnet_quint8">
            {zh ? '快速 · Quint8（推荐，体积小速度快）' : 'Fast · Quint8 (Recommended)'}
          </option>
          <option value="isnet_fp16">
            {zh ? '精细 · FP16（发丝边缘更细腻）' : 'High Quality · FP16 (Finer edges)'}
          </option>
        </select>
        <p className="text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
          {zh
            ? '首次使用需下载一次本地模型并缓存，图片全程在本机处理，默认输出透明 PNG；可在后面接「填充背景」批量换纯色/渐变底。'
            : 'Model downloads once and runs 100% locally. Outputs transparent PNG by default — chain "Fill BG" after this for solid/gradient backgrounds.'}
        </p>
      </div>
    );
  }

  if (step.type === 'fillBackground') {
    const s = step as FillBackgroundStep;
    return (
      <div className="space-y-2.5 text-xs">
        <div className="flex gap-1.5">
          {(['solid', 'gradient'] as const).map((m) => (
            <button
              key={m}
              type="button"
              onClick={() => onChange({ mode: m })}
              className={`rounded-xl px-3 py-1.5 text-xs font-semibold ${
                s.mode === m
                  ? 'bg-blue-600 text-white'
                  : 'border border-slate-900/10 bg-white text-slate-600 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-300'
              }`}
            >
              {m === 'solid' ? (zh ? '纯色背景' : 'Solid Color') : zh ? '渐变背景' : 'Gradient'}
            </button>
          ))}
        </div>

        {s.mode === 'solid' ? (
          <div className="flex flex-wrap items-center gap-2">
            {SOLID_BG_SWATCHES.map((sw) => (
              <button
                key={sw.color}
                type="button"
                onClick={() => onChange({ color: sw.color })}
                className={`inline-flex items-center gap-1.5 rounded-xl border px-2.5 py-1 text-[11px] font-medium ${
                  s.color.toUpperCase() === sw.color
                    ? 'border-blue-500 bg-blue-500/10 text-blue-700 dark:text-blue-300'
                    : 'border-slate-900/10 bg-white text-slate-600 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-300'
                }`}
              >
                <span
                  className="h-3.5 w-3.5 rounded-full border border-slate-900/15"
                  style={{ backgroundColor: sw.color }}
                />
                <span>{zh ? sw.zh : sw.en}</span>
              </button>
            ))}
            <input
              type="color"
              value={s.color}
              onChange={(e) => onChange({ color: e.target.value })}
              title={zh ? '自定义背景色' : 'Custom color'}
              className="h-7 w-9 cursor-pointer rounded-lg border border-slate-900/10 bg-white p-0.5 dark:border-white/10"
            />
          </div>
        ) : (
          <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-6">
            {WORKFLOW_GRADIENTS.map((g) => (
              <button
                key={g.id}
                type="button"
                onClick={() => onChange({ gradientId: g.id })}
                className={`flex flex-col items-center gap-1 rounded-xl border p-1.5 text-[10px] font-medium ${
                  s.gradientId === g.id
                    ? 'border-blue-500 ring-1 ring-blue-500/40'
                    : 'border-slate-900/10 dark:border-white/10'
                }`}
              >
                <span
                  className="h-5 w-full rounded-md"
                  style={{
                    background: `linear-gradient(135deg, ${g.stops[0]}, ${g.stops[1]})`,
                  }}
                />
                <span className="truncate text-slate-600 dark:text-slate-300">
                  {zh ? g.zh : g.en}
                </span>
              </button>
            ))}
          </div>
        )}
      </div>
    );
  }

  if (step.type === 'mockup') {
    const s = step as MockupStep;
    return (
      <div className="space-y-2.5 text-xs">
        <div className="grid grid-cols-3 gap-1.5 sm:grid-cols-6">
          {WORKFLOW_GRADIENTS.map((g) => (
            <button
              key={g.id}
              type="button"
              onClick={() => onChange({ gradientId: g.id as GradientPresetId })}
              className={`flex flex-col items-center gap-1 rounded-xl border p-1.5 text-[10px] font-medium ${
                s.gradientId === g.id
                  ? 'border-blue-500 ring-1 ring-blue-500/40'
                  : 'border-slate-900/10 dark:border-white/10'
              }`}
            >
              <span
                className="h-5 w-full rounded-md"
                style={{
                  background: `linear-gradient(135deg, ${g.stops[0]}, ${g.stops[1]})`,
                }}
              />
              <span className="truncate text-slate-600 dark:text-slate-300">
                {zh ? g.zh : g.en}
              </span>
            </button>
          ))}
        </div>

        <div className="grid grid-cols-2 gap-3 text-[11px]">
          <label className="space-y-1">
            <div className="flex justify-between text-slate-500">
              <span>{zh ? '画布留白' : 'Padding'}</span>
              <span className="font-mono">{s.paddingPct}%</span>
            </div>
            <input
              type="range"
              min={6}
              max={22}
              value={s.paddingPct}
              onChange={(e) => onChange({ paddingPct: Number(e.target.value) })}
              className="w-full"
            />
          </label>
          <label className="space-y-1">
            <div className="flex justify-between text-slate-500">
              <span>{zh ? '窗口圆角' : 'Radius'}</span>
              <span className="font-mono">{s.radiusPx}px</span>
            </div>
            <input
              type="range"
              min={0}
              max={32}
              value={s.radiusPx}
              onChange={(e) => onChange({ radiusPx: Number(e.target.value) })}
              className="w-full"
            />
          </label>
        </div>

        <div className="flex flex-wrap gap-4 text-[11px] text-slate-600 dark:text-slate-300">
          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input
              type="checkbox"
              checked={s.macChrome}
              onChange={(e) => onChange({ macChrome: e.target.checked })}
              className="h-3.5 w-3.5 rounded text-blue-600"
            />
            <span>{zh ? '显示 macOS 三色窗口栏' : 'macOS titlebar'}</span>
          </label>
          <label className="inline-flex cursor-pointer items-center gap-1.5">
            <input
              type="checkbox"
              checked={s.shadow}
              onChange={(e) => onChange({ shadow: e.target.checked })}
              className="h-3.5 w-3.5 rounded text-blue-600"
            />
            <span>{zh ? '柔和立体投影' : 'Drop shadow'}</span>
          </label>
        </div>
      </div>
    );
  }

  if (step.type === 'adjust') {
    const s = step as AdjustStep;
    const presetIds: Exclude<AdjustPresetId, 'custom'>[] = ['fresh', 'film', 'vivid', 'bw', 'vintage'];
    return (
      <div className="space-y-2.5 text-xs">
        <div className="flex flex-wrap gap-1.5">
          {presetIds.map((pid) => {
            const pv = ADJUST_PRESET_VALUES[pid];
            return (
              <button
                key={pid}
                type="button"
                onClick={() =>
                  onChange({
                    preset: pid,
                    brightness: pv.brightness,
                    contrast: pv.contrast,
                    saturation: pv.saturation,
                    grayscale: pv.grayscale,
                    sharpen: pv.sharpen,
                  })
                }
                className={`rounded-xl px-2.5 py-1 text-[11px] font-semibold ${
                  s.preset === pid
                    ? 'bg-blue-600 text-white'
                    : 'border border-slate-900/10 bg-white text-slate-600 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-300'
                }`}
              >
                {zh ? pv.zh : pv.en}
              </button>
            );
          })}
        </div>

        <div className="grid grid-cols-2 gap-2.5 text-[11px]">
          <label className="space-y-1">
            <div className="flex justify-between text-slate-500">
              <span>{zh ? '亮度' : 'Brightness'}</span>
              <span className="font-mono">{s.brightness}</span>
            </div>
            <input
              type="range"
              min={-50}
              max={50}
              value={s.brightness}
              onChange={(e) => onChange({ preset: 'custom', brightness: Number(e.target.value) })}
              className="w-full"
            />
          </label>
          <label className="space-y-1">
            <div className="flex justify-between text-slate-500">
              <span>{zh ? '对比度' : 'Contrast'}</span>
              <span className="font-mono">{s.contrast}</span>
            </div>
            <input
              type="range"
              min={-50}
              max={50}
              value={s.contrast}
              onChange={(e) => onChange({ preset: 'custom', contrast: Number(e.target.value) })}
              className="w-full"
            />
          </label>
          <label className="space-y-1">
            <div className="flex justify-between text-slate-500">
              <span>{zh ? '饱和度' : 'Saturation'}</span>
              <span className="font-mono">{s.saturation}</span>
            </div>
            <input
              type="range"
              min={-100}
              max={100}
              value={s.saturation}
              onChange={(e) => onChange({ preset: 'custom', saturation: Number(e.target.value) })}
              className="w-full"
            />
          </label>
          <label className="space-y-1">
            <div className="flex justify-between text-slate-500">
              <span>{zh ? '锐化清晰' : 'Sharpen'}</span>
              <span className="font-mono">{s.sharpen}%</span>
            </div>
            <input
              type="range"
              min={0}
              max={100}
              value={s.sharpen}
              onChange={(e) => onChange({ preset: 'custom', sharpen: Number(e.target.value) })}
              className="w-full"
            />
          </label>
        </div>

        <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-300">
          <input
            type="checkbox"
            checked={s.grayscale}
            onChange={(e) => onChange({ preset: 'custom', grayscale: e.target.checked })}
            className="h-3.5 w-3.5 rounded text-blue-600"
          />
          <span>{zh ? '转为黑白灰度' : 'Grayscale B&W'}</span>
        </label>
      </div>
    );
  }

  if (step.type === 'docEnhance') {
    const s = step as DocEnhanceStep;
    const modes: Array<{ id: DocEnhanceStep['filter']; zh: string; en: string }> = [
      { id: 'magic', zh: '超清增白（保红章）', en: 'Magic Whiten' },
      { id: 'bw', zh: '白底黑字扫描', en: 'Crisp B&W' },
      { id: 'photocopy', zh: '试卷强对比', en: 'High Contrast' },
      { id: 'gray', zh: '灰度文档', en: 'Grayscale' },
      { id: 'lighten', zh: '柔和提亮', en: 'Soft Lighten' },
    ];
    return (
      <div className="space-y-2.5 text-xs">
        <div className="flex flex-wrap gap-1.5">
          {modes.map((m) => (
            <button
              key={m.id}
              type="button"
              onClick={() => onChange({ filter: m.id })}
              className={`rounded-xl px-2.5 py-1 text-[11px] font-semibold ${
                s.filter === m.id
                  ? 'bg-blue-600 text-white'
                  : 'border border-slate-900/10 bg-white text-slate-600 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-300'
              }`}
            >
              {zh ? m.zh : m.en}
            </button>
          ))}
        </div>
        <label className="block space-y-1 text-[11px]">
          <div className="flex justify-between text-slate-500">
            <span>{zh ? '增强强度' : 'Strength'}</span>
            <span className="font-mono">{s.strength}%</span>
          </div>
          <input
            type="range"
            min={30}
            max={100}
            value={s.strength}
            onChange={(e) => onChange({ strength: Number(e.target.value) })}
            className="w-full"
          />
        </label>
      </div>
    );
  }

  if (step.type === 'border') {
    const s = step as BorderStep;
    return (
      <div className="space-y-2.5 text-xs">
        <div className="flex flex-wrap items-center gap-2">
          {(['uniform', 'polaroid'] as const).map((st) => (
            <button
              key={st}
              type="button"
              onClick={() => onChange({ style: st })}
              className={`rounded-xl px-3 py-1 text-[11px] font-semibold ${
                s.style === st
                  ? 'bg-blue-600 text-white'
                  : 'border border-slate-900/10 bg-white text-slate-600 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-300'
              }`}
            >
              {st === 'uniform' ? (zh ? '四边均匀留白' : 'Uniform Frame') : zh ? '拍立得底边加宽' : 'Polaroid'}
            </button>
          ))}
          <div className="ml-auto flex items-center gap-1.5 text-[11px] text-slate-500">
            <span>{zh ? '底色' : 'Color'}</span>
            <input
              type="color"
              value={s.bgColor}
              onChange={(e) => onChange({ bgColor: e.target.value })}
              className="h-6 w-8 cursor-pointer rounded border border-slate-900/10 bg-white p-0.5"
            />
          </div>
        </div>
        <div className="grid grid-cols-2 gap-3 text-[11px]">
          <label className="space-y-1">
            <div className="flex justify-between text-slate-500">
              <span>{zh ? '留白比例' : 'Padding'}</span>
              <span className="font-mono">{s.paddingPct}%</span>
            </div>
            <input
              type="range"
              min={2}
              max={20}
              value={s.paddingPct}
              onChange={(e) => onChange({ paddingPct: Number(e.target.value) })}
              className="w-full"
            />
          </label>
          <label className="space-y-1">
            <div className="flex justify-between text-slate-500">
              <span>{zh ? '照片圆角' : 'Radius'}</span>
              <span className="font-mono">{s.radiusPct}%</span>
            </div>
            <input
              type="range"
              min={0}
              max={25}
              value={s.radiusPct}
              onChange={(e) => onChange({ radiusPct: Number(e.target.value) })}
              className="w-full"
            />
          </label>
        </div>
      </div>
    );
  }

  if (step.type === 'watermark') {
    const s = step as WatermarkStep;
    return (
      <div className="space-y-2.5 text-xs">
        <input
          type="text"
          value={s.text}
          onChange={(e) => onChange({ text: e.target.value })}
          placeholder={zh ? '输入水印文字，如：仅限内部使用 / @你的昵称' : 'Watermark text'}
          className="w-full rounded-xl border border-slate-900/10 bg-white px-3 py-1.5 text-xs dark:border-white/10 dark:bg-[#13151A]"
        />
        <div className="grid grid-cols-3 gap-2">
          <select
            value={s.mode}
            onChange={(e) => onChange({ mode: e.target.value as WatermarkStep['mode'] })}
            className="rounded-xl border border-slate-900/10 bg-white px-2 py-1.5 text-[11px] dark:border-white/10 dark:bg-[#13151A]"
          >
            <option value="corner">{zh ? '单点角落' : 'Corner'}</option>
            <option value="tile">{zh ? '满屏斜纹' : 'Tiled'}</option>
          </select>
          {s.mode === 'corner' ? (
            <select
              value={s.position}
              onChange={(e) => onChange({ position: e.target.value as WatermarkStep['position'] })}
              className="rounded-xl border border-slate-900/10 bg-white px-2 py-1.5 text-[11px] dark:border-white/10 dark:bg-[#13151A]"
            >
              <option value="br">{zh ? '右下角' : 'Bottom-Right'}</option>
              <option value="bl">{zh ? '左下角' : 'Bottom-Left'}</option>
              <option value="tr">{zh ? '右上角' : 'Top-Right'}</option>
              <option value="tl">{zh ? '左上角' : 'Top-Left'}</option>
              <option value="center">{zh ? '正中央' : 'Center'}</option>
            </select>
          ) : (
            <div className="flex items-center gap-1 rounded-xl border border-slate-900/10 bg-white px-2 text-[11px] dark:border-white/10 dark:bg-[#13151A]">
              <span className="text-slate-500 dark:text-slate-400">{zh ? '角度' : 'Deg'}</span>
              <input
                type="number"
                min={-60}
                max={60}
                value={s.angle}
                onChange={(e) => {
                  const val = Number(e.target.value);
                  if (Number.isFinite(val)) {
                    onChange({ angle: Math.max(-60, Math.min(60, Math.round(val))) });
                  }
                }}
                className="w-full bg-transparent py-1 font-mono outline-none"
              />
            </div>
          )}
          <input
            type="color"
            value={s.color}
            onChange={(e) => onChange({ color: e.target.value })}
            className="h-8 w-full cursor-pointer rounded-xl border border-slate-900/10 bg-white p-0.5 dark:border-white/10"
          />
        </div>
        <div className="grid grid-cols-2 gap-3 text-[11px]">
          <label className="space-y-1">
            <div className="flex justify-between text-slate-500">
              <span>{zh ? '字号' : 'Size'}</span>
              <span className="font-mono">{s.fontSizePct}%</span>
            </div>
            <input
              type="range"
              min={1.5}
              max={8}
              step={0.5}
              value={s.fontSizePct}
              onChange={(e) => onChange({ fontSizePct: Number(e.target.value) })}
              className="w-full"
            />
          </label>
          <label className="space-y-1">
            <div className="flex justify-between text-slate-500">
              <span>{zh ? '不透明度' : 'Opacity'}</span>
              <span className="font-mono">{Math.round(s.opacity * 100)}%</span>
            </div>
            <input
              type="range"
              min={0.1}
              max={1}
              step={0.05}
              value={s.opacity}
              onChange={(e) => onChange({ opacity: Number(e.target.value) })}
              className="w-full"
            />
          </label>
        </div>
      </div>
    );
  }

  if (step.type === 'autoWatermarkRemove') {
    const s = step as AutoWatermarkRemoveStep;
    return (
      <div className="space-y-2.5 text-xs">
        <div className="flex flex-wrap gap-1.5">
          {(
            [
              { id: 'auto', zh: '自动识别', en: 'Auto' },
              { id: 'light', zh: '浅色/白色水印', en: 'Light WM' },
              { id: 'dark', zh: '深色/黑色水印', en: 'Dark WM' },
            ] as const
          ).map((p) => (
            <button
              key={p.id}
              type="button"
              onClick={() => onChange({ polarity: p.id })}
              className={`rounded-xl px-2.5 py-1 text-[11px] font-semibold ${
                s.polarity === p.id
                  ? 'bg-blue-600 text-white'
                  : 'border border-slate-900/10 bg-white text-slate-600 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-300'
              }`}
            >
              {zh ? p.zh : p.en}
            </button>
          ))}
        </div>
        <label className="block space-y-1 text-[11px]">
          <div className="flex justify-between text-slate-500">
            <span>{zh ? '笔画检测灵敏度' : 'Detection Sensitivity'}</span>
            <span className="font-mono">{Math.round(s.sensitivity * 100)}%</span>
          </div>
          <input
            type="range"
            min={0.4}
            max={0.95}
            step={0.05}
            value={s.sensitivity}
            onChange={(e) => onChange({ sensitivity: Number(e.target.value) })}
            className="w-full"
          />
        </label>
        <p className="text-[11px] text-slate-500 dark:text-slate-400">
          {zh
            ? '自动扫描全图半透明文字/斜纹水印并逆向还原底图纹理（局部精修请使用「图片智能去水印」工具）。'
            : 'Automatically detects and unblends repeating semi-transparent text watermarks locally.'}
        </p>
      </div>
    );
  }

  if (step.type === 'privacyBlur') {
    const s = step as PrivacyBlurStep;
    return (
      <div className="space-y-2.5 text-xs">
        <div className="grid grid-cols-2 gap-2">
          <select
            value={s.region}
            onChange={(e) => onChange({ region: e.target.value as PrivacyBlurStep['region'] })}
            className="rounded-xl border border-slate-900/10 bg-white px-2.5 py-1.5 text-[11px] dark:border-white/10 dark:bg-[#13151A]"
          >
            <option value="bottom-bar">{zh ? '底部信息栏' : 'Bottom Bar'}</option>
            <option value="top-bar">{zh ? '顶部状态/标题栏' : 'Top Bar'}</option>
            <option value="top-and-bottom">{zh ? '顶部 + 底部双栏' : 'Top & Bottom'}</option>
            <option value="full">{zh ? '整张图柔和打码' : 'Full Image'}</option>
          </select>
          <select
            value={s.style}
            onChange={(e) => onChange({ style: e.target.value as PrivacyBlurStep['style'] })}
            className="rounded-xl border border-slate-900/10 bg-white px-2.5 py-1.5 text-[11px] dark:border-white/10 dark:bg-[#13151A]"
          >
            <option value="mosaic">{zh ? '像素马赛克' : 'Mosaic'}</option>
            <option value="blur">{zh ? '高斯模糊' : 'Gaussian Blur'}</option>
            <option value="solid">{zh ? '纯色实心遮挡' : 'Solid Redact'}</option>
          </select>
        </div>
        <div className="grid grid-cols-2 gap-3 text-[11px]">
          {s.region !== 'full' && (
            <label className="space-y-1">
              <div className="flex justify-between text-slate-500">
                <span>{zh ? '遮挡高度比例' : 'Band Height'}</span>
                <span className="font-mono">{s.sizePct}%</span>
              </div>
              <input
                type="range"
                min={5}
                max={35}
                value={s.sizePct}
                onChange={(e) => onChange({ sizePct: Number(e.target.value) })}
                className="w-full"
              />
            </label>
          )}
          {s.style !== 'solid' && (
            <label className="space-y-1">
              <div className="flex justify-between text-slate-500">
                <span>{zh ? '模糊/颗粒强度' : 'Intensity'}</span>
                <span className="font-mono">{s.intensity}</span>
              </div>
              <input
                type="range"
                min={6}
                max={36}
                value={s.intensity}
                onChange={(e) => onChange({ intensity: Number(e.target.value) })}
                className="w-full"
              />
            </label>
          )}
        </div>
      </div>
    );
  }

  if (step.type === 'stripMetadata') {
    return (
      <p className="text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
        {zh
          ? '清除 EXIF、GPS 和常见 AI 元数据。静态 PNG 还会检测并清除已知的 Alpha / RGB 隐写信息，可能轻微改变像素。动图仅清理常规元数据，无法保证清除未知隐写。'
          : 'Removes EXIF, GPS and common AI metadata. Still PNGs are also checked for known Alpha and RGB stealth data. Removal may slightly change pixels. Animations receive metadata cleaning only. Unknown markers may remain.'}
      </p>
    );
  }

  if (step.type === 'compress') {
    const s = step as CompressStep;
    return (
      <div className="space-y-2.5 text-xs">
        <div className="grid grid-cols-1 gap-3 sm:grid-cols-2 text-[11px]">
          <label className="space-y-1">
            <div className="flex justify-between text-slate-500">
              <span>{zh ? '压缩画质' : 'Quality'}</span>
              <span className="font-mono font-semibold text-slate-700 dark:text-slate-200">
                {Math.round(s.quality * 100)}%
              </span>
            </div>
            <input
              type="range"
              min={0.4}
              max={1}
              step={0.02}
              value={s.quality}
              onChange={(e) => onChange({ quality: Number(e.target.value) })}
              className="w-full"
            />
          </label>
          <label className="space-y-1">
            <span className="text-slate-500">{zh ? '单图体积上限 (KB，0 不限)' : 'Max Size (KB, 0=off)'}</span>
            <input
              type="number"
              min={0}
              max={20000}
              step={50}
              placeholder="0"
              value={s.maxSizeKb === 0 ? '' : s.maxSizeKb}
              onChange={(e) => {
                const raw = e.target.value;
                onChange({
                  maxSizeKb: raw === '' ? 0 : Math.max(0, Math.min(20000, Math.round(Number(raw) || 0))),
                });
              }}
              className="w-full rounded-xl border border-slate-900/10 bg-white px-2.5 py-1.5 font-mono text-xs dark:border-white/10 dark:bg-[#13151A]"
            />
          </label>
        </div>
        <label className="inline-flex cursor-pointer items-center gap-1.5 text-[11px] text-slate-600 dark:text-slate-300">
          <input
            type="checkbox"
            checked={s.pngCompress}
            onChange={(e) => onChange({ pngCompress: e.target.checked })}
            className="h-3.5 w-3.5 rounded text-blue-600"
          />
          <span>{zh ? 'PNG 启用 UPNG 真实调色板量化瘦身' : 'Use UPNG palette quantization for PNG'}</span>
        </label>
      </div>
    );
  }

  if (step.type === 'convert') {
    const s = step as ConvertStep;
    const formats: Array<{ id: ConvertStep['format']; label: string }> = [
      { id: 'original', label: zh ? '保持原格式' : 'Original' },
      { id: 'image/webp', label: 'WebP' },
      { id: 'image/jpeg', label: 'JPG' },
      { id: 'image/png', label: 'PNG' },
    ];
    return (
      <div className="grid grid-cols-4 gap-1.5">
        {formats.map((f) => (
          <button
            key={f.id}
            type="button"
            onClick={() => onChange({ format: f.id })}
            className={`rounded-xl py-1.5 text-xs font-semibold transition-colors ${
              s.format === f.id
                ? 'bg-blue-600 text-white'
                : 'border border-slate-900/10 bg-white text-slate-600 hover:border-blue-500/40 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-300'
            }`}
          >
            {f.label}
          </button>
        ))}
      </div>
    );
  }

  // rename
  const s = step as RenameStep;
  return (
    <div className="space-y-2.5 text-xs">
      <div className="flex flex-wrap gap-1.5">
        {(
          [
            { id: 'keep', zh: '保留原名', en: 'Keep' },
            { id: 'prefix-suffix', zh: '添加前后缀', en: 'Prefix / Suffix' },
            { id: 'template', zh: '序号模板', en: 'Template' },
          ] as const
        ).map((m) => (
          <button
            key={m.id}
            type="button"
            onClick={() => onChange({ mode: m.id })}
            className={`rounded-xl px-2.5 py-1 text-[11px] font-semibold ${
              s.mode === m.id
                ? 'bg-blue-600 text-white'
                : 'border border-slate-900/10 bg-white text-slate-600 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-300'
            }`}
          >
            {zh ? m.zh : m.en}
          </button>
        ))}
      </div>

      {s.mode === 'prefix-suffix' && (
        <div className="grid grid-cols-2 gap-2">
          <input
            type="text"
            value={s.prefix}
            onChange={(e) => onChange({ prefix: e.target.value })}
            placeholder={zh ? '前缀，如 batch_' : 'Prefix'}
            className="rounded-xl border border-slate-900/10 bg-white px-2.5 py-1.5 text-xs dark:border-white/10 dark:bg-[#13151A]"
          />
          <input
            type="text"
            value={s.suffix}
            onChange={(e) => onChange({ suffix: e.target.value })}
            placeholder={zh ? '后缀，如 _edited' : 'Suffix'}
            className="rounded-xl border border-slate-900/10 bg-white px-2.5 py-1.5 text-xs dark:border-white/10 dark:bg-[#13151A]"
          />
        </div>
      )}

      {s.mode === 'template' && (
        <div className="space-y-1">
          <input
            type="text"
            value={s.template}
            onChange={(e) => onChange({ template: e.target.value })}
            placeholder="{name}_{index:03}"
            className="w-full rounded-xl border border-slate-900/10 bg-white px-2.5 py-1.5 font-mono text-xs dark:border-white/10 dark:bg-[#13151A]"
          />
          <p className="text-[10px] text-slate-500 dark:text-slate-400">
            {zh
              ? '可用变量：{name} 原名、{index:03} 补零序号、{date} 日期'
              : 'Tokens: {name}, {index:03}, {date}'}
          </p>
        </div>
      )}

      <p className="truncate font-mono text-[11px] text-slate-500">
        {zh ? '示例输出：' : 'Preview: '}
        <span className="font-semibold text-slate-700 dark:text-slate-200">{sampleFilename}</span>
      </p>
    </div>
  );
}
