import React from 'react';
import { ArrowLeft } from 'lucide-react';
import type { ToolDefinition } from '../types/tool';
import { useLanguage } from '../i18n/LanguageContext';

interface ToolWorkspaceProps {
  tool: ToolDefinition;
  onBack: () => void;
  children: React.ReactNode;
}

const accentIconMap: Record<ToolDefinition['accent'], string> = {
  blue: 'bg-blue-500/10 text-blue-600 dark:bg-blue-500/15 dark:text-blue-400 border-blue-500/20',
  emerald: 'bg-emerald-500/10 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-400 border-emerald-500/20',
  violet: 'bg-violet-500/10 text-violet-600 dark:bg-violet-500/15 dark:text-violet-400 border-violet-500/20',
  amber: 'bg-amber-500/10 text-amber-600 dark:bg-amber-500/15 dark:text-amber-400 border-amber-500/20',
  rose: 'bg-rose-500/10 text-rose-600 dark:bg-rose-500/15 dark:text-rose-400 border-rose-500/20',
  cyan: 'bg-cyan-500/10 text-cyan-600 dark:bg-cyan-500/15 dark:text-cyan-400 border-cyan-500/20',
};

export function ToolWorkspace({ tool, onBack, children }: ToolWorkspaceProps) {
  const { locale, t } = useLanguage();
  const Icon = tool.icon;

  return (
    <div className="mx-auto w-full max-w-6xl px-3.5 pb-14 pt-4 sm:px-6 sm:pb-16 sm:pt-6">
      {/* Top Tool Breadcrumb Bar — airy & unwrapped on mobile */}
      <div className="mb-4 flex flex-col gap-2.5 sm:mb-6 sm:flex-row sm:items-center sm:gap-3.5">
        <button
          type="button"
          onClick={onBack}
          className="inline-flex w-fit shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl border border-slate-900/[0.08] bg-white px-3 py-1.5 text-xs font-medium text-slate-600 shadow-sm transition-colors hover:bg-slate-50 hover:text-slate-900 dark:border-white/[0.08] dark:bg-[#13151A] dark:text-slate-300 dark:hover:bg-[#1A1D24] dark:hover:text-white sm:py-2"
        >
          <ArrowLeft className="h-3.5 w-3.5 shrink-0" />
          <span>{t.nav.backToAll}</span>
        </button>

        <div className="flex min-w-0 items-center gap-2.5 sm:gap-3">
          <div
            className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl border sm:h-10 sm:w-10 ${accentIconMap[tool.accent]}`}
          >
            <Icon className="h-4 w-4 sm:h-5 sm:w-5" />
          </div>
          <div className="min-w-0">
            <h1 className="font-display text-base font-bold leading-tight tracking-tight text-slate-900 dark:text-white sm:truncate sm:text-xl">
              {tool.name[locale]}
            </h1>
            <p className="mt-0.5 line-clamp-1 text-[11px] text-slate-500 dark:text-slate-400 sm:text-xs">
              {tool.description[locale]}
            </p>
          </div>
        </div>
      </div>

      {/* Tool Body */}
      <div className="animate-fade-up">{children}</div>
    </div>
  );
}
