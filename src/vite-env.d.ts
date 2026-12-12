/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

export interface DesktopIncomingFile {
  name: string;
  mime: string;
  data?: Uint8Array;
  url?: string;
  size?: number;
  sourcePath?: string;
}

export interface DesktopDownloadInfo {
  filename: string;
  savedPath: string;
}

export interface DesktopFFmpegInput {
  name: string;
  /** Zero-copy native OS file path from Electron webUtils.getPathForFile(file). */
  sourcePath?: string;
  /** True when the input blob was streamed to local HTTP /__ff-in/:taskId/:name. */
  uploaded?: boolean;
  /** Inline bytes only for tiny (< 2 MB) synthetic blobs like concat_list.txt. */
  data?: Uint8Array;
}

export interface DesktopFFmpegPayload {
  taskId: string;
  inputs: DesktopFFmpegInput[];
  args: string[];
  /** Optional ordered fallback argument lists tried silently if primary GPU args fail. */
  fallbackArgs?: string[][];
  outputName: string;
  outputMime?: string;
}

export interface DesktopHardwareEncoder {
  id: 'h264_nvenc' | 'h264_amf' | 'h264_qsv' | 'h264_mf' | 'h264_videotoolbox' | 'h264_vaapi';
  vendor: 'nvidia' | 'amd' | 'intel' | 'windows' | 'apple' | 'vaapi';
  discrete: boolean;
  label: string;
  labelZh: string;
}

export interface DesktopFFmpegCapabilities {
  cpuThreads: number;
  encoders: DesktopHardwareEncoder[];
  recommended: DesktopHardwareEncoder['id'] | null;
}

export interface DesktopFFmpegProgressStats {
  percent: number;
  speed: number | null;
  etaSec: number | null;
  attemptIndex: number;
}

export interface DesktopFFmpegResult {
  token: string;
  url: string;
  size: number;
  mime: string;
  attemptIndex?: number;
}

export interface ZeroDropDesktopBridge {
  isDesktop: boolean;
  platform: string;
  appVersion: string;
  hasBundledFFmpeg: boolean;
  hasNativeFFmpeg: boolean;
  hasBundledOcr: boolean;
  getPathForFile?: (file: File) => string;
  getSettings: () => Promise<{ quickSave: boolean }>;
  setQuickSave: (enabled: boolean) => Promise<{ quickSave: boolean }>;
  showItemInFolder: (filePath: string) => Promise<void>;
  notifyReady: () => void;
  onOpenFiles: (callback: (files: DesktopIncomingFile[]) => void) => () => void;
  onDownloadComplete: (callback: (info: DesktopDownloadInfo) => void) => () => void;
  getNativeFFmpegCapabilities?: () => Promise<DesktopFFmpegCapabilities>;
  runNativeFFmpeg: (
    payload: DesktopFFmpegPayload,
    onProgress?: (percent: number) => void,
    onStats?: (stats: DesktopFFmpegProgressStats) => void
  ) => Promise<DesktopFFmpegResult | Uint8Array>;
  cancelNativeFFmpeg: (taskId: string) => Promise<void>;
  saveNativeFFmpegOutput?: (
    token: string,
    filename: string
  ) => Promise<{ canceled: boolean; savedPath?: string }>;
  releaseNativeFFmpegOutput?: (token: string) => Promise<void>;
}

declare global {
  interface Window {
    zeroDropDesktop?: ZeroDropDesktopBridge;
  }
}

export {};
