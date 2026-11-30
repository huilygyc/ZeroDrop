const { app, BrowserWindow, Menu, shell } = require('electron');
const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');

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
};

let staticServer = null;
let mainWindow = null;

function getDistDir() {
  return path.join(__dirname, '..', 'dist');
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

/**
 * Serves built frontend assets and bundled FFmpeg WASM over a loopback-only
 * http://127.0.0.1:<ephemeral-port> server so Chromium treats the app as a
 * Secure Context (enabling Clipboard, Cache Storage, ES Module Workers, and SPA routes).
 */
function startLocalServer() {
  return new Promise((resolve, reject) => {
    const distDir = path.resolve(getDistDir());
    const ffmpegDir = path.resolve(getBundledFFmpegDir());

    const server = http.createServer((req, res) => {
      try {
        const reqUrl = new URL(req.url || '/', 'http://127.0.0.1');
        let pathname = decodeURIComponent(reqUrl.pathname);

        // Route /ffmpeg/* to bundled single-threaded @ffmpeg/core for 100% offline desktop use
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

        // Prevent path traversal outside dist/
        let targetFile = resolved;
        if (!resolved.startsWith(distDir) || !fs.existsSync(resolved) || fs.statSync(resolved).isDirectory()) {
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

  const iconPath = path.join(__dirname, '..', 'build', process.platform === 'win32' ? 'icon.ico' : 'icon.png');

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
      additionalArguments: [`--zerodrop-ffmpeg=${hasBundledFFmpeg() ? '1' : '0'}`],
    },
  });

  mainWindow.once('ready-to-show', () => {
    mainWindow?.show();
  });

  // Open external URLs (e.g. GitHub repo) in user's default browser
  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  // Native Save dialog for downloaded processed files
  mainWindow.webContents.session.on('will-download', (_event, item) => {
    const downloadsDir = app.getPath('downloads');
    item.setSaveDialogOptions({
      defaultPath: path.join(downloadsDir, item.getFilename()),
    });
  });

  await mainWindow.loadURL(targetUrl);

  mainWindow.on('closed', () => {
    mainWindow = null;
  });
}

// Single-instance lock
const gotLock = app.requestSingleInstanceLock();
if (!gotLock) {
  app.quit();
} else {
  app.on('second-instance', () => {
    if (mainWindow) {
      if (mainWindow.isMinimized()) mainWindow.restore();
      mainWindow.focus();
    }
  });

  app.whenReady().then(() => {
    buildAppMenu();
    void createWindow();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        void createWindow();
      }
    });
  });

  app.on('window-all-closed', () => {
    if (staticServer) {
      staticServer.close();
      staticServer = null;
    }
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
