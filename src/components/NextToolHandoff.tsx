import { useState } from 'react';
import { ArrowRight, Loader2, Sparkles } from 'lucide-react';
import { getToolById } from '../tools/registry';
import { useLanguage } from '../i18n/LanguageContext';

interface NextToolHandoffProps {
  /** Ordered list of target tool IDs to offer as one-click next steps */
  targetToolIds: string[];
  /** Async producer returning one or more output Files to hand off */
  getFiles: () => Promise<File[]>;
  /** Navigation callback injected from App.tsx */
  onHandoffToTool?: (toolId: string, files: File[]) => void;
  disabled?: boolean;
}

export function NextToolHandoff({
  targetToolIds,
  getFiles,
  onHandoffToTool,
  disabled = false,
}: NextToolHandoffProps) {
  const { locale } = useLanguage();
  const [busyId, setBusyId] = useState<string | null>(null);

  if (!onHandoffToTool) return null;

  const targets = targetToolIds
    .map((id) => getToolById(id))
    .filter((tool): tool is NonNullable<typeof tool> => Boolean(tool));

  if (targets.length === 0) return null;

  const handleClick = async (toolId: string) => {
    if (busyId || disabled) return;
    setBusyId(toolId);
    try {
      const files = await getFiles();
      if (files.length > 0) {
        onHandoffToTool(toolId, files);
      }
    } finally {
      setBusyId(null);
    }
  };

  return (
    <div className="rounded-xl border border-blue-500/15 bg-blue-500/[0.04] p-3 dark:border-blue-400/15 dark:bg-blue-500/[0.06]">
      <div className="mb-2 flex items-center gap-1.5 text-[11px] font-semibold text-blue-700 dark:text-blue-300">
        <Sparkles className="h-3.5 w-3.5 shrink-0" />
        <span>{locale === 'zh' ? '一键流转到下一步处理' : 'Continue in Next Tool'}</span>
      </div>
      <div className="flex flex-wrap gap-1.5">
        {targets.map((tool) => {
          const Icon = tool.icon;
          const isBusy = busyId === tool.id;
          return (
            <button
              key={tool.id}
              type="button"
              disabled={disabled || busyId !== null}
              onClick={() => void handleClick(tool.id)}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-900/[0.08] bg-white px-2.5 py-1.5 text-[11px] font-medium text-slate-700 shadow-sm transition-colors hover:border-blue-500/40 hover:text-blue-700 disabled:opacity-50 dark:border-white/10 dark:bg-[#171A22] dark:text-slate-200 dark:hover:border-blue-400/40 dark:hover:text-blue-300"
            >
              {isBusy ? (
                <Loader2 className="h-3 w-3 animate-spin text-blue-500" />
              ) : (
                <Icon className="h-3 w-3 text-blue-500" />
              )}
              <span>{tool.shortAction[locale]}</span>
              <ArrowRight className="h-3 w-3 opacity-50" />
            </button>
          );
        })}
      </div>
    </div>
  );
}
