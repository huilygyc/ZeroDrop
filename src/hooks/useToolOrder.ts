import { savePreference } from '../lib/preferences';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { ToolDefinition } from '../types/tool';

const STORAGE_KEY = 'zerodrop-tool-order-v1';

export type ToolSortMode = 'custom' | 'recent';

interface PersistedToolPrefs {
  order: string[];
  pinned: string[];
  recent: string[];
  sortMode: ToolSortMode;
}

const DEFAULT_PREFS: PersistedToolPrefs = {
  order: [],
  pinned: [],
  recent: [],
  sortMode: 'custom',
};

function dedupeStrings(items: unknown): string[] {
  if (!Array.isArray(items)) return [];
  const seen = new Set<string>();
  const out: string[] = [];
  for (const item of items) {
    if (typeof item === 'string' && !seen.has(item)) {
      seen.add(item);
      out.push(item);
    }
  }
  return out;
}

function readPrefs(): PersistedToolPrefs {
  if (typeof window === 'undefined') return DEFAULT_PREFS;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (!raw) return DEFAULT_PREFS;
    const parsed = JSON.parse(raw) as Partial<PersistedToolPrefs>;
    return {
      order: dedupeStrings(parsed.order),
      pinned: dedupeStrings(parsed.pinned),
      recent: dedupeStrings(parsed.recent),
      sortMode: parsed.sortMode === 'recent' ? 'recent' : 'custom',
    };
  } catch {
    return DEFAULT_PREFS;
  }
}

function writePrefs(prefs: PersistedToolPrefs): void {
  try {
    savePreference(STORAGE_KEY, JSON.stringify(prefs));
  } catch {
    // ignore storage quota errors
  }
}

/**
 * Manages user-customizable tool display order, pinned favorites, and recently-used sorting on the homepage.
 * Persists cleanly in localStorage across Web, Electron desktop, and Android APK.
 */
export function useToolOrder(registry: ToolDefinition[]) {
  const [prefs, setPrefs] = useState<PersistedToolPrefs>(readPrefs);
  const lastPersistedRef = useRef<string | null>(null);

  useEffect(() => {
    const serialized = JSON.stringify(prefs);
    if (lastPersistedRef.current === null) {
      // Skip initial hydration write so StrictMode / startup never triggers redundant sync IPC.
      lastPersistedRef.current = serialized;
      return;
    }
    if (lastPersistedRef.current === serialized) return;
    lastPersistedRef.current = serialized;
    writePrefs(prefs);
  }, [prefs]);

  const defaultIds = useMemo(() => registry.map((t) => t.id), [registry]);
  const validIdSet = useMemo(() => new Set(defaultIds), [defaultIds]);

  const effectiveOrder = useMemo(() => {
    const cleaned = prefs.order.filter((id) => validIdSet.has(id));
    const cleanedSet = new Set(cleaned);
    const missing = defaultIds.filter((id) => !cleanedSet.has(id));
    return [...cleaned, ...missing];
  }, [defaultIds, validIdSet, prefs.order]);

  const pinnedSet = useMemo(() => new Set(prefs.pinned), [prefs.pinned]);

  const recentIds = useMemo(
    () => prefs.recent.filter((id) => validIdSet.has(id)),
    [prefs.recent, validIdSet]
  );

  const recentIdSet = useMemo(() => new Set(recentIds), [recentIds]);

  const customOrderedTools = useMemo(() => {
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

  const orderedTools = useMemo(() => {
    if (prefs.sortMode !== 'recent') return customOrderedTools;

    const byId = new Map(registry.map((t) => [t.id, t]));
    const recentList: ToolDefinition[] = [];
    for (const id of recentIds) {
      const tool = byId.get(id);
      if (tool) recentList.push(tool);
    }
    const remainingList = customOrderedTools.filter((tool) => !recentIdSet.has(tool.id));
    return [...recentList, ...remainingList];
  }, [prefs.sortMode, customOrderedTools, registry, recentIds, recentIdSet]);

  const updatePrefs = useCallback((updater: (prev: PersistedToolPrefs) => PersistedToolPrefs) => {
    setPrefs((prev) => {
      const next = updater(prev);
      return next === prev ? prev : next;
    });
  }, []);

  const recordToolUse = useCallback(
    (toolId: string) => {
      if (!validIdSet.has(toolId)) return;
      updatePrefs((prev) => {
        if (prev.recent[0] === toolId) return prev;
        return {
          ...prev,
          recent: [toolId, ...prev.recent.filter((id) => id !== toolId)],
        };
      });
    },
    [validIdSet, updatePrefs]
  );

  const setSortMode = useCallback(
    (mode: ToolSortMode) => {
      updatePrefs((prev) => (prev.sortMode === mode ? prev : { ...prev, sortMode: mode }));
    },
    [updatePrefs]
  );

  const toggleRecentSort = useCallback(() => {
    updatePrefs((prev) => ({
      ...prev,
      sortMode: prev.sortMode === 'recent' ? 'custom' : 'recent',
    }));
  }, [updatePrefs]);

  const togglePin = useCallback(
    (toolId: string) => {
      updatePrefs((prev) => {
        const exists = prev.pinned.includes(toolId);
        return {
          ...prev,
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
    updatePrefs((prev) => ({ ...prev, order: [], pinned: [], sortMode: 'custom' }));
  }, [updatePrefs]);

  const isCustomized = prefs.order.length > 0 || prefs.pinned.length > 0;

  return {
    orderedTools,
    pinnedSet,
    recentIdSet,
    recentCount: recentIds.length,
    sortMode: prefs.sortMode,
    isCustomized,
    recordToolUse,
    setSortMode,
    toggleRecentSort,
    togglePin,
    moveToolInVisibleList,
    reorderByDrag,
    resetOrder,
  };
}
