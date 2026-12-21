const { app, BrowserWindow, dialog, ipcMain, Menu, nativeTheme, shell } = require('electron');
const { spawn, execFile, execFileSync } = require('node:child_process');
const http = require('node:http');
const fs = require('node:fs');
const os = require('node:os');
const path = require('node:path');

// Prevent Chromium / Skia GPU 2D-canvas black screen & driver hangs on large image editors
// (keeps full hardware acceleration for page compositing, video playback, and UI animations)
app.commandLine.appendSwitch('disable-accelerated-2d-canvas');

function normalizeWinPath(p) {
  return String(p || '').replace(/[\\/]+$/, '').toLowerCase();
}

function appendCrashLog(entry) {
  try {
    const logPath = path.join(app.getPath('userData'), 'crash.log');
    const line = `[${new Date().toISOString()}] ${entry}\n`;
    fs.appendFileSync(logPath, line, 'utf8');
  } catch {
    // ignore log failures
  }
}

/**
 * Self-heals Windows shortcuts and Uninstall Registry entries if the user manually moved
 * the ZeroDrop installation directory to another folder or drive.
 * Runs asynchronously in the background after window creation (0ms startup impact).
 */
function healMovedWindowsInstall() {
  if (!app.isPackaged || process.platform !== 'win32') return;

  const exePath = process.execPath;
  const currentDir = path.dirname(exePath);
  const uninstallerPath = path.join(currentDir, 'Uninstall ZeroDrop.exe');
  // Only run for NSIS-installed copies (skip single-file Portable temp extraction)
  if (!fs.existsSync(uninstallerPath)) return;

  // 1. Repair stale Desktop & Start Menu shortcuts (updates BOTH Target and WorkingDirectory!)
  try {
    const shortcutCandidates = [
      path.join(app.getPath('desktop'), 'ZeroDrop.lnk'),
      path.join(app.getPath('appData'), 'Microsoft', 'Windows', 'Start Menu', 'Programs', 'ZeroDrop.lnk'),
    ];
    for (const lnkPath of shortcutCandidates) {
      if (!fs.existsSync(lnkPath)) continue;
      try {
        const info = shell.readShortcutLink(lnkPath);
        if (
          normalizeWinPath(info.target) !== normalizeWinPath(exePath) ||
          normalizeWinPath(info.cwd) !== normalizeWinPath(currentDir)
        ) {
          shell.writeShortcutLink(lnkPath, 'update', {
            target: exePath,
            cwd: currentDir,
            icon: exePath,
            iconIndex: 0,
          });
        }
      } catch {
        // ignore individual shortcut read/write failures
      }
    }
  } catch {
    // ignore shortcut repair errors
  }

  // 2. Repair Windows Uninstall & InstallLocation Registry keys so Settings/Control Panel/Start Menu uninstall works!
  const runReg = (args) =>
    new Promise((resolve) => {
      execFile('reg.exe', args, { windowsHide: true, timeout: 5000 }, (err, stdout) => {
        resolve({ ok: !err, stdout: String(stdout || '') });
      });
    });

  void (async () => {
    try {
      const searchRes = await runReg([
        'query',
        'HKCU\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall',
        '/s',
        '/f',
        'Uninstall ZeroDrop.exe',
        '/d',
      ]);
      if (!searchRes.ok || !searchRes.stdout) return;

      const lines = searchRes.stdout.split(/\r?\n/);
      let matchedKey = '';
      let currentUninstallStr = '';
      for (const rawLine of lines) {
        const line = rawLine.trim();
        if (line.startsWith('HKEY_CURRENT_USER\\Software\\Microsoft\\Windows\\CurrentVersion\\Uninstall\\')) {
          matchedKey = line;
        } else if (matchedKey && /^UninstallString\s+REG_/i.test(line)) {
          currentUninstallStr = line.replace(/^UninstallString\s+REG_\S+\s+/i, '').trim();
          break;
        }
      }
      if (!matchedKey) return;

      const quotedMatch = currentUninstallStr.match(/^"([^"]+)"/);
      const oldUninstExe = quotedMatch ? quotedMatch[1] : currentUninstallStr.split(/\s+/)[0];
      if (normalizeWinPath(oldUninstExe) === normalizeWinPath(uninstallerPath)) {
        return; // Already up to date!
      }

      const modeFlag = /\/allusers/i.test(currentUninstallStr) ? '/allusers' : '/currentuser';
      const uninstallRegKey = matchedKey.replace(/^HKEY_CURRENT_USER\\/i, 'HKCU\\');
      const guidKeyName = uninstallRegKey.split('\\').pop();

      await runReg([
        'add',
        uninstallRegKey,
        '/v',
        'UninstallString',
        '/t',
        'REG_SZ',
        '/d',
        `"${uninstallerPath}" ${modeFlag}`,
        '/f',
      ]);
      await runReg([
        'add',
        uninstallRegKey,
        '/v',
        'QuietUninstallString',
        '/t',
        'REG_SZ',
        '/d',
        `"${uninstallerPath}" ${modeFlag} /S`,
        '/f',
      ]);
      await runReg([
        'add',
        uninstallRegKey,
        '/v',
        'DisplayIcon',
        '/t',
        'REG_SZ',
        '/d',
        `${exePath},0`,
        '/f',
      ]);

      if (guidKeyName) {
        const installRegKey = `HKCU\\Software\\${guidKeyName}`;
        const checkInstallKey = await runReg(['query', installRegKey, '/v', 'InstallLocation']);
        if (checkInstallKey.ok) {
          await runReg([
            'add',
            installRegKey,
            '/v',
            'InstallLocation',
            '/t',
            'REG_SZ',
            '/d',
            currentDir,
            '/f',
          ]);
        }
      }
    } catch {
      // ignore registry self-heal failures silently
    }
  })();
}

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
let pendingRevealWindow = null;
const pendingOpenFilePaths = [];
const activeFFmpegJobs = new Map();
const canceledFFmpegTasks = new Set();
const nativeFFmpegStagingDirs = new Map();
const nativeFFmpegOutputs = new Map();
const openFileTokens = new Map();
const MAX_CACHED_FFMPEG_OUTPUTS = 10;

function safeRemoveDir(dirPath) {
  if (!dirPath) return;
  try {
    fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 50 });
  } catch {
    // On Windows, a closing HTTP Range <video> socket may briefly hold the file handle for a few ms;
    // retry once asynchronously so temp folders are never left behind.
    setTimeout(() => {
      try {
        fs.rmSync(dirPath, { recursive: true, force: true, maxRetries: 3, retryDelay: 100 });
      } catch {
        // ignore final cleanup errors
      }
    }, 300);
  }
}

function releaseFFmpegOutputToken(token) {
  if (!token) return;
  const entry = nativeFFmpegOutputs.get(token);
  if (!entry) return;
  nativeFFmpegOutputs.delete(token);
  safeRemoveDir(entry.tempDir);
}

function cleanupAllFFmpegTempDirs() {
  for (const dir of nativeFFmpegStagingDirs.values()) safeRemoveDir(dir);
  nativeFFmpegStagingDirs.clear();
  for (const entry of nativeFFmpegOutputs.values()) safeRemoveDir(entry.tempDir);
  nativeFFmpegOutputs.clear();
}

