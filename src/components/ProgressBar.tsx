interface ProgressBarProps {
  percent: number;
  label?: string;
  sublabel?: string;
  accent?: 'blue' | 'emerald';
}

export function ProgressBar({
  percent,
  label,
  sublabel,
  accent = 'blue',
}: ProgressBarProps) {
  const clamped = Math.max(0, Math.min(100, Math.round(percent)));
  const barColor =
    accent === 'emerald'
      ? 'bg-emerald-600 dark:bg-emerald-500'
      : 'bg-blue-600 dark:bg-blue-500';

  return (
    <div className="w-full space-y-2">
      {(label || sublabel) && (
        <div className="flex items-baseline justify-between gap-3 text-xs">
          <span className="font-medium text-slate-700 dark:text-slate-200">{label}</span>
          <span className="font-mono font-semibold tabular-nums text-slate-900 dark:text-white">
            {clamped}%
          </span>
        </div>
      )}
      <div className="h-2 w-full overflow-hidden rounded-full bg-slate-200/80 dark:bg-slate-800">
        <div
          className={`h-full rounded-full transition-[width] duration-200 ease-out ${barColor}`}
          style={{ width: `${clamped}%` }}
        />
      </div>
      {sublabel && (
        <p className="text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
          {sublabel}
        </p>
      )}
    </div>
  );
}
