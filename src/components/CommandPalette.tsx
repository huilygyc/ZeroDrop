import { useEffect, useMemo, useRef, useState } from 'react';
import { ArrowRight, Search, X } from 'lucide-react';
import { searchTools } from '../tools/registry';
import type { ToolDefinition } from '../types/tool';
import { useLanguage } from '../i18n/LanguageContext';

interface CommandPaletteProps {
  open: boolean;
  onClose: () => void;
  onSelectTool: (tool: ToolDefinition) => void;
}

export function CommandPalette({ open, onClose, onSelectTool }: CommandPaletteProps) {
  const { t, locale } = useLanguage();
  const [query, setQuery] = useState('');
  const [activeIndex, setActiveIndex] = useState(0);
  const inputRef = useRef<HTMLInputElement>(null);
  const itemRefs = useRef<Array<HTMLButtonElement | null>>([]);

  const results = useMemo(() => searchTools(query), [query]);

  useEffect(() => {
    if (open) {
      setQuery('');
      setActiveIndex(0);
      setTimeout(() => inputRef.current?.focus(), 10);
    }
  }, [open]);

  useEffect(() => {
    setActiveIndex(0);
  }, [query]);

  useEffect(() => {
    if (!open) return;
    itemRefs.current[activeIndex]?.scrollIntoView({ block: 'nearest' });
  }, [activeIndex, open, results]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      } else if (e.key === 'ArrowDown') {
        e.preventDefault();
        setActiveIndex((i) => (results.length > 0 ? (i + 1) % results.length : 0));
      } else if (e.key === 'ArrowUp') {
        e.preventDefault();
        setActiveIndex((i) =>
          results.length > 0 ? (i - 1 + results.length) % results.length : 0
        );
      } else if (e.key === 'Enter' && results[activeIndex]) {
        e.preventDefault();
        onSelectTool(results[activeIndex]);
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, [activeIndex, onClose, onSelectTool, open, results]);

  if (!open) return null;

  const categoryLabel = (cat: ToolDefinition['category']) => {
    if (cat === 'image') return t.commandPalette.categoryImage;
    if (cat === 'video') return t.commandPalette.categoryVideo;
    if (cat === 'pdf') return t.commandPalette.categoryPdf;
    return t.commandPalette.categoryDev;
  };

  return (
    <div
      className="fixed inset-0 z-50 flex items-start justify-center bg-slate-950/50 px-3 pb-3 pt-3 backdrop-blur-sm sm:px-4 sm:pt-[12vh]"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={t.nav.searchPlaceholder}
        className="flex max-h-full w-full max-w-xl flex-col overflow-hidden rounded-2xl border border-slate-900/15 bg-white shadow-2xl dark:border-white/12 dark:bg-[#14171E] sm:max-h-[72vh]"
      >
        {/* Search Input */}
        <div className="flex shrink-0 items-center gap-2.5 border-b border-slate-900/[0.08] px-3.5 py-3 dark:border-white/[0.08] sm:gap-3 sm:px-4 sm:py-3.5">
          <Search className="h-4 w-4 shrink-0 text-slate-400" />
          <input
            ref={inputRef}
            type="text"
            value={query}
            onChange={(e) => setQuery(e.target.value)}
            placeholder={t.commandPalette.placeholder}
            className="min-w-0 flex-1 bg-transparent text-sm text-slate-900 placeholder:text-slate-400 focus:outline-none dark:text-white"
          />
          {query && (
            <button
              type="button"
              onClick={() => setQuery('')}
              className="rounded-md p-1 text-slate-400 hover:bg-slate-100 hover:text-slate-600 dark:hover:bg-white/10"
              aria-label="Clear query"
            >
              <X className="h-3.5 w-3.5" />
            </button>
          )}
          <button
            type="button"
            onClick={onClose}
            className="shrink-0 rounded-lg bg-slate-100 px-2.5 py-1 text-xs font-semibold text-slate-600 hover:bg-slate-200 dark:bg-white/10 dark:text-slate-200 sm:hidden"
          >
            {locale === 'zh' ? '取消' : 'Close'}
          </button>
        </div>

        {/* Results */}
        <div className="min-h-0 flex-1 overflow-y-auto p-2">
          {results.length === 0 ? (
            <div className="py-12 text-center text-xs text-slate-500 dark:text-slate-400">
              {t.commandPalette.noResults}
            </div>
          ) : (
            <div className="space-y-0.5">
              {results.map((tool, index) => {
                const Icon = tool.icon;
                const active = index === activeIndex;
                return (
                  <button
                    key={tool.id}
                    ref={(el) => {
                      itemRefs.current[index] = el;
                    }}
                    type="button"
                    onMouseEnter={() => setActiveIndex(index)}
                    onClick={() => {
                      onSelectTool(tool);
                      onClose();
                    }}
                    className={`flex w-full items-center gap-3 rounded-xl px-3 py-2.5 text-left transition-colors ${
                      active
                        ? 'bg-blue-600 text-white'
                        : 'text-slate-700 hover:bg-slate-100 dark:text-slate-200 dark:hover:bg-white/[0.06]'
                    }`}
                  >
                    <div
                      className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-lg ${
                        active
                          ? 'bg-white/20 text-white'
                          : 'bg-well-light text-slate-700 dark:bg-well-dark dark:text-slate-200'
                      }`}
                    >
                      <Icon className="h-4 w-4" />
                    </div>
                    <div className="min-w-0 flex-1">
                      <div className="flex items-center gap-2">
                        <span className="truncate text-sm font-semibold">
                          {tool.name[locale]}
                        </span>
                        <span
                          className={`rounded px-1.5 py-0.5 text-[10px] font-medium ${
                            active
                              ? 'bg-white/20 text-white'
                              : 'bg-slate-100 text-slate-500 dark:bg-white/[0.08] dark:text-slate-400'
                          }`}
                        >
                          {categoryLabel(tool.category)}
                        </span>
                      </div>
                      <p
                        className={`truncate text-xs ${
                          active ? 'text-blue-100' : 'text-slate-500 dark:text-slate-400'
                        }`}
                      >
                        {tool.description[locale]}
                      </p>
                    </div>
                    <ArrowRight
                      className={`h-4 w-4 shrink-0 transition-opacity ${
                        active ? 'opacity-100' : 'opacity-0'
                      }`}
                    />
                  </button>
                );
              })}
            </div>
          )}
        </div>

        {/* Footer Hints (Desktop only) */}
        <div className="hidden shrink-0 items-center justify-between border-t border-slate-900/[0.07] bg-well-light/70 px-4 py-2 text-[11px] text-slate-500 dark:border-white/[0.07] dark:bg-well-dark/90 dark:text-slate-400 sm:flex">
          <div className="flex items-center gap-3">
            <span className="flex items-center gap-1">
              <kbd className="rounded border border-slate-300 bg-white px-1 font-mono text-[10px] dark:border-white/15 dark:bg-[#1B1E26]">
                ↑↓
              </kbd>
              <span>{t.commandPalette.hintNavigate}</span>
            </span>
            <span className="flex items-center gap-1">
              <kbd className="rounded border border-slate-300 bg-white px-1 font-mono text-[10px] dark:border-white/15 dark:bg-[#1B1E26]">
                ↵
              </kbd>
              <span>{t.commandPalette.hintOpen}</span>
            </span>
          </div>
          <span className="flex items-center gap-1">
            <kbd className="rounded border border-slate-300 bg-white px-1 font-mono text-[10px] dark:border-white/15 dark:bg-[#1B1E26]">
              Esc
            </kbd>
            <span>{t.commandPalette.hintClose}</span>
          </span>
        </div>
      </div>
    </div>
  );
}
