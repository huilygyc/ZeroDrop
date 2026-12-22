import { Suspense, useCallback, useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowUpDown,
  Check,
  CheckCircle2,
  ChevronRight,
  Clock,
  FolderOpen,
  HardDrive,
  Loader2,
  RotateCcw,
  X,
} from 'lucide-react';
import { Header } from './components/Header';
import { CommandPalette } from './components/CommandPalette';
import { MobileFileVault } from './components/MobileFileVault';
import { SettingsModal, subscribeOpenSettings } from './components/SettingsModal';
import { SmartDropzone } from './components/SmartDropzone';
import { ToolCard } from './components/ToolCard';
import { ToolErrorBoundary } from './components/ToolErrorBoundary';
import { ToolWorkspace } from './components/ToolWorkspace';
import { getToolById, TOOLS_REGISTRY } from './tools/registry';
import { useToolOrder } from './hooks/useToolOrder';
import { registerBackHandler } from './lib/backHandler';
import { formatBytes } from './lib/format';
import { getAppVersion } from './lib/localSave';
import { useIsMobilePlatform } from './lib/mobilePlatform';
import {
  getMobileVaultSummary,
  subscribeMobileVault,
  subscribeOpenMobileVault,
  type MobileVaultSummary,
} from './lib/mobileFileVault';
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
  const isMobile = useIsMobilePlatform();
  const [activeToolId, setActiveToolId] = useState<string | null>(readToolIdFromPath);
  const [mobileVaultOpen, setMobileVaultOpen] = useState(false);
  const [vaultSummary, setVaultSummary] = useState<MobileVaultSummary>({
    count: 0,
    totalBytes: 0,
    recentThumbs: [],
  });
  const [handedOffFiles, setHandedOffFiles] = useState<File[]>([]);
  const [stagedDropFiles, setStagedDropFiles] = useState<File[]>([]);
  const [desktopDroppedFiles, setDesktopDroppedFiles] = useState<File[]>([]);
  const [downloadToast, setDownloadToast] = useState<DesktopDownloadInfo | null>(null);
  const [category, setCategory] = useState<FilterTab>('all');
  const [paletteOpen, setPaletteOpen] = useState(false);
  const [settingsOpen, setSettingsOpen] = useState(false);
  const [updateInfo, setUpdateInfo] = useState<{ tag: string; url: string } | null>(null);
  const [editOrderMode, setEditOrderMode] = useState(false);
  const draggedToolIdRef = useRef<string | null>(null);

  const {
    orderedTools,
    pinnedSet,
    recentIdSet,
    recentCount,
    sortMode,
    isCustomized,
    recordToolUse,
    setSortMode,
    toggleRecentSort,
    togglePin,
    moveToolInVisibleList,
    reorderByDrag,
    resetOrder,
  } = useToolOrder(TOOLS_REGISTRY);

  // Record every active tool visit (card click, SmartDropzone, CommandPalette, handoff, or deep link)
  useEffect(() => {
    if (activeToolId) {
      recordToolUse(activeToolId);
    }
  }, [activeToolId, recordToolUse]);

  // Sync UI locale to Android native shell so system back-exit toast matches in-app language
  useEffect(() => {
    try {
      const androidBridge = (
        window as Window & {
          ZeroDropAndroid?: { setLocale?: (loc: string) => void };
        }
      ).ZeroDropAndroid;
      androidBridge?.setLocale?.(locale);
    } catch {
      // Ignore bridge errors on web/desktop
    }
  }, [locale]);

  useEffect(() => {
    return subscribeOpenSettings(() => setSettingsOpen(true));
  }, []);

  // Sync browser / Android back navigation
  useEffect(() => {
    const onPopState = (e: PopStateEvent) => {
      const nextToolId = readToolIdFromPath();
      setActiveToolId(nextToolId);
      setMobileVaultOpen(!nextToolId && Boolean((e.state as { mobileVault?: boolean } | null)?.mobileVault));
    };
    window.addEventListener('popstate', onPopState);
    return () => window.removeEventListener('popstate', onPopState);
  }, []);

  // Global ⌘K / Ctrl+K shortcut for Command Palette + prevent stray file drops from navigating window
  useEffect(() => {
    const onKeyDown = (e: KeyboardEvent) => {
      if ((e.metaKey || e.ctrlKey) && e.key.toLowerCase() === 'k') {
        e.preventDefault();
        setPaletteOpen((prev) => !prev);
      }
    };
    const preventStrayDrop = (e: DragEvent) => {
      if (e.dataTransfer?.types && Array.from(e.dataTransfer.types).includes('Files')) {
        e.preventDefault();
      }
    };
    window.addEventListener('keydown', onKeyDown);
    window.addEventListener('dragover', preventStrayDrop);
    window.addEventListener('drop', preventStrayDrop);
    return () => {
      window.removeEventListener('keydown', onKeyDown);
      window.removeEventListener('dragover', preventStrayDrop);
      window.removeEventListener('drop', preventStrayDrop);
    };
  }, []);

  // Electron desktop integrations: Open-With / drag onto icon + Download Complete toast
  useEffect(() => {
    const bridge = window.zeroDropDesktop;
    if (!bridge) return;

    const unsubOpen = bridge.onOpenFiles?.((payloads) => {
      void (async () => {
        const files: File[] = [];
        for (const p of payloads) {
          try {
            let f: File | null = null;
            if (p.data) {
              f = new File([p.data as BlobPart], p.name, { type: p.mime });
            } else if (p.url) {
              const resp = await fetch(p.url);
              if (resp.ok) {
                const blob = await resp.blob();
                f = new File([blob], p.name, { type: p.mime || blob.type });
              }
            }
            if (f) {
              if (p.sourcePath) {
                Object.defineProperty(f, '__zerodropNativePath', {
                  value: p.sourcePath,
                  enumerable: false,
                  configurable: true,
                });
              }
              files.push(f);
            }
          } catch {
            // Skip unreadable entry
          }
        }
        if (files.length > 0) {
          setActiveToolId(null);
          if (window.location.pathname !== '/') {
            window.history.pushState({}, '', '/');
          }
          setDesktopDroppedFiles(files);
        }
      })();
    });

    let toastTimer: number | undefined;
    const unsubDl = bridge.onDownloadComplete?.((info) => {
      setDownloadToast(info);
      window.clearTimeout(toastTimer);
      toastTimer = window.setTimeout(() => setDownloadToast(null), 7000);
    });

    // Give Chromium a brief paint tick after React commit so Electron reveals a fully painted first frame
    const readyTimer = window.setTimeout(() => {
      bridge.notifyReady?.();
    }, 32);

    return () => {
      unsubOpen?.();
      unsubDl?.();
      window.clearTimeout(toastTimer);
      window.clearTimeout(readyTimer);
    };
  }, []);

  // Dismiss Android native SplashScreen only after React has committed and painted the first frame
  useEffect(() => {
    const androidBridge = (
      window as Window & {
        ZeroDropAndroid?: { notifyAppReady?: () => void };
      }
    ).ZeroDropAndroid;
    if (!androidBridge?.notifyAppReady) return;

    let notified = false;
    const signalReady = () => {
      if (notified) return;
      notified = true;
      androidBridge.notifyAppReady?.();
    };
    let raf2 = 0;
    const raf1 = window.requestAnimationFrame(() => {
      raf2 = window.requestAnimationFrame(signalReady);
    });
    // Safety cap in case Android's splash OnPreDrawListener pauses rAF on legacy WebViews
    const fallbackTimer = window.setTimeout(signalReady, 150);

    return () => {
      window.cancelAnimationFrame(raf1);
      if (raf2) window.cancelAnimationFrame(raf2);
      window.clearTimeout(fallbackTimer);
    };
  }, []);

  // Mobile-only universal local file vault summary & open-vault event listener
  useEffect(() => {
    if (!isMobile) return;
    let alive = true;
    const refresh = () => {
      void getMobileVaultSummary().then((summary) => {
        if (alive) setVaultSummary(summary);
      });
    };
    refresh();
    const unsubChange = subscribeMobileVault(refresh);
    const unsubOpen = subscribeOpenMobileVault(() => {
      setActiveToolId(null);
      setHandedOffFiles([]);
      setMobileVaultOpen(true);
      const curState = window.history.state as { mobileVault?: boolean; zdInternal?: boolean } | null;
      if (window.location.pathname !== '/' || !curState?.mobileVault) {
        if (curState?.zdInternal) {
          window.history.replaceState({ mobileVault: true, zdInternal: true }, '', '/');
        } else {
          window.history.pushState({ mobileVault: true, zdInternal: true }, '', '/');
        }
      }
      window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
    });
    return () => {
      alive = false;
      unsubChange();
      unsubOpen();
    };
  }, [isMobile]);

  const navigateToTool = useCallback((tool: ToolDefinition, files: File[] = []) => {
    setMobileVaultOpen(false);
    setEditOrderMode(false);
    setStagedDropFiles([]);
    setHandedOffFiles(files);
    setActiveToolId(tool.id);
    const nextPath = `/tool/${tool.id}`;
    if (window.location.pathname !== nextPath) {
      const curState = window.history.state as { zdInternal?: boolean } | null;
      if (curState?.zdInternal) {
        window.history.replaceState({ toolId: tool.id, zdInternal: true }, '', nextPath);
      } else {
        window.history.pushState({ toolId: tool.id, zdInternal: true }, '', nextPath);
      }
    }
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
  }, []);

  const handoffToTool = useCallback(
    (toolId: string, files: File[]) => {
      const target = getToolById(toolId);
      if (!target) return;
      navigateToTool(target, files);
    },
    [navigateToTool]
  );

  const goHome = useCallback(() => {
    setMobileVaultOpen(false);
    setActiveToolId(null);
    setHandedOffFiles([]);
    const curState = window.history.state as { mobileVault?: boolean; zdInternal?: boolean } | null;
    if (curState?.zdInternal) {
      window.history.back();
    } else if (window.location.pathname !== '/' || curState?.mobileVault) {
      window.history.replaceState({}, '', '/');
    }
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
  }, []);

  const openMobileVault = useCallback(() => {
    setActiveToolId(null);
    setHandedOffFiles([]);
    setMobileVaultOpen(true);
    const curState = window.history.state as { mobileVault?: boolean; zdInternal?: boolean } | null;
    if (window.location.pathname !== '/' || !curState?.mobileVault) {
      if (curState?.zdInternal) {
        window.history.replaceState({ mobileVault: true, zdInternal: true }, '', '/');
      } else {
        window.history.pushState({ mobileVault: true, zdInternal: true }, '', '/');
      }
    }
    window.scrollTo({ top: 0, behavior: 'instant' as ScrollBehavior });
  }, []);

  // Register Android back-button handlers: close command palette first, then return from active tool to Home
  useEffect(() => {
    if (!activeToolId) return;
    return registerBackHandler(() => {
      goHome();
      return true;
    });
  }, [activeToolId, goHome]);

  useEffect(() => {
    if (!paletteOpen) return;
    return registerBackHandler(() => {
      setPaletteOpen(false);
      return true;
    });
  }, [paletteOpen]);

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
    if (category === 'all') return orderedTools;
    return orderedTools.filter(
      (tool) => tool.category === category || tool.secondaryCategories?.includes(category)
    );
  }, [category, orderedTools]);

  const visibleToolIds = useMemo(() => visibleTools.map((tool) => tool.id), [visibleTools]);

  const hasVisibleRecent = useMemo(
    () => visibleTools.some((tool) => recentIdSet.has(tool.id)),
    [visibleTools, recentIdSet]
  );

  const counts = useMemo(
    () => ({
      all: TOOLS_REGISTRY.length,
      image: TOOLS_REGISTRY.filter(
        (x) => x.category === 'image' || x.secondaryCategories?.includes('image')
      ).length,
      video: TOOLS_REGISTRY.filter(
        (x) => x.category === 'video' || x.secondaryCategories?.includes('video')
      ).length,
      pdf: TOOLS_REGISTRY.filter(
        (x) => x.category === 'pdf' || x.secondaryCategories?.includes('pdf')
      ).length,
      dev: TOOLS_REGISTRY.filter(
        (x) => x.category === 'dev' || x.secondaryCategories?.includes('dev')
      ).length,
    }),
    []
  );

  const ActiveComponent = activeTool?.component;

  return (
    <div className="flex min-h-screen flex-col overflow-x-hidden bg-canvas-light text-[#0F1115] dark:bg-canvas-dark dark:text-[#F3F4F6]">
      <Header
        onGoHome={goHome}
        onOpenCommandPalette={() => setPaletteOpen(true)}
        onOpenSettings={() => setSettingsOpen(true)}
        updateInfo={updateInfo}
        onOpenMobileVault={isMobile ? openMobileVault : undefined}
        mobileVaultCount={vaultSummary.count}
        mobileVaultActive={mobileVaultOpen && !activeTool}
      />

      <main className="flex-1">
        {isMobile && mobileVaultOpen && !activeTool ? (
          <MobileFileVault
            onBack={goHome}
            onHandoffToTool={(tool, files) => {
              setMobileVaultOpen(false);
              navigateToTool(tool, files);
            }}
          />
        ) : activeTool && ActiveComponent ? (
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
                  onHandoffToTool={handoffToTool}
                />
              </Suspense>
            </ToolErrorBoundary>
          </ToolWorkspace>
        ) : (
          <div className="mx-auto w-full max-w-6xl px-3.5 pb-14 pt-6 sm:px-6 sm:pb-20 sm:pt-14">
            {/* Hero Thesis + Signature Smart Universal Dropzone */}
            <section className="mx-auto max-w-3xl text-center">
              <h1 className="font-display text-2xl font-extrabold tracking-tight text-slate-950 dark:text-white sm:text-5xl sm:leading-[1.08]">
                {t.brand.tagline}
              </h1>
              <p className="mx-auto mt-2.5 max-w-2xl text-xs leading-relaxed text-slate-600 dark:text-slate-400 sm:mt-3.5 sm:text-base">
                {t.brand.subtitle}
              </p>
            </section>

            <section className="mt-5 sm:mt-10">
              <SmartDropzone
                onLaunchTool={navigateToTool}
                externalFiles={desktopDroppedFiles}
                onConsumeExternalFiles={consumeDesktopFiles}
                pinnedIds={pinnedSet}
                onFilesChange={setStagedDropFiles}
              />
            </section>

            {/* Mobile-Only Universal Local File Storage Entry Card */}
            {isMobile && (
              <section className="mt-4">
                <button
                  type="button"
                  onClick={openMobileVault}
                  className="group flex w-full items-center justify-between gap-3 rounded-2xl border border-indigo-500/20 bg-white p-3.5 text-left shadow-sm transition-all active:scale-[0.99] dark:border-indigo-400/20 dark:bg-[#13151A]"
                >
                  <div className="flex min-w-0 items-center gap-3">
                    <div className="flex h-10 w-10 shrink-0 items-center justify-center rounded-xl border border-indigo-500/20 bg-indigo-500/10 text-indigo-600 dark:text-indigo-400">
                      <FolderOpen className="h-5 w-5" />
                    </div>
                    <div className="min-w-0">
                      <div className="flex items-center gap-1.5">
                        <span className="text-sm font-bold text-slate-900 dark:text-white">
                          {locale === 'zh' ? '本地文件库' : 'Local File Vault'}
                        </span>
                        <span className="inline-flex items-center gap-0.5 rounded-full bg-emerald-500/10 px-1.5 py-0.5 text-[10px] font-semibold text-emerald-700 dark:text-emerald-300">
                          <HardDrive className="h-2.5 w-2.5" />
                          <span>{vaultSummary.count}</span>
                        </span>
                      </div>
                      <p className="mt-0.5 truncate text-[11px] text-slate-500 dark:text-slate-400">
                        {vaultSummary.count > 0
                          ? locale === 'zh'
                            ? `已存 ${vaultSummary.count} 个文件 · ${formatBytes(vaultSummary.totalBytes)}，点击查看管理`
                            : `${vaultSummary.count} saved · ${formatBytes(vaultSummary.totalBytes)}`
                          : locale === 'zh'
                            ? '处理完图片/文档点「保存本地」即存在此'
                            : 'Tap "Save Local" in any tool to store files here'}
                      </p>
                    </div>
                  </div>

                  <div className="flex shrink-0 items-center gap-1.5">
                    {vaultSummary.recentThumbs.length > 0 && (
                      <div className="flex -space-x-2">
                        {vaultSummary.recentThumbs.map((src, idx) => (
                          <img
                            key={idx}
                            src={src}
                            alt=""
                            className="h-8 w-8 rounded-lg border-2 border-white object-cover shadow-sm dark:border-[#13151A]"
                          />
                        ))}
                      </div>
                    )}
                    <ChevronRight className="h-4 w-4 text-slate-400 transition-transform group-hover:translate-x-0.5" />
                  </div>
                </button>
              </section>
            )}

            {/* Category Filter & Tool Order Editor Bar */}
            <section className="mt-7 sm:mt-14">
              <div className="mb-4 flex items-center justify-between gap-2 sm:mb-6 sm:gap-2.5">
                <div
                  role="tablist"
                  className="no-scrollbar flex min-w-0 flex-1 flex-nowrap items-center gap-1 overflow-x-auto rounded-2xl border border-slate-900/[0.08] bg-white p-1 shadow-sm dark:border-white/[0.08] dark:bg-[#13151A] sm:flex-initial"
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
                      className={`inline-flex shrink-0 items-center gap-1 whitespace-nowrap rounded-xl px-3 py-1.5 text-xs font-semibold transition-all sm:gap-1.5 sm:px-3.5 ${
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
                            : 'text-slate-500 dark:text-slate-400'
                        }`}
                      >
                        {tab.count}
                      </span>
                    </button>
                  ))}
                </div>

                {/* Recent-Use & User-Customizable Display Order Controls */}
                <div className="flex shrink-0 items-center gap-1.5">
                  {!editOrderMode && (
                    <button
                      type="button"
                      aria-pressed={sortMode === 'recent'}
                      title={
                        sortMode === 'recent'
                          ? locale === 'zh'
                            ? '当前已按近期使用排序，点击恢复之前的自定义排序'
                            : 'Sorted by recent use — click to restore your custom order'
                          : locale === 'zh'
                            ? '按近期使用先后排序'
                            : 'Sort by most recently used'
                      }
                      onClick={() => {
                        setEditOrderMode(false);
                        toggleRecentSort();
                      }}
                      className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl border px-2.5 py-2 text-xs font-semibold transition-colors sm:px-3 ${
                        sortMode === 'recent'
                          ? 'border-blue-500/40 bg-blue-500/10 text-blue-700 hover:bg-blue-500/15 dark:border-blue-400/40 dark:bg-blue-500/15 dark:text-blue-300'
                          : 'border-slate-900/[0.08] bg-white text-slate-700 hover:border-blue-500/40 dark:border-white/[0.08] dark:bg-[#13151A] dark:text-slate-200'
                      }`}
                    >
                      {sortMode === 'recent' ? (
                        <>
                          <RotateCcw className="h-3.5 w-3.5" />
                          <span className="hidden sm:inline">
                            {locale === 'zh' ? '恢复自定义排序' : 'Custom Order'}
                          </span>
                          <span className="sm:hidden">
                            {locale === 'zh' ? '恢复排序' : 'Custom'}
                          </span>
                        </>
                      ) : (
                        <>
                          <Clock className="h-3.5 w-3.5 text-blue-500" />
                          <span className="hidden sm:inline">
                            {locale === 'zh' ? '近期使用' : 'Recent'}
                          </span>
                          <span className="sm:hidden">{locale === 'zh' ? '近期' : 'Recent'}</span>
                        </>
                      )}
                    </button>
                  )}
                  {editOrderMode && isCustomized && (
                    <button
                      type="button"
                      onClick={resetOrder}
                      className="inline-flex items-center gap-1 rounded-xl border border-slate-900/[0.08] bg-white px-2.5 py-2 text-xs font-medium text-slate-600 hover:bg-slate-50 dark:border-white/[0.08] dark:bg-[#13151A] dark:text-slate-300"
                    >
                      <RotateCcw className="h-3.5 w-3.5" />
                      <span className="hidden sm:inline">
                        {locale === 'zh' ? '恢复默认' : 'Reset'}
                      </span>
                    </button>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      if (!editOrderMode && sortMode === 'recent') {
                        setSortMode('custom');
                      }
                      setEditOrderMode((v) => !v);
                    }}
                    className={`inline-flex shrink-0 items-center gap-1.5 whitespace-nowrap rounded-xl border px-2.5 py-2 text-xs font-semibold transition-colors sm:px-3 ${
                      editOrderMode
                        ? 'border-blue-600 bg-blue-600 text-white shadow-sm'
                        : 'border-slate-900/[0.08] bg-white text-slate-700 hover:border-blue-500/40 dark:border-white/[0.08] dark:bg-[#13151A] dark:text-slate-200'
                    }`}
                  >
                    {editOrderMode ? (
                      <>
                        <Check className="h-3.5 w-3.5" />
                        <span>{locale === 'zh' ? '完成排序' : 'Done'}</span>
                      </>
                    ) : (
                      <>
                        <ArrowUpDown className="h-3.5 w-3.5 text-blue-500" />
                        <span className="hidden sm:inline">
                          {locale === 'zh' ? '自定义顺序' : 'Reorder'}
                        </span>
                        <span className="sm:hidden">{locale === 'zh' ? '排序' : 'Sort'}</span>
                      </>
                    )}
                  </button>
                </div>
              </div>

              {editOrderMode && (
                <div className="mb-3.5 rounded-xl border border-blue-500/20 bg-blue-500/[0.06] px-3.5 py-2 text-xs text-blue-700 dark:text-blue-300">
                  {locale === 'zh'
                    ? '提示：点击星标可将高频工具置顶；电脑端可直接拖拽卡片，手机端可点上下箭头调整顺序，自动保存。'
                    : 'Tip: Star favorites to pin them on top; drag cards on desktop or use arrow buttons on mobile. Saved automatically.'}
                </div>
              )}

              {!editOrderMode && sortMode === 'recent' && !hasVisibleRecent && (
                <div className="mb-3.5 rounded-xl border border-blue-500/20 bg-blue-500/[0.06] px-3.5 py-2 text-xs text-blue-700 dark:text-blue-300">
                  {recentCount === 0
                    ? locale === 'zh'
                      ? '已切换为「近期使用」排序：当前暂无使用记录，打开任意工具后会自动排到最前。'
                      : 'Sorted by recent use: no history yet — open any tool and it will move to the top.'
                    : locale === 'zh'
                      ? '当前分类下暂无近期使用记录，打开本分类工具后会自动排到最前。'
                      : 'No recently used tools in this category yet — open one to move it to the top.'}
                </div>
              )}

              {/* Clean 2-col native-app grid on mobile, 3-col Bento on desktop */}
              <div className="grid grid-cols-2 gap-2.5 sm:gap-4 lg:grid-cols-3">
                {visibleTools.map((tool, index) => {
                  const curPinned = pinnedSet.has(tool.id);
                  const canMoveUp =
                    index > 0 && pinnedSet.has(visibleTools[index - 1].id) === curPinned;
                  const canMoveDown =
                    index < visibleTools.length - 1 &&
                    pinnedSet.has(visibleTools[index + 1].id) === curPinned;
                  return (
                    <ToolCard
                      key={tool.id}
                      tool={tool}
                      onSelect={(selected) => navigateToTool(selected, stagedDropFiles)}
                      editMode={editOrderMode}
                      isPinned={curPinned}
                      canMoveUp={canMoveUp}
                      canMoveDown={canMoveDown}
                      onTogglePin={togglePin}
                      onMoveUp={(id) => moveToolInVisibleList(visibleToolIds, id, -1)}
                      onMoveDown={(id) => moveToolInVisibleList(visibleToolIds, id, 1)}
                      onDragStart={(id) => {
                        draggedToolIdRef.current = id;
                      }}
                      onDragEnd={() => {
                        draggedToolIdRef.current = null;
                      }}
                      onDropOnCard={(targetId) => {
                        if (draggedToolIdRef.current) {
                          reorderByDrag(draggedToolIdRef.current, targetId);
                          draggedToolIdRef.current = null;
                        }
                      }}
                    />
                  );
                })}
              </div>
            </section>
          </div>
        )}
      </main>

      {/* Restrained Single-Line Open-Source Footer */}
      <footer className="border-t border-slate-900/[0.06] py-5 dark:border-white/[0.06] sm:py-6">
        <div className="mx-auto flex max-w-6xl flex-wrap items-center justify-between gap-3 px-4 text-xs text-slate-500 dark:text-slate-400 sm:px-6">
          <span>{t.home.footerNote}</span>
          <div className="flex items-center gap-3">
            <button
              type="button"
              onClick={() => setSettingsOpen(true)}
              className="font-mono text-[11px] font-medium text-slate-500 hover:text-blue-600 dark:text-slate-400 dark:hover:text-blue-400"
            >
              v{getAppVersion()} · {locale === 'zh' ? '设置' : 'Settings'}
            </button>
            <a
              href="https://github.com/huilygyc/ZeroDrop"
              target="_blank"
              rel="noopener noreferrer"
              className="font-medium text-slate-700 hover:text-blue-600 dark:text-slate-300 dark:hover:text-blue-400"
            >
              GitHub ↗
            </a>
          </div>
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
            <p className="truncate text-[11px] text-slate-500 dark:text-slate-400">
              {downloadToast.count && downloadToast.count > 1
                ? locale === 'zh'
                  ? `已保存 ${downloadToast.count} 个文件至同一目录`
                  : `Saved ${downloadToast.count} files into one folder`
                : locale === 'zh'
                  ? '已保存至本地'
                  : 'Saved locally'}
            </p>
          </div>
          <button
            type="button"
            onClick={() => {
              if (downloadToast.count && downloadToast.count > 1 && downloadToast.savedDir) {
                void window.zeroDropDesktop?.openFolder?.(downloadToast.savedDir);
              } else {
                void window.zeroDropDesktop?.showItemInFolder(downloadToast.savedPath);
              }
            }}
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
        onSelectTool={(tool) => navigateToTool(tool, stagedDropFiles)}
      />

      <SettingsModal
        open={settingsOpen}
        onClose={() => setSettingsOpen(false)}
        updateInfo={updateInfo}
        onUpdateInfo={setUpdateInfo}
      />
    </div>
  );
}
