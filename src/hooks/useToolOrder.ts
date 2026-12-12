import { useCallback, useMemo, useState } from 'react';
import type { ToolDefinition } from '../types/tool';

const STORAGE_KEY = 'zerodrop-tool-order-v1';

interface PersistedToolPrefs {
  order: string[];
  pinned: string[];
}

function readPrefs(): PersistedToolPrefs {
  if (typeof window === 'undefined') return { order: [], pinned: [] };
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return { order: [], pinned: [] };
    const parsed = JSON.parse(raw) as Partial<PersistedToolPrefs>;
    return {
      order: Array.isArray(parsed.order) ? parsed.order.filter((x) => typeof x === 'string') : [],
      pinned: Array.isArray(parsed.pinned) ? parsed.pinned.filter((x) => typeof x === 'string') : [],
    };
  } catch {
    return { order: [], pinned: [] };
  }
}

function writePrefs(prefs: PersistedToolPrefs): void {
  try {
    localStorage.setItem(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}

/**
 * Manages user-customizable tool display order and pinned favorites on the homepage.
 * Persists cleanly in localStorage across Web, Electron desktop, and Android APK.
 */
export function useToolOrder(registry: ToolDefinition[]) {
  const [prefs, setPrefs] = useState<PersistedToolPrefs>(readPrefs);

  const defaultIds = useMemo(() => registry.map((t) => t.id), [registry]);

  const effectiveOrder = useMemo(() => {
    const validSet = new Set(defaultIds);
    const cleaned = prefs.order.filter((id) => validSet.has(id));
    const missing = defaultIds.filter((id) => !cleaned.includes(id));
    return [...cleaned, ...missing];
  }, [defaultIds, prefs.order]);

  const pinnedSet = useMemo(() => new Set(prefs.pinned), [prefs.pinned]);

  const orderedTools = useMemo(() => {
    const byId = new Map(registry.map((t) => [t.id, t]));
    const pinnedList: ToolDefinition[] = [];
    const regularList: ToolDefinition[] = [];

    for (const id of effectiveOrder) {
      const tool = byId.get(id);
      if (!tool) continue;
      if (pinnedSet.has(id)) pinnedList.push(tool);
      else regularList.push(tool);
    }

    return [...pinnedList, ...regularList];
  }, [registry, effectiveOrder, pinnedSet]);

  const updatePrefs = useCallback((updater: (prev: PersistedToolPrefs) => PersistedToolPrefs) => {
    setPrefs((prev) => {
      const next = updater(prev);
      writePrefs(next);
      return next;
    });
  }, []);

  const togglePin = useCallback(
    (toolId: string) => {
      updatePrefs((prev) => {
        const exists = prev.pinned.includes(toolId);
        return {
          order: prev.order.length > 0 ? prev.order : defaultIds,
          pinned: exists ? prev.pinned.filter((id) => id !== toolId) : [toolId, ...prev.pinned],
        };
      });
    },
    [defaultIds, updatePrefs]
  );

  const moveToolInVisibleList = useCallback(
    (visibleIds: string[], toolId: string, delta: -1 | 1) => {
      const idx = visibleIds.indexOf(toolId);
      const targetIdx = idx + delta;
      if (idx < 0 || targetIdx < 0 || targetIdx >= visibleIds.length) return;
      const swapWithId = visibleIds[targetIdx];

      updatePrefs((prev) => {
        // Keep moves strictly inside the same partition (pinned vs unpinned) so cards never teleport
        const srcPinned = prev.pinned.includes(toolId);
        const dstPinned = prev.pinned.includes(swapWithId);
        if (srcPinned !== dstPinned) return prev;

        const base = prev.order.length > 0 ? [...prev.order] : [...defaultIds];
        // Ensure all defaultIds exist
        for (const id of defaultIds) {
          if (!base.includes(id)) base.push(id);
        }
        const a = base.indexOf(toolId);
        const b = base.indexOf(swapWithId);
        if (a < 0 || b < 0) return prev;
        [base[a], base[b]] = [base[b], base[a]];
        return { ...prev, order: base };
      });
    },
    [defaultIds, updatePrefs]
  );

  const reorderByDrag = useCallback(
    (sourceId: string, targetId: string) => {
      if (!sourceId || !targetId || sourceId === targetId) return;
      updatePrefs((prev) => {
        // Keep drag-reorder strictly inside the same partition (pinned vs unpinned)
        const srcPinned = prev.pinned.includes(sourceId);
        const dstPinned = prev.pinned.includes(targetId);
        if (srcPinned !== dstPinned) return prev;

        const base = prev.order.length > 0 ? [...prev.order] : [...defaultIds];
        for (const id of defaultIds) {
          if (!base.includes(id)) base.push(id);
        }
        const from = base.indexOf(sourceId);
        const to = base.indexOf(targetId);
        if (from < 0 || to < 0) return prev;
        const [moved] = base.splice(from, 1);
        base.splice(to, 0, moved);
        return { ...prev, order: base };
      });
    },
    [defaultIds, updatePrefs]
  );

  const resetOrder = useCallback(() => {
    updatePrefs(() => ({ order: [], pinned: [] }));
  }, [updatePrefs]);

  const isCustomized = prefs.order.length > 0 || prefs.pinned.length > 0;

  return {
    orderedTools,
    pinnedSet,
    isCustomized,
    togglePin,
    moveToolInVisibleList,
    reorderByDrag,
    resetOrder,
  };
}