const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;
const PREFERRED_LOCAL_PORT = 47821;
const MAX_PREF_VALUE_BYTES = 2 * 1024 * 1024;
const MAX_PREFS_TOTAL_BYTES = 4 * 1024 * 1024;
const TESSERACT_ALLOWED_FILES = new Set([
  'worker.min.js',
  'tesseract-core-simd-lstm.wasm.js',
  'tesseract-core-lstm.wasm.js',
]);

function clipUtf8Name(value, budget) {
  if (budget <= 0) return '';
  let used = 0;
  let out = '';
  for (const ch of value) {
    const cp = ch.codePointAt(0);
    used += cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
    if (used > budget) break;
    out += ch;
  }
  return out;
}

function sanitizeOutputFilename(name, suffix = '', fallback = 'zerodrop-output.mp4') {
  const raw = String(name || fallback)
    .normalize('NFC')
    .replace(/[<>:"/\\|?*\x00-\x1F\x7F]/g, '_')
    .trim()
    .replace(/[. ]+$/, '');
  const clean = raw || fallback;
  const dot = clean.lastIndexOf('.');
  const hasExt = dot >= 0 && clean.length - dot > 1 && clean.length - dot <= 16;
  const ext = hasExt ? clean.slice(dot) : '';
  let stem = (hasExt ? clean.slice(0, dot) : clean)
    .replace(/^\.+|[. ]+$/g, '')
    .trim();
  if (!stem) stem = 'file';
  if (WINDOWS_RESERVED_NAME_RE.test(stem.split('.')[0])) {
    stem = `_${stem}`;
  }
  const suffixAndExtBytes = Buffer.byteLength(ext + suffix, 'utf8');
  const budget = Math.max(1, 144 - suffixAndExtBytes);
  let clipped = clipUtf8Name(stem, budget).replace(/^\.+|[. ]+$/g, '').trim();
  if (!clipped) clipped = 'file';
  if (WINDOWS_RESERVED_NAME_RE.test(clipped.split('.')[0])) {
    clipped = clipUtf8Name(`_${clipped}`, budget).replace(/^\.+|[. ]+$/g, '').trim() || '_file';
  }
  return clipped + suffix + ext;
}

function sanitizeSubfolderName(name) {
  const cleaned = String(name || '')
    .normalize('NFC')
    .replace(/[<>:"/\\|?*\x00-\x1F\x7F]/g, '_')
    .trim()
    .replace(/^\.+|[. ]+$/g, '')
    .trim();
  if (!cleaned) return 'ZeroDrop-Batch';
  const base = cleaned.split('.')[0];
  const safe = WINDOWS_RESERVED_NAME_RE.test(base) ? `_${cleaned}` : cleaned;
  return clipUtf8Name(safe, 120).replace(/^\.+|[. ]+$/g, '').trim() || 'ZeroDrop-Batch';
}

function writeFileAtomicSync(targetPath, content, options = {}) {
  const dir = path.dirname(targetPath);
  fs.mkdirSync(dir, { recursive: true });
  const tmpPath = `${targetPath}.${process.pid}.${Date.now()}.tmp`;
  try {
    fs.writeFileSync(tmpPath, content, { encoding: 'utf8', ...options });
    let lastErr = null;
    for (let attempt = 0; attempt < 6; attempt++) {
      try {
        fs.renameSync(tmpPath, targetPath);
        return;
      } catch (err) {
        lastErr = err;
        if (!err || (err.code !== 'EPERM' && err.code !== 'EBUSY' && err.code !== 'EACCES')) {
          throw err;
        }
        const delayMs = 15 * (attempt + 1);
        try {
          Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, delayMs);
        } catch {
          const end = Date.now() + delayMs;
          while (Date.now() < end) {
            // fallback spin wait
          }
        }
      }
    }
    throw lastErr;
  } catch (err) {
    try {
      if (fs.existsSync(tmpPath)) fs.unlinkSync(tmpPath);
    } catch {
      // ignore tmp cleanup failure
    }
    throw err;
  }
}

function getDefaultSaveDir() {
  return path.join(app.getPath('downloads'), 'ZeroDrop');
}

function getEffectiveSaveDir() {
  const custom = typeof desktopSettings.saveDir === 'string' ? desktopSettings.saveDir.trim() : '';
  return custom || getDefaultSaveDir();
}

function getSettingsSnapshot() {
  return {
    ...desktopSettings,
    defaultSaveDir: getDefaultSaveDir(),
    effectiveSaveDir: getEffectiveSaveDir(),
  };
}

function getSettingsPath() {
  return path.join(app.getPath('userData'), 'zerodrop-settings.json');
}

function readDesktopSettings() {
  const settingsPath = getSettingsPath();
  try {
    const raw = fs.readFileSync(settingsPath, 'utf8');
    const parsed = JSON.parse(raw);
    if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) {
      throw new Error('Invalid desktop settings root');
    }
    const theme = parsed.theme === 'dark' || parsed.theme === 'light' ? parsed.theme : null;
    const saveDir = typeof parsed.saveDir === 'string' ? parsed.saveDir.trim() : '';
    const autoBatchSubfolder =
      typeof parsed.autoBatchSubfolder === 'boolean' ? parsed.autoBatchSubfolder : true;
    return { quickSave: Boolean(parsed.quickSave), theme, saveDir, autoBatchSubfolder };
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      console.warn('Cannot read desktop settings', err);
      try {
        fs.copyFileSync(settingsPath, `${settingsPath}.corrupt.bak`);
      } catch {
        // ignore backup failure
      }
    }
    return { quickSave: false, theme: null, saveDir: '', autoBatchSubfolder: true };
  }
}

function writeDesktopSettings(next) {
  try {
    writeFileAtomicSync(getSettingsPath(), JSON.stringify(next, null, 2), { mode: 0o600 });
  } catch (err) {
    console.warn('Cannot save desktop settings', err);
  }
}

let desktopSettings = { quickSave: false, theme: null, saveDir: '', autoBatchSubfolder: true };

function resolveWindowBackgroundColor() {
  if (desktopSettings.theme === 'dark') return '#0B0C0F';
  if (desktopSettings.theme === 'light') return '#FAFAFB';
  return nativeTheme.shouldUseDarkColors ? '#0B0C0F' : '#FAFAFB';
}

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

function getBundledTesseractFile(file) {
  if (!TESSERACT_ALLOWED_FILES.has(file)) return null;
  if (app.isPackaged) {
    return path.join(process.resourcesPath, 'tesseract', file);
  }
  if (file === 'worker.min.js') {
    return path.join(__dirname, '..', 'node_modules', 'tesseract.js', 'dist', 'worker.min.js');
  }
  return path.join(__dirname, '..', 'node_modules', 'tesseract.js-core', file);
}

function hasBundledTesseract() {
  const worker = getBundledTesseractFile('worker.min.js');
  const core = getBundledTesseractFile('tesseract-core-simd-lstm.wasm.js');
  return Boolean(worker && core && fs.existsSync(worker) && fs.existsSync(core));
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

let cachedHwCapsPromise = null;

/**
 * Asynchronously probes which hardware H.264 GPU encoders actually work on this machine.
 * Runs a tiny 1-frame lavfi null encode (~150-350ms total, 0ms UI blocking) and caches the result.
 * Works on discrete GPUs (NVIDIA NVENC / AMD AMF / Apple VideoToolbox) AND integrated GPUs (Intel QSV / MediaFoundation / VAAPI).
 */
function getHardwareEncoderCapabilities() {
  if (cachedHwCapsPromise) return cachedHwCapsPromise;

  cachedHwCapsPromise = (async () => {
    const cpuThreads = Math.max(1, (os.cpus() || []).length);
    const ffmpegBin = resolveNativeFFmpegPath();
    if (!ffmpegBin) {
      return { cpuThreads, encoders: [], recommended: null };
    }

    const candidates = [];
    if (process.platform === 'win32') {
      candidates.push(
        {
          id: 'h264_nvenc',
          vendor: 'nvidia',
          discrete: true,
          label: 'NVIDIA NVENC GPU',
          labelZh: 'NVIDIA 显卡硬编',
          probeArgs: ['-c:v', 'h264_nvenc', '-preset', 'p1'],
        },
        {
          id: 'h264_amf',
          vendor: 'amd',
          discrete: true,
          label: 'AMD AMF GPU',
          labelZh: 'AMD 显卡硬编',
          probeArgs: ['-c:v', 'h264_amf', '-quality', 'speed'],
        },
        {
          id: 'h264_qsv',
          vendor: 'intel',
          discrete: false,
          label: 'Intel Quick Sync GPU',
          labelZh: 'Intel 核显硬编',
          probeArgs: ['-c:v', 'h264_qsv', '-preset', 'veryfast'],
        },
        {
          id: 'h264_mf',
          vendor: 'windows',
          discrete: false,
          label: 'Windows Hardware Encoder',
          labelZh: 'Windows 硬件编码',
          // Must require -hw_encoding 1 + -pix_fmt nv12; without -hw_encoding 1, h264_mf silently uses CPU software MFT!
          probeArgs: ['-pix_fmt', 'nv12', '-c:v', 'h264_mf', '-hw_encoding', '1'],
        }
      );
    } else if (process.platform === 'darwin') {
      candidates.push({
        id: 'h264_videotoolbox',
        vendor: 'apple',
        discrete: true,
        label: 'Apple VideoToolbox',
        labelZh: 'Apple 芯片硬编',
        probeArgs: ['-c:v', 'h264_videotoolbox'],
      });
    } else {
      candidates.push({
        id: 'h264_nvenc',
        vendor: 'nvidia',
        discrete: true,
        label: 'NVIDIA NVENC GPU',
        labelZh: 'NVIDIA 显卡硬编',
        probeArgs: ['-c:v', 'h264_nvenc', '-preset', 'p1'],
      });
      if (fs.existsSync('/dev/dri/renderD128')) {
        candidates.push({
          id: 'h264_vaapi',
          vendor: 'vaapi',
          discrete: false,
          label: 'Linux VAAPI GPU',
          labelZh: 'Linux 核显硬编',
          preInputArgs: ['-vaapi_device', '/dev/dri/renderD128'],
          probeArgs: ['-vf', 'format=nv12,hwupload', '-c:v', 'h264_vaapi'],
        });
      }
    }

    const probeOne = (cand) =>
      new Promise((resolve) => {
        const args = [
          '-y',
          '-hide_banner',
          '-loglevel',
          'error',
          ...(cand.preInputArgs || []),
          '-f',
          'lavfi',
          '-i',
          'color=c=black:s=256x256:r=25:d=0.04',
          '-frames:v',
          '1',
          ...cand.probeArgs,
          '-f',
          'null',
          '-',
        ];
        execFile(ffmpegBin, args, { windowsHide: true, timeout: 5000 }, (err) => {
          resolve(!err);
        });
      });

    const results = await Promise.all(
      candidates.map(async (c) => ({ cand: c, ok: await probeOne(c) }))
    );

    const encoders = results
      .filter((r) => r.ok)
      .map(({ cand }) => ({
        id: cand.id,
        vendor: cand.vendor,
        discrete: cand.discrete,
        label: cand.label,
        labelZh: cand.labelZh,
      }));

    // Smart recommendation:
    // 1) Discrete GPUs (NVIDIA NVENC / AMD AMF / Apple VideoToolbox) ALWAYS beat CPU in speed & efficiency.
    // 2) Integrated GPUs (Intel QSV / MediaFoundation / VAAPI) crush CPU on typical 4–16 thread laptops/PCs;
    //    on >16 thread flagship CPUs without a discrete GPU, keep multi-core CPU as default while still offering iGPU toggle.
    const discreteBest = encoders.find((e) => e.discrete);
    const integratedBest = encoders.find((e) => !e.discrete);
    let recommended = null;
    if (discreteBest) {
      recommended = discreteBest.id;
    } else if (integratedBest && cpuThreads <= 16) {
      recommended = integratedBest.id;
    }

    return { cpuThreads, encoders, recommended };
  })().catch(() => ({
    cpuThreads: Math.max(1, (os.cpus() || []).length),
    encoders: [],
    recommended: null,
  }));

  return cachedHwCapsPromise;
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
      const ext = path.extname(fp).toLowerCase();
      const mime = (MIME_TYPES[ext] || 'application/octet-stream').split(';')[0];
      // Small files (<= 32 MB): inline over IPC for instant handoff;
      // Large files (> 32 MB): stream via local HTTP /__open-file/:token so 1 GB+ videos never crash Mojo IPC or get silently dropped!
      if (stat.size <= 32 * 1024 * 1024) {
        const data = fs.readFileSync(fp);
        payloads.push({
          name: path.basename(fp),
          mime,
          sourcePath: fp,
          data: new Uint8Array(data.buffer, data.byteOffset, data.byteLength),
        });
      } else {
        const token = `open-${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 8)}`;
        openFileTokens.set(token, { filePath: fp, mime });
        if (openFileTokens.size > 20) {
          const oldest = openFileTokens.keys().next().value;
          if (oldest) openFileTokens.delete(oldest);
        }
        payloads.push({
          name: path.basename(fp),
          mime,
          size: stat.size,
          url: `/__open-file/${token}`,
          sourcePath: fp,
        });
      }
    } catch {
      // ignore unreadable files
    }
  }

  if (payloads.length > 0 && mainWindow && !mainWindow.isDestroyed()) {
    mainWindow.webContents.send('zerodrop:open-files', payloads);
  }
}

