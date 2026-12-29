const { contextBridge, ipcRenderer, webUtils } = require('electron');

const hasBundledFFmpeg = process.argv.includes('--zerodrop-ffmpeg=1');
const hasNativeFFmpeg = process.argv.includes('--zerodrop-native-ffmpeg=1');
const hasBundledOcr = process.argv.includes('--zerodrop-ocr=1');
const hasBundledTesseract = process.argv.includes('--zerodrop-tesseract=1');
const versionArg = process.argv.find((a) => a.startsWith('--zerodrop-version='));
const appVersion = versionArg ? versionArg.split('=')[1] : '1.5.1';

let localServerToken = '';

// Restore before index.html chooses the first-frame theme.
// Wrap each key individually so one bad or oversized entry never blocks restoring theme/locale/order.
if (process.isMainFrame) {
  try {
    const token = ipcRenderer.sendSync('zerodrop:server-token');
    if (typeof token === 'string') localServerToken = token;
  } catch {
    localServerToken = '';
  }
  let prefs = null;
  try {
    prefs = ipcRenderer.sendSync('zerodrop:preferences:read');
  } catch (err) {
    console.warn('Cannot read UI preferences', err);
  }
  if (prefs && typeof prefs === 'object') {
    for (const [key, value] of Object.entries(prefs)) {
      if (typeof value !== 'string') continue;
      try {
        localStorage.setItem(key, value);
      } catch (err) {
        console.warn(`Cannot restore UI preference "${key}"`, err);
      }
    }
  }
}

contextBridge.exposeInMainWorld('zeroDropDesktop', {
  savePreference: (key, value) => ipcRenderer.sendSync('zerodrop:preferences:write', key, value),
  isDesktop: true,
  platform: process.platform,
  appVersion,
  localServerToken,
  hasBundledFFmpeg,
  hasNativeFFmpeg,
  hasBundledOcr,
  hasBundledTesseract,
  getPathForFile: (file) => {
    try {
      return typeof webUtils?.getPathForFile === 'function' ? webUtils.getPathForFile(file) || '' : '';
    } catch {
      return '';
    }
  },
  getSettings: () => ipcRenderer.invoke('zerodrop:settings:get'),
  setQuickSave: (enabled) => ipcRenderer.invoke('zerodrop:settings:set-quicksave', enabled),
  updateSettings: (patch) => ipcRenderer.invoke('zerodrop:settings:update', patch),
  pickSaveDir: () => ipcRenderer.invoke('zerodrop:settings:pick-save-dir'),
  setTheme: (theme, persist = true) => ipcRenderer.send('zerodrop:settings:set-theme', theme, persist),
  showItemInFolder: (filePath) => ipcRenderer.invoke('zerodrop:shell:show-item', filePath),
  openFolder: (dirPath) => ipcRenderer.invoke('zerodrop:shell:open-dir', dirPath),
  prepareSaveDir: (payload) => ipcRenderer.invoke('zerodrop:fs:prepare-save-dir', payload),
  saveSingleFileToLocal: (payload) => ipcRenderer.invoke('zerodrop:fs:save-single-file', payload),
  notifyBatchSaveComplete: (payload) => ipcRenderer.invoke('zerodrop:fs:notify-batch-saved', payload),
  saveFilesToLocal: (payload) => ipcRenderer.invoke('zerodrop:fs:save-files', payload),
  saveNativeFFmpegToLocal: (payload) => ipcRenderer.invoke('zerodrop:fs:save-native-ffmpeg', payload),
  notifyReady: () => ipcRenderer.send('zerodrop:renderer-ready'),
  onOpenFiles: (callback) => {
    const handler = (_event, files) => callback(files);
    ipcRenderer.on('zerodrop:open-files', handler);
    return () => ipcRenderer.removeListener('zerodrop:open-files', handler);
  },
  onDownloadComplete: (callback) => {
    const handler = (_event, info) => callback(info);
    ipcRenderer.on('zerodrop:download-complete', handler);
    return () => ipcRenderer.removeListener('zerodrop:download-complete', handler);
  },
  getNativeFFmpegCapabilities: () => ipcRenderer.invoke('zerodrop:ffmpeg:hw-info'),
  runNativeFFmpeg: (payload, onProgress, onStats) => {
    const progressHandler = (_event, data) => {
      if (data && data.taskId === payload.taskId && typeof data.percent === 'number') {
        onProgress?.(data.percent);
        onStats?.({
          percent: data.percent,
          speed: typeof data.speed === 'number' ? data.speed : null,
          etaSec: typeof data.etaSec === 'number' ? data.etaSec : null,
          attemptIndex: typeof data.attemptIndex === 'number' ? data.attemptIndex : 0,
        });
      }
    };
    ipcRenderer.on('zerodrop:ffmpeg:progress', progressHandler);
    return ipcRenderer.invoke('zerodrop:ffmpeg:run', payload).finally(() => {
      ipcRenderer.removeListener('zerodrop:ffmpeg:progress', progressHandler);
    });
  },
  cancelNativeFFmpeg: (taskId) => ipcRenderer.invoke('zerodrop:ffmpeg:cancel', taskId),
  saveNativeFFmpegOutput: (token, filename) =>
    ipcRenderer.invoke('zerodrop:ffmpeg:save', { token, filename }),
  releaseNativeFFmpegOutput: (token) =>
    ipcRenderer.invoke('zerodrop:ffmpeg:release', token),
  probeNativeVideo: (sourcePath) =>
    ipcRenderer.invoke('zerodrop:ffmpeg:probe', sourcePath),
  createNativeTempRoiFile: (filename) =>
    ipcRenderer.invoke('zerodrop:ffmpeg:create-temp-roi', filename),
  releaseNativeTempRoiFile: (token) =>
    ipcRenderer.invoke('zerodrop:ffmpeg:release-temp-roi', token),
});
