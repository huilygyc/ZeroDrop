import { useCallback, useEffect, useRef, useState } from 'react';
import {
  Check,
  Copy,
  Download,
  FileText,
  RefreshCw,
  ScanText,
  Sparkles,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import { openPdfForRender, renderPdfPageToCanvas } from '../../lib/pdf';
import { downloadBlob, formatBytes, getBaseName } from '../../lib/format';
import { FileDropArea } from '../../components/FileDropArea';
import { ProgressBar } from '../../components/ProgressBar';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';

const OCR_LANGUAGES = [
  { id: 'eng+chi_sim', label: 'EN + 简体中文' },
  { id: 'chi_sim', label: '简体中文' },
  { id: 'eng', label: 'English' },
  { id: 'jpn', label: '日本語' },
] as const;

export default function LocalOcrTool({
  initialFiles,
  onConsumeInitialFiles,
}: ToolComponentProps) {
  const { locale, t } = useLanguage();
  const [file, setFile] = useState<File | null>(null);
  const [previewUrl, setPreviewUrl] = useState<string | null>(null);
  const [isPdf, setIsPdf] = useState(false);
  const [ocrLang, setOcrLang] = useState<string>(locale === 'zh' ? 'eng+chi_sim' : 'eng');

  const [running, setRunning] = useState(false);
  const [progress, setProgress] = useState(0);
  const [statusLabel, setStatusLabel] = useState('');
  const [extractedText, setExtractedText] = useState('');
  const [copied, setCopied] = useState(false);
  const [error, setError] = useState<string | null>(null);

  const previewUrlRef = useRef<string | null>(null);

  useUnmountCleanup(() => {
    if (previewUrlRef.current) URL.revokeObjectURL(previewUrlRef.current);
  });

  const loadFiles = useCallback(async (incoming: File[]) => {
    const f = incoming[0];
    if (!f) return;
    setError(null);
    setExtractedText('');
    setProgress(0);

    const pdf = f.type === 'application/pdf' || f.name.toLowerCase().endsWith('.pdf');
    setFile(f);
    setIsPdf(pdf);

    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }

    if (pdf) {
      try {
        const bytes = new Uint8Array(await f.arrayBuffer());
        const doc = await openPdfForRender(bytes);
        const { canvas } = await renderPdfPageToCanvas(doc, 1, 1.2);
        await doc.destroy();
        setPreviewUrl(canvas.toDataURL('image/png'));
      } catch (err) {
        setError(err instanceof Error ? err.message : String(err));
      }
    } else {
      const url = URL.createObjectURL(f);
      previewUrlRef.current = url;
      setPreviewUrl(url);
    }
  }, []);

  useInitialFiles(initialFiles, onConsumeInitialFiles, (files) => {
    void loadFiles(files);
  });

  // Ctrl+V / ⌘V instant screenshot paste!
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      const target = e.target as HTMLElement | null;
      if (target && (target.tagName === 'TEXTAREA' || target.tagName === 'INPUT')) return;
      for (const item of Array.from(e.clipboardData?.items || [])) {
        if (item.kind === 'file' && item.type.startsWith('image/')) {
          const f = item.getAsFile();
          if (f) {
            void loadFiles([f]);
            break;
          }
        }
      }
    };
    window.addEventListener('paste', onPaste);
    return () => window.removeEventListener('paste', onPaste);
  }, [loadFiles]);

  const runOcr = async () => {
    if (!file) return;
    setRunning(true);
    setError(null);
    setProgress(4);
    setStatusLabel(
      locale === 'zh'
        ? '正在加载本地 OCR 引擎与语言包（首次缓存后断网可用）...'
        : 'Loading local OCR engine & language data (cached once for offline use)...'
    );

    let worker: Awaited<ReturnType<typeof import('tesseract.js')['createWorker']>> | null = null;
    try {
      const { createWorker } = await import('tesseract.js');

      const sources: Array<{ label: string; input: File | HTMLCanvasElement }> = [];
      if (isPdf) {
        const bytes = new Uint8Array(await file.arrayBuffer());
        const doc = await openPdfForRender(bytes);
        const maxPages = Math.min(doc.numPages, 20);
        for (let p = 1; p <= maxPages; p++) {
          const { canvas } = await renderPdfPageToCanvas(doc, p, 2);
          sources.push({ label: `Page ${p}/${maxPages}`, input: canvas });
        }
        await doc.destroy();
      } else {
        sources.push({ label: file.name, input: file });
      }

      let currentIndex = 0;
      worker = await createWorker(ocrLang, 1, {
        logger: (m) => {
          if (m.status === 'recognizing text') {
            const pageBase = (currentIndex / sources.length) * 100;
            const pageSlice = (1 / sources.length) * 100;
            setProgress(Math.max(5, Math.min(99, Math.round(pageBase + m.progress * pageSlice))));
            setStatusLabel(
              locale === 'zh'
                ? `正在本地识别文字 (${currentIndex + 1}/${sources.length})...`
                : `Recognizing text locally (${currentIndex + 1}/${sources.length})...`
            );
          } else if (m.status) {
            setStatusLabel(
              locale === 'zh'
                ? `加载本地语言模型：${m.status}...`
                : `Preparing local OCR model: ${m.status}...`
            );
          }
        },
      });

      const chunks: string[] = [];
      for (let i = 0; i < sources.length; i++) {
        currentIndex = i;
        const { data } = await worker.recognize(sources[i].input);
        const text = (data.text || '').trim();
        if (sources.length > 1) {
          chunks.push(`--- ${sources[i].label} ---\n${text}`);
        } else {
          chunks.push(text);
        }
      }

      setExtractedText(chunks.join('\n\n'));
      setProgress(100);
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      if (worker) {
        try {
          await worker.terminate();
        } catch {
          // ignore
        }
      }
      setRunning(false);
    }
  };

  const handleCopyText = async () => {
    if (!extractedText) return;
    try {
      await navigator.clipboard.writeText(extractedText);
      setCopied(true);
      setTimeout(() => setCopied(false), 1800);
    } catch {
      // ignore
    }
  };

  const handleDownloadTxt = () => {
    if (!extractedText || !file) return;
    downloadBlob(
      new Blob([extractedText], { type: 'text/plain;charset=utf-8' }),
      `${getBaseName(file.name)}-ocr.txt`
    );
  };

  const handleReset = () => {
    if (previewUrlRef.current) {
      URL.revokeObjectURL(previewUrlRef.current);
      previewUrlRef.current = null;
    }
    setFile(null);
    setPreviewUrl(null);
    setExtractedText('');
    setError(null);
    setProgress(0);
  };

  if (!file) {
    return (
      <div className="mx-auto max-w-3xl">
        <FileDropArea
          accept="image/png,image/jpeg,image/webp,application/pdf,.pdf"
          onFiles={(f) => void loadFiles(f)}
          title={
            locale === 'zh'
              ? '拖入图片/扫描 PDF，或直接按 Ctrl+V / ⌘V 粘贴截图'
              : 'Drop an image or scanned PDF, or press Ctrl+V / ⌘V to paste a screenshot'
          }
          subtitle={
            locale === 'zh'
              ? '基于本地 Tesseract WASM 引擎识别中/英/日文，首次下载语言包缓存后完全断网可用'
              : 'Powered by local Tesseract.js WebAssembly OCR (English, Chinese, Japanese) — zero cloud upload'
          }
        />
      </div>
    );
  }

  return (
    <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
      {/* Left Source Image / PDF Preview */}
      <div className="space-y-4 lg:col-span-5">
        <div className="zd-panel space-y-4 p-4 sm:p-5">
          <div className="flex items-center justify-between gap-2">
            <div className="min-w-0">
              <p className="truncate text-sm font-semibold text-slate-900 dark:text-white">
                {file.name}
              </p>
              <p className="font-mono text-xs text-slate-500">
                {formatBytes(file.size)} {isPdf ? '· PDF' : ''}
              </p>
            </div>
            <button
              type="button"
              disabled={running}
              onClick={handleReset}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-900/[0.08] bg-well-light px-2.5 py-1.5 text-xs font-medium text-slate-600 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-300"
            >
              <RefreshCw className="h-3.5 w-3.5" />
              <span>{t.common.reset}</span>
            </button>
          </div>

          {previewUrl && (
            <div className="flex max-h-[340px] items-center justify-center overflow-hidden rounded-xl border border-slate-900/[0.07] bg-well-light p-2 dark:border-white/[0.07] dark:bg-well-dark">
              <img
                src={previewUrl}
                alt="OCR source"
                className="max-h-[320px] max-w-full rounded object-contain"
              />
            </div>
          )}

          {/* Language Picker */}
          <div>
            <p className="mb-2 text-xs font-semibold text-slate-700 dark:text-slate-200">
              {locale === 'zh' ? '识别语言' : 'Recognition Language'}
            </p>
            <div className="grid grid-cols-2 gap-1.5">
              {OCR_LANGUAGES.map((lang) => (
                <button
                  key={lang.id}
                  type="button"
                  disabled={running}
                  onClick={() => setOcrLang(lang.id)}
                  className={`rounded-lg border px-2.5 py-2 text-xs font-medium transition-colors ${
                    ocrLang === lang.id
                      ? 'border-blue-600 bg-blue-600 text-white'
                      : 'border-slate-900/[0.08] bg-well-light text-slate-700 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                  }`}
                >
                  {lang.label}
                </button>
              ))}
            </div>
          </div>

          <button
            type="button"
            disabled={running}
            onClick={() => void runOcr()}
            className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-3 text-sm font-semibold text-white shadow-sm hover:bg-blue-700 disabled:opacity-50"
          >
            <ScanText className="h-4 w-4" />
            <span>{locale === 'zh' ? '开始本地文字识别' : 'Extract Text Locally'}</span>
          </button>

          {running && (
            <div className="rounded-xl border border-blue-500/20 bg-blue-500/[0.05] p-3.5">
              <ProgressBar percent={progress} label={statusLabel} />
            </div>
          )}

          {error && (
            <div className="rounded-xl border border-rose-500/30 bg-rose-500/[0.07] p-3 text-xs text-rose-700 dark:text-rose-300">
              {error}
            </div>
          )}
        </div>
      </div>

      {/* Right Extracted Text Editor */}
      <div className="lg:col-span-7">
        <div className="zd-panel flex h-full flex-col p-4 sm:p-5">
          <div className="mb-3 flex flex-wrap items-center justify-between gap-2">
            <div className="flex items-center gap-2">
              <FileText className="h-4 w-4 text-blue-500" />
              <span className="text-xs font-semibold text-slate-900 dark:text-white">
                {locale === 'zh' ? '识别结果（可直接编辑）' : 'Extracted Text (Editable)'}
              </span>
              {extractedText && (
                <span className="rounded-md bg-slate-100 px-2 py-0.5 font-mono text-[11px] text-slate-600 dark:bg-white/10 dark:text-slate-300">
                  {extractedText.length} {locale === 'zh' ? '字' : 'chars'}
                </span>
              )}
            </div>

            <div className="flex items-center gap-2">
              <button
                type="button"
                disabled={!extractedText}
                onClick={() => void handleCopyText()}
                className="inline-flex items-center gap-1.5 rounded-xl border border-slate-900/[0.08] bg-well-light px-3 py-1.5 text-xs font-medium text-slate-700 hover:bg-slate-200/70 disabled:opacity-40 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
              >
                {copied ? (
                  <>
                    <Check className="h-3.5 w-3.5 text-emerald-500" />
                    <span>{t.common.copied}</span>
                  </>
                ) : (
                  <>
                    <Copy className="h-3.5 w-3.5" />
                    <span>{locale === 'zh' ? '复制全文' : 'Copy Text'}</span>
                  </>
                )}
              </button>
              <button
                type="button"
                disabled={!extractedText}
                onClick={handleDownloadTxt}
                className="inline-flex items-center gap-1.5 rounded-xl bg-emerald-600 px-3.5 py-1.5 text-xs font-semibold text-white hover:bg-emerald-700 disabled:opacity-40"
              >
                <Download className="h-3.5 w-3.5" />
                <span>.TXT</span>
              </button>
            </div>
          </div>

          {extractedText ? (
            <textarea
              value={extractedText}
              onChange={(e) => setExtractedText(e.target.value)}
              rows={18}
              className="min-h-[380px] w-full flex-1 resize-y rounded-xl border border-slate-900/10 bg-well-light p-4 font-sans text-sm leading-relaxed text-slate-900 focus:border-blue-500 focus:outline-none dark:border-white/10 dark:bg-well-dark dark:text-slate-100"
            />
          ) : (
            <div className="flex min-h-[380px] flex-1 flex-col items-center justify-center rounded-xl border border-dashed border-slate-900/10 bg-well-light/50 p-8 text-center dark:border-white/10 dark:bg-well-dark/50">
              <Sparkles className="mb-2.5 h-7 w-7 text-slate-400" />
              <p className="text-xs font-medium text-slate-600 dark:text-slate-300">
                {locale === 'zh'
                  ? '点击左侧「开始本地文字识别」提取文本'
                  : 'Click "Extract Text Locally" on the left to run OCR'}
              </p>
            </div>
          )}
        </div>
      </div>
    </div>
  );
}
