import { ArrowUpRight } from 'lucide-react';
import type { ToolDefinition } from '../types/tool';
import { useLanguage } from '../i18n/LanguageContext';

interface ToolCardProps {
  tool: ToolDefinition;
  onSelect: (tool: ToolDefinition) => void;
}

const accentStyles: Record<ToolDefinition['accent'], string> = {
  blue: 'bg-blue-500/10 text-blue-600 dark:bg-blue-500/15 dark:text-blue-400',
  emerald: 'bg-emerald-500/10 text-emerald-600 dark:bg-emerald-500/15 dark:text-emerald-400',
  violet: 'bg-violet-500/10 text-violet-600 dark:bg-violet-500/15 dark:text-violet-400',
  amber: 'bg-amber-500/10 text-amber-600 dark:bg-amber-500/15 dark:text-amber-400',
  rose: 'bg-rose-500/10 text-rose-600 dark:bg-rose-500/15 dark:text-rose-400',
  cyan: 'bg-cyan-500/10 text-cyan-600 dark:bg-cyan-500/15 dark:text-cyan-400',
};

export function ToolCard({ tool, onSelect }: ToolCardProps) {
  const { locale } = useLanguage();
  const Icon = tool.icon;

  return (
    <button
      type="button"
      onClick={() => onSelect(tool)}
      className="group relative flex h-full flex-col justify-between rounded-2xl border border-slate-900/[0.08] bg-white p-5 text-left shadow-panel-light transition-all duration-200 hover:-translate-y-0.5 hover:border-blue-500/35 hover:shadow-lg dark:border-white/[0.08] dark:bg-[#13151A] dark:shadow-panel-dark dark:hover:border-blue-400/35 dark:hover:bg-[#161920]"
    >
      <div>
        <div className="mb-4 flex items-start justify-between gap-3">
          <div
            className={`flex h-10 w-10 items-center justify-center rounded-xl transition-transform duration-200 group-hover:scale-105 ${accentStyles[tool.accent]}`}
          >
            <Icon className="h-5 w-5" />
          </div>

          <ArrowUpRight className="h-4 w-4 text-slate-300 transition-all duration-200 group-hover:-translate-y-0.5 group-hover:translate-x-0.5 group-hover:text-blue-600 dark:text-slate-600 dark:group-hover:text-blue-400" />
        </div>

        <h3 className="font-display text-[15px] font-bold tracking-tight text-slate-900 dark:text-white">
          {tool.name[locale]}
        </h3>

        <p className="mt-1.5 line-clamp-2 text-xs leading-relaxed text-slate-500 dark:text-slate-400">
          {tool.description[locale]}
        </p>
      </div>

      <div className="mt-4 flex flex-wrap items-center gap-1.5 pt-1">
        {tool.formatBadges.map((badge) => (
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
}
