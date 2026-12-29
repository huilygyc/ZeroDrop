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
  savedDir?: string;
  count?: number;
}

export interface DesktopSettingsState {
  quickSave: boolean;
  theme?: 'light' | 'dark' | null;
  saveDir: string;
  autoBatchSubfolder: boolean;
  defaultSaveDir: string;
  effectiveSaveDir: string;
}

export interface DesktopBatchSaveResult {
  savedDir: string;
  savedPaths: string[];
  count: number;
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

export interface DesktopVideoStreamProbe {
  width: number;
  height: number;
  duration: number;
  fps: number;
  fpsExpr: string;
  isVfr: boolean;
  pixFmt: string;
  colorRange: 'tv' | 'pc' | 'unknown';
  colorSpace: 'bt709' | 'bt601' | 'bt2020' | 'unknown';
  colorPrimaries: string;
  colorTrc: string;
}

export interface DesktopTempRoiFile {
  token: string;
  filePath: string;
}

export interface ZeroDropDesktopBridge {
  isDesktop: boolean;
  platform: string;
  appVersion: string;
  localServerToken?: string;
  hasBundledFFmpeg: boolean;
  hasNativeFFmpeg: boolean;
  hasBundledOcr: boolean;
  hasBundledTesseract?: boolean;
  getPathForFile?: (file: File) => string;
  getSettings: () => Promise<DesktopSettingsState>;
  setQuickSave: (enabled: boolean) => Promise<DesktopSettingsState>;
  updateSettings?: (patch: {
    quickSave?: boolean;
    saveDir?: string;
    autoBatchSubfolder?: boolean;
  }) => Promise<DesktopSettingsState>;
  pickSaveDir?: () => Promise<{ canceled: boolean; settings: DesktopSettingsState }>;
  savePreference?: (key: string, value: string) => boolean;
  setTheme?: (theme: 'light' | 'dark', persist?: boolean) => void;
  showItemInFolder: (filePath: string) => Promise<void>;
  openFolder?: (dirPath?: string) => Promise<void>;
  prepareSaveDir?: (payload: {
    subfolder?: string;
    filenames: string[];
  }) => Promise<{ batchToken: string; targetDir: string; plannedNames: string[] }>;
  saveSingleFileToLocal?: (payload: {
    batchToken: string;
    name: string;
    data: Uint8Array;
  }) => Promise<{ savedPath: string; savedDir: string }>;
  notifyBatchSaveComplete?: (payload: {
    batchToken: string;
    savedDir: string;
    savedPaths: string[];
  }) => Promise<void>;
  saveFilesToLocal?: (payload: {
    files: Array<{ name: string; data: Uint8Array }>;
    subfolder?: string;
  }) => Promise<DesktopBatchSaveResult>;
  saveNativeFFmpegToLocal?: (payload: {
    token: string;
    filename: string;
    subfolder?: string;
  }) => Promise<DesktopBatchSaveResult>;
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
  probeNativeVideo?: (sourcePath: string) => Promise<DesktopVideoStreamProbe | null>;
  createNativeTempRoiFile?: (filename: string) => Promise<DesktopTempRoiFile>;
  releaseNativeTempRoiFile?: (token: string) => Promise<void>;
}

declare global {
  const __APP_VERSION__: string;
  interface Window {
    zeroDropDesktop?: ZeroDropDesktopBridge;
  }
}

export {};
