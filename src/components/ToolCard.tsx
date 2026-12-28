import React from 'react';
import {
  ArrowDown,
  ArrowUp,
  ArrowUpRight,
  GripVertical,
  Star,
} from 'lucide-react';
import type { ToolDefinition } from '../types/tool';
import { useLanguage } from '../i18n/LanguageContext';

interface ToolCardProps {
  tool: ToolDefinition;
  onSelect: (tool: ToolDefinition) => void;
  editMode?: boolean;
  isPinned?: boolean;
  canMoveUp?: boolean;
  canMoveDown?: boolean;
  onTogglePin?: (toolId: string) => void;
  onMoveUp?: (toolId: string) => void;
  onMoveDown?: (toolId: string) => void;
  onDragStart?: (toolId: string) => void;
  onDragEnd?: () => void;
  onDropOnCard?: (targetId: string) => void;
}

const accentStyles: Record<ToolDefinition['accent'], string> = {
  blue: 'bg-blue-500/10 text-blue-600 dark:bg-blue-500/15 dark:text-blue-400',
  emerald: 'bg-emerald-500/10 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-400',
  violet: 'bg-violet-500/10 text-violet-600 dark:bg-violet-500/15 dark:text-violet-400',
  amber: 'bg-amber-500/10 text-amber-600 dark:bg-amber-500/15 dark:text-amber-400',
  rose: 'bg-rose-500/10 text-rose-600 dark:bg-rose-500/15 dark:text-rose-400',
  cyan: 'bg-cyan-500/10 text-cyan-600 dark:bg-cyan-500/15 dark:text-cyan-400',
};

