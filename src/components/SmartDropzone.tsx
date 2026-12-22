import React, { useEffect, useMemo, useRef, useState } from 'react';
import {
  ArrowRight,
  FileAudio,
  FileText,
  Film,
  Image as ImageIcon,
  Sparkles,
  Upload,
  X,
} from 'lucide-react';
import { matchToolsForFiles } from '../tools/registry';
import type { ToolDefinition } from '../types/tool';
import { useLanguage } from '../i18n/LanguageContext';
import { formatBytes, getFileExtension, replaceTemplate } from '../lib/format';

interface SmartDropzoneProps {
  onLaunchTool: (tool: ToolDefinition, files: File[]) => void;
  externalFiles?: File[];
  onConsumeExternalFiles?: () => void;
  pinnedIds?: Set<string>;
  onFilesChange?: (files: File[]) => void;
}

export function SmartDropzone({
  onLaunchTool,
  externalFiles,
  onConsumeExternalFiles,
  pinnedIds,
  onFilesChange,
}: SmartDropzoneProps) {
  const { t, locale } = useLanguage();
  const [dragging, setDragging] = useState(false);
  const [droppedFiles, setDroppedFiles] = useState<File[]>([]);
  const [previewThumb, setPreviewThumb] = useState<string | null>(null);
  const [pastedNotice, setPastedNotice] = useState(false);
  const inputRef = useRef<HTMLInputElement>(null);
  const pasteTimerRef = useRef<number | null>(null);

  const matchedTools = useMemo(
    () => matchToolsForFiles(droppedFiles, pinnedIds),
    [droppedFiles, pinnedIds]
  );

  useEffect(() => {
    onFilesChange?.(droppedFiles);
  }, [droppedFiles, onFilesChange]);

  // Accept files opened via Electron CLI / drag onto desktop icon
  useEffect(() => {
    if (externalFiles && externalFiles.length > 0) {
      setDroppedFiles(externalFiles);
      onConsumeExternalFiles?.();
    }
  }, [externalFiles, onConsumeExternalFiles]);

  // Generate instant thumbnail if primary dropped file is an image (including octet-stream AVIF/WebP!)
  useEffect(() => {
    if (droppedFiles.length === 0) {
      setPreviewThumb(null);
      return;
    }
    const primary = droppedFiles[0];
    const ext = getFileExtension(primary.name);
    const imgExts: Record<string, string> = {
      png: 'image/png',
      jpg: 'image/jpeg',
      jpeg: 'image/jpeg',
      webp: 'image/webp',
      avif: 'image/avif',
      bmp: 'image/bmp',
      gif: 'image/gif',
      svg: 'image/svg+xml',
      ico: 'image/x-icon',
    };
    if (primary.type.startsWith('image/') || ext in imgExts) {
      const blob =
        !primary.type || primary.type === 'application/octet-stream'
          ? new Blob([primary], { type: imgExts[ext] || 'image/png' })
          : primary;
      const url = URL.createObjectURL(blob);
      setPreviewThumb(url);
      return () => URL.revokeObjectURL(url);
    }
    setPreviewThumb(null);
  }, [droppedFiles]);

  // Global clipboard paste (Ctrl+V / ⌘V) directly on homepage
  useEffect(() => {
    const onPaste = (e: ClipboardEvent) => {
      if (document.querySelector('[role="dialog"][aria-modal="true"]')) return;
      const target = e.target as HTMLElement | null;
      if (
        target &&
        (target.tagName === 'INPUT' || target.tagName === 'TEXTAREA' || target.isContentEditable)
      ) {
        return;
      }
      const files: File[] = [];
      for (const item of Array.from(e.clipboardData?.items || [])) {
        if (item.kind === 'file') {
          const f = item.getAsFile();
          if (f) files.push(f);
        }
      }
      if (files.length > 0) {
        setDroppedFiles(files);
        setPastedNotice(true);
        if (pasteTimerRef.current !== null) {
          window.clearTimeout(pasteTimerRef.current);
        }
        pasteTimerRef.current = window.setTimeout(() => {
          pasteTimerRef.current = null;
          setPastedNotice(false);
        }, 2600);
      }
    };
    window.addEventListener('paste', onPaste);
    return () => {
      window.removeEventListener('paste', onPaste);
      if (pasteTimerRef.current !== null) {
        window.clearTimeout(pasteTimerRef.current);
      }
    };
  }, []);

  const handleFiles = (files: File[]) => {
    if (files.length > 0) {
      setDroppedFiles(files);
    }
  };

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    if (!e.currentTarget.contains(e.relatedTarget as Node)) {
      setDragging(false);
    }
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragging(false);
    const files = Array.from(e.dataTransfer.files);
    handleFiles(files);
  };

  const totalSize = droppedFiles.reduce((acc, f) => acc + f.size, 0);
  const primaryFile = droppedFiles[0];
  const primaryExt = primaryFile ? getFileExtension(primaryFile.name).toUpperCase() : '';

  const renderPrimaryFileIcon = () => {
    if (previewThumb) {
      return (
        <img
          src={previewThumb}
          alt=""
          className="h-12 w-12 shrink-0 rounded-xl border border-slate-900/10 object-cover dark:border-white/10"
        />
      );
    }
    if (primaryFile?.type.startsWith('video/')) {
      return (
        <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-blue-500/12 text-blue-600 dark:text-blue-400">
          <Film className="h-6 w-6" />
        </div>
      );
    }
    if (
      primaryFile?.type.startsWith('audio/') ||
      ['MP3', 'WAV', 'FLAC', 'M4A', 'OGG', 'OPUS', 'AAC', 'WMA', 'AIFF', 'AIF', 'AMR', 'MKA'].includes(primaryExt)
    ) {
      return (
        <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-violet-500/12 text-violet-600 dark:text-violet-400">
          <FileAudio className="h-6 w-6" />
        </div>
      );
    }
    if (primaryFile?.type === 'application/pdf' || primaryExt === 'PDF') {
      return (
        <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-rose-500/12 text-rose-600 dark:text-rose-400">
          <FileText className="h-6 w-6" />
        </div>
      );
    }
    return (
      <div className="flex h-12 w-12 shrink-0 items-center justify-center rounded-xl bg-slate-200 text-slate-600 dark:bg-white/10 dark:text-slate-300">
        <ImageIcon className="h-6 w-6" />
      </div>
    );
  };

  return (
    <div
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={`relative mx-auto w-full max-w-3xl overflow-hidden rounded-3xl border transition-all duration-200 ${
        dragging
          ? 'scale-[1.01] border-blue-500 bg-blue-500/[0.06] shadow-lens-light dark:border-blue-400 dark:bg-blue-500/[0.09] dark:shadow-lens-dark'
          : 'border-slate-900/[0.09] bg-white shadow-lens-light dark:border-white/[0.09] dark:bg-[#13151A] dark:shadow-lens-dark'
      }`}
    >
      {/* Signature Precision Optical Corner Reticles */}
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute left-3.5 top-3.5 h-3.5 w-3.5 rounded-tl-md border-l-2 border-t-2 transition-colors ${
          dragging || droppedFiles.length > 0
            ? 'border-emerald-500'
            : 'border-slate-300 dark:border-white/15'
        }`}
      />
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute right-3.5 top-3.5 h-3.5 w-3.5 rounded-tr-md border-r-2 border-t-2 transition-colors ${
          dragging || droppedFiles.length > 0
            ? 'border-emerald-500'
            : 'border-slate-300 dark:border-white/15'
        }`}
      />
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute bottom-3.5 left-3.5 h-3.5 w-3.5 rounded-bl-md border-b-2 border-l-2 transition-colors ${
          dragging || droppedFiles.length > 0
            ? 'border-emerald-500'
            : 'border-slate-300 dark:border-white/15'
        }`}
      />
      <span
        aria-hidden="true"
        className={`pointer-events-none absolute bottom-3.5 right-3.5 h-3.5 w-3.5 rounded-br-md border-b-2 border-r-2 transition-colors ${
          dragging || droppedFiles.length > 0
            ? 'border-emerald-500'
            : 'border-slate-300 dark:border-white/15'
        }`}
      />

      <input
        ref={inputRef}
        type="file"
        multiple
        accept="image/*,.avif,.svg,.ico,video/*,.mkv,.flv,.ts,audio/*,application/pdf,.pdf,.txt,.epub,.mobi,.azw,.azw3,.prc,.docx,.xlsx,.pptx,.html,.htm,.md,.markdown,.csv,.tsv,.json,.xml,.rtf,.yaml,.yml,.sql,.log"
        onChange={(e) => {
          const files = Array.from(e.target.files || []);
          handleFiles(files);
          e.target.value = '';
        }}
        className="hidden"
      />

      {droppedFiles.length === 0 ? (
        /* Idle / Dragging Drop Lens State */
        <div
          role="button"
          tabIndex={0}
          onClick={() => inputRef.current?.click()}
          onKeyDown={(e) => {
            if (e.key === 'Enter' || e.key === ' ') {
              e.preventDefault();
              inputRef.current?.click();
            }
          }}
          className="group flex cursor-pointer flex-col items-center justify-center px-5 py-7 text-center sm:px-10 sm:py-12"
        >
          <div
            className={`mb-3 flex h-10 w-10 items-center justify-center rounded-2xl border transition-all duration-200 sm:mb-4 sm:h-12 sm:w-12 ${
              dragging
                ? 'scale-110 border-blue-500/40 bg-blue-600 text-white shadow-lg shadow-blue-600/25'
                : 'border-slate-900/[0.08] bg-well-light text-slate-700 group-hover:-translate-y-0.5 group-hover:border-blue-500/30 group-hover:text-blue-600 dark:border-white/10 dark:bg-well-dark dark:text-slate-200 dark:group-hover:text-blue-400'
            }`}
          >
            <Upload className="h-5 w-5" />
          </div>

          <p className="font-display text-sm font-bold text-slate-900 dark:text-white sm:text-lg">
            {dragging ? t.home.dropActive : t.home.dropTitle}
          </p>

          <p className="mt-1 flex flex-wrap items-center justify-center gap-1.5 text-[11px] text-slate-500 dark:text-slate-400 sm:mt-1.5 sm:text-xs">
            <span className="sm:hidden">
              {locale === 'zh' ? '点击选择手机相册或本地文件' : 'Tap to pick photos or files'}
            </span>
            <span className="hidden sm:inline">{t.home.dropSubtitle}</span>
            <kbd className="hidden rounded border border-slate-300/80 bg-well-light px-1.5 py-0.5 font-mono text-[10px] font-medium text-slate-700 dark:border-white/15 dark:bg-well-dark dark:text-slate-300 sm:inline">
              Ctrl+V / ⌘V
            </kbd>
          </p>

          <div className="mt-5 hidden flex-wrap items-center justify-center gap-2 font-mono text-[11px] text-slate-500 dark:text-slate-400 sm:flex">
            {['PNG · JPG · WEBP · SVG', 'MP4 · MOV · MP3 · FLAC', 'PDF'].map((pill) => (
              <span
                key={pill}
                className="rounded-full border border-slate-900/[0.07] bg-well-light/80 px-2.5 py-1 dark:border-white/[0.07] dark:bg-well-dark"
              >
                {pill}
              </span>
            ))}
          </div>
        </div>
      ) : (
        /* Smart Action Launcher State — File Inspected! */
        <div className="animate-fade-up p-6 sm:p-7">
          <div className="flex flex-wrap items-center justify-between gap-3 border-b border-slate-900/[0.07] pb-4 dark:border-white/[0.07]">
            <div className="flex min-w-0 items-center gap-3.5">
              {renderPrimaryFileIcon()}
              <div className="min-w-0 text-left">
                <div className="flex items-center gap-2">
                  <p className="truncate text-sm font-bold text-slate-900 dark:text-white">
                    {droppedFiles.length === 1
                      ? primaryFile.name
                      : `${primaryFile.name} +${droppedFiles.length - 1}`}
                  </p>
                  {primaryExt && (
                    <span className="rounded bg-blue-500/12 px-1.5 py-0.5 font-mono text-[10px] font-bold text-blue-700 dark:text-blue-300">
                      {primaryExt}
                    </span>
                  )}
                </div>
                <p className="mt-0.5 font-mono text-xs tabular-nums text-slate-500 dark:text-slate-400">
                  {formatBytes(totalSize)}
                  {pastedNotice ? ` · ${t.home.clipboardDetected}` : ''}
                </p>
              </div>
            </div>

            <button
              type="button"
              onClick={() => setDroppedFiles([])}
              className="inline-flex items-center gap-1 rounded-xl border border-slate-900/[0.08] bg-well-light px-3 py-1.5 text-xs font-medium text-slate-600 hover:bg-slate-200/70 dark:border-white/10 dark:bg-well-dark dark:text-slate-300"
            >
              <X className="h-3.5 w-3.5" />
              <span>{t.home.clearDropped}</span>
            </button>
          </div>

          <div className="mt-4">
            <div className="mb-3 flex items-center gap-1.5 text-xs font-semibold text-emerald-700 dark:text-emerald-400">
              <Sparkles className="h-3.5 w-3.5" />
              <span>
                {droppedFiles.length > 1
                  ? replaceTemplate(t.home.smartMatchedMulti, { count: droppedFiles.length })
                  : t.home.smartMatchedTitle}
              </span>
            </div>

            {matchedTools.length === 0 ? (
              <p className="rounded-xl bg-amber-500/10 p-3.5 text-xs text-amber-800 dark:text-amber-200">
                {t.home.smartNoMatch}
              </p>
            ) : (
              <div className="space-y-3">
                {/* Top 4 Primary Quick-Launch Actions */}
                <div className="grid grid-cols-1 gap-2.5 sm:grid-cols-2">
                  {matchedTools.slice(0, 4).map((tool, index) => {
                    const Icon = tool.icon;
                    return (
                      <button
                        key={tool.id}
                        type="button"
                        onClick={() => onLaunchTool(tool, droppedFiles)}
                        className={`group flex items-center justify-between gap-3 rounded-2xl border p-3.5 text-left transition-all ${
                          index === 0
                            ? 'border-blue-600 bg-blue-600 text-white shadow-md shadow-blue-600/20 hover:bg-blue-700 dark:border-blue-500 dark:bg-blue-500 dark:hover:bg-blue-600'
                            : 'border-slate-900/[0.09] bg-well-light/70 text-slate-900 hover:border-blue-500/50 hover:bg-blue-500/[0.06] dark:border-white/[0.09] dark:bg-well-dark dark:text-white dark:hover:border-blue-400/50 dark:hover:bg-blue-500/[0.1]'
                        }`}
                      >
                        <div className="flex min-w-0 items-center gap-3">
                          <div
                            className={`flex h-9 w-9 shrink-0 items-center justify-center rounded-xl ${
                              index === 0
                                ? 'bg-white/20 text-white'
                                : 'bg-white text-blue-600 shadow-sm dark:bg-[#1A1D24] dark:text-blue-400'
                            }`}
                          >
                            <Icon className="h-4 w-4" />
                          </div>
                          <div className="min-w-0">
                            <div className="truncate text-sm font-semibold">
                              {tool.shortAction[locale]}
                            </div>
                            <div
                              className={`truncate text-[11px] ${
                                index === 0
                                  ? 'text-blue-100'
                                  : 'text-slate-500 dark:text-slate-400'
                              }`}
                            >
                              {tool.name[locale]}
                            </div>
                          </div>
                        </div>
                        <ArrowRight
                          className={`h-4 w-4 shrink-0 transition-transform group-hover:translate-x-0.5 ${
                            index === 0 ? 'text-white' : 'text-slate-400 group-hover:text-blue-600 dark:group-hover:text-blue-400'
                          }`}
                        />
                      </button>
                    );
                  })}
                </div>

                {/* All Remaining Compatible Tools (Zero Hidden Tools!) */}
                {matchedTools.length > 4 && (
                  <div className="border-t border-slate-900/[0.06] pt-3 dark:border-white/[0.06]">
                    <p className="mb-2 text-left text-[11px] font-medium text-slate-500 dark:text-slate-400">
                      {locale === 'zh'
                        ? `更多可用工具（共 ${matchedTools.length - 4} 个，点选即带入文件，或直接点击下方任意卡片）`
                        : `More compatible tools (${matchedTools.length - 4}) — click any to open with this file`}
                    </p>
                    <div className="flex flex-wrap gap-1.5">
                      {matchedTools.slice(4).map((tool) => {
                        const Icon = tool.icon;
                        return (
                          <button
                            key={tool.id}
                            type="button"
                            onClick={() => onLaunchTool(tool, droppedFiles)}
                            className="inline-flex items-center gap-1.5 rounded-xl border border-slate-900/[0.08] bg-well-light/80 px-2.5 py-1.5 text-xs font-medium text-slate-700 transition-colors hover:border-blue-500/45 hover:bg-blue-500/[0.07] hover:text-blue-700 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-200 dark:hover:border-blue-400/45 dark:hover:text-blue-300"
                          >
                            <Icon className="h-3.5 w-3.5 shrink-0 text-blue-500" />
                            <span>{tool.shortAction[locale]}</span>
                          </button>
                        );
                      })}
                    </div>
                  </div>
                )}
              </div>
            )}
          </div>
        </div>
      )}
    </div>
  );
}