function getUniqueDownloadPath(dir, filename, fallback = 'zerodrop-output.mp4') {
  const safeBase = sanitizeOutputFilename(filename, '', fallback);
  let candidate = path.join(dir, safeBase);
  let counter = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(dir, sanitizeOutputFilename(safeBase, ` (${counter++})`, fallback));
  }
  return candidate;
}

function uniqueOutputNamesDesktop(names, existing = []) {
  const key = (name) => name.normalize('NFC').toLowerCase();
  const safe = names.map((n) => sanitizeOutputFilename(n, '', 'file'));
  const taken = new Set(existing.map(key));
  const reserved = new Set(safe.map(key));
  const counters = new Map();
  return safe.map((name) => {
    const k = key(name);
    let candidate = name;
    if (taken.has(k)) {
      let n = counters.get(k) || 1;
      do {
        candidate = sanitizeOutputFilename(name, ` (${n++})`, 'file');
      } while (taken.has(key(candidate)) || reserved.has(key(candidate)));
      counters.set(k, n);
    }
    taken.add(key(candidate));
    return candidate;
  });
}

let desktopFsSaveQueue = Promise.resolve();
function enqueueDesktopFsSave(task) {
  const result = desktopFsSaveQueue.then(task);
  desktopFsSaveQueue = result.catch(() => undefined);
  return result;
}

