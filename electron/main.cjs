const { app, BrowserWindow, ipcMain, Menu, shell } = require('electron');
const { spawn, execFileSync } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Prevent Chromium / Skia GPU 2D-canvas black screen & driver hangs on large image editors
// (keeps full hardware acceleration for page compositing, video playback, and UI animations)
app.commandLine.appendSwitch('disable-accelerated-2d-canvas');

const MIME_TYPES = {
  '.html': 'text/html; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.mjs': 'application/javascript; charset=utf-8',
  '.cjs': 'application/javascript; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.webmanifest': 'application/manifest+json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.webp': 'image/webp',
  '.gif': 'image/gif',
  '.ico': 'image/x-icon',
  '.wasm': 'application/wasm',
  '.woff2': 'font/woff2',
  '.woff': 'font/woff',
  '.ttf': 'font/ttf',
  '.mp4': 'video/mp4',
  '.webm': 'video/webm',
  '.mov': 'video/quicktime',
  '.mp3': 'audio/mpeg',
  '.wav': 'audio/wav',
  '.pdf': 'application/pdf',
};

let staticServer = null;
let mainWindow = null;
let rendererReady = false;
const pendingOpenFilePaths = [];
const activeFFmpegJobs = new Map();

function getSettingsPath() {
  return path.join(app.getPath('userData'), 'zerodrop-settings.json');
}

function readDesktopSettings() {
  try {
    const raw = fs.readFileSync(getSettingsPath(), 'utf8');
    const parsed = JSON.parse(raw);
    return { quickSave: Boolean(parsed.quickSave) };
  } catch {
    return { quickSave: false };
  }
}

function writeDesktopSettings(next) {
  try {
    fs.writeFileSync(getSettingsPath(), JSON.stringify(next, null, 2), 'utf8');
  } catch {
    // ignore write failures
  }
}

let desktopSettings = { quickSave: false };

function getDistDir() {
  return path.join(__dirname, '..', 'dist');
}

function getBundledOcrDir() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'ocr');
  }
  return path.join(__dirname, '..', 'node_modules', '@gutenye', 'ocr-models', 'assets');
}

function hasBundledOcr() {
  const dir = getBundledOcrDir();
  return (
    fs.existsSync(path.join(dir, 'ch_PP-OCRv4_det_infer.onnx')) &&
    fs.existsSync(path.join(dir, 'ch_PP-OCRv4_rec_infer.onnx')) &&
    fs.existsSync(path.join(dir, 'ppocr_keys_v1.txt'))
  );
}

function getBundledFFmpegDir() {
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'ffmpeg');
  }
  return path.join(__dirname, '..', 'node_modules', '@ffmpeg', 'core', 'dist', 'esm');
}

function hasBundledFFmpeg() {
  const dir = getBundledFFmpegDir();
  return (
    fs.existsSync(path.join(dir, 'ffmpeg-core.js')) &&
    fs.existsSync(path.join(dir, 'ffmpeg-core.wasm'))
  );
}

let cachedNativeFFmpegPath = undefined;

/**
 * Resolves and verifies native multi-core FFmpeg binary (ffmpeg-static).
 * Automatically probes execution on the host CPU so cross-arch builds degrade
 * safely to bundled single-threaded FFmpeg.wasm if incompatible.
 */
function resolveNativeFFmpegPath() {
  if (cachedNativeFFmpegPath !== undefined) return cachedNativeFFmpegPath;

  const candidates = [];
  const exeName = process.platform === 'win32' ? 'ffmpeg.exe' : 'ffmpeg';

  if (app.isPackaged) {
    candidates.push(path.join(process.resourcesPath, 'native-ffmpeg', exeName));
  }
  try {
    const modPath = require('ffmpeg-static');
    if (typeof modPath === 'string') {
      candidates.push(modPath.replace('app.asar', 'app.asar.unpacked'));
      candidates.push(modPath);
    }
  } catch {
    // ignore if module unavailable
  }

  for (const bin of candidates) {
    if (!bin || !fs.existsSync(bin)) continue;
    try {
      if (process.platform !== 'win32') {
        try {
          fs.chmodSync(bin, 0o755);
        } catch {
          // ignore chmod error
        }
      }
      execFileSync(bin, ['-version'], { stdio: 'ignore', timeout: 5000 });
      cachedNativeFFmpegPath = bin;
      return bin;
    } catch {
      // Try next candidate
    }
  }

  cachedNativeFFmpegPath = null;
  return null;
}

