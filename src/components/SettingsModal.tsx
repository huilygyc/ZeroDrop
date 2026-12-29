import { useEffect, useRef, useState } from 'react';
import {
  AlertCircle,
  ArrowUpRight,
  Check,
  FolderDown,
  FolderOpen,
  FolderPlus,
  Globe,
  Loader2,
  Moon,
  RefreshCw,
  RotateCcw,
  Settings,
  ShieldCheck,
  Sun,
  Trash2,
  X,
} from 'lucide-react';
import { BrandLogo } from './BrandLogo';
import { useTheme } from '../context/ThemeContext';
import { useLanguage } from '../i18n/LanguageContext';
import { registerBackHandler } from '../lib/backHandler';
import {
  clearWebSaveDirectory,
  getAppVersion,
  getSaveLocationSummarySync,
  isAndroidNative,
  isElectronDesktop,
  loadLocalSaveSettings,
  openDesktopSaveFolder,
  pickDesktopSaveDir,
  pickWebSaveDirectory,
  sanitizeAndroidSubfolderPath,
  subscribeLocalSaveSettings,
  supportsWebDirectoryPicker,
  updateLocalSaveSettings,
  type LocalSaveSettings,
} from '../lib/localSave';

const OPEN_SETTINGS_EVENT = 'zerodrop-open-settings';

export function requestOpenSettings(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(OPEN_SETTINGS_EVENT));
  }
}

export function subscribeOpenSettings(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener(OPEN_SETTINGS_EVENT, listener);
  return () => window.removeEventListener(OPEN_SETTINGS_EVENT, listener);
}

interface SettingsModalProps {
  open: boolean;
  onClose: () => void;
  updateInfo?: { tag: string; url: string } | null;
  onUpdateInfo?: (info: { tag: string; url: string } | null) => void;
}

type UpdateCheckStatus = 'idle' | 'checking' | 'up-to-date' | 'available' | 'offline' | 'error';

function compareSemver(remoteTag: string, currentVer: string): boolean {
  const parse = (v: string) =>
    v
      .replace(/^v/i, '')
      .split('-')[0]
      .split('.')
      .map((n) => parseInt(n, 10) || 0);
  const r = parse(remoteTag);
  const c = parse(currentVer);
  for (let i = 0; i < 3; i++) {
    if ((r[i] || 0) > (c[i] || 0)) return true;
    if ((r[i] || 0) < (c[i] || 0)) return false;
  }
  return false;
}