async function writeBufferExclusive(dir, initialName, buf) {
  let candidateName = sanitizeOutputFilename(initialName, '', 'file');
  let counter = 1;
  for (;;) {
    const targetPath = path.join(dir, candidateName);
    try {
      await fs.promises.writeFile(targetPath, buf, { flag: 'wx' });
      return targetPath;
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        candidateName = sanitizeOutputFilename(initialName, ` (${counter++})`, 'file');
        continue;
      }
      throw err;
    }
  }
}

async function copyFileExclusive(srcPath, dir, initialName, fallback = 'zerodrop-video.mp4') {
  let candidateName = sanitizeOutputFilename(initialName, '', fallback);
  let counter = 1;
  for (;;) {
    const targetPath = path.join(dir, candidateName);
    try {
      await fs.promises.copyFile(srcPath, targetPath, fs.constants.COPYFILE_EXCL);
      return targetPath;
    } catch (err) {
      if (err && err.code === 'EEXIST') {
        candidateName = sanitizeOutputFilename(initialName, ` (${counter++})`, fallback);
        continue;
      }
      throw err;
    }
  }
}

function getUniqueDirPath(parentDir, folderName) {
  const safe = sanitizeSubfolderName(folderName);
  let candidate = path.join(parentDir, safe);
  let counter = 1;
  while (fs.existsSync(candidate)) {
    candidate = path.join(parentDir, `${safe}_${counter++}`);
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

        // Zero-copy HTTP streaming for large files dropped onto ZeroDrop.exe icon (> 32 MB)
        if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/__open-file/')) {
          const token = path.basename(pathname.slice('/__open-file/'.length));
          const entry = openFileTokens.get(token);
          if (!entry || !fs.existsSync(entry.filePath)) {
            res.writeHead(404);
            res.end('File not found');
            return;
          }
          const stat = fs.statSync(entry.filePath);
          res.writeHead(200, {
            'Content-Length': stat.size,
            'Content-Type': entry.mime || 'application/octet-stream',
            'Cache-Control': 'no-store',
          });
          if (req.method === 'HEAD') {
            res.end();
            return;
          }
          const rs = fs.createReadStream(entry.filePath);
          rs.on('error', () => {
            if (!res.headersSent) res.writeHead(500);
            res.end();
          });
          res.on('close', () => rs.destroy());
          rs.pipe(res);
          return;
        }

        // Zero-copy HTTP streaming input upload for large in-memory Blobs without a native disk path
        if (req.method === 'PUT' && pathname.startsWith('/__ff-in/')) {
          const parts = pathname.slice('/__ff-in/'.length).split('/');
          const taskId = parts[0] || '';
          const rawName = parts.slice(1).join('/');
          const safeName = path.basename(rawName);
          if (!/^[a-zA-Z0-9_-]{6,64}$/.test(taskId) || !safeName || safeName === '.' || safeName === '..') {
            res.writeHead(400);
            res.end('Invalid upload target');
            return;
          }
          let stageDir = nativeFFmpegStagingDirs.get(taskId);
          if (!stageDir || !fs.existsSync(stageDir)) {
            stageDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zerodrop-ff-'));
            nativeFFmpegStagingDirs.set(taskId, stageDir);
          }
          const targetPath = path.join(stageDir, safeName);
          const ws = fs.createWriteStream(targetPath);
          let finished = false;
          const fail = (err) => {
            if (finished) return;
            finished = true;
            ws.destroy();
            try {
              if (fs.existsSync(targetPath)) fs.unlinkSync(targetPath);
            } catch {
              // ignore
            }
            if (!res.headersSent) res.writeHead(500);
            res.end(String(err || 'Upload failed'));
          };
          req.on('error', fail);
          req.on('aborted', () => fail('Upload aborted'));
          ws.on('error', fail);
          ws.on('finish', () => {
            if (finished) return;
            finished = true;
            res.writeHead(200, { 'Content-Type': 'application/json' });
            res.end('{"ok":true}');
          });
          req.pipe(ws);
          return;
        }

        // Zero-copy HTTP Range streaming for native FFmpeg output files (supports multi-GB video playback & fetch!)
        if ((req.method === 'GET' || req.method === 'HEAD') && pathname.startsWith('/__ff-out/')) {
          const token = path.basename(pathname.slice('/__ff-out/'.length));
          const entry = nativeFFmpegOutputs.get(token);
          if (!entry || !fs.existsSync(entry.filePath)) {
            res.writeHead(404);
            res.end('Output not found');
            return;
          }
          const stat = fs.statSync(entry.filePath);
          const total = stat.size;
          const contentType = entry.mime || 'application/octet-stream';
          const rangeHeader = req.headers.range;

          if (rangeHeader && typeof rangeHeader === 'string') {
            const match = rangeHeader.match(/bytes=(\d*)-(\d*)/);
            if (!match) {
              res.writeHead(416, { 'Content-Range': `bytes */${total}` });
              res.end();
              return;
            }
            let start = match[1] ? parseInt(match[1], 10) : 0;
            let end = match[2] ? parseInt(match[2], 10) : total - 1;
            if (!match[1] && match[2]) {
              const suffix = parseInt(match[2], 10);
              start = Math.max(0, total - suffix);
              end = total - 1;
            }
            if (isNaN(start) || isNaN(end) || start > end || start >= total) {
              res.writeHead(416, { 'Content-Range': `bytes */${total}` });
              res.end();
              return;
            }
            end = Math.min(end, total - 1);
            const chunkLen = end - start + 1;
            res.writeHead(206, {
              'Content-Range': `bytes ${start}-${end}/${total}`,
              'Accept-Ranges': 'bytes',
              'Content-Length': chunkLen,
              'Content-Type': contentType,
              'Cache-Control': 'no-store',
            });
            if (req.method === 'HEAD') {
              res.end();
              return;
            }
            const rs = fs.createReadStream(entry.filePath, { start, end });
            rs.on('error', () => {
              if (!res.headersSent) res.writeHead(500);
              res.end();
            });
            res.on('close', () => rs.destroy());
            rs.pipe(res);
            return;
          }

          res.writeHead(200, {
            'Accept-Ranges': 'bytes',
            'Content-Length': total,
            'Content-Type': contentType,
            'Cache-Control': 'no-store',
          });
          if (req.method === 'HEAD') {
            res.end();
            return;
          }
          const rs = fs.createReadStream(entry.filePath);
          rs.on('error', () => {
            if (!res.headersSent) res.writeHead(500);
            res.end();
          });
          res.on('close', () => rs.destroy());
          rs.pipe(res);
          return;
        }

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

        if (pathname.startsWith('/tesseract/')) {
          const rel = path.basename(pathname);
          const candidate = getBundledTesseractFile(rel);
          if (candidate && fs.existsSync(candidate) && fs.statSync(candidate).isFile()) {
            const stat = fs.statSync(candidate);
            const ext = path.extname(candidate).toLowerCase();
            res.writeHead(200, {
              'Content-Type': MIME_TYPES[ext] || 'application/javascript; charset=utf-8',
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
        const missingOrDir =
          !resolved.startsWith(distDir) ||
          !fs.existsSync(resolved) ||
          fs.statSync(resolved).isDirectory();
        if (missingOrDir) {
          // Never serve index.html as JS/CSS/WASM for missing static assets (return 404 for clear diagnostics)
          if (pathname.startsWith('/assets/') || /\.[a-z0-9]{2,6}$/i.test(pathname)) {
            res.writeHead(404);
            res.end('Not Found');
            return;
          }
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

    let triedPreferred = false;
    const onListening = () => {
      const addr = server.address();
      if (!addr || typeof addr === 'string') {
        reject(new Error('Failed to bind local server port'));
        return;
      }
      resolve({ server, url: `http://127.0.0.1:${addr.port}` });
    };
    server.on('listening', onListening);
    server.on('error', (err) => {
      if (!triedPreferred && err && (err.code === 'EADDRINUSE' || err.code === 'EACCES')) {
        triedPreferred = true;
        server.listen(0, '127.0.0.1');
        return;
      }
      reject(err);
    });
    // Prefer a deterministic loopback port so Chromium preserves origin storage (IndexedDB/Tesseract cache)
    // across restarts, falling back cleanly to an ephemeral OS port if already taken.
    server.listen(PREFERRED_LOCAL_PORT, '127.0.0.1');
  });
}

function registerIpcHandlers() {
  // Back up UI preferences to disk so they survive port fallback or Chromium origin resets.
  const keys = new Set([
    'zerodrop-tool-order-v1',
    'zerodrop-theme',
    'zerodrop-locale',
    'zerodrop_batch_workflows_v3',
    'zerodrop-local-save-settings-v1',
  ]);
  const prefsPath = path.join(app.getPath('userData'), 'ui-preferences.json');
  function isValidPrefValue(key, value) {
    if (typeof value !== 'string') return false;
    if (Buffer.byteLength(value, 'utf8') > MAX_PREF_VALUE_BYTES) return false;
    if (key === 'zerodrop-theme') return value === 'light' || value === 'dark';
    if (key === 'zerodrop-locale') return value === 'zh' || value === 'en';
    if (
      key === 'zerodrop-tool-order-v1' ||
      key === 'zerodrop_batch_workflows_v3' ||
      key === 'zerodrop-local-save-settings-v1'
    ) {
      try {
        JSON.parse(value);
        return true;
      } catch {
        return false;
      }
    }
    return true;
  }
  function writePreferences(values) {
    const serialized = JSON.stringify(values);
    if (Buffer.byteLength(serialized, 'utf8') > MAX_PREFS_TOTAL_BYTES) {
      throw new Error('PREFS_SIZE_LIMIT');
    }
    writeFileAtomicSync(prefsPath, serialized, { mode: 0o600 });
  }
  const prefs = Object.create(null);
  try {
    const saved = JSON.parse(fs.readFileSync(prefsPath, 'utf8'));
    if (!saved || typeof saved !== 'object' || Array.isArray(saved)) {
      throw new Error('Invalid UI preferences root');
    }
    for (const key of keys) {
      if (isValidPrefValue(key, saved[key])) prefs[key] = saved[key];
    }
    if (Object.prototype.hasOwnProperty.call(saved, 'zerodrop_batch_draft_v1')) {
      try {
        writePreferences(prefs);
      } catch (writeErr) {
        console.warn('Cannot rewrite sanitized UI preferences', writeErr);
      }
    }
  } catch (err) {
    if (err && err.code !== 'ENOENT') {
      console.warn('Cannot read UI preferences', err);
      try {
        fs.copyFileSync(prefsPath, `${prefsPath}.corrupt.bak`);
      } catch {
        // ignore backup failure
      }
    }
  }
  if (!prefs['zerodrop-theme'] && desktopSettings.theme) prefs['zerodrop-theme'] = desktopSettings.theme;
  const trusted = (event) =>
    Boolean(
      mainWindow &&
        !mainWindow.isDestroyed() &&
        event.sender === mainWindow.webContents &&
        event.senderFrame === mainWindow.webContents.mainFrame
    );
  ipcMain.on('zerodrop:preferences:read', (event) => {
    event.returnValue = trusted(event) ? prefs : {};
  });
  ipcMain.on('zerodrop:preferences:write', (event, key, value) => {
    if (!trusted(event) || !keys.has(key) || !isValidPrefValue(key, value)) {
      event.returnValue = false;
      return;
    }
    if (prefs[key] === value) {
      event.returnValue = true;
      return;
    }
    try {
      const next = { ...prefs, [key]: value };
      writePreferences(next);
      prefs[key] = value;
      event.returnValue = true;
    } catch (err) {
      event.returnValue = false;
      console.warn('Cannot save UI preferences', err);
    }
  });

  ipcMain.handle('zerodrop:settings:get', () => getSettingsSnapshot());

  ipcMain.handle('zerodrop:settings:set-quicksave', (_event, enabled) => {
    desktopSettings = { ...desktopSettings, quickSave: Boolean(enabled) };
    writeDesktopSettings(desktopSettings);
    return getSettingsSnapshot();
  });

  ipcMain.handle('zerodrop:settings:update', (_event, patch) => {
    if (patch && typeof patch === 'object') {
      const next = { ...desktopSettings };
      if (typeof patch.quickSave === 'boolean') next.quickSave = patch.quickSave;
      if (typeof patch.autoBatchSubfolder === 'boolean') {
        next.autoBatchSubfolder = patch.autoBatchSubfolder;
      }
      if (typeof patch.saveDir === 'string') {
        next.saveDir = patch.saveDir.trim();
      }
      desktopSettings = next;
      writeDesktopSettings(desktopSettings);
    }
    return getSettingsSnapshot();
  });

  ipcMain.handle('zerodrop:settings:pick-save-dir', async () => {
    const startDir = getEffectiveSaveDir();
    const res = await dialog.showOpenDialog(mainWindow || undefined, {
      defaultPath: fs.existsSync(startDir) ? startDir : app.getPath('downloads'),
      properties: ['openDirectory', 'createDirectory'],
    });
    if (res.canceled || !res.filePaths || !res.filePaths[0]) {
      return { canceled: true, settings: getSettingsSnapshot() };
    }
    desktopSettings = { ...desktopSettings, saveDir: res.filePaths[0] };
    writeDesktopSettings(desktopSettings);
    return { canceled: false, settings: getSettingsSnapshot() };
  });

  ipcMain.on('zerodrop:settings:set-theme', (_event, theme) => {
    if (theme !== 'dark' && theme !== 'light') return;
    if (desktopSettings.theme !== theme) {
      desktopSettings = { ...desktopSettings, theme };
      writeDesktopSettings(desktopSettings);
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.setBackgroundColor(theme === 'dark' ? '#0B0C0F' : '#FAFAFB');
    }
  });

  ipcMain.handle('zerodrop:shell:show-item', (_event, filePath) => {
    if (typeof filePath === 'string' && fs.existsSync(filePath)) {
      shell.showItemInFolder(filePath);
    }
  });

  ipcMain.handle('zerodrop:shell:open-dir', async (_event, dirPath) => {
    const target = typeof dirPath === 'string' && dirPath.trim() ? dirPath.trim() : getEffectiveSaveDir();
    try {
      fs.mkdirSync(target, { recursive: true });
      await shell.openPath(target);
    } catch {
      // ignore shell open errors
    }
  });

  ipcMain.handle('zerodrop:fs:save-files', async (_event, payload) => {
    const files = Array.isArray(payload?.files) ? payload.files : [];
    if (files.length === 0) {
      throw new Error('No files provided to save');
    }

    return enqueueDesktopFsSave(async () => {
      const baseDir = getEffectiveSaveDir();
      fs.mkdirSync(baseDir, { recursive: true });

      const subfolder = typeof payload?.subfolder === 'string' ? payload.subfolder.trim() : '';
      const targetDir = subfolder ? getUniqueDirPath(baseDir, subfolder) : baseDir;
      fs.mkdirSync(targetDir, { recursive: true });

      let existing = [];
      try {
        existing = await fs.promises.readdir(targetDir);
      } catch {
        existing = [];
      }
      const plannedNames = uniqueOutputNamesDesktop(
        files.map((item, idx) => item?.name || `zerodrop-${Date.now()}-${idx}.bin`),
        existing
      );

      const savedPaths = [];
      for (let i = 0; i < files.length; i++) {
        const buf = Buffer.from(files[i].data);
        const targetPath = await writeBufferExclusive(targetDir, plannedNames[i], buf);
        savedPaths.push(targetPath);
      }

      if (mainWindow && !mainWindow.isDestroyed() && savedPaths.length > 0) {
        mainWindow.webContents.send('zerodrop:download-complete', {
          filename:
            savedPaths.length > 1
              ? `${path.basename(targetDir)} (${savedPaths.length})`
              : path.basename(savedPaths[0]),
          savedPath: savedPaths[0],
          savedDir: targetDir,
          count: savedPaths.length,
        });
      }

      return { savedDir: targetDir, savedPaths, count: savedPaths.length };
    });
  });

  ipcMain.handle('zerodrop:fs:save-native-ffmpeg', async (_event, payload) => {
    const token = payload?.token;
    const entry = typeof token === 'string' ? nativeFFmpegOutputs.get(token) : null;
    if (!entry || !fs.existsSync(entry.filePath)) {
      throw new Error('Processed output file expired — please run again.');
    }

    return enqueueDesktopFsSave(async () => {
      const baseDir = getEffectiveSaveDir();
      fs.mkdirSync(baseDir, { recursive: true });

      const subfolder = typeof payload?.subfolder === 'string' ? payload.subfolder.trim() : '';
      const targetDir = subfolder ? getUniqueDirPath(baseDir, subfolder) : baseDir;
      fs.mkdirSync(targetDir, { recursive: true });

      const safeName = sanitizeOutputFilename(payload?.filename || 'zerodrop-video.mp4', '', 'zerodrop-video.mp4');
      const targetPath = await copyFileExclusive(entry.filePath, targetDir, safeName, 'zerodrop-video.mp4');

      if (mainWindow && !mainWindow.isDestroyed()) {
        mainWindow.webContents.send('zerodrop:download-complete', {
          filename: path.basename(targetPath),
          savedPath: targetPath,
          savedDir: targetDir,
          count: 1,
        });
      }
      return { savedDir: targetDir, savedPaths: [targetPath], count: 1 };
    });
  });

  ipcMain.on('zerodrop:renderer-ready', () => {
    rendererReady = true;
    if (typeof pendingRevealWindow === 'function') {
      pendingRevealWindow();
    }
    if (pendingOpenFilePaths.length > 0) {
      const queued = pendingOpenFilePaths.splice(0, pendingOpenFilePaths.length);
      dispatchOpenFilesToRenderer(queued);
    }
  });

  ipcMain.handle('zerodrop:ffmpeg:hw-info', () => getHardwareEncoderCapabilities());

  // Native multi-core zero-copy FFmpeg runner over IPC (0 bytes of large video sent through Mojo IPC!)
  ipcMain.handle('zerodrop:ffmpeg:run', async (event, payload) => {
    const ffmpegBin = resolveNativeFFmpegPath();
    if (!ffmpegBin) {
      throw new Error('Native FFmpeg binary unavailable');
    }

    const { taskId, inputs, args, fallbackArgs, outputName, outputMime } = payload;
    let tempDir = nativeFFmpegStagingDirs.get(taskId);
    if (tempDir && fs.existsSync(tempDir)) {
      nativeFFmpegStagingDirs.delete(taskId);
    } else {
      tempDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zerodrop-ff-'));
    }

    const tempInputFilesToClean = [];
    const stagedIndirectInputs = new Set();
    let keepOutputDir = false;

    try {
      const attemptList = [
        args,
        ...(Array.isArray(fallbackArgs) ? fallbackArgs.filter((a) => Array.isArray(a) && a.length > 0) : []),
      ];

      // Stage uploaded / tiny inline inputs once before running attempts
      for (const inp of inputs) {
        const safeName = path.basename(inp.name);
        const target = path.join(tempDir, safeName);
        if (inp.sourcePath && typeof inp.sourcePath === 'string' && fs.existsSync(inp.sourcePath)) {
          continue;
        } else if (inp.uploaded) {
          if (!fs.existsSync(target)) {
            throw new Error(`Staged input file missing: ${safeName}`);
          }
          tempInputFilesToClean.push(target);
        } else if (inp.data) {
          fs.writeFileSync(target, Buffer.from(inp.data));
          tempInputFilesToClean.push(target);
        } else {
          throw new Error(`Missing input payload for ${safeName}`);
        }
      }

      const outPath = path.join(tempDir, path.basename(outputName));
      let succeededAttemptIndex = 0;
      let lastError = null;

      for (let attemptIdx = 0; attemptIdx < attemptList.length; attemptIdx++) {
        const rewrittenArgs = [...attemptList[attemptIdx]];

        for (const inp of inputs) {
          const safeName = path.basename(inp.name);
          const target = path.join(tempDir, safeName);
          if (!(inp.sourcePath && typeof inp.sourcePath === 'string' && fs.existsSync(inp.sourcePath))) {
            continue;
          }

          let replacedInArgs = false;
          for (let i = 0; i < rewrittenArgs.length - 1; i++) {
            if (rewrittenArgs[i] === safeName) {
              rewrittenArgs[i] = inp.sourcePath;
              replacedInArgs = true;
            }
          }

          if (!replacedInArgs && !stagedIndirectInputs.has(safeName)) {
            let linked = false;
            try {
              fs.linkSync(inp.sourcePath, target);
              linked = true;
            } catch {
              try {
                fs.symlinkSync(inp.sourcePath, target, 'file');
                linked = true;
              } catch {
                // cross-drive without symlink privilege: copy directly disk-to-disk in OS (0 renderer RAM)
              }
            }
            if (!linked) {
              await fs.promises.copyFile(inp.sourcePath, target);
            }
            stagedIndirectInputs.add(safeName);
            tempInputFilesToClean.push(target);
          }
        }

        if (canceledFFmpegTasks.has(taskId)) {
          throw new Error('ABORTED');
        }

        // Remove any partial output left over from a failed GPU attempt before retrying fallback
        try {
          if (fs.existsSync(outPath)) fs.unlinkSync(outPath);
        } catch {
          // ignore
        }

        const fullArgs = ['-y', '-hide_banner', ...rewrittenArgs];
        let durationSec = null;
        let stderrTail = '';

        try {
          await new Promise((resolve, reject) => {
            if (canceledFFmpegTasks.has(taskId)) {
              reject(new Error('ABORTED'));
              return;
            }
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
              const speedMatches = [...text.matchAll(/speed=\s*([\d.]+)x/g)];
              const speedVal =
                speedMatches.length > 0 ? Number(speedMatches[speedMatches.length - 1][1]) : null;

              if (timeMatches.length > 0 && durationSec && durationSec > 0) {
                const last = timeMatches[timeMatches.length - 1][1];
                const cur = parseFFmpegTimeSeconds(last);
                if (cur !== null) {
                  const pct = Math.max(1, Math.min(99, Math.round((cur / durationSec) * 100)));
                  const remaining = Math.max(0, durationSec - cur);
                  const etaSec =
                    speedVal && Number.isFinite(speedVal) && speedVal > 0.05
                      ? Math.max(1, Math.round(remaining / speedVal))
                      : null;
                  if (!event.sender.isDestroyed()) {
                    event.sender.send('zerodrop:ffmpeg:progress', {
                      taskId,
                      percent: pct,
                      speed: speedVal && Number.isFinite(speedVal) ? speedVal : null,
                      etaSec,
                      attemptIndex: attemptIdx,
                    });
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

          if (!fs.existsSync(outPath) || fs.statSync(outPath).size === 0) {
            throw new Error('FFmpeg did not produce expected output file');
          }

          succeededAttemptIndex = attemptIdx;
          lastError = null;
          break;
        } catch (err) {
          lastError = err;
          if (err instanceof Error && err.message === 'ABORTED') {
            throw err;
          }
          // Try next fallback attempt if available (e.g. CUDA zero-copy -> CPU decode + GPU -> CPU libx264)
          if (attemptIdx < attemptList.length - 1 && !event.sender.isDestroyed()) {
            event.sender.send('zerodrop:ffmpeg:progress', {
              taskId,
              percent: 1,
              speed: null,
              etaSec: null,
              attemptIndex: attemptIdx + 1,
            });
          }
        }
      }

      if (lastError) {
        throw lastError;
      }

      // Free staged/copied temporary inputs immediately while keeping the output file ready for streaming/saving
      for (const f of tempInputFilesToClean) {
        if (f !== outPath) {
          try {
            if (fs.existsSync(f)) fs.unlinkSync(f);
          } catch {
            // ignore
          }
        }
      }

      const stat = fs.statSync(outPath);
      const token = `${taskId}-${Date.now().toString(36)}`;
      const mime = outputMime || MIME_TYPES[path.extname(outPath).toLowerCase()] || 'application/octet-stream';

      // Cap retained temporary outputs so disk never fills up if a caller forgets to release
      while (nativeFFmpegOutputs.size >= MAX_CACHED_FFMPEG_OUTPUTS) {
        const oldestKey = nativeFFmpegOutputs.keys().next().value;
        if (!oldestKey) break;
        releaseFFmpegOutputToken(oldestKey);
      }

      nativeFFmpegOutputs.set(token, { filePath: outPath, tempDir, size: stat.size, mime });
      keepOutputDir = true;

      if (!event.sender.isDestroyed()) {
        event.sender.send('zerodrop:ffmpeg:progress', {
          taskId,
          percent: 100,
          speed: null,
          etaSec: 0,
          attemptIndex: succeededAttemptIndex,
        });
      }
      return {
        token,
        url: `/__ff-out/${token}`,
        size: stat.size,
        mime,
        attemptIndex: succeededAttemptIndex,
      };
    } finally {
      activeFFmpegJobs.delete(taskId);
      canceledFFmpegTasks.delete(taskId);
      if (!keepOutputDir) {
        safeRemoveDir(tempDir);
      }
    }
  });

  ipcMain.handle('zerodrop:ffmpeg:cancel', (_event, taskId) => {
    if (typeof taskId === 'string') {
      canceledFFmpegTasks.add(taskId);
      // Bound set size in case cancel is ever called for a non-running taskId
      if (canceledFFmpegTasks.size > 64) {
        const oldest = canceledFFmpegTasks.values().next().value;
        if (oldest) canceledFFmpegTasks.delete(oldest);
      }
    }
    const child = activeFFmpegJobs.get(taskId);
    if (child) {
      try {
        child.kill('SIGKILL');
      } catch {
        // ignore
      }
      activeFFmpegJobs.delete(taskId);
    }
    const staged = nativeFFmpegStagingDirs.get(taskId);
    if (staged) {
      nativeFFmpegStagingDirs.delete(taskId);
      safeRemoveDir(staged);
    }
  });

  ipcMain.handle('zerodrop:ffmpeg:release', (_event, token) => {
    if (typeof token === 'string') {
      releaseFFmpegOutputToken(token);
    }
  });

  ipcMain.handle('zerodrop:ffmpeg:save', async (_event, { token, filename }) => {
    const entry = typeof token === 'string' ? nativeFFmpegOutputs.get(token) : null;
    if (!entry || !fs.existsSync(entry.filePath)) {
      throw new Error('Processed output file expired — please run again.');
    }

    const safeName = sanitizeOutputFilename(filename);
    const saveBaseDir = desktopSettings.saveDir ? getEffectiveSaveDir() : app.getPath('downloads');
    fs.mkdirSync(saveBaseDir, { recursive: true });
    let targetPath;

    if (desktopSettings.quickSave) {
      targetPath = await enqueueDesktopFsSave(() =>
        copyFileExclusive(entry.filePath, saveBaseDir, safeName, 'zerodrop-output.mp4')
      );
    } else {
      const res = await dialog.showSaveDialog(mainWindow || undefined, {
        defaultPath: path.join(saveBaseDir, safeName),
      });
      if (res.canceled || !res.filePath) {
        return { canceled: true };
      }
      targetPath = res.filePath;
      await fs.promises.copyFile(entry.filePath, targetPath);
    }
    if (mainWindow && !mainWindow.isDestroyed()) {
      mainWindow.webContents.send('zerodrop:download-complete', {
        filename: path.basename(targetPath),
        savedPath: targetPath,
      });
    }
    return { canceled: false, savedPath: targetPath };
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

  rendererReady = false;
  mainWindow = new BrowserWindow({
    width: 1280,
    height: 840,
    minWidth: 900,
    minHeight: 620,
    title: 'ZeroDrop',
    backgroundColor: resolveWindowBackgroundColor(),
    icon: fs.existsSync(iconPath) ? iconPath : undefined,
    autoHideMenuBar: true,
    show: false,
    webPreferences: {
      preload: path.join(__dirname, 'preload.cjs'),
      contextIsolation: true,
      nodeIntegration: false,
      // ZeroDrop strictly loads local bundled UI from 127.0.0.1 and blocks all external navigation;
      // disabling Chromium's restricted Windows AppContainer sandbox prevents renderer crashes
      // (STATUS_ACCESS_DENIED) if the user moves the installation folder to a custom-ACL directory.
      sandbox: false,
      additionalArguments: [
        `--zerodrop-ffmpeg=${hasBundledFFmpeg() ? '1' : '0'}`,
        `--zerodrop-native-ffmpeg=${nativeFFmpegOk ? '1' : '0'}`,
        `--zerodrop-ocr=${hasBundledOcr() ? '1' : '0'}`,
        `--zerodrop-tesseract=${hasBundledTesseract() ? '1' : '0'}`,
        `--zerodrop-version=${app.getVersion()}`,
      ],
    },
  });

  let shown = false;
  let readyToShowFired = false;
  let revealFallbackTimer = null;
  const revealWindow = () => {
    if (shown || !mainWindow || mainWindow.isDestroyed()) return;
    shown = true;
    pendingRevealWindow = null;
    if (revealFallbackTimer) {
      clearTimeout(revealFallbackTimer);
      revealFallbackTimer = null;
    }
    mainWindow.show();
  };
  const tryRevealWhenPainted = () => {
    if (readyToShowFired && rendererReady) {
      revealWindow();
    }
  };
  pendingRevealWindow = tryRevealWhenPainted;
  mainWindow.once('ready-to-show', () => {
    readyToShowFired = true;
    tryRevealWhenPainted();
  });
  revealFallbackTimer = setTimeout(revealWindow, 2500);

  let lastKnownUrl = targetUrl;
  let recentCrashTimes = [];
  const allowedOrigin = new URL(targetUrl).origin;

  mainWindow.webContents.on('did-navigate', (_event, url) => {
    if (url.startsWith(allowedOrigin)) lastKnownUrl = url;
  });
  mainWindow.webContents.on('did-navigate-in-page', (_event, url) => {
    if (url.startsWith(allowedOrigin)) lastKnownUrl = url;
  });

  // Prevent accidental file drops outside dropzones from navigating away from the app
  mainWindow.webContents.on('will-navigate', (event, url) => {
    if (!url.startsWith(allowedOrigin)) {
      event.preventDefault();
    }
  });

  // Recover gracefully if Chromium renderer ever exits unexpectedly — stay on the active tool,
  // log diagnostics, and alert clearly if repeated crashes occur instead of silently looping back to Home!
  mainWindow.webContents.on('render-process-gone', (_event, details) => {
    if (details.reason === 'clean-exit' || !mainWindow || mainWindow.isDestroyed()) return;
    appendCrashLog(
      `render-process-gone reason=${details.reason} exitCode=${details.exitCode} url=${lastKnownUrl} exec=${process.execPath} cwd=${process.cwd()}`
    );
    const now = Date.now();
    recentCrashTimes = recentCrashTimes.filter((t) => now - t < 15000);
    recentCrashTimes.push(now);

    if (recentCrashTimes.length >= 2) {
      void dialog
        .showMessageBox(mainWindow, {
          type: 'warning',
          title: 'ZeroDrop 运行环境异常',
          message: '渲染进程意外中止，未能继续当前操作',
          detail:
            `原因：${details.reason} (code ${details.exitCode})\n` +
            `请重试当前操作；如果问题持续，可在软件日志目录查看 crash.log。`,
          buttons: ['重新加载当前页面', '返回首页'],
          defaultId: 0,
        })
        .then(({ response }) => {
          recentCrashTimes = [];
          if (mainWindow && !mainWindow.isDestroyed()) {
            void mainWindow.loadURL(response === 0 ? lastKnownUrl : targetUrl);
          }
        });
      return;
    }

    setTimeout(() => {
      if (mainWindow && !mainWindow.isDestroyed()) {
        void mainWindow.loadURL(lastKnownUrl);
      }
    }, 300);
  });

  mainWindow.webContents.setWindowOpenHandler(({ url }) => {
    if (url.startsWith('http://') || url.startsWith('https://')) {
      shell.openExternal(url);
    }
    return { action: 'deny' };
  });

  mainWindow.webContents.session.on('will-download', (_event, item) => {
    const saveBaseDir = desktopSettings.saveDir ? getEffectiveSaveDir() : app.getPath('downloads');
    const filename = sanitizeOutputFilename(item.getFilename(), '', 'zerodrop-download');

    if (desktopSettings.quickSave) {
      fs.mkdirSync(saveBaseDir, { recursive: true });
      const targetPath = getUniqueDownloadPath(saveBaseDir, filename);
      item.setSavePath(targetPath);
    } else {
      item.setSaveDialogOptions({
        defaultPath: path.join(saveBaseDir, filename),
      });
    }

    item.once('done', (_e, state) => {
      if (state === 'completed' && mainWindow && !mainWindow.isDestroyed()) {
        const savedPath = item.getSavePath();
        mainWindow.webContents.send('zerodrop:download-complete', {
          filename: savedPath ? path.basename(savedPath) : filename,
          savedPath,
        });
      }
    });
  });

  await mainWindow.loadURL(targetUrl);

  mainWindow.on('closed', () => {
    rendererReady = false;
    pendingRevealWindow = null;
    if (revealFallbackTimer) {
      clearTimeout(revealFallbackTimer);
      revealFallbackTimer = null;
    }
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
    // Always normalize cwd to the actual executable directory so a stale desktop shortcut
    // pointing at a deleted old folder can never break native Windows file pickers or COM calls.
    if (app.isPackaged) {
      try {
        process.chdir(path.dirname(process.execPath));
      } catch {
        // ignore chdir errors
      }
    }

    desktopSettings = readDesktopSettings();
    registerIpcHandlers();
    buildAppMenu();
    void createWindow();
    void getHardwareEncoderCapabilities();
    healMovedWindowsInstall();

    app.on('activate', () => {
      if (BrowserWindow.getAllWindows().length === 0) {
        void createWindow();
      }
    });
  });

  app.on('before-quit', () => {
    cleanupAllFFmpegTempDirs();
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
    cleanupAllFFmpegTempDirs();

    if (staticServer) {
      staticServer.close();
      staticServer = null;
    }
    if (process.platform !== 'darwin') {
      app.quit();
    }
  });
}
