/// <reference types="vite/client" />
/// <reference types="vite-plugin-pwa/client" />

export interface DesktopIncomingFile {
  name: string;
  mime: string;
  data: Uint8Array;
}

export interface DesktopDownloadInfo {
  filename: string;
  savedPath: string;
}

export interface DesktopFFmpegPayload {
  taskId: string;
  inputs: Array<{ name: string; data: Uint8Array }>;
  args: string[];
  outputName: string;
}

export interface ZeroDropDesktopBridge {
  isDesktop: boolean;
  platform: string;
  appVersion: string;
  hasBundledFFmpeg: boolean;
  hasNativeFFmpeg: boolean;
  hasBundledOcr: boolean;
  getSettings: () => Promise<{ quickSave: boolean }>;
  setQuickSave: (enabled: boolean) => Promise<{ quickSave: boolean }>;
  showItemInFolder: (filePath: string) => Promise<void>;
  notifyReady: () => void;
  onOpenFiles: (callback: (files: DesktopIncomingFile[]) => void) => () => void;
  onDownloadComplete: (callback: (info: DesktopDownloadInfo) => void) => () => void;
  runNativeFFmpeg: (
    payload: DesktopFFmpegPayload,
    onProgress?: (percent: number) => void
  ) => Promise<Uint8Array>;
  cancelNativeFFmpeg: (taskId: string) => Promise<void>;
}

declare global {
  interface Window {
    zeroDropDesktop?: ZeroDropDesktopBridge;
  }
}

export {};
