import { useEffect, useRef, useState } from 'react';
import {
  ArrowUpRight,
  CheckCircle2,
  Cpu,
  FolderDown,
  FolderOpen,
  Github,
  Globe,
  Moon,
  Search,
  Settings,
  ShieldCheck,
  Sun,
  WifiOff,
  Zap,
} from 'lucide-react';
import { BrandLogo } from './BrandLogo';
import { useTheme } from '../context/ThemeContext';
import { useLanguage } from '../i18n/LanguageContext';
import { getAppVersion, subscribeLocalSaveSettings } from '../lib/localSave';
import { useIsMobilePlatform } from '../lib/mobilePlatform';

interface HeaderProps {
  onGoHome: () => void;
  onOpenCommandPalette: () => void;
  onOpenSettings: () => void;
  onUpdateInfo?: (info: { tag: string; url: string } | null) => void;
  onOpenMobileVault?: () => void;
  mobileVaultCount?: number;
  mobileVaultActive?: boolean;
}

function compareSemver(remoteTag: string, currentVer: string): boolean {
  const parse = (v: string) =>
    v
      .replace(/^v/i, '')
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

export function Header({
  onGoHome,
  onOpenCommandPalette,
  onOpenSettings,
  onUpdateInfo,
  onOpenMobileVault,
  mobileVaultCount = 0,
  mobileVaultActive = false,
}: HeaderProps) {
  const { theme, toggleTheme } = useTheme();
  const { t, locale, toggleLocale } = useLanguage();
  const isMobile = useIsMobilePlatform();
  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [showPrivacyPopover, setShowPrivacyPopover] = useState(false);
  const [quickSave, setQuickSave] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<{ tag: string; url: string } | null>(null);
  const popoverRef = useRef<HTMLDivElement>(null);

  const desktopBridge = typeof window !== 'undefined' ? window.zeroDropDesktop : undefined;
  const isDesktop = Boolean(desktopBridge?.isDesktop);
  const hasNativeFFmpeg = Boolean(desktopBridge?.hasNativeFFmpeg);
  const currentVersion = getAppVersion();

  const isMac =
    typeof navigator !== 'undefined' &&
    /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

  useEffect(() => {
    const handleOnline = () => setIsOnline(true);
    const handleOffline = () => setIsOnline(false);
    window.addEventListener('online', handleOnline);
    window.addEventListener('offline', handleOffline);
    return () => {
      window.removeEventListener('online', handleOnline);
      window.removeEventListener('offline', handleOffline);
    };
  }, []);

  // Load & stay synced with desktop quick-save preference
  useEffect(() => {
    if (!desktopBridge?.getSettings) return;
    const sync = () => {
      void desktopBridge
        .getSettings()
        .then((s) => setQuickSave(Boolean(s?.quickSave)))
        .catch(() => {});
    };
    sync();
    return subscribeLocalSaveSettings(sync);
  }, [desktopBridge]);

  // Lightweight GitHub Release update check (only when online, once per session)
  useEffect(() => {
    if (!isOnline) return;
    let cancelled = false;
    const check = async () => {
      try {
        const res = await fetch(
          'https://api.github.com/repos/huilygyc/ZeroDrop/releases/latest',
          { headers: { Accept: 'application/vnd.github+json' } }
        );
        if (!res.ok) return;
        const data = (await res.json()) as { tag_name?: string; html_url?: string };
        if (
          !cancelled &&
          data.tag_name &&
          data.html_url &&
          compareSemver(data.tag_name, currentVersion)
        ) {
          const nextInfo = { tag: data.tag_name, url: data.html_url };
          setUpdateInfo(nextInfo);
          onUpdateInfo?.(nextInfo);
        }
      } catch {
        // Offline or rate-limited — stay silent
      }
    };
    void check();
    return () => {
      cancelled = true;
    };
  }, [isOnline, currentVersion, onUpdateInfo]);

  useEffect(() => {
    if (!showPrivacyPopover) return;
    const onOutsideClick = (e: MouseEvent) => {
      if (popoverRef.current && !popoverRef.current.contains(e.target as Node)) {
        setShowPrivacyPopover(false);
      }
    };
    window.addEventListener('mousedown', onOutsideClick);
    return () => window.removeEventListener('mousedown', onOutsideClick);
  }, [showPrivacyPopover]);

  const toggleQuickSave = async () => {
    if (!desktopBridge?.setQuickSave) return;
    const next = !quickSave;
    setQuickSave(next);
    try {
      await desktopBridge.setQuickSave(next);
    } catch {
      setQuickSave(!next);
    }
  };

  return (
    <header
      style={{ paddingTop: 'env(safe-area-inset-top, 0px)' }}
      className="sticky top-0 z-40 w-full border-b border-slate-900/[0.07] bg-canvas-light/95 dark:border-white/[0.07] dark:bg-canvas-dark/95 sm:backdrop-blur-sm"
    >
      <div className="mx-auto flex h-14 max-w-6xl items-center justify-between gap-2 px-3 sm:gap-3 sm:px-6">
        {/* Left: Brand */}
        <div className="flex min-w-0 items-center gap-2">
          <button
            type="button"
            onClick={onGoHome}
            className="group flex items-center gap-2 rounded-xl py-1 pr-1 text-left transition-opacity hover:opacity-90 sm:gap-2.5 sm:pr-1.5"
          >
            <BrandLogo className="h-7 w-7 shrink-0 transition-transform duration-200 group-hover:scale-105" />
            <span className="font-display text-[15px] font-bold tracking-tight text-slate-950 dark:text-white">
              ZeroDrop
            </span>
          </button>

          <button
            type="button"
            onClick={onOpenSettings}
            title={locale === 'zh' ? '查看版本与设置' : 'Version & Settings'}
            className="hidden items-center rounded-full border border-slate-900/[0.08] bg-slate-100/80 px-2 py-0.5 font-mono text-[10px] font-semibold text-slate-600 transition-colors hover:border-blue-500/35 hover:text-blue-600 dark:border-white/[0.08] dark:bg-white/[0.06] dark:text-slate-400 dark:hover:text-blue-300 sm:inline-flex"
          >
            v{currentVersion}
          </button>

          {updateInfo && (
            <a
              href={updateInfo.url}
              target="_blank"
              rel="noopener noreferrer"
              className="hidden items-center gap-1 rounded-full border border-blue-500/25 bg-blue-500/10 px-2 py-0.5 font-mono text-[10px] font-semibold text-blue-700 hover:bg-blue-500/20 dark:text-blue-300 sm:inline-flex"
            >
              <span>{locale === 'zh' ? `新版 ${updateInfo.tag}` : `New ${updateInfo.tag}`}</span>
              <ArrowUpRight className="h-3 w-3" />
            </a>
          )}
        </div>

        {/* Center: ⌘K Global Command Search */}
        <button
          type="button"
          onClick={onOpenCommandPalette}
          className="hidden h-9 w-full max-w-[270px] items-center justify-between gap-2 rounded-xl border border-slate-900/[0.08] bg-white px-3 text-xs text-slate-500 shadow-sm transition-all hover:border-slate-900/20 hover:text-slate-700 dark:border-white/[0.09] dark:bg-[#13151A] dark:text-slate-400 dark:hover:border-white/20 dark:hover:text-slate-200 md:flex"
        >
          <span className="flex items-center gap-2 truncate">
            <Search className="h-3.5 w-3.5 shrink-0 opacity-70" />
            <span className="truncate">{t.nav.searchPlaceholder}</span>
          </span>
          <kbd className="rounded-md border border-slate-900/10 bg-slate-100 px-1.5 py-0.5 font-mono text-[10px] font-medium text-slate-600 dark:border-white/10 dark:bg-white/[0.06] dark:text-slate-300">
            {isMac ? '⌘K' : 'Ctrl K'}
          </kbd>
        </button>

        {/* Right: Privacy Status Pill + Controls */}
        <div className="flex items-center gap-1.5 sm:gap-2">
          {isMobile && onOpenMobileVault && (
            <button
              type="button"
              onClick={onOpenMobileVault}
              aria-label={locale === 'zh' ? '本地文件库' : 'Local File Vault'}
              className={`relative flex h-8 items-center justify-center gap-1 rounded-lg border px-2 text-xs font-semibold transition-colors ${
                mobileVaultActive
                  ? 'border-indigo-500 bg-indigo-600 text-white'
                  : 'border-indigo-500/25 bg-indigo-500/[0.08] text-indigo-700 dark:border-indigo-400/25 dark:bg-indigo-500/15 dark:text-indigo-200'
              }`}
            >
              <FolderOpen className="h-3.5 w-3.5 shrink-0" />
              {mobileVaultCount > 0 && (
                <span className="font-mono text-[10px] font-bold">{mobileVaultCount}</span>
              )}
            </button>
          )}

          <button
            type="button"
            onClick={onOpenCommandPalette}
            aria-label={t.nav.searchPlaceholder}
            className="flex h-8 w-8 items-center justify-center rounded-lg border border-slate-900/[0.08] bg-white text-slate-600 hover:text-slate-900 dark:border-white/[0.08] dark:bg-[#13151A] dark:text-slate-300 md:hidden"
          >
            <Search className="h-4 w-4" />
          </button>

          {/* Permanent Live Privacy / Offline Status Badge (hidden on narrow mobile when online to prevent header crowding) */}
          <div ref={popoverRef} className={`relative ${isOnline ? 'hidden sm:block' : 'block'}`}>
            <button
              type="button"
              onClick={() => setShowPrivacyPopover((v) => !v)}
              className={`inline-flex items-center gap-1.5 rounded-full border px-2.5 py-1 text-[11px] font-semibold transition-all sm:px-3 ${
                isOnline
                  ? 'border-emerald-600/20 bg-emerald-500/[0.08] text-emerald-700 hover:bg-emerald-500/[0.14] dark:border-emerald-400/25 dark:bg-emerald-500/[0.12] dark:text-emerald-300'
                  : 'border-emerald-500 bg-emerald-600 text-white shadow-[0_0_16px_rgba(16,185,129,0.45)]'
              }`}
            >
              {isOnline ? (
                <span className="relative flex h-2 w-2 shrink-0">
                  <span className="absolute inline-flex h-full w-full animate-ping rounded-full bg-emerald-500 opacity-65" />
                  <span className="relative inline-flex h-2 w-2 rounded-full bg-emerald-500" />
                </span>
              ) : (
                <WifiOff className="h-3.5 w-3.5 shrink-0" />
              )}
              <span className="hidden sm:inline">
                {isOnline ? t.nav.localBadge : t.nav.offlineBadge}
              </span>
              <span className="sm:hidden">{isOnline ? 'Local' : 'Offline'}</span>
            </button>

            {showPrivacyPopover && (
              <div className="fixed inset-x-3 top-16 z-50 rounded-2xl border border-slate-900/10 bg-white p-4 shadow-xl sm:absolute sm:inset-x-auto sm:right-0 sm:top-11 sm:w-80 dark:border-white/10 dark:bg-[#151820]">
                <div className="flex items-start gap-2.5">
                  <div className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg bg-emerald-500/15 text-emerald-600 dark:text-emerald-400">
                    <ShieldCheck className="h-4 w-4" />
                  </div>
                  <div>
                    <h3 className="text-xs font-bold text-slate-900 dark:text-white">
                      {t.nav.localPopoverTitle}
                    </h3>
                    <p className="mt-1 text-[11px] leading-relaxed text-slate-600 dark:text-slate-300">
                      {isOnline ? t.nav.localPopoverOnline : t.nav.localPopoverOffline}
                    </p>
                  </div>
                </div>

                <div className="mt-3.5 border-t border-slate-900/[0.07] pt-3 dark:border-white/[0.07]">
                  <p className="mb-2 flex items-center gap-1.5 text-[10px] font-semibold uppercase tracking-wider text-slate-400">
                    <Cpu className="h-3 w-3" />
                    <span>{t.nav.localPopoverEngines}</span>
                  </p>
                  <div className="grid grid-cols-2 gap-1.5 font-mono text-[10px] text-slate-600 dark:text-slate-300">
                    {[
                      'UPNG.js / EXIF',
                      'ONNX Runtime AI',
                      hasNativeFFmpeg ? 'Native FFmpeg ⚡' : 'FFmpeg.wasm',
                      'pdf-lib + pdf.js',
                      'PaddleOCR v4 AI',
                      'SVGO + ICO',
                    ].map((eng) => (
                      <div
                        key={eng}
                        className="flex items-center gap-1 rounded-md bg-well-light px-2 py-1 dark:bg-well-dark"
                      >
                        {eng.includes('Native') ? (
                          <Zap className="h-3 w-3 shrink-0 text-amber-500" />
                        ) : (
                          <CheckCircle2 className="h-3 w-3 shrink-0 text-emerald-500" />
                        )}
                        <span className="truncate">{eng}</span>
                      </div>
                    ))}
                  </div>
                </div>

                {/* Desktop Quick-Save Setting */}
                {isDesktop && (
                  <div className="mt-3.5 border-t border-slate-900/[0.07] pt-3 dark:border-white/[0.07]">
                    <label className="flex cursor-pointer items-center justify-between gap-2">
                      <span className="flex items-center gap-1.5 text-xs font-medium text-slate-700 dark:text-slate-200">
                        <FolderDown className="h-3.5 w-3.5 text-blue-500" />
                        <span>
                          {locale === 'zh'
                            ? '免弹窗直存下载目录'
                            : 'Quick Save to Downloads'}
                        </span>
                      </span>
                      <input
                        type="checkbox"
                        checked={quickSave}
                        onChange={() => void toggleQuickSave()}
                        className="h-4 w-4 rounded text-blue-600"
                      />
                    </label>
                    <p className="mt-1 text-[10px] text-slate-400">
                      {locale === 'zh'
                        ? '开启后点击下载不再弹另存为框，直接保存至系统下载文件夹。'
                        : 'Skip Save-As dialog and save files straight into your Downloads folder.'}
                    </p>
                  </div>
                )}
              </div>
            )}
          </div>

          <button
            type="button"
            onClick={toggleLocale}
            title="Switch Language / 切换语言"
            className="inline-flex h-8 shrink-0 items-center gap-1 whitespace-nowrap rounded-lg border border-slate-900/[0.08] bg-white px-2 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 dark:border-white/[0.08] dark:bg-[#13151A] dark:text-slate-200 dark:hover:bg-[#1B1F28] sm:px-2.5"
          >
            <Globe className="h-3.5 w-3.5 shrink-0 opacity-70" />
            <span>{t.nav.switchLang}</span>
          </button>

          <button
            type="button"
            onClick={toggleTheme}
            aria-label={t.nav.switchTheme}
            title={t.nav.switchTheme}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-900/[0.08] bg-white text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900 dark:border-white/[0.08] dark:bg-[#13151A] dark:text-slate-300 dark:hover:bg-[#1B1F28] dark:hover:text-white"
          >
            {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
          </button>

          <button
            type="button"
            onClick={onOpenSettings}
            aria-label={locale === 'zh' ? '设置' : 'Settings'}
            title={locale === 'zh' ? `设置 · v${currentVersion}` : `Settings · v${currentVersion}`}
            className="flex h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-900/[0.08] bg-white text-slate-600 transition-colors hover:border-blue-500/35 hover:bg-slate-50 hover:text-blue-600 dark:border-white/[0.08] dark:bg-[#13151A] dark:text-slate-300 dark:hover:bg-[#1B1F28] dark:hover:text-blue-400"
          >
            <Settings className="h-4 w-4" />
          </button>

          <a
            href="https://github.com/huilygyc/ZeroDrop"
            target="_blank"
            rel="noopener noreferrer"
            aria-label={t.nav.github}
            title={t.nav.github}
            className="hidden h-8 w-8 shrink-0 items-center justify-center rounded-lg border border-slate-900/[0.08] bg-white text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900 dark:border-white/[0.08] dark:bg-[#13151A] dark:text-slate-300 dark:hover:bg-[#1B1F28] dark:hover:text-white sm:flex"
          >
            <Github className="h-4 w-4" />
          </a>
        </div>
      </div>
    </header>
  );
}