function parseFFmpegTimeSeconds(str) {
  const m = str.match(/(\d+):(\d+):(\d+(?:\.\d+)?)/);
  if (!m) return null;
  return Number(m[1]) * 3600 + Number(m[2]) * 60 + Number(m[3]);
}

function extractFilePathsFromArgv(argv) {
  const skip = app.isPackaged ? 1 : 2;
  const results = [];
  for (const arg of argv.slice(skip)) {
    if (!arg || arg.startsWith('-')) continue;
    try {
      const resolved = path.resolve(arg);
      if (fs.existsSync(resolved) && fs.statSync(resolved).isFile()) {
        results.push(resolved);
      }
    } catch {
      // ignore invalid paths
    }
  }
  return results;
}

function dispatchOpenFilesToRenderer(filePaths) {
  if (!filePaths || filePaths.length === 0) return;
  if (!mainWindow || !rendererReady) {
    pendingOpenFilePaths.push(...filePaths);
    return;
  }

  const payloads = [];
  for (const fp of filePaths) {
    try {
      const stat = fs.statSync(fp);
      // Avoid saturating IPC if user accidentally passes a multi-GB system file
      if (stat.size > 1500 * 1024 * 1024) continue;
      const ext = path.extname(fp).toLowerCase();
      const data = fs.readFileSync(fp);
      payloads.push({
        name: path.basename(fp),
        mime: (MIME_TYPES[ext] || 'application/octet-stream').split(';')[0],
        data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
      });
    } catch {
      // ignore unreadable files
    }
  }

  if (payloads.length > 0 && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('zerodrop:open-files', payloads);
  }
}

function getUniqueDownloadPath(dir, filename) {
  const ext = path.extname(filename);
  const base = path.basename(filename, ext);
  let candidate = path.join(dir, filename);
  let counter = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, `${base} (${counter++})${ext}`);
  }
  return candidate;
}

function startLocalServer() {
  return new Promise((resolve, reject) => {
    const distDir = path.resolve(getDistDir());
    const ffmpegDir = path.resolve(getBundledFFmpegDir());
    const ocrDir = path.resolve(getBundledOcrDir());

    const server = http.createServer((req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        let pathname = decodeURIComponent(reqUrl.pathname);

        if (pathname.startsWith('/ocr/')) {
          const rel = path.basename(pathname);
          const candidate = path.join(ocrDir, rel);
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            const stat = fs.statSync(candidate);
            const ext = path.extname(candidate).toLowerCase();
            res.writeHead(200, {
              'Content-Type': ext === '.txt' ? 'text/plain; charset=utf-8' : 'application/octet-stream',
              'Content-Length': stat.size,
              'Cache-Control': 'public, max-age=31536000, immutable',
            });
            fs.createReadStream(candidate).pipe(res);
            return;
          }
          res.writeHead(404);
          res.end('Not Found');
          return;
        }

        if (pathname.startsWith('/ffmpeg/')) {
          const rel = path.basename(pathname);
          const candidate = path.join(ffmpegDir, rel);
          if (fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            const stat = fs.statSync(candidate);
            const ext = path.extname(candidate).toLowerCase();
            res.writeHead(200, {
              'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
              'Content-Length': stat.size,
              'Cache-Control': 'public, max-age=31536000, immutable',
            });
            fs.createReadStream(candidate).pipe(res);
            return;
          }
          res.writeHead(404);
          res.end('Not Found');
          return;
        }

        if (pathname === '/') pathname = '/index.html';
        const resolved = path.resolve(distDir, `.${pathname}`);

        let targetFile = resolved;
        if (
          !resolved.startsWith(distDir) ||
          !fs.existsSync(resolved) ||
          fs.statSync(resolved).isDirectory()
        ) {
          targetFile = path.join(distDir, 'index.html');
        }

        const stat = fs.statSync(targetFile);
        const ext = path.extname(targetFile).toLowerCase();
        res.writeHead(200, {
          'Content-Type': MIME_TYPES[ext] || 'application/octet-stream',
          'Content-Length': stat.size,
          'Cache-Control': ext === '.html' ? 'no-cache' : 'public, max-age=31536000',
        });
        fs.createReadStream(targetFile).pipe(res);
      } catch (err) {
        res.writeHead(500);
        res.end(String(err));
      }
    });

    server.on('error', reject);
    server.listen(0, '127.0.0.1', () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind local server port'));
        return;
      }
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    });
  });
}

