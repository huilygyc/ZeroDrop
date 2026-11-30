const { contextBridge } = require('electron');

const hasBundledFFmpeg = process.argv.includes('--zerodrop-ffmpeg=1');

contextBridge.exposeInMainWorld('zeroDropDesktop', {
  isDesktop: true,
  platform: process.platform,
  hasBundledFFmpeg,
});
