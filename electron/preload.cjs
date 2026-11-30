const { contextBridge, ipcRenderer } = require('electron');

const hasBundledFFmpeg = process.argv.includes('--zerodrop-ffmpeg=1');
const hasNativeFFmpeg = process.argv.includes('--zerodrop-native-ffmpeg=1');
const hasBundledOcr = process.argv.includes('--zerodrop-ocr=1');
const versionArg = process.argv.find((a) => a.startsWith('--zerodrop-version='));
const appVersion = versionArg ? versionArg.split('=')[1] : '1.1.0';

contextBridge.exposeInMainWorld('zeroDropDesktop', {
  isDesktop: true,
  platform: process.platform,
  appVersion,
  hasBundledFFmpeg,
  hasNativeFFmpeg,
  hasBundledOcr,
  getSettings: () => ipcRenderer.invoke('zerodrop:settings:get'),
  setQuickSave: (enabled) => ipcRenderer.invoke('zerodrop:settings:set-quicksave', enabled),
  showItemInFolder: (filePath) => ipcRenderer.invoke('zerodrop:shell:show-item', filePath),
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
  runNativeFFmpeg: (payload, onProgress) => {
    const progressHandler = (_event, data) => {
      if (data && data.taskId === payload.taskId && typeof data.percent === 'number') {
        onProgress?.(data.percent);
      }
    };
    ipcRenderer.on('zerodrop:ffmpeg:progress', progressHandler);
    return ipcRenderer.invoke('zerodrop:ffmpeg:run', payload).finally(() => {
      ipcRenderer.removeListener('zerodrop:ffmpeg:progress', progressHandler);
    });
  },
  cancelNativeFFmpeg: (taskId) => ipcRenderer.invoke('zerodrop:ffmpeg:cancel', taskId),
});
