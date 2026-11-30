import React, { useRef, useState } from 'react';
import { UploadCloud } from 'lucide-react';
import { useLanguage } from '../i18n/LanguageContext';

interface FileDropAreaProps {
  accept: string;
  multiple?: boolean;
  onFiles: (files: File[]) => void;
  title?: string;
  subtitle?: string;
  compact?: boolean;
}

export function FileDropArea({
  accept,
  multiple = false,
  onFiles,
  title,
  subtitle,
  compact = false,
}: FileDropAreaProps) {
  const { t } = useLanguage();
  const inputRef = useRef<HTMLInputElement>(null);
  const [dragging, setDragging] = useState(false);

  const handleDragOver = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragging(true);
  };

  const handleDragLeave = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragging(false);
  };

  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    e.stopPropagation();
    setDragging(false);
    const files = Array.from(e.dataTransfer.files);
    if (files.length > 0) {
      onFiles(multiple ? files : [files[0]]);
    }
  };

  const handleChange = (e: React.ChangeEvent<HTMLInputElement>) => {
    const files = Array.from(e.target.files || []);
    if (files.length > 0) {
      onFiles(multiple ? files : [files[0]]);
    }
    e.target.value = '';
  };

  return (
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
      onDragOver={handleDragOver}
      onDragLeave={handleDragLeave}
      onDrop={handleDrop}
      className={`group relative flex cursor-pointer flex-col items-center justify-center rounded-2xl border border-dashed text-center transition-all duration-200 ${
        compact ? 'px-5 py-6' : 'px-6 py-14 sm:py-16'
      } ${
        dragging
          ? 'border-blue-500 bg-blue-500/[0.06] dark:border-blue-400 dark:bg-blue-500/[0.1]'
          : 'border-slate-300 bg-well-light/70 hover:border-blue-500/60 hover:bg-blue-500/[0.03] dark:border-white/15 dark:bg-well-dark/80 dark:hover:border-blue-400/50 dark:hover:bg-blue-500/[0.05]'
      }`}
    >
      <input
        ref={inputRef}
        type="file"
        accept={accept}
        multiple={multiple}
        onChange={handleChange}
        className="hidden"
      />
      <div
        className={`flex items-center justify-center rounded-xl border border-slate-900/[0.08] bg-white text-slate-700 shadow-sm transition-transform duration-200 group-hover:-translate-y-0.5 dark:border-white/10 dark:bg-[#171A21] dark:text-slate-200 ${
          compact ? 'mb-2.5 h-10 w-10' : 'mb-4 h-12 w-12'
        }`}
      >
        <UploadCloud className={compact ? 'h-5 w-5 text-blue-600 dark:text-blue-400' : 'h-6 w-6 text-blue-600 dark:text-blue-400'} />
      </div>
      <p className={`font-display font-semibold text-slate-900 dark:text-white ${compact ? 'text-sm' : 'text-base'}`}>
        {title || t.common.dropOrClick}
      </p>
      {subtitle && (
        <p className="mt-1.5 max-w-md text-xs text-slate-500 dark:text-slate-400">{subtitle}</p>
      )}
    </div>
  );
}
