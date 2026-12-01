import React from 'react';
import { AlertTriangle, ArrowLeft, RotateCcw } from 'lucide-react';

interface ToolErrorBoundaryProps {
  resetKey: string;
  locale: 'en' | 'zh';
  onBack: () => void;
  children: React.ReactNode;
}

interface ToolErrorBoundaryState {
  hasError: boolean;
  errorMessage: string;
}

export class ToolErrorBoundary extends React.Component<
  ToolErrorBoundaryProps,
  ToolErrorBoundaryState
> {
  constructor(props: ToolErrorBoundaryProps) {
    super(props);
    this.state = { hasError: false, errorMessage: '' };
  }

  static getDerivedStateFromError(error: Error): ToolErrorBoundaryState {
    return {
      hasError: true,
      errorMessage: error?.message || String(error || 'Unknown render error'),
    };
  }

  componentDidUpdate(prevProps: ToolErrorBoundaryProps) {
    if (prevProps.resetKey !== this.props.resetKey && this.state.hasError) {
      this.setState({ hasError: false, errorMessage: '' });
    }
  }

  handleRetry = () => {
    this.setState({ hasError: false, errorMessage: '' });
  };

  render() {
    if (this.state.hasError) {
      const isZh = this.props.locale === 'zh';
      return (
        <div className="zd-panel mx-auto max-w-xl p-6 text-center sm:p-8">
          <div className="mx-auto mb-4 flex h-12 w-12 items-center justify-center rounded-2xl bg-amber-500/12 text-amber-600 dark:text-amber-400">
            <AlertTriangle className="h-6 w-6" />
          </div>
          <h2 className="font-display text-base font-bold text-slate-900 dark:text-white sm:text-lg">
            {isZh ? '该工具遇到意外渲染异常' : 'This tool encountered an unexpected error'}
          </h2>
          <p className="mt-2 text-xs leading-relaxed text-slate-600 dark:text-slate-400">
            {isZh
              ? '可能是图片分辨率过大或设备图形内存紧张导致。您的文件仍保留在本地，可点击下方重试或返回首页。'
              : 'This can happen with ultra-large files or tight graphics memory. Your files remain local — retry or return home below.'}
          </p>
          {this.state.errorMessage && (
            <pre className="mt-4 max-h-28 overflow-auto rounded-xl border border-slate-900/[0.08] bg-well-light p-3 text-left font-mono text-[11px] text-rose-600 dark:border-white/[0.08] dark:bg-[#0F1116] dark:text-rose-400">
              {this.state.errorMessage}
            </pre>
          )}
          <div className="mt-5 flex flex-wrap items-center justify-center gap-2.5">
            <button
              type="button"
              onClick={this.handleRetry}
              className="inline-flex items-center gap-1.5 rounded-xl bg-blue-600 px-4 py-2 text-xs font-semibold text-white hover:bg-blue-700 dark:bg-blue-500 dark:hover:bg-blue-600"
            >
              <RotateCcw className="h-3.5 w-3.5" />
              <span>{isZh ? '重新加载工具' : 'Retry Tool'}</span>
            </button>
            <button
              type="button"
              onClick={this.props.onBack}
              className="inline-flex items-center gap-1.5 rounded-xl border border-slate-900/[0.08] bg-well-light px-4 py-2 text-xs font-medium text-slate-700 hover:bg-slate-200/70 dark:border-white/10 dark:bg-[#1A1D24] dark:text-slate-200"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              <span>{isZh ? '返回首页' : 'Back to Home'}</span>
            </button>
          </div>
        </div>
      );
    }

    return this.props.children;
  }
}