export const ToolCard = React.memo(function ToolCard({
  tool,
  onSelect,
  editMode = false,
  isPinned = false,
  canMoveUp = true,
  canMoveDown = true,
  onTogglePin,
  onMoveUp,
  onMoveDown,
  onDragStart,
  onDragEnd,
  onDropOnCard,
}: ToolCardProps) {
  const { locale } = useLanguage();
  const Icon = tool.icon;
  const badges = locale === 'zh' && tool.formatBadgesZh ? tool.formatBadgesZh : tool.formatBadges;

  const handleDragOver = (e: React.DragEvent) => {
    if (!editMode) return;
    e.preventDefault();
  };

  if (editMode) {
    return (
      <div
        draggable
        onDragStart={() => onDragStart?.(tool.id)}
        onDragEnd={() => onDragEnd?.()}
        onDragOver={handleDragOver}
        onDrop={(e) => {
          e.preventDefault();
          onDropOnCard?.(tool.id);
        }}
        className={`relative flex h-full flex-col justify-between rounded-2xl border p-3.5 text-left transition-all sm:p-4 ${
          isPinned
            ? 'border-amber-500/40 bg-amber-500/[0.04] dark:border-amber-400/35 dark:bg-amber-500/[0.06]'
            : 'border-dashed border-blue-500/35 bg-white dark:border-blue-400/35 dark:bg-[#13151A]'
        }`}
      >
        <div>
          <div className="mb-2.5 flex items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <span
                className="cursor-grab text-slate-400 active:cursor-grabbing"
                title={locale === 'zh' ? '拖拽调整顺序' : 'Drag to reorder'}
              >
                <GripVertical className="h-4 w-4" />
              </span>
              <div
                className={`flex h-8 w-8 items-center justify-center rounded-xl ${accentStyles[tool.accent]}`}
              >
                <Icon className="h-4 w-4" />
              </div>
            </div>

            <button
              type="button"
              onClick={() => onTogglePin?.(tool.id)}
              title={isPinned ? (locale === 'zh' ? '取消置顶' : 'Unpin') : locale === 'zh' ? '置顶' : 'Pin'}
              className={`rounded-lg p-1.5 transition-colors ${
                isPinned
                  ? 'bg-amber-500/15 text-amber-500'
                  : 'text-slate-400 hover:bg-slate-200/70 hover:text-amber-500 dark:hover:bg-white/10'
              }`}
            >
              <Star className={`h-3.5 w-3.5 ${isPinned ? 'fill-amber-400' : ''}`} />
            </button>
          </div>

          <h3 className="font-display text-xs font-bold tracking-tight text-slate-900 dark:text-white sm:text-sm">
            {tool.name[locale]}
          </h3>
        </div>

        <div className="mt-3 flex items-center justify-between gap-1.5 border-t border-slate-900/[0.06] pt-2.5 dark:border-white/[0.06]">
          <span className="text-[10px] text-slate-400">
            {isPinned
              ? locale === 'zh'
                ? '已置顶'
                : 'Pinned'
              : locale === 'zh'
                ? '拖拽或点箭头'
                : 'Move order'}
          </span>
          <div className="flex items-center gap-1">
            <button
              type="button"
              disabled={!canMoveUp}
              onClick={() => onMoveUp?.(tool.id)}
              aria-label="Move earlier"
              className="rounded-lg border border-slate-900/10 bg-well-light p-1 text-slate-700 hover:bg-blue-500/10 hover:text-blue-600 disabled:opacity-30 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
            >
              <ArrowUp className="h-3.5 w-3.5" />
            </button>
            <button
              type="button"
              disabled={!canMoveDown}
              onClick={() => onMoveDown?.(tool.id)}
              aria-label="Move later"
              className="rounded-lg border border-slate-900/10 bg-well-light p-1 text-slate-700 hover:bg-blue-500/10 hover:text-blue-600 disabled:opacity-30 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
            >
              <ArrowDown className="h-3.5 w-3.5" />
            </button>
          </div>
        </div>
      </div>
    );
  }

  return (
    <button
      type="button"
      onClick={() => onSelect(tool)}
      className="group relative flex h-full flex-col justify-between rounded-2xl border border-slate-900/[0.08] bg-white p-3.5 text-left shadow-panel-light transition-all duration-200 hover:-translate-y-0.5 hover:border-blue-500/35 hover:shadow-lg active:scale-[0.99] dark:border-white/[0.08] dark:bg-[#13151A] dark:shadow-panel-dark dark:hover:border-blue-400/35 dark:hover:bg-[#161920] sm:p-5"
    >
      <div>
        <div className="mb-2.5 flex items-start justify-between gap-2 sm:mb-4">
          <div
            className={`flex h-9 w-9 items-center justify-center rounded-xl transition-transform duration-200 group-hover:scale-105 sm:h-10 sm:w-10 ${accentStyles[tool.accent]}`}
          >
            <Icon className="h-4 w-4 sm:h-5 sm:w-5" />
          </div>

          <div className="flex items-center gap-1">
            {isPinned && <Star className="h-3.5 w-3.5 fill-amber-400 text-amber-400" />}
            <ArrowUpRight className="hidden h-4 w-4 text-slate-300 transition-all duration-200 group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-blue-600 dark:text-slate-600 dark:group-hover:text-blue-400 sm:block" />
          </div>
        </div>

        <h3 className="font-display text-[13px] font-bold leading-snug tracking-tight text-slate-900 dark:text-white sm:text-[15px]">
          {tool.name[locale]}
        </h3>

        <p className="mt-1 line-clamp-1 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400 sm:mt-1.5 sm:line-clamp-2 sm:text-xs">
          {tool.description[locale]}
        </p>
      </div>

      {/* Format badges shown on tablet/desktop only to keep mobile grid clean & calm */}
      <div className="mt-4 hidden flex-wrap items-center gap-1.5 pt-1 sm:flex">
        {badges.map((badge) => (
          <span
            key={badge}
            className="rounded-md border border-slate-900/[0.06] bg-well-light px-2 py-0.5 font-mono text-[10px] font-medium text-slate-600 dark:border-white/[0.06] dark:bg-well-dark dark:text-slate-400"
          >
            {badge}
          </span>
        ))}
      </div>
    </button>
  );
});
