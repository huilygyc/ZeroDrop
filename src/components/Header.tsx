import { useEffect, useRef, useState } from 'react';
import {
  CheckCircle2,
  Cpu,
  Github,
  Globe,
  Moon,
  Search,
  ShieldCheck,
  Sun,
  WifiOff,
} from 'lucide-react';
import { BrandLogo } from './BrandLogo';
import { useTheme } from '../context/ThemeContext';
import { useLanguage } from '../i18n/LanguageContext';

interface HeaderProps {
  onGoHome: () => void;
  onOpenCommandPalette: () => void;
}

export function Header({ onGoHome, onOpenCommandPalette }: HeaderProps) {
  const { theme, toggleTheme } = useTheme();
  const { t, toggleLocale } = useLanguage();
  const [isOnline, setIsOnline] = useState<boolean>(
    typeof navigator !== 'undefined' ? navigator.onLine : true
  );
  const [showPrivacyPopover, setShowPrivacyPopover] = useState(false);
  const popoverRef = useRef<HTMLDivElement>(null);

  const isMac =
    typeof navigator !== 'undefined' && /Mac|iPhone|iPad|iPod/i.test(navigator.platform || navigator.userAgent);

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

  return (
    <header className="sticky top-0 z-40 h-14 w-full border-b border-slate-900/[0.07] bg-canvas-light/85 backdrop-blur-xl dark:border-white/[0.07] dark:bg-canvas-dark/85">
      <div className="mx-auto flex h-full max-w-6xl items-center justify-between gap-3 px-4 sm:px-6">
        {/* Left: Brand */}
        <button
          type="button"
          onClick={onGoHome}
          className="group flex items-center gap-2.5 rounded-xl py-1 pr-2 text-left transition-opacity hover:opacity-90"
        >
          <BrandLogo className="h-7 w-7 shrink-0 transition-transform duration-200 group-hover:scale-105" />
          <span className="font-display text-[15px] font-bold tracking-tight text-slate-950 dark:text-white">
            ZeroDrop
          </span>
        </button>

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
          {/* Mobile Search Button */}
          <button
            type="button"
            onClick={onOpenCommandPalette}
            aria-label={t.nav.searchPlaceholder}
            className="flex h-8 w-8 items-center justify-center rounded-lg border border-slate-900/[0.08] bg-white text-slate-600 hover:text-slate-900 dark:border-white/[0.08] dark:bg-[#13151A] dark:text-slate-300 md:hidden"
          >
            <Search className="h-4 w-4" />
          </button>

          {/* Permanent Live Privacy / Offline Status Badge */}
          <div ref={popoverRef} className="relative">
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
              <div className="absolute right-0 top-11 z-50 w-80 rounded-2xl border border-slate-900/10 bg-white p-4 shadow-xl dark:border-white/10 dark:bg-[#151820]">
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
                    {['UPNG.js / Canvas', 'ONNX Runtime AI', 'FFmpeg.wasm', 'pdf-lib + pdf.js'].map(
                      (eng) => (
                        <div
                          key={eng}
                          className="flex items-center gap-1 rounded-md bg-well-light px-2 py-1 dark:bg-well-dark"
                        >
                          <CheckCircle2 className="h-3 w-3 text-emerald-500" />
                          <span className="truncate">{eng}</span>
                        </div>
                      )
                    )}
                  </div>
                </div>
              </div>
            )}
          </div>

          {/* Language Switcher (EN / 中文) */}
          <button
            type="button"
            onClick={toggleLocale}
            title="Switch Language / 切换语言"
            className="inline-flex h-8 items-center gap-1 rounded-lg border border-slate-900/[0.08] bg-white px-2.5 text-xs font-medium text-slate-700 transition-colors hover:bg-slate-50 dark:border-white/[0.08] dark:bg-[#13151A] dark:text-slate-200 dark:hover:bg-[#1B1F28]"
          >
            <Globe className="h-3.5 w-3.5 opacity-70" />
            <span>{t.nav.switchLang}</span>
          </button>

          {/* Theme Toggle */}
          <button
            type="button"
            onClick={toggleTheme}
            aria-label={t.nav.switchTheme}
            title={t.nav.switchTheme}
            className="flex h-8 w-8 items-center justify-center rounded-lg border border-slate-900/[0.08] bg-white text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900 dark:border-white/[0.08] dark:bg-[#13151A] dark:text-slate-300 dark:hover:bg-[#1B1F28] dark:hover:text-white"
          >
            {theme === 'dark' ? <Sun className="h-4 w-4" /> : <Moon className="h-4 w-4" />}
          </button>

          {/* GitHub Link */}
          <a
            href="https://github.com/huilygyc/ZeroDrop"
            target="_blank"
            rel="noopener noreferrer"
            aria-label={t.nav.github}
            title={t.nav.github}
            className="flex h-8 w-8 items-center justify-center rounded-lg border border-slate-900/[0.08] bg-white text-slate-600 transition-colors hover:bg-slate-50 hover:text-slate-900 dark:border-white/[0.08] dark:bg-[#13151A] dark:text-slate-300 dark:hover:bg-[#1B1F28] dark:hover:text-white"
          >
            <Github className="h-4 w-4" />
          </a>
        </div>
      </div>
    </header>
  );
}