export function SettingsModal({
  open,
  onClose,
  updateInfo = null,
  onUpdateInfo,
}: SettingsModalProps) {
  const { theme, toggleTheme } = useTheme();
  const { locale, toggleLocale } = useLanguage();
  const [settings, setSettings] = useState<LocalSaveSettings | null>(null);
  const [androidDraftPath, setAndroidDraftPath] = useState('ZeroDrop');
  const [savedNotice, setSavedNotice] = useState<{ text: string; isError?: boolean } | null>(null);
  const [pickingDir, setPickingDir] = useState(false);
  const [updateStatus, setUpdateStatus] = useState<UpdateCheckStatus>(() =>
    updateInfo ? 'available' : 'idle'
  );
  const noticeTimerRef = useRef<number | null>(null);

  const isDesktop = isElectronDesktop();
  const isAndroid = isAndroidNative();
  const canPickWebDir = supportsWebDirectoryPicker();
  const currentVersion = getAppVersion();

  useEffect(() => {
    if (updateInfo) {
      setUpdateStatus('available');
    }
  }, [updateInfo]);

  useEffect(() => {
    return () => {
      if (noticeTimerRef.current !== null) {
        window.clearTimeout(noticeTimerRef.current);
      }
    };
  }, []);

  useEffect(() => {
    if (!open) return;
    let alive = true;
    const refresh = () => {
      void loadLocalSaveSettings().then((s) => {
        if (!alive) return;
        setSettings(s);
        setAndroidDraftPath(s.androidSubfolder);
      });
    };
    refresh();
    const unsub = subscribeLocalSaveSettings(refresh);
    return () => {
      alive = false;
      unsub();
    };
  }, [open]);

  useEffect(() => {
    if (!open) return;
    const onKeyDown = (e: KeyboardEvent) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        onClose();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    const unregBack = registerBackHandler(() => {
      onClose();
      return true;
    });
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      unregBack();
    };
  }, [open, onClose]);

  if (!open) return null;

  const flashNotice = (text: string, isError = false) => {
    if (noticeTimerRef.current !== null) {
      window.clearTimeout(noticeTimerRef.current);
    }
    setSavedNotice({ text, isError });
    noticeTimerRef.current = window.setTimeout(() => {
      noticeTimerRef.current = null;
      setSavedNotice(null);
    }, 2800);
  };

  const handlePickDesktopDir = async () => {
    setPickingDir(true);
    try {
      const res = await pickDesktopSaveDir();
      setSettings(res.settings);
      if (!res.canceled) {
        flashNotice(locale === 'zh' ? '已更新文件保存路径' : 'Save location updated');
      }
    } catch {
      flashNotice(locale === 'zh' ? '目录更新失败，请重试' : 'Failed to update folder', true);
    } finally {
      setPickingDir(false);
    }
  };

  const handleResetDesktopDir = async () => {
    try {
      const next = await updateLocalSaveSettings({ desktopSaveDir: '' });
      setSettings(next);
      flashNotice(locale === 'zh' ? '已恢复默认保存路径' : 'Restored default save folder');
    } catch {
      flashNotice(locale === 'zh' ? '恢复默认路径失败' : 'Failed to reset folder', true);
    }
  };

  const handlePickWebDir = async () => {
    setPickingDir(true);
    try {
      const handle = await pickWebSaveDirectory();
      const next = await loadLocalSaveSettings();
      setSettings(next);
      if (handle) {
        flashNotice(
          locale === 'zh'
            ? `已绑定目录：${handle.name}`
            : `Linked folder: ${handle.name}`
        );
      }
    } catch {
      flashNotice(locale === 'zh' ? '目录授权未完成' : 'Folder selection canceled', true);
    } finally {
      setPickingDir(false);
    }
  };

  const handleClearWebDir = async () => {
    try {
      await clearWebSaveDirectory();
      setSettings(await loadLocalSaveSettings());
      flashNotice(locale === 'zh' ? '已清除绑定目录' : 'Unlinked folder');
    } catch {
      flashNotice(locale === 'zh' ? '清除绑定失败' : 'Failed to unlink folder', true);
    }
  };

  const handleSaveAndroidPath = async () => {
    try {
      const clean = sanitizeAndroidSubfolderPath(androidDraftPath);
      setAndroidDraftPath(clean);
      const next = await updateLocalSaveSettings({ androidSubfolder: clean });
      setSettings(next);
      flashNotice(locale === 'zh' ? `已设为 Documents/${clean}` : `Saved: Documents/${clean}`);
    } catch {
      flashNotice(locale === 'zh' ? '保存路径失败' : 'Failed to save path', true);
    }
  };

  const handleToggleAutoSubfolder = async () => {
    if (!settings) return;
    try {
      const next = await updateLocalSaveSettings({
        autoBatchSubfolder: !settings.autoBatchSubfolder,
      });
      setSettings(next);
    } catch {
      flashNotice(locale === 'zh' ? '保存设置失败' : 'Failed to save setting', true);
    }
  };

  const handleToggleQuickSave = async () => {
    if (!settings) return;
    try {
      const next = await updateLocalSaveSettings({ quickSave: !settings.quickSave });
      setSettings(next);
    } catch {
      flashNotice(locale === 'zh' ? '保存设置失败' : 'Failed to save setting', true);
    }
  };

  const handleToggleAndroidVault = async () => {
    if (!settings) return;
    try {
      const next = await updateLocalSaveSettings({
        androidAlsoSaveToVault: !settings.androidAlsoSaveToVault,
      });
      setSettings(next);
    } catch {
      flashNotice(locale === 'zh' ? '保存设置失败' : 'Failed to save setting', true);
    }
  };

  const handleCheckForUpdates = async () => {
    if (typeof navigator !== 'undefined' && !navigator.onLine) {
      setUpdateStatus('offline');
      return;
    }
    setUpdateStatus('checking');
    try {
      const res = await fetch(
        'https://api.github.com/repos/huilygyc/ZeroDrop/releases/latest',
        { headers: { Accept: 'application/vnd.github+json' } }
      );
      if (!res.ok) {
        setUpdateStatus('error');
        return;
      }
      const data = (await res.json()) as { tag_name?: string; html_url?: string };
      if (data.tag_name && data.html_url && compareSemver(data.tag_name, currentVersion)) {
        const nextInfo = { tag: data.tag_name, url: data.html_url };
        onUpdateInfo?.(nextInfo);
        setUpdateStatus('available');
      } else {
        onUpdateInfo?.(null);
        setUpdateStatus('up-to-date');
      }
    } catch {
      setUpdateStatus(typeof navigator !== 'undefined' && !navigator.onLine ? 'offline' : 'error');
    }
  };

  const platformBadge = isDesktop
    ? locale === 'zh'
      ? '桌面离线原生版'
      : 'Desktop Native'
    : isAndroid
      ? locale === 'zh'
        ? 'Android 离线版'
        : 'Android Native'
      : locale === 'zh'
        ? 'Web 纯本地版'
        : 'Local Web App';

  return (
    <div
      className="fixed inset-0 z-50 flex items-center justify-center bg-slate-950/55 p-3 backdrop-blur-sm sm:p-4"
      onMouseDown={(e) => {
        if (e.target === e.currentTarget) onClose();
      }}
    >
      <div
        role="dialog"
        aria-modal="true"
        aria-label={locale === 'zh' ? '应用设置' : 'Settings'}
        className="flex max-h-[88vh] w-full max-w-lg flex-col overflow-hidden rounded-2xl border border-slate-900/10 bg-white shadow-2xl dark:border-white/10 dark:bg-[#13151A]"
      >
        {/* Header */}
        <div className="flex items-center justify-between border-b border-slate-900/[0.08] px-4 py-3.5 dark:border-white/[0.08] sm:px-5">
          <div className="flex items-center gap-2">
            <div className="flex h-8 w-8 items-center justify-center rounded-xl bg-blue-500/10 text-blue-600 dark:text-blue-400">
              <Settings className="h-4 w-4" />
            </div>
            <div>
              <h2 className="font-display text-sm font-bold text-slate-950 dark:text-white">
                {locale === 'zh' ? '应用设置' : 'Settings'}
              </h2>
              <p className="text-[11px] text-slate-500 dark:text-slate-400">
                {locale === 'zh'
                  ? '文件保存路径、批处理目录与版本信息'
                  : 'Local save folder, batch organization & version'}
              </p>
            </div>
          </div>
          <button
            type="button"
            onClick={onClose}
            aria-label={locale === 'zh' ? '关闭设置' : 'Close settings'}
            className="rounded-lg p-1.5 text-slate-400 transition-colors hover:bg-slate-100 hover:text-slate-700 dark:hover:bg-white/10 dark:hover:text-slate-200"
          >
            <X className="h-4 w-4" />
          </button>
        </div>

        {/* Body */}
        <div className="space-y-4 overflow-y-auto p-4 sm:p-5">
          {/* 1. Local File Save Location */}
          <section className="rounded-2xl border border-slate-900/[0.08] bg-well-light/70 p-3.5 dark:border-white/[0.08] dark:bg-[#181B22]">
            <div className="flex items-center justify-between gap-2">
              <div className="flex items-center gap-2">
                <FolderDown className="h-4 w-4 text-blue-600 dark:text-blue-400" />
                <h3 className="text-xs font-bold text-slate-900 dark:text-white">
                  {locale === 'zh' ? '文件保存路径' : 'Local Save Location'}
                </h3>
              </div>
              {savedNotice && (
                <span
                  className={`inline-flex items-center gap-1 rounded-full px-2 py-0.5 text-[10px] font-semibold ${
                    savedNotice.isError
                      ? 'bg-rose-500/15 text-rose-700 dark:text-rose-300'
                      : 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                  }`}
                >
                  {savedNotice.isError ? (
                    <AlertCircle className="h-3 w-3" />
                  ) : (
                    <Check className="h-3 w-3" />
                  )}
                  <span>{savedNotice.text}</span>
                </span>
              )}
            </div>

            <p className="mt-1 text-[11px] leading-relaxed text-slate-500 dark:text-slate-400">
              {locale === 'zh'
                ? '每个工具在点击「保存本地」后，都会把文件存到此位置（不点击不会自动写入）。原文件全程只读、绝不覆盖原图，同名文件自动编号保留。'
                : 'Files are only saved when you click "Save Local" — never automatically. Originals are strictly read-only and never overwritten; duplicate names auto-increment.'}
            </p>

            {/* Current Path Box + Platform Controls */}
            {isDesktop && settings && (
              <div className="mt-3 space-y-2.5">
                <div className="rounded-xl border border-slate-900/[0.08] bg-white px-3 py-2 font-mono text-[11px] text-slate-700 break-all dark:border-white/[0.08] dark:bg-[#111318] dark:text-slate-200">
                  {settings.desktopEffectiveSaveDir || settings.desktopDefaultSaveDir}
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    disabled={pickingDir}
                    onClick={() => void handlePickDesktopDir()}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white shadow-sm transition-colors hover:bg-blue-700 disabled:opacity-60"
                  >
                    <FolderOpen className="h-3.5 w-3.5" />
                    <span>{locale === 'zh' ? '选择保存路径' : 'Choose Folder'}</span>
                  </button>
                  <button
                    type="button"
                    onClick={() => void openDesktopSaveFolder(settings.desktopEffectiveSaveDir)}
                    className="inline-flex items-center gap-1.5 rounded-xl border border-slate-900/10 bg-white px-3 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-200 dark:hover:bg-white/5"
                  >
                    <ArrowUpRight className="h-3.5 w-3.5" />
                    <span>{locale === 'zh' ? '打开目录' : 'Open'}</span>
                  </button>
                  {settings.desktopSaveDir && (
                    <button
                      type="button"
                      onClick={() => void handleResetDesktopDir()}
                      className="inline-flex items-center gap-1 rounded-xl border border-slate-900/10 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 transition-colors hover:bg-slate-50 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-300"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      <span>{locale === 'zh' ? '恢复默认' : 'Reset'}</span>
                    </button>
                  )}
                </div>
              </div>
            )}

            {isAndroid && settings && (
              <div className="mt-3 space-y-2.5">
                <div className="flex items-center gap-1.5 rounded-xl border border-slate-900/[0.08] bg-white px-2.5 py-1.5 dark:border-white/[0.08] dark:bg-[#111318]">
                  <span className="shrink-0 font-mono text-[11px] text-slate-400">
                    Documents/
                  </span>
                  <input
                    type="text"
                    value={androidDraftPath}
                    onChange={(e) => setAndroidDraftPath(e.target.value)}
                    placeholder="ZeroDrop"
                    className="min-w-0 flex-1 bg-transparent font-mono text-xs text-slate-800 outline-none dark:text-slate-100"
                  />
                </div>
                <div className="flex flex-wrap items-center gap-2">
                  <button
                    type="button"
                    onClick={() => void handleSaveAndroidPath()}
                    className="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white shadow-sm hover:bg-blue-700"
                  >
                    <Check className="h-3.5 w-3.5" />
                    <span>{locale === 'zh' ? '保存路径' : 'Save Path'}</span>
                  </button>
                  {settings.androidSubfolder !== 'ZeroDrop' && (
                    <button
                      type="button"
                      onClick={() => {
                        setAndroidDraftPath('ZeroDrop');
                        void updateLocalSaveSettings({ androidSubfolder: 'ZeroDrop' }).then(
                          (next) => {
                            setSettings(next);
                            flashNotice(locale === 'zh' ? '已恢复 Documents/ZeroDrop' : 'Restored default');
                          }
                        );
                      }}
                      className="inline-flex items-center gap-1 rounded-xl border border-slate-900/10 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-300"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      <span>{locale === 'zh' ? '恢复默认' : 'Reset'}</span>
                    </button>
                  )}
                </div>
                <p className="text-[10px] text-slate-400">
                  {locale === 'zh'
                    ? '文件直接写入手机「文件管理 → 文档(Documents)」下的该目录，无需额外敏感权限。'
                    : 'Files are saved directly into your phone’s Documents folder under this path.'}
                </p>
              </div>
            )}

            {!isDesktop && !isAndroid && settings && (
              <div className="mt-3 space-y-2.5">
                <div className="rounded-xl border border-slate-900/[0.08] bg-white px-3 py-2 font-mono text-[11px] text-slate-700 dark:border-white/[0.08] dark:bg-[#111318] dark:text-slate-200">
                  {getSaveLocationSummarySync(settings, locale)}
                </div>
                {canPickWebDir ? (
                  <div className="flex flex-wrap items-center gap-2">
                    <button
                      type="button"
                      disabled={pickingDir}
                      onClick={() => void handlePickWebDir()}
                      className="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 px-3 py-1.5 text-xs font-semibold text-white shadow-sm hover:bg-blue-700 disabled:opacity-60"
                    >
                      <FolderOpen className="h-3.5 w-3.5" />
                      <span>
                        {settings.webDirName
                          ? locale === 'zh'
                            ? '更换本地目录'
                            : 'Change Folder'
                          : locale === 'zh'
                            ? '选择本地保存目录'
                            : 'Select Local Folder'}
                      </span>
                    </button>
                    {settings.webDirName && (
                      <button
                        type="button"
                        onClick={() => void handleClearWebDir()}
                        className="inline-flex items-center gap-1 rounded-xl border border-slate-900/10 bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-300"
                      >
                        <Trash2 className="h-3.5 w-3.5" />
                        <span>{locale === 'zh' ? '清除绑定' : 'Unlink'}</span>
                      </button>
                    )}
                  </div>
                ) : (
                  <p className="text-[11px] text-slate-500 dark:text-slate-400">
                    {locale === 'zh'
                      ? '当前浏览器不支持直接写入自定义文件夹；单文件将保存到默认下载目录，批量文件会自动打包成单个 ZIP 避免目录凌乱。使用 Chrome / Edge 或 ZeroDrop 桌面端可自由指定任意目录。'
                      : 'This browser restricts direct folder access. Use Chrome/Edge or ZeroDrop Desktop to pick any local directory.'}
                  </p>
                )}
              </div>
            )}

            {/* Sub-toggles */}
            {settings && (
              <div className="mt-3.5 space-y-2.5 border-t border-slate-900/[0.07] pt-3 dark:border-white/[0.07]">
                <label className="flex cursor-pointer items-start justify-between gap-3">
                  <div className="min-w-0">
                    <span className="flex items-center gap-1.5 text-xs font-semibold text-slate-800 dark:text-slate-100">
                      <FolderPlus className="h-3.5 w-3.5 shrink-0 text-emerald-600 dark:text-emerald-400" />
                      <span>
                        {locale === 'zh'
                          ? '批处理 / 多文件自动归入同一子目录'
                          : 'Group multi-file saves in a subfolder'}
                      </span>
                    </span>
                    <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                      {locale === 'zh'
                        ? '一次保存多个文件时自动创建「工具名_时间」独立目录，保持本地目录整洁。'
                        : 'Creates one tidy timestamped subfolder per batch save so your folder never gets cluttered.'}
                    </p>
                  </div>
                  <input
                    type="checkbox"
                    checked={settings.autoBatchSubfolder}
                    onChange={() => void handleToggleAutoSubfolder()}
                    className="mt-0.5 h-4 w-4 shrink-0 rounded text-blue-600"
                  />
                </label>

                {isDesktop && (
                  <label className="flex cursor-pointer items-start justify-between gap-3">
                    <div className="min-w-0">
                      <span className="text-xs font-semibold text-slate-800 dark:text-slate-100">
                        {locale === 'zh'
                          ? '普通「下载」按钮免弹窗直存该目录'
                          : 'Quick Save regular downloads to this folder'}
                      </span>
                      <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                        {locale === 'zh'
                          ? '开启后点击各工具的下载按钮不再弹出另存为框，直接写入上方目录。'
                          : 'Skip Save-As dialog on standard download buttons and write directly here.'}
                      </p>
                    </div>
                    <input
                      type="checkbox"
                      checked={settings.quickSave}
                      onChange={() => void handleToggleQuickSave()}
                      className="mt-0.5 h-4 w-4 shrink-0 rounded text-blue-600"
                    />
                  </label>
                )}

                {isAndroid && (
                  <label className="flex cursor-pointer items-start justify-between gap-3">
                    <div className="min-w-0">
                      <span className="text-xs font-semibold text-slate-800 dark:text-slate-100">
                        {locale === 'zh'
                          ? '同时收录到应用内「本地文件库」'
                          : 'Also index in in-app Local File Vault'}
                      </span>
                      <p className="mt-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                        {locale === 'zh'
                          ? '方便直接在 ZeroDrop 内预览、分享或流转给下一个工具处理。'
                          : 'Lets you preview, share, or send saved files to another tool right inside ZeroDrop.'}
                      </p>
                    </div>
                    <input
                      type="checkbox"
                      checked={settings.androidAlsoSaveToVault}
                      onChange={() => void handleToggleAndroidVault()}
                      className="mt-0.5 h-4 w-4 shrink-0 rounded text-blue-600"
                    />
                  </label>
                )}
              </div>
            )}
          </section>

          {/* 2. Appearance & Language */}
          <section className="rounded-2xl border border-slate-900/[0.08] bg-well-light/70 p-3.5 dark:border-white/[0.08] dark:bg-[#181B22]">
            <h3 className="text-xs font-bold text-slate-900 dark:text-white">
              {locale === 'zh' ? '界面偏好' : 'Appearance & Language'}
            </h3>
            <div className="mt-2.5 grid grid-cols-2 gap-2">
              <button
                type="button"
                onClick={toggleTheme}
                className="flex items-center justify-between rounded-xl border border-slate-900/[0.08] bg-white px-3 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 dark:border-white/[0.08] dark:bg-[#13151A] dark:text-slate-200"
              >
                <span className="flex items-center gap-1.5">
                  {theme === 'dark' ? (
                    <Moon className="h-3.5 w-3.5 text-indigo-400" />
                  ) : (
                    <Sun className="h-3.5 w-3.5 text-amber-500" />
                  )}
                  <span>{locale === 'zh' ? '外观主题' : 'Theme'}</span>
                </span>
                <span className="text-[11px] font-semibold text-blue-600 dark:text-blue-400">
                  {theme === 'dark'
                    ? locale === 'zh'
                      ? '深色'
                      : 'Dark'
                    : locale === 'zh'
                      ? '浅色'
                      : 'Light'}
                </span>
              </button>

              <button
                type="button"
                onClick={toggleLocale}
                className="flex items-center justify-between rounded-xl border border-slate-900/[0.08] bg-white px-3 py-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 dark:border-white/[0.08] dark:bg-[#13151A] dark:text-slate-200"
              >
                <span className="flex items-center gap-1.5">
                  <Globe className="h-3.5 w-3.5 text-blue-500" />
                  <span>{locale === 'zh' ? '界面语言' : 'Language'}</span>
                </span>
                <span className="text-[11px] font-semibold text-blue-600 dark:text-blue-400">
                  {locale === 'zh' ? '简体中文' : 'English'}
                </span>
              </button>
            </div>
          </section>

          {/* 3. Version & About */}
          <section className="rounded-2xl border border-slate-900/[0.08] bg-well-light/70 p-3.5 dark:border-white/[0.08] dark:bg-[#181B22]">
            <div className="flex flex-wrap items-center justify-between gap-2.5">
              <div className="flex min-w-0 items-center gap-2.5">
                <BrandLogo className="h-9 w-9 shrink-0" />
                <div className="min-w-0">
                  <div className="flex items-center gap-2">
                    <span className="font-display text-sm font-bold text-slate-950 dark:text-white">
                      ZeroDrop
                    </span>
                    <span className="rounded-full border border-blue-500/25 bg-blue-500/10 px-2 py-0.5 font-mono text-[11px] font-bold text-blue-700 dark:text-blue-300">
                      v{currentVersion}
                    </span>
                  </div>
                  <div className="mt-0.5 flex flex-wrap items-center gap-x-1.5 gap-y-0.5 text-[11px] text-slate-500 dark:text-slate-400">
                    <ShieldCheck className="h-3 w-3 shrink-0 text-emerald-500" />
                    <span className="whitespace-nowrap">{platformBadge}</span>
                    <span>·</span>
                    <span className="whitespace-nowrap">
                      {locale === 'zh' ? '100% 本地零上传' : '100% Local Zero-Upload'}
                    </span>
                  </div>
                </div>
              </div>

              {updateInfo ? (
                <a
                  href={updateInfo.url}
                  target="_blank"
                  rel="noopener noreferrer"
                  className="inline-flex shrink-0 items-center gap-1 rounded-xl bg-blue-600 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-blue-700"
                >
                  <span>{locale === 'zh' ? `更新 ${updateInfo.tag}` : `Update ${updateInfo.tag}`}</span>
                  <ArrowUpRight className="h-3 w-3" />
                </a>
              ) : (
                <button
                  type="button"
                  disabled={updateStatus === 'checking'}
                  onClick={() => void handleCheckForUpdates()}
                  className="inline-flex shrink-0 items-center gap-1 rounded-xl border border-slate-900/10 bg-white px-2.5 py-1.5 text-[11px] font-semibold text-slate-700 transition-colors hover:border-blue-500/35 hover:text-blue-600 disabled:opacity-60 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-200 dark:hover:text-blue-400"
                >
                  {updateStatus === 'checking' ? (
                    <Loader2 className="h-3 w-3 animate-spin text-blue-500" />
                  ) : updateStatus === 'up-to-date' ? (
                    <Check className="h-3 w-3 text-emerald-500" />
                  ) : (
                    <RefreshCw className="h-3 w-3" />
                  )}
                  <span>
                    {updateStatus === 'checking'
                      ? locale === 'zh'
                        ? '检查中...'
                        : 'Checking...'
                      : updateStatus === 'up-to-date'
                        ? locale === 'zh'
                          ? '已是最新版'
                          : 'Up to date'
                        : locale === 'zh'
                          ? '检查更新'
                          : 'Check for Updates'}
                  </span>
                </button>
              )}
            </div>

            {(updateStatus === 'offline' || updateStatus === 'error') && (
              <p className="mt-2 flex items-center gap-1.5 rounded-lg bg-amber-500/10 px-2.5 py-1.5 text-[11px] text-amber-800 dark:text-amber-300">
                <AlertCircle className="h-3.5 w-3.5 shrink-0" />
                <span>
                  {updateStatus === 'offline'
                    ? locale === 'zh'
                      ? '当前处于离线状态，无法联网查询新版本。'
                      : 'You are currently offline — cannot check GitHub Releases.'
                    : locale === 'zh'
                      ? '暂时无法连接 GitHub（网络受限或触发频率限制），请稍后重试或点击下方版本记录查看。'
                      : 'Could not reach GitHub (network or rate limit). Try again later or open Releases below.'}
                </span>
              </p>
            )}

            <div className="mt-3 flex items-center justify-between border-t border-slate-900/[0.06] pt-2.5 text-[11px] text-slate-500 dark:border-white/[0.06] dark:text-slate-400">
              <span>
                {locale === 'zh' ? '开源永久免费 · 断网可用' : 'Free & Open Source · Offline Ready'}
              </span>
              <a
                href="https://github.com/huilygyc/ZeroDrop/releases"
                target="_blank"
                rel="noopener noreferrer"
                className="inline-flex items-center gap-0.5 font-semibold text-slate-700 hover:text-blue-600 dark:text-slate-200 dark:hover:text-blue-400"
              >
                <span>{locale === 'zh' ? '版本记录' : 'Releases'}</span>
                <ArrowUpRight className="h-3 w-3" />
              </a>
            </div>
          </section>
        </div>
      </div>
    </div>
  );
}
