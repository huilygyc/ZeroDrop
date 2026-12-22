import { useEffect, useState } from 'react';
import {
  AlertCircle,
  Check,
  FolderDown,
  FolderOpen,
  Loader2,
  Settings,
} from 'lucide-react';
import { useLanguage } from '../i18n/LanguageContext';
import { requestOpenMobileVault } from '../lib/mobileFileVault';
import {
  getSaveLocationSummarySync,
  isElectronDesktop,
  loadLocalSaveSettings,
  openDesktopSaveFolder,
  saveOutputsToLocal,
  subscribeLocalSaveSettings,
  type LocalSaveSettings,
  type SaveOutputsResult,
} from '../lib/localSave';
import { requestOpenSettings } from './SettingsModal';
import { getToolById } from '../tools/registry';

export interface MobileSaveToVaultButtonProps {
  sourceToolId: string;
  /** Direct single blob + filename */
  blob?: Blob | null;
  filename?: string;
  /** Optional Electron native zero-copy FFmpeg token for large desktop videos */
  nativeToken?: string;
  /** Or lazy async getter returning 1 or more { blob, filename } items */
  getFiles?: () => Promise<Array<{ blob: Blob; filename: string }>>;
  /** Optional custom subfolder name (e.g., batch workflow folder) */
  subfolderName?: string;
  /** Always create a dedicated subfolder even for a single file */
  forceSubfolder?: boolean;
  disabled?: boolean;
  labelZh?: string;
  labelEn?: string;
  compact?: boolean;
  className?: string;
  resetKey?: string | number;
}

/**
 * Universal click-only "Save Local" button available on every tool across Desktop, Web, and Mobile.
 * - Never auto-saves; only writes when explicitly clicked.
 * - Electron Desktop: writes straight into user's configured folder (and auto-subfolders batches).
 * - Desktop Web (Chrome/Edge): writes into user's bound local directory via File System Access API.
 * - Android Native APK: writes into real Documents/<configured folder> (and optionally Mobile Vault).
 * - Mobile Web: saves into the in-app Local File Vault.
 */
