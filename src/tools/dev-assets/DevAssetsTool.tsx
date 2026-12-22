import { useCallback, useEffect, useRef, useState } from 'react';
import JSZip from 'jszip';
import {
  AppWindow,
  Archive,
  Check,
  Code2,
  Copy,
  Download,
  Loader2,
  RefreshCw,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import {
  buildMultiSizeIcoBlob,
  renderIconPngBlob,
  type IconRenderOptions,
} from '../../lib/icoEncoder';
import {
  calcSavingsPercent,
  downloadBlob,
  formatBytes,
  formatSavingsLabel,
  getBaseName,
} from '../../lib/format';
import { FileDropArea } from '../../components/FileDropArea';
import { MobileSaveToVaultButton } from '../../components/MobileSaveToVaultButton';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';

type DevTab = 'icons' | 'svg';

const SAMPLE_SVG = `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 120 120" width="120" height="120">
  <!-- Created by Design Editor -->
  <metadata>ZeroDrop Sample Vector</metadata>
  <g id="Layer_1">
    <rect x="6.0000" y="6.0000" width="108.0000" height="108.0000" rx="24.000" fill="#0B0C0F" />
    <circle cx="60.000" cy="60.000" r="32.000" fill="#3B82F6" />
    <circle cx="60.000" cy="60.000" r="14.000" fill="#10B981" />
  </g>
</svg>`;

export default function DevAssetsTool({
  initialFiles,
  onConsumeInitialFiles,
}: ToolComponentProps) {
  const { locale, t } = useLanguage();
  const [tab, setTab] = useState<DevTab>('icons');

  // TAB 1: Multi-Platform App Icon Generator
  const [iconFile, setIconFile] = useState<File | null>(null);
  const [iconPreviewUrl, setIconPreviewUrl] = useState<string | null>(null);
  const [radiusPct, setRadiusPct] = useState<number>(22);
  const [paddingPct, setPaddingPct] = useState<number>(8);
  const [useBgColor, setUseBgColor] = useState<boolean>(false);
  const [bgColor, setBgColor] = useState<string>('#0B0C0F');
  const [packingIcons, setPackingIcons] = useState(false);

  // TAB 2: Local SVG Optimizer (SVGO)
  const [svgFileName, setSvgFileName] = useState('icon.svg');
  const [rawSvg, setRawSvg] = useState(SAMPLE_SVG);
  const [optimizedSvg, setOptimizedSvg] = useState('');
  const [svgPrecision, setSvgPrecision] = useState(2);
  const [svgPretty, setSvgPretty] = useState(false);
  const [svgError, setSvgError] = useState<string | null>(null);
  const [copiedSvg, setCopiedSvg] = useState(false);
  const [iconError, setIconError] = useState<string | null>(null);

  const previewRef = useRef<string | null>(null);

  useUnmountCleanup(() => {
    if (previewRef.current) URL.revokeObjectURL(previewRef.current);
  });

  const loadIconFile = useCallback((f: File) => {
    if (previewRef.current) URL.revokeObjectURL(previewRef.current);
    const url = URL.createObjectURL(f);
    previewRef.current = url;
    setIconFile(f);
    setIconPreviewUrl(url);
    setIconError(null);
    setTab('icons');
  }, []);

  const handleIncomingFiles = useCallback(
    async (incoming: File[]) => {
      const f = incoming[0];
      if (!f) return;
      // Only route initial/global SVG handoffs to SVG Optimizer; when already on Icons tab, keep it as App Icon source!
      if (f.type === 'image/svg+xml' || f.name.toLowerCase().endsWith('.svg')) {
        const text = await f.text();
        setSvgFileName(f.name);
        setRawSvg(text);
        setTab('svg');
        return;
      }
      loadIconFile(f);
    },
    [loadIconFile]
  );

  const decodeIconSource = async (
    file: File
  ): Promise<{ source: ImageBitmap | HTMLCanvasElement; close: () => void }> => {
    const isSvg = file.type === 'image/svg+xml' || file.name.toLowerCase().endsWith('.svg');
    if (!isSvg && typeof createImageBitmap === 'function') {
      try {
        const bitmap = await createImageBitmap(file);
        return { source: bitmap, close: () => bitmap.close() };
      } catch {
        // Fallback to HTMLImageElement + canvas for older Android WebViews
      }
    }

    let sourceBlob: Blob = file;
    let svgAspect: { w: number; h: number } | null = null;
    if (isSvg) {
      try {
        const rawText = await file.text();
        const doc = new DOMParser().parseFromString(rawText, 'image/svg+xml');
        const svgEl = doc.documentElement;
        if (svgEl && svgEl.tagName.toLowerCase() === 'svg') {
          const vb = (svgEl.getAttribute('viewBox') || '').trim().split(/[\s,]+/).map(Number);
          const parseLen = (v: string | null) => {
            if (!v || v.includes('%')) return NaN;
            return parseFloat(v);
          };
          const attrW = parseLen(svgEl.getAttribute('width'));
          const attrH = parseLen(svgEl.getAttribute('height'));
          let baseW = vb.length === 4 && vb[2] > 0 && vb[3] > 0 ? vb[2] : attrW > 0 ? attrW : 1024;
          let baseH = vb.length === 4 && vb[2] > 0 && vb[3] > 0 ? vb[3] : attrH > 0 ? attrH : 1024;
          if (!Number.isFinite(baseW) || baseW <= 0) baseW = 1024;
          if (!Number.isFinite(baseH) || baseH <= 0) baseH = 1024;
          const sc = 1024 / Math.max(baseW, baseH);
          const targetW = Math.max(1, Math.round(baseW * sc));
          const targetH = Math.max(1, Math.round(baseH * sc));
          svgAspect = { w: targetW, h: targetH };
          if (!svgEl.getAttribute('xmlns')) {
            svgEl.setAttribute('xmlns', 'http://www.w3.org/2000/svg');
          }
          if (!(vb.length === 4 && vb[2] > 0 && vb[3] > 0) && attrW > 0 && attrH > 0) {
            svgEl.setAttribute('viewBox', `0 0 ${attrW} ${attrH}`);
          }
          svgEl.setAttribute('width', String(targetW));
          svgEl.setAttribute('height', String(targetH));
          const serialized = new XMLSerializer().serializeToString(svgEl);
          sourceBlob = new Blob([serialized], { type: 'image/svg+xml;charset=utf-8' });
        }
      } catch {
        sourceBlob = file;
      }
    }

    const objUrl = URL.createObjectURL(sourceBlob);
    try {
      const img = await new Promise<HTMLImageElement>((resolve, reject) => {
        const el = new Image();
        el.onload = () => resolve(el);
        el.onerror = () => reject(new Error(isSvg ? 'Failed to render SVG logo' : 'Failed to decode logo image'));
        el.src = objUrl;
      });
      const canvas = document.createElement('canvas');
      canvas.width = 1024;
      canvas.height = 1024;
      const ctx = canvas.getContext('2d');
      if (!ctx) {
        canvas.width = 0;
        canvas.height = 0;
        throw new Error('Canvas 2D context unavailable');
      }
      const nw = Math.max(1, svgAspect?.w || img.naturalWidth || 1024);
      const nh = Math.max(1, svgAspect?.h || img.naturalHeight || 1024);
      const scale = Math.min(1024 / nw, 1024 / nh);
      const w = nw * scale;
      const h = nh * scale;
      ctx.drawImage(img, (1024 - w) / 2, (1024 - h) / 2, w, h);
      return {
        source: canvas,
        close: () => {
          canvas.width = 0;
          canvas.height = 0;
        },
      };
    } finally {
      URL.revokeObjectURL(objUrl);
    }
  };

  useInitialFiles(initialFiles, onConsumeInitialFiles, (files) => {
    void handleIncomingFiles(files);
  });

  // Live SVGO browser optimization (debounced 150ms to prevent typing jank on large SVGs)
  useEffect(() => {
    if (tab !== 'svg') return;
    let cancelled = false;
    const trimmed = rawSvg.trim();
    if (!trimmed) {
      setOptimizedSvg('');
      setSvgError(null);
      return;
    }

    const timer = window.setTimeout(async () => {
      try {
        const { optimize } = await import('svgo/browser');
        const res = optimize(trimmed, {
          multipass: true,
          floatPrecision: svgPrecision,
          js2svg: {
            pretty: svgPretty,
            indent: 2,
          },
          plugins: ['preset-default'],
        });
        if (!cancelled) {
          setOptimizedSvg(res.data);
          setSvgError(null);
        }
      } catch (err) {
        if (!cancelled) {
          setSvgError(err instanceof Error ? err.message : String(err));
        }
      }
    }, 150);

    return () => {
      cancelled = true;
      window.clearTimeout(timer);
    };
  }, [tab, rawSvg, svgPrecision, svgPretty]);

  const iconOptions: IconRenderOptions = {
    radiusPercent: radiusPct,
    paddingPercent: paddingPct,
    backgroundColor: useBgColor ? bgColor : null,
  };

  const buildIcoBlob = async (): Promise<Blob | null> => {
    if (!iconFile) return null;
    const decoded = await decodeIconSource(iconFile);
    try {
      return await buildMultiSizeIcoBlob(decoded.source, iconOptions);
    } finally {
      decoded.close();
    }
  };

  const buildFullIconZipBlob = async (): Promise<Blob | null> => {
    if (!iconFile) return null;
    const decoded = await decodeIconSource(iconFile);
    try {
      const zip = new JSZip();

      // 1. Multi-resolution Windows / Favicon ICO (16..256)
      const icoBlob = await buildMultiSizeIcoBlob(decoded.source, iconOptions);
      zip.file('favicon.ico', icoBlob);

      // 2. Web / PWA / Desktop PNGs
      const webSizes: Array<[string, number]> = [
        ['web/favicon-32x32.png', 32],
        ['web/apple-touch-icon.png', 180],
        ['web/pwa-192x192.png', 192],
        ['web/pwa-512x512.png', 512],
        ['desktop/icon-1024x1024.png', 1024],
      ];
      for (const [pathName, sz] of webSizes) {
        zip.file(pathName, await renderIconPngBlob(decoded.source, sz, iconOptions));
      }

      // 3. Android 5-density launcher icons
      const androidSizes: Array<[string, number]> = [
        ['android/mipmap-mdpi/ic_launcher.png', 48],
        ['android/mipmap-hdpi/ic_launcher.png', 72],
        ['android/mipmap-xhdpi/ic_launcher.png', 96],
        ['android/mipmap-xxhdpi/ic_launcher.png', 144],
        ['android/mipmap-xxxhdpi/ic_launcher.png', 192],
      ];
      for (const [pathName, sz] of androidSizes) {
        zip.file(pathName, await renderIconPngBlob(decoded.source, sz, iconOptions));
      }

      // 4. Ready-to-paste HTML head snippet
      zip.file(
        'HTML-SNIPPET.txt',
        `<link rel="icon" href="/favicon.ico" sizes="any">\n<link rel="apple-touch-icon" href="/apple-touch-icon.png">\n`
      );

      return await zip.generateAsync({ type: 'blob' });
    } finally {
      decoded.close();
    }
  };

  const handleDownloadIcoOnly = async () => {
    if (!iconFile) return;
    setPackingIcons(true);
    setIconError(null);
    try {
      const ico = await buildIcoBlob();
      if (ico) downloadBlob(ico, 'favicon.ico');
    } catch (err) {
      setIconError(err instanceof Error ? err.message : String(err));
    } finally {
      setPackingIcons(false);
    }
  };

  const handleDownloadFullIconZip = async () => {
    if (!iconFile) return;
    setPackingIcons(true);
    setIconError(null);
    try {
      const zipBlob = await buildFullIconZipBlob();
      if (zipBlob) {
        downloadBlob(zipBlob, `${getBaseName(iconFile.name)}-app-icons-pack.zip`);
      }
    } catch (err) {
      setIconError(err instanceof Error ? err.message : String(err));
    } finally {
      setPackingIcons(false);
    }
  };

  const origSvgBytes = new TextEncoder().encode(rawSvg).byteLength;
  const optSvgBytes = new TextEncoder().encode(optimizedSvg).byteLength;

  return (
    <div className="space-y-5">
      {/* Top Tab Switcher */}
      <div className="flex justify-center sm:justify-start">
        <div className="inline-flex rounded-xl border border-slate-900/[0.08] bg-white p-1 shadow-sm dark:border-white/[0.08] dark:bg-[#13151A]">
          <button
            type="button"
            onClick={() => setTab('icons')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-semibold transition-colors ${
              tab === 'icons' ? 'bg-blue-600 text-white' : 'text-slate-600 dark:text-slate-300'
            }`}
          >
            <AppWindow className="h-3.5 w-3.5" />
            <span>{locale === 'zh' ? '全平台 App 图标生成' : 'App Icon Generator'}</span>
          </button>
          <button
            type="button"
            onClick={() => setTab('svg')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-semibold transition-colors ${
              tab === 'svg' ? 'bg-blue-600 text-white' : 'text-slate-600 dark:text-slate-300'
            }`}
          >
            <Code2 className="h-3.5 w-3.5" />
            <span>{locale === 'zh' ? 'SVG 极致压缩 (SVGO)' : 'SVG Optimizer (SVGO)'}</span>
          </button>
        </div>
      </div>

      {tab === 'icons' ? (
        !iconFile || !iconPreviewUrl ? (
          <div className="mx-auto max-w-3xl">
            <FileDropArea
              accept="image/png,image/jpeg,image/webp,image/svg+xml"
              onFiles={(f) => {
                if (f[0]) loadIconFile(f[0]);
              }}
              title={t.common.dropOrClick}
              subtitle={
                locale === 'zh'
                  ? '上传一张正方形 Logo，一键导出 Windows 多尺寸 .ico + macOS 1024px + PWA + Android 5 套图标压缩包'
                  : 'Drop a square logo to generate multi-size Windows .ico, macOS 1024px, PWA, and 5 Android density icons in one ZIP'
              }
            />
          </div>
        ) : (
          <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
            {/* Live Platform Previews */}
            <div className="lg:col-span-7">
              <div className="zd-panel space-y-5 p-5">
                <div className="flex items-center justify-between">
                  <p className="truncate text-sm font-semibold text-slate-900 dark:text-white">
                    {iconFile.name}
                  </p>
                  {iconError && (
                    <span className="text-xs text-rose-600 dark:text-rose-400">{iconError}</span>
                  )}
                  <button
                    type="button"
                    onClick={() => {
                      if (previewRef.current) URL.revokeObjectURL(previewRef.current);
                      previewRef.current = null;
                      setIconFile(null);
                      setIconPreviewUrl(null);
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-600 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-300"
                  >
                    <RefreshCw className="h-3.5 w-3.5" />
                    <span>{t.common.reset}</span>
                  </button>
                </div>

                <div className="checkerboard grid grid-cols-3 gap-4 rounded-2xl border border-slate-900/[0.07] p-6 dark:border-white/[0.07]">
                  {[
                    { label: 'Desktop / macOS', sizeClass: 'h-20 w-20 sm:h-24 sm:w-24' },
                    { label: 'PWA 192px', sizeClass: 'h-14 w-14 sm:h-16 sm:w-16' },
                    { label: 'Favicon 32px', sizeClass: 'h-10 w-10' },
                  ].map((prev) => (
                    <div key={prev.label} className="flex flex-col items-center justify-center gap-2.5">
                      <div
                        style={{
                          borderRadius: `${radiusPct}%`,
                          backgroundColor: useBgColor ? bgColor : 'transparent',
                          padding: `${paddingPct}%`,
                        }}
                        className={`${prev.sizeClass} flex items-center justify-center overflow-hidden shadow-md`}
                      >
                        <img
                          src={iconPreviewUrl}
                          alt={prev.label}
                          className="h-full w-full object-contain"
                        />
                      </div>
                      <span className="font-mono text-[10px] text-slate-600 dark:text-slate-400">
                        {prev.label}
                      </span>
                    </div>
                  ))}
                </div>

                <div className="rounded-xl bg-well-light p-3.5 font-mono text-[11px] leading-relaxed text-slate-600 dark:bg-well-dark dark:text-slate-300">
                  <div className="font-sans text-xs font-semibold text-slate-800 dark:text-slate-100">
                    {locale === 'zh' ? '压缩包内含全部尺寸：' : 'Included in ZIP Bundle:'}
                  </div>
                  <div className="mt-1.5 grid grid-cols-2 gap-1 text-[10px]">
                    <span>• favicon.ico (16–256px)</span>
                    <span>• desktop/icon-1024x1024.png</span>
                    <span>• web/apple-touch-icon.png (180)</span>
                    <span>• web/pwa-192 & 512.png</span>
                    <span>• android/mipmap-mdpi..xxxhdpi</span>
                    <span>• HTML-SNIPPET.txt</span>
                  </div>
                </div>
              </div>
            </div>

            {/* Right Icon Controls */}
            <div className="lg:col-span-5">
              <div className="zd-panel space-y-5 p-5">
                <div>
                  <div className="mb-1 flex justify-between text-xs">
                    <span className="font-medium text-slate-600 dark:text-slate-300">
                      {locale === 'zh' ? '圆角比例' : 'Corner Radius'}
                    </span>
                    <span className="font-mono text-slate-500">{radiusPct}%</span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={50}
                    value={radiusPct}
                    onChange={(e) => setRadiusPct(Number(e.target.value))}
                    className="zd-range"
                  />
                </div>

                <div>
                  <div className="mb-1 flex justify-between text-xs">
                    <span className="font-medium text-slate-600 dark:text-slate-300">
                      {locale === 'zh' ? '安全内边距' : 'Inner Padding'}
                    </span>
                    <span className="font-mono text-slate-500">{paddingPct}%</span>
                  </div>
                  <input
                    type="range"
                    min={0}
                    max={25}
                    value={paddingPct}
                    onChange={(e) => setPaddingPct(Number(e.target.value))}
                    className="zd-range"
                  />
                </div>

                <div className="space-y-2.5">
                  <label className="flex cursor-pointer items-center justify-between text-xs font-medium text-slate-700 dark:text-slate-200">
                    <span>{locale === 'zh' ? '填充底色' : 'Fill Background Color'}</span>
                    <input
                      type="checkbox"
                      checked={useBgColor}
                      onChange={(e) => setUseBgColor(e.target.checked)}
                      className="h-4 w-4 rounded text-blue-600"
                    />
                  </label>
                  {useBgColor && (
                    <div className="flex items-center gap-2">
                      <input
                        type="color"
                        value={bgColor}
                        onChange={(e) => setBgColor(e.target.value)}
                        className="h-8 w-10 cursor-pointer rounded border-0 bg-transparent"
                      />
                      <span className="font-mono text-xs text-slate-500">{bgColor}</span>
                    </div>
                  )}
                </div>

                <div className="space-y-2 border-t border-slate-900/[0.07] pt-4 dark:border-white/[0.07]">
                  <button
                    type="button"
                    disabled={packingIcons}
                    onClick={() => void handleDownloadFullIconZip()}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-sm font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:opacity-50"
                  >
                    {packingIcons ? <Loader2 className="h-4 w-4 animate-spin" /> : <Archive className="h-4 w-4" />}
                    <span>
                      {locale === 'zh' ? '打包下载全平台图标 (.zip)' : 'Download Full Icon Pack (.zip)'}
                    </span>
                  </button>
                  <button
                    type="button"
                    disabled={packingIcons}
                    onClick={() => void handleDownloadIcoOnly()}
                    className="inline-flex w-full items-center justify-center gap-2 rounded-xl border border-slate-900/10 bg-well-light px-4 py-2.5 text-xs font-semibold text-slate-800 hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-100"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>{locale === 'zh' ? '仅下载多尺寸 favicon.ico' : 'Download favicon.ico Only'}</span>
                  </button>
                  <div className="grid grid-cols-2 gap-2 empty:hidden">
                    <MobileSaveToVaultButton
                      sourceToolId="dev-assets"
                      disabled={packingIcons}
                      resetKey={`zip-${iconFile.name}-${radiusPct}-${paddingPct}-${useBgColor}-${bgColor}`}
                      labelZh="存图标包"
                      labelEn="Save ZIP"
                      className="w-full"
                      getFiles={async () => {
                        const zipBlob = await buildFullIconZipBlob();
                        if (!zipBlob) return [];
                        return [{ blob: zipBlob, filename: `${getBaseName(iconFile.name)}-app-icons-pack.zip` }];
                      }}
                    />
                    <MobileSaveToVaultButton
                      sourceToolId="dev-assets"
                      disabled={packingIcons}
                      resetKey={`ico-${iconFile.name}-${radiusPct}-${paddingPct}-${useBgColor}-${bgColor}`}
                      labelZh="存 ICO"
                      labelEn="Save ICO"
                      className="w-full"
                      getFiles={async () => {
                        const ico = await buildIcoBlob();
                        if (!ico) return [];
                        return [{ blob: ico, filename: 'favicon.ico' }];
                      }}
                    />
                  </div>
                </div>
              </div>
            </div>
          </div>
        )
      ) : (
        /* TAB 2: LOCAL SVG OPTIMIZER (SVGO) */
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          <div className="space-y-4 lg:col-span-6">
            <div className="zd-panel space-y-3 p-4">
              <div className="flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                  {locale === 'zh' ? '原始 SVG 代码' : 'Input SVG Markup'} ({formatBytes(origSvgBytes)})
                </span>
                <label className="cursor-pointer rounded-lg border border-slate-900/10 bg-well-light px-2.5 py-1 text-[11px] font-medium text-blue-600 hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-blue-400">
                  <span>{locale === 'zh' ? '导入 .svg 文件' : 'Load .svg'}</span>
                  <input
                    type="file"
                    accept=".svg,image/svg+xml"
                    className="hidden"
                    onChange={(e) => {
                      const f = e.target.files?.[0];
                      if (f) void handleIncomingFiles([f]);
                      e.target.value = '';
                    }}
                  />
                </label>
              </div>
              <textarea
                value={rawSvg}
                onChange={(e) => setRawSvg(e.target.value)}
                rows={12}
                spellCheck={false}
                className="w-full rounded-xl border border-slate-900/10 bg-well-light p-3 font-mono text-xs text-slate-900 focus:border-blue-500 focus:outline-none dark:border-white/10 dark:bg-well-dark dark:text-slate-100"
              />
              <div className="flex flex-wrap items-center justify-between gap-3 pt-1">
                <div className="flex items-center gap-2 text-xs">
                  <span className="text-slate-500">
                    {locale === 'zh' ? '小数精度' : 'Precision'}:
                  </span>
                  <input
                    type="range"
                    min={1}
                    max={5}
                    value={svgPrecision}
                    onChange={(e) => setSvgPrecision(Number(e.target.value))}
                    className="zd-range w-24"
                  />
                  <span className="font-mono text-slate-700 dark:text-slate-200">{svgPrecision}</span>
                </div>
                <label className="flex cursor-pointer items-center gap-2 text-xs text-slate-600 dark:text-slate-300">
                  <input
                    type="checkbox"
                    checked={svgPretty}
                    onChange={(e) => setSvgPretty(e.target.checked)}
                    className="h-3.5 w-3.5 rounded text-blue-600"
                  />
                  <span>{locale === 'zh' ? '格式化缩进' : 'Pretty Print'}</span>
                </label>
              </div>
            </div>
          </div>

          <div className="space-y-4 lg:col-span-6">
            <div className="zd-panel space-y-3 p-4">
              <div className="flex flex-wrap items-center justify-between gap-2">
                <div className="flex items-center gap-2 font-mono text-xs">
                  <span className="font-sans font-semibold text-slate-700 dark:text-slate-200">
                    {locale === 'zh' ? '压缩后 SVG' : 'Optimized SVG'}
                  </span>
                  <span className="text-slate-500">{formatBytes(optSvgBytes)}</span>
                  {origSvgBytes > 0 && (
                    <span
                      className={`rounded px-1.5 py-0.5 text-[10px] font-bold ${
                        calcSavingsPercent(origSvgBytes, optSvgBytes) > 0
                          ? 'bg-emerald-500/15 text-emerald-700 dark:text-emerald-300'
                          : 'bg-slate-200 text-slate-600 dark:bg-slate-800 dark:text-slate-300'
                      }`}
                    >
                      {formatSavingsLabel(origSvgBytes, optSvgBytes)}
                    </span>
                  )}
                </div>

                <div className="flex items-center gap-1.5">
                  <button
                    type="button"
                    disabled={!optimizedSvg}
                    onClick={async () => {
                      let ok = false;
                      if (navigator.clipboard && typeof navigator.clipboard.writeText === 'function') {
                        try {
                          await navigator.clipboard.writeText(optimizedSvg);
                          ok = true;
                        } catch {
                          // Fallback below
                        }
                      }
                      if (!ok) {
                        try {
                          const ta = document.createElement('textarea');
                          ta.value = optimizedSvg;
                          ta.setAttribute('readonly', 'true');
                          ta.style.position = 'fixed';
                          ta.style.opacity = '0';
                          document.body.appendChild(ta);
                          ta.select();
                          ok = document.execCommand('copy');
                          document.body.removeChild(ta);
                        } catch {
                          ok = false;
                        }
                      }
                      if (ok) {
                        setCopiedSvg(true);
                        setTimeout(() => setCopiedSvg(false), 1800);
                      }
                    }}
                    className="inline-flex items-center gap-1 rounded-lg border border-slate-900/10 bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-700 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
                  >
                    {copiedSvg ? <Check className="h-3.5 w-3.5 text-emerald-500" /> : <Copy className="h-3.5 w-3.5" />}
                    <span>{copiedSvg ? t.common.copied : locale === 'zh' ? '复制代码' : 'Copy'}</span>
                  </button>
                  <button
                    type="button"
                    disabled={!optimizedSvg}
                    onClick={() =>
                      downloadBlob(
                        new Blob([optimizedSvg], { type: 'image/svg+xml' }),
                        `${getBaseName(svgFileName)}-min.svg`
                      )
                    }
                    className="inline-flex items-center gap-1 rounded-lg bg-emerald-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700"
                  >
                    <Download className="h-3.5 w-3.5" />
                    <span>.SVG</span>
                  </button>
                  <MobileSaveToVaultButton
                    sourceToolId="dev-assets"
                    compact
                    disabled={!optimizedSvg}
                    resetKey={`${svgFileName}-${optimizedSvg.length}-${svgPrecision}-${svgPretty}`}
                    labelZh="保存本地"
                    labelEn="Save"
                    getFiles={async () =>
                      optimizedSvg
                        ? [
                            {
                              blob: new Blob([optimizedSvg], { type: 'image/svg+xml' }),
                              filename: `${getBaseName(svgFileName)}-min.svg`,
                            },
                          ]
                        : []
                    }
                  />
                </div>
              </div>

              {svgError ? (
                <div className="rounded-xl border border-rose-500/30 bg-rose-500/[0.07] p-3 text-xs text-rose-700 dark:text-rose-300">
                  {svgError}
                </div>
              ) : (
                <>
                  <div className="checkerboard flex h-36 items-center justify-center overflow-hidden rounded-xl border border-slate-900/[0.07] p-4 dark:border-white/[0.07]">
                    {optimizedSvg && (
                      <img
                        src={`data:image/svg+xml;charset=utf-8,${encodeURIComponent(optimizedSvg)}`}
                        alt="Optimized SVG Preview"
                        className="max-h-28 max-w-full object-contain"
                      />
                    )}
                  </div>
                  <textarea
                    readOnly
                    value={optimizedSvg}
                    rows={7}
                    className="w-full rounded-xl border border-slate-900/10 bg-well-light p-3 font-mono text-xs text-slate-700 dark:border-white/10 dark:bg-well-dark dark:text-slate-300"
                  />
                </>
              )}
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
