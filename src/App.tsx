import { Suspense, useCallback, useEffect, useMemo, useState } from 'react';
import { CheckCircle2, FolderOpen, Loader2, X } from 'lucide-react';
import { Header } from './components/Header';
import { CommandPalette } from './components/CommandPalette';
import { SmartDropzone } from './components/SmartDropzone';
import { ToolCard } from './components/ToolCard';
import { ToolErrorBoundary } from './components/ToolErrorBoundary';
import { ToolWorkspace } from './components/ToolWorkspace';
import { getToolById, TOOLS_REGISTRY } from './tools/registry';
import type { ToolCategory, ToolDefinition } from './types/tool';
import { useLanguage } from './i18n/LanguageContext';
import type { DesktopDownloadInfo } from './vite-env';

type FilterTab = 'all' | ToolCategory;

function readToolIdFromPath(): string | null {
  if (typeof window === 'undefined') return null;
  const match = window.location.pathname.match(/^\/tool\/([a-z0-9-]+)\/?$/i);
  if (match && getToolById(match[1])) {
    return match[1];
  }
  return null;
}

export default function App() {
  const { t, locale } = useLanguage();
  const [activeToolId, setActiveToolId] = useState<string | null>(readToolIdFromPath);
  const [handedOffFiles, setHandedOffFiles] = useState<File[]>([]);
  const [desktopDroppedFiles, setDesktopDroppedFiles] = useState<File[]>([]);
  const [downloadToast, setDownloadToast] = useState<DesktopDownloadInfo | null>(null);
  const [category, setCategory] = useState<FilterTab>('all');
  const [paletteOpen, setPaletteOpen] = useState(false);

  // Sync browser back/forward navigation
  useEffect(() => {
    const onPopState = () => {
      setActiveToolId(readToolIdFromPath());
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  // Global ⌘K / Ctrl+K shortcut for Command Palette
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((prev) => !prev);
      }
    };
    window.addEventListener('keydown', onKeyDown);
    return () => window.removeEventListener('keydown', onKeyDown);
  }, []);

  // Electron desktop integrations: Open-With / drag onto icon + Download Complete toast
  useEffect(() => {
    const bridge = window.zeroDropDesktop;
    if (!bridge) return;

    const unsubOpen = bridge.onOpenFiles?.((payloads) => {
      const files = payloads.map(
        (p) => new File([p.data as BlobPart], p.name, { type: p.mime })
      );
      if (files.length > 0) {
        setActiveToolId(null);
        if (window.location.pathname !== '/') {
          window.history.pushState({}, '', '/');
        }
        setDesktopDroppedFiles(files);
      }
    });

    let toastTimer: number | undefined;
    const unsubDl = bridge.onDownloadComplete?.((info) => {
      setDownloadToast(info);
      window.clearTimeout(toastTimer);
      toastTimer = window.setTimeout(() => setDownloadToast(null), 7000);
    });

    bridge.notifyReady?.();

    return () => {
      unsubOpen?.();
      unsubDl?.();
      window.clearTimeout(toastTimer);
    };
  }, []);

  const navigateToTool = useCallback((tool: ToolDefinition, files: File[] = []) => {
    setHandedOffFiles(files);
    setActiveToolId(tool.id);
    const nextPath = `/tool/${tool.id}`;
    if (window.location.pathname !== nextPath) {
      window.history.pushState({ toolId: tool.id }, '', nextPath);
    }
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
  }, []);

  const goHome = useCallback(() => {
    setActiveToolId(null);
    setHandedOffFiles([]);
    if (window.location.pathname !== '/') {
      window.history.pushState({}, '', '/');
    }
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
  }, []);

  const consumeInitialFiles = useCallback(() => {
    setHandedOffFiles([]);
  }, []);

  const consumeDesktopFiles = useCallback(() => {
    setDesktopDroppedFiles([]);
  }, []);

  const activeTool = useMemo(
    () => (activeToolId ? getToolById(activeToolId) ?? null : null),
    [activeToolId]
  );

  const visibleTools = useMemo(() => {
    if (category === 'all') return TOOLS_REGISTRY;
    return TOOLS_REGISTRY.filter((tool) => tool.category === category);
  }, [category]);

  const counts = useMemo(
    () => ({
      all: TOOLS_REGISTRY.length,
      image: TOOLS_REGISTRY.filter((x) => x.category === 'image').length,
      video: TOOLS_REGISTRY.filter((x) => x.category === 'video').length,
      pdf: TOOLS_REGISTRY.filter((x) => x.category === 'pdf').length,
      dev: TOOLS_REGISTRY.filter((x) => x.category === 'dev').length,
    }),
    []
  );

  const ActiveComponent = activeTool?.component;

  return (
    <div className="flex min-h-screen flex-col bg-canvas-light text-[#0F1115] dark:bg-canvas-dark dark:text-[#F3F4F6]">
      <Header
        onGoHome={goHome}
        onOpenCommandPalette={() => setPaletteOpen(true)}
      />

      <main className="flex-1">
        {activeTool && ActiveComponent ? (
          <ToolWorkspace tool={activeTool} onBack={goHome}>
            <ToolErrorBoundary resetKey={activeTool.id} locale={locale} onBack={goHome}>
              <Suspense
                fallback={
                  <div className="zd-panel flex min-h-[300px] items-center justify-center">
                    <div className="flex items-center gap-2.5 text-sm font-medium text-slate-500 dark:text-slate-400">
                      <Loader2 className="h-4 w-4 animate-spin text-blue-600 dark:text-blue-400" />
                      <span>{t.common.loadingTool}</span>
                    </div>
                  </div>
                }
              >
                <ActiveComponent
                  initialFiles={handedOffFiles}
                  onConsumeInitialFiles={consumeInitialFiles}
                />
              </Suspense>
            </ToolErrorBoundary>
          </ToolWorkspace>
        ) : (
          <div className="mx-auto w-full max-w-6xl px-4 pb-20 pt-10 sm:px-6 sm:pt-14">
            {/* Hero Thesis + Signature Smart Universal Dropzone */}
            <section className="mx-auto max-w-3xl text-center">
              <h1 className="font-display text-3xl font-extrabold tracking-tight text-slate-950 dark:text-white sm:text-5xl sm:leading-[1.08]">
                {t.brand.tagline}
              </h1>
              <p className="mx-auto mt-3.5 max-w-2xl text-sm leading-relaxed text-slate-600 dark:text-slate-400 sm:text-base">
                {t.brand.subtitle}
              </p>
            </section>

            <section className="mt-8 sm:mt-10">
              <SmartDropzone
                onLaunchTool={navigateToTool}
                externalFiles={desktopDroppedFiles}
                onConsumeExternalFiles={consumeDesktopFiles}
              />
            </section>

            {/* Category Filter & Tool Bento Grid */}
            <section className="mt-12 sm:mt-14">
              <div className="mb-6 flex flex-wrap items-center justify-between gap-4">
                <div
                  role="tablist"
                  className="inline-flex flex-wrap items-center gap-1 rounded-2xl border border-slate-900/[0.08] bg-white p-1 shadow-sm dark:border-white/[0.08] dark:bg-[#13151A]"
                >
                  {(
                    [
                      { id: 'all', label: t.home.filterAll, count: counts.all },
                      { id: 'image', label: t.home.filterImage, count: counts.image },
                      { id: 'video', label: t.home.filterVideo, count: counts.video },
                      { id: 'pdf', label: t.home.filterPdf, count: counts.pdf },
                      { id: 'dev', label: t.home.filterDev, count: counts.dev },
                    ] as const
                  ).map((tab) => (
                    <button
                      key={tab.id}
                      role="tab"
                      type="button"
                      aria-selected={category === tab.id}
                      onClick={() => setCategory(tab.id)}
                      className={`inline-flex items-center gap-1.5 rounded-xl px-3.5 py-1.5 text-xs font-semibold transition-all ${
                        category === tab.id
                          ? 'bg-[#0F1115] text-white shadow-sm dark:bg-white dark:text-[#0B0C0F]'
                          : 'text-slate-600 hover:text-slate-900 dark:text-slate-400 dark:hover:text-white'
                      }`}
                    >
                      <span>{tab.label}</span>
                      <span
                        className={`font-mono text-[10px] ${
                          category === tab.id
                            ? 'opacity-75'
                            : 'text-slate-400 dark:text-slate-500'
                        }`}
                      >
                        {tab.count}
                      </span>
                    </button>
                  ))}
                </div>
              </div>

              <div className="grid grid-cols-1 gap-4 sm:grid-cols-2 lg:grid-cols-3">
                {visibleTools.map((tool) => (
                  <ToolCard
                    key={tool.id}
                    tool={tool}
                    onSelect={(selected) => navigateToTool(selected)}
                  />
                ))}
              </div>
            </section>
          </div>
        )}
      </main>

      {/* Restrained Single-Line Open-Source Footer */}
      <footer className="border-t border-slate-900/[0.06] py-6 dark:border-white/[0.06]">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 text-xs text-slate-500 dark:text-slate-400 sm:px-6">
          <span>{t.home.footerNote}</span>
          <a
            href="https://github.com/huilygyc/ZeroDrop"
            target="_blank"
            rel="noopener noreferrer"
            className="font-medium text-slate-700 hover:text-blue-600 dark:text-slate-300 dark:hover:text-blue-400"
          >
            GitHub ↗
          </a>
        </div>
      </footer>

      {/* Desktop Saved-File Toast with Open Folder CTA */}
      {downloadToast && (
        <div className="fixed bottom-5 right-5 z-50 flex max-w-sm items-center gap-3 rounded-2xl border border-emerald-500/30 bg-white px-4 py-3 shadow-2xl dark:bg-[#161922]">
          <CheckCircle2 className="h-5 w-5 shrink-0 text-emerald-500" />
          <div className="min-w-0 flex-1">
            <p className="truncate text-xs font-semibold text-slate-900 dark:text-white">
              {downloadToast.filename}
            </p>
            <p className="text-[11px] text-slate-500 dark:text-slate-400">
              {locale === 'zh' ? '已保存至本地' : 'Saved locally'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => void window.zeroDropDesktop?.showItemInFolder(downloadToast.savedPath)}
            className="inline-flex shrink-0 items-center gap-1 rounded-lg bg-emerald-600 px-2.5 py-1.5 text-[11px] font-semibold text-white hover:bg-emerald-700"
          >
            <FolderOpen className="h-3.5 w-3.5" />
            <span>{locale === 'zh' ? '打开目录' : 'Show'}</span>
          </button>
          <button
            type="button"
            onClick={() => setDownloadToast(null)}
            className="rounded p-1 text-slate-400 hover:text-slate-600"
          >
            <X className="h-3.5 w-3.5" />
          </button>
        </div>
      )}

      <CommandPalette
        open={paletteOpen}
        onClose={() => setPaletteOpen(false)}
        onSelectTool={(tool) => navigateToTool(tool)}
      />
    </div>
  );
}
