import { useEffect, useState } from 'react';
import { Check, FolderDown, FolderOpen, Loader2 } from 'lucide-react';
import { useLanguage } from '../i18n/LanguageContext';
import { useIsMobilePlatform } from '../lib/mobilePlatform';
import {
  requestOpenMobileVault,
  saveFilesToMobileVault,
} from '../lib/mobileFileVault';
import { getToolById } from '../tools/registry';

export interface MobileSaveToVaultButtonProps {
  sourceToolId: string;
  /** Direct single blob + filename */
  blob?: Blob | null;
  filename?: string;
  /** Or lazy async getter returning 1 or more { blob, filename } items */
  getFiles?: () => Promise<Array<{ blob: Blob; filename: string }>>;
  disabled?: boolean;
  labelZh?: string;
  labelEn?: string;
  compact?: boolean;
  className?: string;
  resetKey?: string | number;
}

/**
 * Mobile-only "Save Locally" button that saves finished outputs into the universal
 * in-app Local File Vault (IndexedDB). Renders nothing on Desktop!
 */
export function MobileSaveToVaultButton({
  sourceToolId,
  blob,
  filename,
  getFiles,
  disabled = false,
  labelZh = '保存本地',
  labelEn = 'Save Local',
  compact = false,
  className = '',
  resetKey,
}: MobileSaveToVaultButtonProps) {
  const isMobile = useIsMobilePlatform();
  const { locale } = useLanguage();
  const [saving, setSaving] = useState(false);
  const [savedCount, setSavedCount] = useState<number | null>(null);

  // Reset saved state when the underlying blob, filename, or resetKey changes
  useEffect(() => {
    setSavedCount(null);
  }, [blob, filename, resetKey]);

  if (!isMobile) return null;

  const isDisabled = disabled || saving || (!getFiles && !blob);

  const handleSave = async () => {
    if (isDisabled) return;
    setSaving(true);
    try {
      const tool = getToolById(sourceToolId);
      const zhName = tool?.name.zh || sourceToolId;
      const enName = tool?.name.en || sourceToolId;

      const items = getFiles
        ? await getFiles()
        : blob
          ? [{ blob, filename: filename || `zerodrop-${Date.now()}.png` }]
          : [];

      const valid = items.filter((item) => item && item.blob && item.blob.size > 0);
      if (valid.length === 0) return;

      await saveFilesToMobileVault(
        valid.map((item) => ({
          blob: item.blob,
          filename: item.filename,
          sourceToolId,
          sourceToolNameZh: zhName,
          sourceToolNameEn: enName,
        }))
      );
      setSavedCount(valid.length);
    } finally {
      setSaving(false);
    }
  };

  if (savedCount !== null) {
    return (
      <div className={`inline-flex items-center gap-1.5 ${className}`}>
        <button
          type="button"
          onClick={() => void handleSave()}
          className={`inline-flex items-center justify-center gap-1.5 rounded-xl border border-emerald-500/35 bg-emerald-500/12 font-semibold text-emerald-700 transition-colors dark:text-emerald-300 ${
            compact ? 'px-2.5 py-1.5 text-[11px]' : 'flex-1 px-3 py-2 text-xs'
          }`}
        >
          <Check className="h-3.5 w-3.5 shrink-0" />
          <span>
            {locale === 'zh'
              ? savedCount > 1
                ? `已存 ${savedCount} 个`
                : '已保存本地'
              : savedCount > 1
                ? `Saved (${savedCount})`
                : 'Saved'}
          </span>
        </button>
        <button
          type="button"
          onClick={() => requestOpenMobileVault()}
          className={`inline-flex shrink-0 items-center justify-center gap-1 rounded-xl bg-blue-600 font-semibold text-white shadow-sm hover:bg-blue-700 ${
            compact ? 'px-2.5 py-1.5 text-[11px]' : 'px-3 py-2 text-xs'
          }`}
        >
          <FolderOpen className="h-3.5 w-3.5 shrink-0" />
          <span>{locale === 'zh' ? '查看' : 'Vault'}</span>
        </button>
      </div>
    );
  }

  return (
    <button
      type="button"
      disabled={isDisabled}
      onClick={() => void handleSave()}
      className={`inline-flex items-center justify-center gap-1.5 rounded-xl border border-indigo-500/30 bg-indigo-500/[0.09] font-semibold text-indigo-700 transition-colors hover:bg-indigo-500/15 disabled:opacity-45 dark:border-indigo-400/30 dark:bg-indigo-500/15 dark:text-indigo-200 ${
        compact ? 'px-2.5 py-1.5 text-[11px]' : 'px-3.5 py-2 text-xs'
      } ${className}`}
    >
      {saving ? (
        <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
      ) : (
        <FolderDown className="h-3.5 w-3.5 shrink-0" />
      )}
      <span>{locale === 'zh' ? labelZh : labelEn}</span>
    </button>
  );
}
