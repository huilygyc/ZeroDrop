import { useCallback, useEffect, useState, type SetStateAction } from 'react';
import type { WorkflowStep } from '../../lib/batchImageWorkflow';
const LIMIT = 50;

type WorkflowState = { id: string | null; name: string; steps: WorkflowStep[] };
type History = {
  present: WorkflowState; past: WorkflowState[]; future: WorkflowState[];
  group?: string; time?: number;
};

export function emptyWorkflow(): WorkflowState {
  return { id: null, name: '', steps: [] };
}

export function useWorkflowHistory(locked: boolean) {
  const [history, setHistory] = useState<History>(() => ({
    present: emptyWorkflow(),
    past: [],
    future: [],
  }));
  const { present, past, future } = history;

  const edit = useCallback((change: (d: WorkflowState) => WorkflowState, group?: string) => {
    const now = Date.now();
    setHistory(h => {
      const next = change(h.present);
      if (next === h.present) return h;
      const merge = group && group === h.group && now - (h.time ?? 0) < 500;
      return { present: next, past: merge ? h.past : [...h.past, h.present].slice(-LIMIT),
        future: [], group, time: now };
    });
  }, []);
  const replace = useCallback((workflow: WorkflowState) => edit(() => workflow), [edit]);
  const setSteps = useCallback((action: SetStateAction<WorkflowStep[]>, group?: string) => {
    edit(d => ({ ...d, steps: typeof action === 'function' ? action(d.steps) : action }), group);
  }, [edit]);
  const setName = useCallback((name: string) => edit(d => ({ ...d, name }), 'name'), [edit]);
  // Saving a flow associates it with the editor (and contiguous draft history), without creating a synthetic undo action.
  const associate = useCallback((id: string | null, name: string) => {
    setHistory(h => {
      const prevId = h.present.id;
      let past = h.past;
      let future = h.future;
      if (id && prevId === null) {
        past = [...h.past];
        for (let i = past.length - 1; i >= 0; i--) {
          const entry = past[i];
          if (entry.id !== null || (entry.steps.length === 0 && !entry.name.trim())) break;
          past[i] = { ...entry, id };
        }
        future = [...h.future];
        for (let i = 0; i < future.length; i++) {
          const entry = future[i];
          if (entry.id !== null || (entry.steps.length === 0 && !entry.name.trim())) break;
          future[i] = { ...entry, id };
        }
      } else if (id === null && prevId !== null) {
        past = h.past.map(e => (e.id === prevId ? { ...e, id: null } : e));
        future = h.future.map(e => (e.id === prevId ? { ...e, id: null } : e));
      }
      return { ...h, present: { ...h.present, id, name }, past, future, group: undefined };
    });
  }, []);
  const detachId = useCallback((removedId: string) => {
    setHistory(h => ({
      ...h,
      present: h.present.id === removedId ? { ...h.present, id: null } : h.present,
      past: h.past.map(e => (e.id === removedId ? { ...e, id: null } : e)),
      future: h.future.map(e => (e.id === removedId ? { ...e, id: null } : e)),
    }));
  }, []);
  const undo = useCallback(() => setHistory(h => h.past.length ? {
    present: h.past[h.past.length - 1], past: h.past.slice(0, -1), future: [h.present, ...h.future],
  } : h), []);
  const redo = useCallback(() => setHistory(h => h.future.length ? {
    present: h.future[0], past: [...h.past, h.present], future: h.future.slice(1),
  } : h), []);

  useEffect(() => {
    function shortcut(e: KeyboardEvent) {
      if (locked || e.defaultPrevented || !(e.ctrlKey || e.metaKey) || e.altKey || e.isComposing) return;
      const target = e.target;
      if (target instanceof HTMLElement && (target.isContentEditable ||
        target.matches('textarea, input:not([type=checkbox]):not([type=range]):not([type=button])'))) return;
      const key = e.key.toLowerCase();
      if (key !== 'z' && key !== 'y') return;
      e.preventDefault();
      if (key === 'y' || e.shiftKey) redo();
      else undo();
    }
    window.addEventListener('keydown', shortcut);
    return () => window.removeEventListener('keydown', shortcut);
  }, [locked, undo, redo]);

  return { present, replace, setSteps, setName, associate, detachId, undo, redo,
    canUndo: !!past.length, canRedo: !!future.length };
}