function registerIpcHandlers() {
  ipcMain.handle('zerodrop:settings:get', () => desktopSettings);

  ipcMain.handle('zerodrop:settings:set-quicksave', (_event, enabled) => {
    desktopSettings = { ...desktopSettings, quickSave: Boolean(enabled) };
    writeDesktopSettings(desktopSettings);
    return desktopSettings;
  });

  ipcMain.handle('zerodrop:shell:show-item', (_event, filePath) => {
    if (typeof filePath === 'string' && fs.existsSync(filePath)) {
      shell.showItemInFolder(filePath);
    }
  });

  ipcMain.on('zerodrop:renderer-ready', () => {
    rendererReady = true;
    if (pendingOpenFilePaths.length > 0) {
      const queued = pendingOpenFilePaths.splice(0, pendingOpenFilePaths.length);
      dispatchOpenFilesToRenderer(queued);
    }
  });

  // Native multi-core FFmpeg runner over IPC
  ipcMain.handle('zerodrop:ffmpeg:run', async (event, payload) => {
    const ffmpegBin = resolveNativeFFmpegPath();
    if (!ffmpegBin) {
      throw new Error('Native FFmpeg binary unavailable');
    }

    const { taskId, inputs, args, outputName } = payload;
    const tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zerodrop-ff-'));

    try {
      for (const inp of inputs) {
        const safeName = path.basename(inp.name);
        const target = path.join(tempDir, safeName);
        fs.writeFileSync(target, Buffer.from(inp.data));
      }

      const fullArgs = ['-y', '-hide_banner', ...args];
      let durationSec = null;
      let stderrTail = '';

      await new Promise((resolve, reject) => {
        const child = spawn(ffmpegBin, fullArgs, {
          cwd: tempDir,
          windowsHide: true,
        });

        activeFFmpegJobs.set(taskId, child);

        child.stderr.on('data', (chunk) => {
          const text = chunk.toString('utf8');
          stderrTail = (stderrTail + text).slice(-2500);

          if (durationSec === null) {
            const durMatch = text.match(/Duration:\s*(\d+:\d+:\d+(?:\.\d+)?)/);
            if (durMatch) {
              const parsed = parseFFmpegTimeSeconds(durMatch[1]);
              if (parsed && parsed > 0) durationSec = parsed;
            }
          }

          const timeMatches = [...text.matchAll(/time=(\d+:\d+:\d+(?:\.\d+)?)/g)];
          if (timeMatches.length > 0 && durationSec && durationSec > 0) {
            const last = timeMatches[timeMatches.length - 1][1];
            const cur = parseFFmpegTimeSeconds(last);
            if (cur !== null) {
              const pct = Math.max(1, Math.min(99, Math.round((cur / durationSec) * 100)));
              if (!event.sender.isDestroyed()) {
                event.sender.send('zerodrop:ffmpeg:progress', { taskId, percent: pct });
              }
            }
          }
        });

        child.on('error', (err) => {
          activeFFmpegJobs.delete(taskId);
          reject(err);
        });

        child.on('close', (code, signal) => {
          activeFFmpegJobs.delete(taskId);
          if (signal === 'SIGKILL' || signal === 'SIGTERM') {
            reject(new Error('ABORTED'));
          } else if (code === 0) {
            resolve();
          } else {
            reject(new Error(`Native FFmpeg exited with code ${code}: ${stderrTail.slice(-300)}`));
          }
        });
      });

      const outPath = path.join(tempDir, path.basename(outputName));
      if (!fs.existsSync(outPath)) {
        throw new Error('FFmpeg did not produce expected output file');
      }
      const outBuf = fs.readFileSync(outPath);
      if (!event.sender.isDestroyed()) {
        event.sender.send('zerodrop:ffmpeg:progress', { taskId, percent: 100 });
      }
      return new Uint8Array(outBuf.buffer, outBuf.byteOffset, outBuf.byteLength);
    } finally {
      activeFFmpegJobs.delete(taskId);
      try {
        fs.rmSync(tempDir, { recursive: true, force: true });
      } catch {
        // ignore cleanup errors
      }
    }
  });

  ipcMain.handle('zerodrop:ffmpeg:cancel', (_event, taskId) => {
    const child = activeFFmpegJobs.get(taskId);
    if (child) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      activeFFmpegJobs.delete(taskId);
    }
  });
}