export function MobileSaveToVaultButton({
  sourceToolId,
  blob,
  filename,
  nativeToken,
  getFiles,
  subfolderName,
  forceSubfolder = false,
  disabled = false,
  labelZh = '保存本地',
  labelEn = 'Save Local',
  compact = false,
  className = '',
  resetKey,
}: MobileSaveToVaultButtonProps) {
  const { locale } = useLanguage();
  const [saving, setSaving] = useState(false);
  const [savedResult, setSavedResult] = useState<SaveOutputsResult | null>(null);
  const [saveError, setSaveError] = useState<string | null>(null);
  const [saveSettings, setSaveSettings] = useState<LocalSaveSettings | null>(null);

  // Reset saved state when the underlying blob, filename, token, subfolder, or resetKey changes
  useEffect(() => {
    setSavedResult(null);
    setSaveError(null);
  }, [blob, filename, nativeToken, subfolderName, resetKey]);

  useEffect(() => {
    let alive = true;
    const sync = () => {
      void loadLocalSaveSettings().then((s) => {
        if (alive) setSaveSettings(s);
      });
    };
    sync();
    const unsub = subscribeLocalSaveSettings(sync);
    return () => {
      alive = false;
      unsub();
    };
  }, []);

  const isDisabled = disabled || saving || (!getFiles && !blob && !nativeToken);

  const locationHint = saveSettings
    ? getSaveLocationSummarySync(saveSettings, locale)
    : locale === 'zh'
      ? '本地保存目录'
      : 'Local folder';

  const handleSave = async () => {
    if (isDisabled) return;
    setSaving(true);
    setSaveError(null);
    try {
      const tool = getToolById(sourceToolId);
      const zhName = tool?.name.zh || sourceToolId;
      const enName = tool?.name.en || sourceToolId;

      if (nativeToken && isElectronDesktop()) {
        const res = await saveOutputsToLocal({
          sourceToolId,
          sourceToolNameZh: zhName,
          sourceToolNameEn: enName,
          locale,
          nativeToken,
          nativeFilename: filename || `zerodrop-${Date.now()}.mp4`,
          subfolderName,
          forceSubfolder,
        });
        setSavedResult(res);
        return;
      }

      const items = getFiles
        ? await getFiles()
        : blob
          ? [{ blob, filename: filename || `zerodrop-${Date.now()}.png` }]
          : [];

      const valid = items.filter((item) => item && item.blob && item.blob.size > 0);
      if (valid.length === 0) return;

      const res = await saveOutputsToLocal({
        sourceToolId,
        sourceToolNameZh: zhName,
        sourceToolNameEn: enName,
        locale,
        files: valid,
        subfolderName,
        forceSubfolder,
      });
      setSavedResult(res);
    } catch (err) {
      const msg = err instanceof Error ? err.message : String(err);
      if (msg === 'USER_CANCELED') {
        return;
      }
      const isQuota =
        (err instanceof DOMException && err.name === 'QuotaExceededError') ||
        /quota|ENOSPC/i.test(msg);
      const isExpired = /expired/i.test(msg);
      const isPerm =
        (err instanceof DOMException && err.name === 'NotAllowedError') ||
        /permission|denied|EACCES|EPERM/i.test(msg);
      const isReadableDetail =
        Boolean(msg) &&
        msg.length <= 90 &&
        !/^Error:\s*Error invoking remote method/i.test(msg);

      if (isQuota) {
        setSaveError(
          locale === 'zh' ? '本地存储空间不足，请先清理空间' : 'Local storage full — clear space first'
        );
      } else if (isExpired) {
        setSaveError(
          locale === 'zh'
            ? '临时输出已过期，请重新处理后再保存'
            : 'Output expired — please run again before saving'
        );
      } else if (isPerm) {
        setSaveError(
          locale === 'zh'
            ? '目标目录无写入权限，请在设置中更换路径'
            : 'Folder write permission denied — pick another folder in Settings'
        );
      } else if (isReadableDetail) {
        setSaveError(msg.replace(/^Error:\s*/, ''));
      } else {
        setSaveError(
          locale === 'zh' ? '保存失败，请检查保存路径或重试' : 'Save failed — check folder or retry'
        );
      }
    } finally {
      setSaving(false);
    }
  };

  const handleOpenSavedTarget = () => {
    if (!savedResult) return;
    if (savedResult.mode === 'electron-fs') {
      if (savedResult.count > 1 && savedResult.savedDir) {
        void openDesktopSaveFolder(savedResult.savedDir);
      } else if (savedResult.savedPath && window.zeroDropDesktop?.showItemInFolder) {
        void window.zeroDropDesktop.showItemInFolder(savedResult.savedPath);
      } else if (savedResult.savedDir) {
        void openDesktopSaveFolder(savedResult.savedDir);
      }
      return;
    }
    if (savedResult.savedToVault) {
      requestOpenMobileVault();
      return;
    }
    requestOpenSettings();
  };

  if (savedResult !== null) {
    const canOpenDesktopFolder = savedResult.mode === 'electron-fs';
    const canOpenVault = Boolean(savedResult.savedToVault);
    return (
      <div className={`inline-flex items-center gap-1.5 ${className}`}>
        <button
          type="button"
          onClick={() => void handleSave()}
          title={
            locale === 'zh'
              ? `已保存到：${savedResult.locationLabel}（点击可再次保存）`
              : `Saved to: ${savedResult.locationLabel} (click to save again)`
          }
          className={`inline-flex items-center justify-center gap-1.5 rounded-xl border border-emerald-500/35 bg-emerald-500/12 font-semibold text-emerald-700 transition-colors hover:bg-emerald-500/20 dark:text-emerald-300 ${
            compact ? 'px-2.5 py-1.5 text-[11px]' : 'flex-1 px-3 py-2 text-xs'
          }`}
        >
          <Check className="h-3.5 w-3.5 shrink-0" />
          <span className="truncate">
            {locale === 'zh'
              ? savedResult.count > 1
                ? `已存 ${savedResult.count} 个`
                : '已保存本地'
              : savedResult.count > 1
                ? `Saved (${savedResult.count})`
                : 'Saved'}
          </span>
        </button>
        {canOpenDesktopFolder ? (
          <button
            type="button"
            onClick={handleOpenSavedTarget}
            title={savedResult.locationLabel}
            className={`inline-flex shrink-0 items-center justify-center gap-1 rounded-xl bg-emerald-600 font-semibold text-white shadow-sm hover:bg-emerald-700 ${
              compact ? 'px-2.5 py-1.5 text-[11px]' : 'px-3 py-2 text-xs'
            }`}
          >
            <FolderOpen className="h-3.5 w-3.5 shrink-0" />
            <span>{locale === 'zh' ? '打开目录' : 'Open'}</span>
          </button>
        ) : canOpenVault ? (
          <button
            type="button"
            onClick={handleOpenSavedTarget}
            title={savedResult.locationLabel}
            className={`inline-flex shrink-0 items-center justify-center gap-1 rounded-xl bg-blue-600 font-semibold text-white shadow-sm hover:bg-blue-700 ${
              compact ? 'px-2.5 py-1.5 text-[11px]' : 'px-3 py-2 text-xs'
            }`}
          >
            <FolderOpen className="h-3.5 w-3.5 shrink-0" />
            <span>{locale === 'zh' ? '查看' : 'Vault'}</span>
          </button>
        ) : (
          <button
            type="button"
            onClick={() => requestOpenSettings()}
            title={
              locale === 'zh'
                ? `保存目录：${savedResult.locationLabel}（点击修改）`
                : `Saved to ${savedResult.locationLabel} (click to configure)`
            }
            className={`inline-flex shrink-0 items-center justify-center gap-1 rounded-xl border border-slate-900/10 bg-white font-medium text-slate-600 hover:bg-slate-50 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-300 ${
              compact ? 'px-2 py-1.5 text-[11px]' : 'px-2.5 py-2 text-xs'
            }`}
          >
            <Settings className="h-3.5 w-3.5 shrink-0" />
            <span className="hidden sm:inline">{locale === 'zh' ? '路径' : 'Path'}</span>
          </button>
        )}
      </div>
    );
  }

  return (
    <div className={`inline-flex flex-col gap-1 ${className}`}>
      <button
        type="button"
        disabled={isDisabled}
        onClick={() => void handleSave()}
        title={
          locale === 'zh'
            ? `保存到本地：${locationHint}（可在右上角设置修改路径）`
            : `Save locally to: ${locationHint} (change path in Settings)`
        }
        className={`inline-flex w-full items-center justify-center gap-1.5 rounded-xl border border-indigo-500/30 bg-indigo-500/[0.08] font-semibold text-indigo-700 transition-colors hover:bg-indigo-500/15 disabled:opacity-45 dark:border-indigo-400/30 dark:bg-indigo-500/15 dark:text-indigo-200 ${
          compact ? 'px-2.5 py-1.5 text-[11px]' : 'px-3.5 py-2 text-xs'
        }`}
      >
        {saving ? (
          <Loader2 className="h-3.5 w-3.5 shrink-0 animate-spin" />
        ) : (
          <FolderDown className="h-3.5 w-3.5 shrink-0" />
        )}
        <span className="truncate">{locale === 'zh' ? labelZh : labelEn}</span>
      </button>
      {saveError && (
        <p className="flex items-center justify-center gap-1 text-[10px] font-medium text-rose-600 dark:text-rose-400">
          <AlertCircle className="h-3 w-3 shrink-0" />
          <span>{saveError}</span>
        </p>
      )}
    </div>
  );
}

export const SaveToLocalButton = MobileSaveToVaultButton;