function buildAppMenu() {
  if (process.platform === 'darwin') {
    const template = [
      {
        label: app.name,
        submenu: [
          { role: 'about' },
          { type: 'separator' },
          { role: 'hide' },
          { role: 'hideOthers' },
          { role: 'unhide' },
          { type: 'separator' },
          { role: 'quit' },
        ],
      },
      {
        label: 'Edit',
        submenu: [
          { role: 'undo' },
          { role: 'redo' },
          { type: 'separator' },
          { role: 'cut' },
          { role: 'copy' },
          { role: 'paste' },
          { role: 'selectAll' },
        ],
      },
      {
        label: 'View',
        submenu: [
          { role: 'reload' },
          { role: 'forceReload' },
          { type: 'separator' },
          { role: 'resetZoom' },
          { role: 'zoomIn' },
          { role: 'zoomOut' },
          { type: 'separator' },
          { role: 'togglefullscreen' },
        ],
      },
      {
        label: 'Window',
        submenu: [{ role: 'minimize' }, { role: 'close' }],
      },
    ];
    Menu.setApplicationMenu(Menu.buildFromTemplate(template));
  } else {
    Menu.setApplicationMenu(null);
  }
}

async function createWindow() {
  const devUrl = process.env.ZERODROP_DEV_URL;
  let targetUrl = devUrl;

  if (!targetUrl) {
    const started = await startLocalServer();
    staticServer = started.server;
    targetUrl = started.url;
  }

  const nativeFFmpegOk = Boolean(resolveNativeFFmpegPath());
  const iconPath = path.join(
    __dirname,
    '..',
    'build',
    process.platform === 'win32' ? 'icon.ico' : 'icon.png'
  );

  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 900,
    minHeight: 620,
    title: 'ZeroDrop',
    backgroundColor: '#0B0C0F',
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
      additionalArguments: [
        `--zerodrop-ffmpeg=${hasBundledFFmpeg() ? '1' : '0'}`,
        `--zerodrop-native-ffmpeg=${nativeFFmpegOk ? '1' : '0'}`,
        `--zerodrop-ocr=${hasBundledOcr() ? '1' : '0'}`,
        `--zerodrop-version=${app.getVersion()}`,
      ],
    },
  });

  let shown = false;
  const revealWindow = () => {
    if (shown || !mainWindow || mainWindow.isDestroyed()) return;
    shown = true;
    mainWindow.show();
  };
  mainWindow.once('ready-to-show', revealWindow);
  setTimeout(revealWindow, 3000);

  // Recover gracefully if Chromium renderer ever exits unexpectedly instead of leaving a black window
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    if (details.reason !== 'clean-exit' && mainWindow && !mainWindow.isDestroyed()) {
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          void mainWindow.loadURL(targetUrl);
        }
      }, 300);
    }
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.session.on('will-download', (_event, item) => {
    const downloadsDir = app.getPath('downloads');
    const filename = item.getFilename();

    if (desktopSettings.quickSave) {
      const targetPath = getUniqueDownloadPath(downloadsDir, filename);
      item.setSavePath(targetPath);
    } else {
      item.setSaveDialogOptions({
        defaultPath: path.join(downloadsDir, filename),
      });
    }

    item.once('done', (_e, state) => {
      if (state === 'completed' && mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('zerodrop:download-complete', {
          filename,
          savedPath: item.getSavePath(),
        });
      }
    });
  });

  await mainWindow.loadURL(targetUrl);

  mainWindow.on('closed', () => {
    rendererReady = false;
    mainWindow = null;
  });
}

// Queue files passed via CLI / drag onto ZeroDrop.exe icon
pendingOpenFilePaths.push(...extractFilePathsFromArgv(process.argv));

app.on('open-file', (event, filePath) => {
  event.preventDefault();
  dispatchOpenFilesToRenderer([filePath]);
});

const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', (_event, commandLine) => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
    const extraFiles = extractFilePathsFromArgv(commandLine);
    if (extraFiles.length > 0) {
      dispatchOpenFilesToRenderer(extraFiles);
    }
  });

  app.on('child-process-gone', (_event, details) => {
    if (details.type === 'GPU' && mainWindow && !mainWindow.isDestroyed()) {
      setTimeout(() => {
        if (mainWindow && !mainWindow.isDestroyed()) {
          mainWindow.webContents.invalidate();
        }
      }, 200);
    }
  });

  app.whenReady().then(() => {
    desktopSettings = readDesktopSettings();
    registerIpcHandlers();
    buildAppMenu();
    void createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        void createWindow();
      }
    });
  });

  app.on('window-all-closed', () => {
    for (const child of activeFFmpegJobs.values()) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
    }
    activeFFmpegJobs.clear();

    if (staticServer) {
      staticServer.close();
      staticServer = null;
    }
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
