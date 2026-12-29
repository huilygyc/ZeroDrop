import { savePreference } from '../lib/preferences';
import { Capacitor, registerPlugin } from '@capacitor/core';
import JSZip from 'jszip';
import { downloadBlob, sanitizeFilename } from './format';
import { saveFilesToMobileVault } from './mobileFileVault';
import { isMobilePlatform } from './mobilePlatform';

interface ZeroDropLocalSavePlugin {
  saveFile(options: {
    filename: string;
    subfolder: string;
    mimeType: string;
    base64Data: string;
  }): Promise<{ savedName: string; uri: string; relativeFolder: string }>;
  beginSave(options: {
    filename: string;
    subfolder: string;
    mimeType: string;
  }): Promise<{ sessionId: string; displayName: string; relativeFolder: string }>;
  writeChunk(options: { sessionId: string; base64Chunk: string }): Promise<void>;
  finishSave(options: {
    sessionId: string;
  }): Promise<{ savedName: string; uri: string; relativeFolder: string }>;
  abortSave(options: { sessionId: string }): Promise<void>;
}

const NativeAndroidLocalSave = registerPlugin<ZeroDropLocalSavePlugin>('ZeroDropLocalSave');
const DESKTOP_IPC_BATCH_LIMIT = 24 * 1024 * 1024; // 24 MiB threshold for per-file/streaming Electron saves

const SETTINGS_STORAGE_KEY = 'zerodrop-local-save-settings-v1';
const SETTINGS_CHANGED_EVENT = 'zerodrop-local-save-settings-changed';
const WEB_DIR_DB_NAME = 'ZeroDropLocalSaveHandlesV1';
const WEB_DIR_STORE = 'handles';
const WEB_DIR_KEY = 'save-dir';

export interface LocalSaveSettings {
  /** Automatically create a dedicated subfolder when saving multiple files or batch runs */
  autoBatchSubfolder: boolean;
  /** Desktop Electron: skip Save-As dialog on regular Download clicks */
  quickSave: boolean;
  /** Desktop Electron: custom save directory (empty string = default Downloads/ZeroDrop) */
  desktopSaveDir: string;
  /** Desktop Electron: resolved effective save path */
  desktopEffectiveSaveDir: string;
  /** Desktop Electron: default save path */
  desktopDefaultSaveDir: string;
  /** Web (Chrome/Edge): chosen FileSystemDirectoryHandle name */
  webDirName: string | null;
  /** Android native: subfolder inside public Documents/ (default 'ZeroDrop') */
  androidSubfolder: string;
  /** Android native: also copy saved outputs into in-app Local File Vault */
  androidAlsoSaveToVault: boolean;
}

export interface SaveOutputItem {
  blob: Blob;
  filename: string;
}

export interface SaveOutputsOptions {
  sourceToolId: string;
  sourceToolNameZh: string;
  sourceToolNameEn: string;
  locale: 'zh' | 'en';
  files?: SaveOutputItem[];
  /** Optional zero-copy native FFmpeg token on Desktop Electron for giant videos */
  nativeToken?: string;
  nativeFilename?: string;
  /** Optional explicit subfolder name (e.g. from Custom Batch Workflow) */
  subfolderName?: string;
  /** Force creating a dedicated subfolder even for 1 file (e.g. Custom Batch Workflow) */
  forceSubfolder?: boolean;
}

export interface SaveOutputsResult {
  count: number;
  mode: 'electron-fs' | 'web-fs' | 'android-fs' | 'mobile-vault' | 'browser-download';
  /** Human-readable destination label (folder name or path) */
  locationLabel: string;
  /** Full path on Electron Desktop for opening Explorer/Finder */
  savedPath?: string;
  savedDir?: string;
  /** Whether files were also indexed into Mobile File Vault */
  savedToVault?: boolean;
}

interface WebDirHandleLike {
  keys(): AsyncIterableIterator<string>;
  name: string;
  queryPermission?: (desc?: { mode?: 'read' | 'readwrite' }) => Promise<string>;
  requestPermission?: (desc?: { mode?: 'read' | 'readwrite' }) => Promise<string>;
  getDirectoryHandle: (
    name: string,
    opts?: { create?: boolean }
  ) => Promise<WebDirHandleLike>;
  getFileHandle: (
    name: string,
    opts?: { create?: boolean }
  ) => Promise<{
    createWritable: () => Promise<{
      write: (data: Blob | Uint8Array) => Promise<void>;
      close: () => Promise<void>;
      abort: () => Promise<void>;
    }>;
  }>;
  removeEntry?: (name: string) => Promise<void>;
}

interface StoredPrefs {
  autoBatchSubfolder: boolean;
  androidSubfolder: string;
  androidAlsoSaveToVault: boolean;
}

export function getAppVersion(): string {
  if (typeof window !== 'undefined' && window.zeroDropDesktop?.appVersion) {
    return window.zeroDropDesktop.appVersion;
  }
  return typeof __APP_VERSION__ === 'string' && __APP_VERSION__ ? __APP_VERSION__ : '1.5.1';
}

export function isElectronDesktop(): boolean {
  return typeof window !== 'undefined' && Boolean(window.zeroDropDesktop?.isDesktop);
}

export function isAndroidNative(): boolean {
  return Capacitor.isNativePlatform();
}

export function supportsWebDirectoryPicker(): boolean {
  return (
    typeof window !== 'undefined' &&
    !isElectronDesktop() &&
    !isAndroidNative() &&
    !isMobilePlatform() &&
    typeof (window as Window & { showDirectoryPicker?: unknown }).showDirectoryPicker === 'function'
  );
}

const WINDOWS_RESERVED_NAME_RE = /^(con|prn|aux|nul|com[1-9]|lpt[1-9])$/i;

export function sanitizeFolderSegment(name: string, fallback = 'ZeroDrop'): string {
  const cleaned = String(name || '')
    .normalize('NFC')
    .replace(/[<>:"/\\|?*\x00-\x1F\x7F]/g, '_')
    .trim()
    .replace(/^\.+|[. ]+$/g, '')
    .trim();
  if (!cleaned) return fallback;
  const base = cleaned.split('.')[0];
  return WINDOWS_RESERVED_NAME_RE.test(base) ? `_${cleaned}` : cleaned;
}

export function sanitizeAndroidSubfolderPath(raw: string): string {
  const parts = String(raw || '')
    .replace(/\\/g, '/')
    .split('/')
    .map((seg) => sanitizeFolderSegment(seg, ''))
    .filter(Boolean);
  return parts.length > 0 ? parts.join('/') : 'ZeroDrop';
}

export function buildBatchFolderName(baseLabel: string): string {
  const d = new Date();
  const pad = (n: number) => String(n).padStart(2, '0');
  const stamp = `${d.getFullYear()}${pad(d.getMonth() + 1)}${pad(d.getDate())}-${pad(d.getHours())}${pad(d.getMinutes())}`;
  return `${sanitizeFolderSegment(baseLabel, 'Batch')}_${stamp}`;
}

function readStoredPrefs(): StoredPrefs {
  if (typeof window === 'undefined') {
    return {
      autoBatchSubfolder: true,
      androidSubfolder: 'ZeroDrop',
      androidAlsoSaveToVault: true,
    };
  }
  try {
    const raw = localStorage.getItem(SETTINGS_STORAGE_KEY);
    if (!raw) {
      return {
        autoBatchSubfolder: true,
        androidSubfolder: 'ZeroDrop',
        androidAlsoSaveToVault: true,
      };
    }
    const parsed = JSON.parse(raw) as Partial<StoredPrefs>;
    return {
      autoBatchSubfolder:
        typeof parsed.autoBatchSubfolder === 'boolean' ? parsed.autoBatchSubfolder : true,
      androidSubfolder: sanitizeAndroidSubfolderPath(parsed.androidSubfolder || 'ZeroDrop'),
      androidAlsoSaveToVault:
        typeof parsed.androidAlsoSaveToVault === 'boolean' ? parsed.androidAlsoSaveToVault : true,
    };
  } catch {
    return {
      autoBatchSubfolder: true,
      androidSubfolder: 'ZeroDrop',
      androidAlsoSaveToVault: true,
    };
  }
}

function writeStoredPrefs(next: StoredPrefs): void {
  try {
    savePreference(SETTINGS_STORAGE_KEY, JSON.stringify(next));
  } catch {
    // ignore storage quota errors
  }
}

function notifySettingsChanged(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(SETTINGS_CHANGED_EVENT));
  }
}

export function subscribeLocalSaveSettings(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener(SETTINGS_CHANGED_EVENT, listener);
  return () => window.removeEventListener(SETTINGS_CHANGED_EVENT, listener);
}

// --- IndexedDB persistence for Chrome/Edge FileSystemDirectoryHandle ---
function openHandleDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(WEB_DIR_DB_NAME, 1);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(WEB_DIR_STORE)) {
        db.createObjectStore(WEB_DIR_STORE);
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open handle store'));
  });
}

let cachedWebDirHandle: WebDirHandleLike | null | undefined = undefined;

async function getStoredWebDirHandle(): Promise<WebDirHandleLike | null> {
  if (!supportsWebDirectoryPicker()) return null;
  if (cachedWebDirHandle !== undefined) return cachedWebDirHandle;
  try {
    const db = await openHandleDb();
    try {
      const handle = await new Promise<WebDirHandleLike | null>((resolve) => {
        const tx = db.transaction(WEB_DIR_STORE, 'readonly');
        const req = tx.objectStore(WEB_DIR_STORE).get(WEB_DIR_KEY);
        req.onsuccess = () => resolve((req.result as WebDirHandleLike) || null);
        req.onerror = () => resolve(null);
      });
      cachedWebDirHandle = handle;
      return handle;
    } finally {
      db.close();
    }
  } catch {
    cachedWebDirHandle = null;
    return null;
  }
}

async function storeWebDirHandle(handle: WebDirHandleLike | null): Promise<void> {
  cachedWebDirHandle = handle;
  try {
    const db = await openHandleDb();
    try {
      await new Promise<void>((resolve, reject) => {
        const tx = db.transaction(WEB_DIR_STORE, 'readwrite');
        const store = tx.objectStore(WEB_DIR_STORE);
        if (handle) store.put(handle, WEB_DIR_KEY);
        else store.delete(WEB_DIR_KEY);
        tx.oncomplete = () => resolve();
        tx.onerror = () => reject(tx.error || new Error('Failed to store folder handle'));
      });
    } finally {
      db.close();
    }
  } catch {
    // ignore handle persistence error
  }
}

async function ensureWebDirPermission(handle: WebDirHandleLike): Promise<boolean> {
  try {
    if (typeof handle.queryPermission === 'function') {
      const current = await handle.queryPermission({ mode: 'readwrite' });
      if (current === 'granted') return true;
    }
    if (typeof handle.requestPermission === 'function') {
      const granted = await handle.requestPermission({ mode: 'readwrite' });
      return granted === 'granted';
    }
    return true;
  } catch {
    return false;
  }
}

export async function pickWebSaveDirectory(): Promise<WebDirHandleLike | null> {
  if (!supportsWebDirectoryPicker()) return null;
  const picker = (
    window as Window & {
      showDirectoryPicker?: (opts?: { id?: string; mode?: 'readwrite' }) => Promise<WebDirHandleLike>;
    }
  ).showDirectoryPicker;
  if (!picker) return null;
  try {
    const handle = await picker({ id: 'zerodrop-save-dir', mode: 'readwrite' });
    await storeWebDirHandle(handle);
    notifySettingsChanged();
    return handle;
  } catch (err) {
    if (err instanceof DOMException && err.name === 'AbortError') {
      return null;
    }
    throw err;
  }
}

export async function clearWebSaveDirectory(): Promise<void> {
  await storeWebDirHandle(null);
  notifySettingsChanged();
}

export async function loadLocalSaveSettings(): Promise<LocalSaveSettings> {
  const stored = readStoredPrefs();
  if (isElectronDesktop() && window.zeroDropDesktop?.getSettings) {
    try {
      const ds = await window.zeroDropDesktop.getSettings();
      return {
        autoBatchSubfolder:
          typeof ds.autoBatchSubfolder === 'boolean'
            ? ds.autoBatchSubfolder
            : stored.autoBatchSubfolder,
        quickSave: Boolean(ds.quickSave),
        desktopSaveDir: ds.saveDir || '',
        desktopEffectiveSaveDir: ds.effectiveSaveDir || ds.defaultSaveDir || '',
        desktopDefaultSaveDir: ds.defaultSaveDir || '',
        webDirName: null,
        androidSubfolder: stored.androidSubfolder,
        androidAlsoSaveToVault: stored.androidAlsoSaveToVault,
      };
    } catch {
      // fallback below
    }
  }

  const webHandle = await getStoredWebDirHandle();
  return {
    autoBatchSubfolder: stored.autoBatchSubfolder,
    quickSave: false,
    desktopSaveDir: '',
    desktopEffectiveSaveDir: '',
    desktopDefaultSaveDir: '',
    webDirName: webHandle?.name || null,
    androidSubfolder: stored.androidSubfolder,
    androidAlsoSaveToVault: stored.androidAlsoSaveToVault,
  };
}

export async function updateLocalSaveSettings(patch: {
  autoBatchSubfolder?: boolean;
  quickSave?: boolean;
  desktopSaveDir?: string;
  androidSubfolder?: string;
  androidAlsoSaveToVault?: boolean;
}): Promise<LocalSaveSettings> {
  const cur = readStoredPrefs();
  const nextStored: StoredPrefs = {
    autoBatchSubfolder:
      typeof patch.autoBatchSubfolder === 'boolean'
        ? patch.autoBatchSubfolder
        : cur.autoBatchSubfolder,
    androidSubfolder:
      typeof patch.androidSubfolder === 'string'
        ? sanitizeAndroidSubfolderPath(patch.androidSubfolder)
        : cur.androidSubfolder,
    androidAlsoSaveToVault:
      typeof patch.androidAlsoSaveToVault === 'boolean'
        ? patch.androidAlsoSaveToVault
        : cur.androidAlsoSaveToVault,
  };
  writeStoredPrefs(nextStored);

  if (isElectronDesktop() && window.zeroDropDesktop) {
    if (window.zeroDropDesktop.updateSettings) {
      await window.zeroDropDesktop.updateSettings({
        quickSave: patch.quickSave,
        saveDir: patch.desktopSaveDir,
        autoBatchSubfolder: patch.autoBatchSubfolder,
      });
    } else if (typeof patch.quickSave === 'boolean') {
      await window.zeroDropDesktop.setQuickSave(patch.quickSave);
    }
  }

  notifySettingsChanged();
  return loadLocalSaveSettings();
}

export async function pickDesktopSaveDir(): Promise<{
  canceled: boolean;
  settings: LocalSaveSettings;
}> {
  if (isElectronDesktop() && window.zeroDropDesktop?.pickSaveDir) {
    const res = await window.zeroDropDesktop.pickSaveDir();
    notifySettingsChanged();
    return { canceled: res.canceled, settings: await loadLocalSaveSettings() };
  }
  return { canceled: true, settings: await loadLocalSaveSettings() };
}

export async function openDesktopSaveFolder(dirPath?: string): Promise<void> {
  if (!isElectronDesktop()) return;
  if (window.zeroDropDesktop?.openFolder) {
    await window.zeroDropDesktop.openFolder(dirPath);
  } else if (dirPath && window.zeroDropDesktop?.showItemInFolder) {
    await window.zeroDropDesktop.showItemInFolder(dirPath);
  }
}

export function getSaveLocationSummarySync(settings: LocalSaveSettings, locale: 'zh' | 'en'): string {
  if (isElectronDesktop()) {
    return settings.desktopEffectiveSaveDir || (locale === 'zh' ? '系统下载/ZeroDrop' : 'Downloads/ZeroDrop');
  }
  if (isAndroidNative()) {
    return `Documents/${settings.androidSubfolder}`;
  }
  if (supportsWebDirectoryPicker()) {
    return settings.webDirName
      ? settings.webDirName
      : locale === 'zh'
        ? '未绑定目录（点击保存时选择）'
        : 'Not set (pick on first save)';
  }
  if (isMobilePlatform()) {
    return locale === 'zh' ? '应用内本地文件库' : 'In-App Local Vault';
  }
  return locale === 'zh' ? '浏览器默认下载目录' : 'Browser Downloads folder';
}

function blobToBase64(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onloadend = () => {
      const res = typeof reader.result === 'string' ? reader.result : '';
      const commaIdx = res.indexOf(',');
      resolve(commaIdx >= 0 ? res.slice(commaIdx + 1) : res);
    };
    reader.onerror = () => reject(reader.error || new Error('Failed to read blob'));
    reader.readAsDataURL(blob);
  });
}

function isNativeAndroidLocalSaveAvailable(): boolean {
  return (
    Capacitor.isNativePlatform() &&
    Capacitor.getPlatform() === 'android' &&
    Capacitor.isPluginAvailable('ZeroDropLocalSave')
  );
}

async function writeBlobViaAndroidNativeLocalSave(
  blob: Blob,
  filename: string,
  subfolder: string
): Promise<{ savedName: string; relativeFolder: string }> {
  const CHUNK_BYTES = 2 * 1024 * 1024;
  const mimeType = blob.type || 'application/octet-stream';
  if (blob.size <= CHUNK_BYTES) {
    const base64Data = await blobToBase64(blob);
    const res = await NativeAndroidLocalSave.saveFile({
      filename,
      subfolder,
      mimeType,
      base64Data,
    });
    return { savedName: res.savedName || filename, relativeFolder: res.relativeFolder };
  }

  const opened = await NativeAndroidLocalSave.beginSave({
    filename,
    subfolder,
    mimeType,
  });
  try {
    let offset = 0;
    while (offset < blob.size) {
      const slice = blob.slice(offset, Math.min(blob.size, offset + CHUNK_BYTES));
      const base64Chunk = await blobToBase64(slice);
      await NativeAndroidLocalSave.writeChunk({
        sessionId: opened.sessionId,
        base64Chunk,
      });
      offset += CHUNK_BYTES;
    }
    const done = await NativeAndroidLocalSave.finishSave({ sessionId: opened.sessionId });
    return { savedName: done.savedName || filename, relativeFolder: done.relativeFolder };
  } catch (err) {
    await NativeAndroidLocalSave.abortSave({ sessionId: opened.sessionId }).catch(() => undefined);
    throw err;
  }
}

async function writeBlobToAndroidDocumentsChunked(
  blob: Blob,
  relativePath: string
): Promise<void> {
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  const CHUNK_BYTES = 2 * 1024 * 1024;
  if (blob.size <= CHUNK_BYTES) {
    const base64 = await blobToBase64(blob);
    await Filesystem.writeFile({
      path: relativePath,
      data: base64,
      directory: Directory.Documents,
      recursive: true,
    });
    return;
  }

  let offset = 0;
  while (offset < blob.size) {
    const slice = blob.slice(offset, Math.min(blob.size, offset + CHUNK_BYTES));
    const chunkBase64 = await blobToBase64(slice);
    if (offset === 0) {
      await Filesystem.writeFile({
        path: relativePath,
        data: chunkBase64,
        directory: Directory.Documents,
        recursive: true,
      });
    } else {
      await Filesystem.appendFile({
        path: relativePath,
        data: chunkBase64,
        directory: Directory.Documents,
      });
    }
    offset += CHUNK_BYTES;
  }
}

// Count UTF-8 bytes without splitting surrogate pairs. Leave room for the destination path.
export function clipName(value: string, budget: number): string {
  if (budget <= 0) return '';
  let used = 0;
  let out = '';
  for (const ch of value) {
    const cp = ch.codePointAt(0)!;
    used += cp < 128 ? 1 : cp < 2048 ? 2 : cp < 65536 ? 3 : 4;
    if (used > budget) break;
    out += ch;
  }
  return out;
}

export function portableName(input: string, suffix = ''): string {
  const raw = sanitizeFilename(String(input || ''))
    .normalize('NFC')
    .replace(/\x7F/g, '_')
    .trim()
    .replace(/[. ]+$/, '');
  const name = raw || 'file';
  const dot = name.lastIndexOf('.');
  const hasExt = dot >= 0 && name.length - dot > 1 && name.length - dot <= 16;
  const ext = hasExt ? name.slice(dot) : '';
  let stem = (hasExt ? name.slice(0, dot) : name)
    .replace(/^\.+|[. ]+$/g, '')
    .trim();
  if (!stem) stem = 'file';
  if (WINDOWS_RESERVED_NAME_RE.test(stem.split('.')[0])) {
    stem = `_${stem}`;
  }
  const suffixAndExtBytes = new TextEncoder().encode(ext + suffix).length;
  const budget = Math.max(1, 144 - suffixAndExtBytes);
  let clipped = clipName(stem, budget).replace(/^\.+|[. ]+$/g, '').trim();
  if (!clipped) clipped = 'file';
  if (WINDOWS_RESERVED_NAME_RE.test(clipped.split('.')[0])) {
    clipped = clipName(`_${clipped}`, budget).replace(/^\.+|[. ]+$/g, '').trim() || '_file';
  }
  return clipped + suffix + ext;
}

/** Reserve original names first, including names that look like generated suffixes. */
export function uniqueOutputNames(names: string[], existing: string[] = []): string[] {
  const key = (name: string) => name.normalize('NFC').toLowerCase();
  const safe = names.map(n => portableName(n));
  const taken = new Set(existing.map(key));
  const reserved = new Set(safe.map(key));
  const counters = new Map<string, number>();
  return safe.map(name => {
    const k = key(name);
    let candidate = name;
    if (taken.has(k)) {
      let n = counters.get(k) || 1;
      do { candidate = portableName(name, ' (' + n++ + ')'); }
      while (taken.has(key(candidate)) || reserved.has(key(candidate)));
      counters.set(k, n);
    }
    taken.add(key(candidate));
    return candidate;
  });
}

function dedupeBatchFilenames(items: SaveOutputItem[]): SaveOutputItem[] {
  const names = uniqueOutputNames(items.map(i => i.filename));
  return items.map((item, i) => ({ ...item, filename: names[i] }));
}

// Serialize name allocation and creation across simultaneous saves.
let pendingWrite = Promise.resolve();
function serializeWrite(task: () => Promise<void>) {
  const result = pendingWrite.then(task);
  pendingWrite = result.catch(() => undefined);
  return result;
}

/**
 * Unified local save action — ONLY triggered when the user explicitly clicks「保存本地」.
 * Automatically organizes multi-file / batch saves into one dedicated subfolder when enabled.
 */
export async function saveOutputsToLocal(
  options: SaveOutputsOptions
): Promise<SaveOutputsResult> {
  const settings = await loadLocalSaveSettings();
  const rawValidFiles = (options.files || []).filter(
    (item) => item && item.blob && item.blob.size > 0
  );
  const totalCount = options.nativeToken ? 1 : rawValidFiles.length;
  if (totalCount === 0) {
    throw new Error(options.locale === 'zh' ? '没有可保存的文件' : 'No files to save');
  }

  const shouldUseSubfolder =
    Boolean(options.forceSubfolder) || (totalCount > 1 && settings.autoBatchSubfolder);
  const defaultToolLabel =
    options.locale === 'zh' ? options.sourceToolNameZh : options.sourceToolNameEn;
  const resolvedSubfolder = shouldUseSubfolder
    ? sanitizeFolderSegment(
        options.subfolderName?.trim() || buildBatchFolderName(defaultToolLabel),
        buildBatchFolderName('Batch')
      )
    : undefined;

  // 1. Electron Desktop: write straight into user's configured folder (or dedicated batch subfolder!)
  if (isElectronDesktop() && window.zeroDropDesktop) {
    if (options.nativeToken && window.zeroDropDesktop.saveNativeFFmpegToLocal) {
      const res = await window.zeroDropDesktop.saveNativeFFmpegToLocal({
        token: options.nativeToken,
        filename: portableName(options.nativeFilename || 'zerodrop-video.mp4'),
        subfolder: resolvedSubfolder,
      });
      return {
        count: res.count,
        mode: 'electron-fs',
        locationLabel: res.savedDir,
        savedDir: res.savedDir,
        savedPath: res.savedPaths[0],
      };
    }

    const totalDesktopBytes = rawValidFiles.reduce((sum, item) => sum + item.blob.size, 0);
    if (
      totalDesktopBytes > DESKTOP_IPC_BATCH_LIMIT &&
      window.zeroDropDesktop.prepareSaveDir &&
      window.zeroDropDesktop.saveSingleFileToLocal
    ) {
      const prepared = await window.zeroDropDesktop.prepareSaveDir({
        subfolder: resolvedSubfolder,
        filenames: rawValidFiles.map((item) => portableName(item.filename)),
      });
      const savedPaths: string[] = [];
      let batchSucceeded = false;
      try {
        for (const [i, item] of rawValidFiles.entries()) {
          const targetName = prepared.plannedNames[i] || portableName(item.filename);
          if (
            item.blob.size > DESKTOP_IPC_BATCH_LIMIT &&
            window.zeroDropDesktop.localServerToken
          ) {
            const uploadUrl = `/__save-file/${encodeURIComponent(prepared.batchToken)}/${encodeURIComponent(targetName)}`;
            const resp = await fetch(uploadUrl, {
              method: 'PUT',
              headers: { 'x-zerodrop-token': window.zeroDropDesktop.localServerToken },
              body: item.blob,
            });
            if (!resp.ok) {
              throw new Error(`Failed to stream file to local folder (HTTP ${resp.status})`);
            }
            const json = (await resp.json()) as { savedPath?: string };
            if (json.savedPath) savedPaths.push(json.savedPath);
          } else {
            const ab = await item.blob.arrayBuffer();
            const single = await window.zeroDropDesktop.saveSingleFileToLocal({
              batchToken: prepared.batchToken,
              name: targetName,
              data: new Uint8Array(ab),
            });
            savedPaths.push(single.savedPath);
          }
        }
        batchSucceeded = true;
      } finally {
        await window.zeroDropDesktop.notifyBatchSaveComplete
          ?.({
            batchToken: prepared.batchToken,
            savedDir: prepared.targetDir,
            savedPaths: batchSucceeded ? savedPaths : [],
          })
          .catch(() => undefined);
      }
      return {
        count: savedPaths.length,
        mode: 'electron-fs',
        locationLabel: prepared.targetDir,
        savedDir: prepared.targetDir,
        savedPath: savedPaths[0],
      };
    }

    if (window.zeroDropDesktop.saveFilesToLocal) {
      const payloadFiles: Array<{ name: string; data: Uint8Array }> = [];
      for (const item of rawValidFiles) {
        const ab = await item.blob.arrayBuffer();
        payloadFiles.push({ name: portableName(item.filename), data: new Uint8Array(ab) });
      }
      const res = await window.zeroDropDesktop.saveFilesToLocal({
        files: payloadFiles,
        subfolder: resolvedSubfolder,
      });
      return {
        count: res.count,
        mode: 'electron-fs',
        locationLabel: res.savedDir,
        savedDir: res.savedDir,
        savedPath: res.savedPaths[0],
      };
    }
  }

  // 2. Android Native APK: write to real Documents/<androidSubfolder>/<batchSubfolder?> via MediaStore plugin + optional Vault
  if (isAndroidNative()) {
    const baseSub = sanitizeAndroidSubfolderPath(settings.androidSubfolder);
    const targetFolder = resolvedSubfolder ? `${baseSub}/${resolvedSubfolder}` : baseSub;
    const plannedNames = uniqueOutputNames(rawValidFiles.map((item) => item.filename));
    const savedNames: string[] = new Array(rawValidFiles.length);
    const savedRelativeFolders = new Set<string>();
    let savedCount = 0;

    await serializeWrite(async () => {
      if (isNativeAndroidLocalSaveAvailable()) {
        try {
          for (let i = 0; i < rawValidFiles.length; i++) {
            const res = await writeBlobViaAndroidNativeLocalSave(
              rawValidFiles[i].blob,
              plannedNames[i],
              targetFolder
            );
            savedNames[i] = res.savedName || plannedNames[i];
            if (res.relativeFolder) savedRelativeFolders.add(res.relativeFolder);
            savedCount = i + 1;
          }
          return;
        } catch (nativeErr) {
          console.warn(
            `[ZeroDrop] Native MediaStore save fallback after ${savedCount}/${rawValidFiles.length} saved:`,
            nativeErr
          );
        }
      }

      if (savedCount >= rawValidFiles.length) return;

      try {
        const { Filesystem, Directory } = await import('@capacitor/filesystem');
        let existing: string[] = [];
        try {
          const listing = await Filesystem.readdir({
            path: targetFolder,
            directory: Directory.Documents,
          });
          existing = (listing.files || []).map((entry) => entry.name).filter(Boolean);
        } catch {
          // Target directory may not exist yet
        }

        const remainingStart = savedCount;
        const remainingItems = rawValidFiles.slice(remainingStart);
        const alreadySavedNames = savedNames.slice(0, remainingStart).filter(Boolean);
        const remainingNames = uniqueOutputNames(
          remainingItems.map((item) => item.filename),
          [...existing, ...alreadySavedNames]
        );

        let currentRelPath: string | null = null;
        let createdCurrentFile = false;
        const usedAndroidNames = new Set(
          [...existing, ...alreadySavedNames].map((n) => n.normalize('NFC').toLowerCase())
        );
        try {
          for (let j = 0; j < remainingItems.length; j++) {
            let targetName = remainingNames[j];
            let suffixNum = 1;
            // Verify with stat() before writing so a failed readdir or concurrent write can NEVER overwrite an existing file
            while (true) {
              const probePath = `${targetFolder}/${targetName}`;
              let existsOnDisk = false;
              try {
                await Filesystem.stat({
                  path: probePath,
                  directory: Directory.Documents,
                });
                existsOnDisk = true;
              } catch {
                existsOnDisk = false;
              }
              if (!existsOnDisk) break;
              usedAndroidNames.add(targetName.normalize('NFC').toLowerCase());
              do {
                targetName = portableName(remainingItems[j].filename, ` (${suffixNum++})`);
              } while (usedAndroidNames.has(targetName.normalize('NFC').toLowerCase()));
            }
            usedAndroidNames.add(targetName.normalize('NFC').toLowerCase());
            currentRelPath = `${targetFolder}/${targetName}`;
            createdCurrentFile = true;
            await writeBlobToAndroidDocumentsChunked(remainingItems[j].blob, currentRelPath);
            currentRelPath = null;
            createdCurrentFile = false;
            savedNames[remainingStart + j] = targetName;
            savedRelativeFolders.add(`Documents/${targetFolder}`);
            savedCount = remainingStart + j + 1;
          }
        } catch (writeErr) {
          if (currentRelPath && createdCurrentFile) {
            await Filesystem.deleteFile({
              path: currentRelPath,
              directory: Directory.Documents,
            }).catch(() => undefined);
          }
          throw writeErr;
        }
      } catch (err) {
        console.warn('[ZeroDrop] Android Documents write fallback to Vault:', err);
      }
    });

    const resolvedNames = plannedNames.map((fallbackName, i) => savedNames[i] || fallbackName);
    const wroteAllNativeFs = savedCount === rawValidFiles.length;
    const wroteAnyNativeFs = savedCount > 0;

    let savedToVault = false;
    if (settings.androidAlsoSaveToVault || !wroteAllNativeFs) {
      const vaultStart = settings.androidAlsoSaveToVault ? 0 : savedCount;
      const itemsForVault = rawValidFiles.slice(vaultStart);
      if (itemsForVault.length > 0) {
        try {
          await saveFilesToMobileVault(
            itemsForVault.map((item, offset) => {
              const idx = vaultStart + offset;
              return {
                blob: item.blob,
                filename: resolvedSubfolder
                  ? `${resolvedSubfolder}_${resolvedNames[idx]}`
                  : resolvedNames[idx],
                sourceToolId: options.sourceToolId,
                sourceToolNameZh: options.sourceToolNameZh,
                sourceToolNameEn: options.sourceToolNameEn,
              };
            })
          );
          savedToVault = true;
        } catch (err) {
          if (!wroteAnyNativeFs) throw err;
        }
      }
    }

    const singleFolder =
      savedRelativeFolders.size === 1 ? Array.from(savedRelativeFolders)[0] : `Documents/${targetFolder}`;

    return {
      count: rawValidFiles.length,
      mode: wroteAnyNativeFs ? 'android-fs' : 'mobile-vault',
      locationLabel: wroteAnyNativeFs
        ? singleFolder
        : options.locale === 'zh'
          ? '本地文件库'
          : 'Local Vault',
      savedToVault,
    };
  }

  // 3. Mobile Web Browser (non-APK): save to in-app IndexedDB Local File Vault
  if (isMobilePlatform()) {
    const validFiles = dedupeBatchFilenames(rawValidFiles);
    await saveFilesToMobileVault(
      validFiles.map((item) => ({
        blob: item.blob,
        filename: item.filename,
        sourceToolId: options.sourceToolId,
        sourceToolNameZh: options.sourceToolNameZh,
        sourceToolNameEn: options.sourceToolNameEn,
      }))
    );
    return {
      count: validFiles.length,
      mode: 'mobile-vault',
      locationLabel: options.locale === 'zh' ? '本地文件库' : 'Local Vault',
      savedToVault: true,
    };
  }

  // 4. Modern Desktop Web Browser (Chrome / Edge): write directly via File System Access API
  if (supportsWebDirectoryPicker()) {
    let dirHandle = await getStoredWebDirHandle();
    if (dirHandle) {
      const ok = await ensureWebDirPermission(dirHandle);
      if (!ok) {
        await clearWebSaveDirectory();
        dirHandle = null;
      }
    }
    if (!dirHandle) {
      try {
        dirHandle = await pickWebSaveDirectory();
      } catch (pickErr) {
        if (pickErr instanceof DOMException && pickErr.name === 'SecurityError') {
          throw new Error(
            options.locale === 'zh'
              ? '目录授权已过期，请再次点击「保存本地」重新选择目录'
              : 'Folder picker gesture expired — click "Save Local" once more to choose a folder'
          );
        }
        throw pickErr;
      }
      if (!dirHandle) {
        throw new Error('USER_CANCELED');
      }
      const ok = await ensureWebDirPermission(dirHandle);
      if (!ok) {
        throw new Error(
          options.locale === 'zh' ? '未获得该文件夹写入权限' : 'Folder write permission denied'
        );
      }
    }

    const activeDirHandle = dirHandle;
    let actualWebSubfolder = resolvedSubfolder;
    const saveBatch = async () => {
      let targetDir = activeDirHandle;
      if (resolvedSubfolder) {
        let folderCandidate = resolvedSubfolder;
        let folderIdx = 1;
        while (true) {
          let folderExists = false;
          try {
            await activeDirHandle.getDirectoryHandle(folderCandidate, { create: false });
            folderExists = true;
          } catch {
            folderExists = false;
          }
          if (!folderExists) break;
          folderCandidate = `${resolvedSubfolder} (${folderIdx++})`;
        }
        actualWebSubfolder = folderCandidate;
        targetDir = await activeDirHandle.getDirectoryHandle(folderCandidate, { create: true });
      }
      const existing: string[] = [];
      for await (const name of targetDir.keys()) existing.push(name);
      const names = uniqueOutputNames(
        rawValidFiles.map((item) => item.filename),
        existing
      );
      const takenKeys = new Set(existing.map((n) => n.normalize('NFC').toLowerCase()));
      for (const [i, item] of rawValidFiles.entries()) {
        let targetName = names[i];
        let createdNew = false;
        let writable: {
          write: (data: Blob | Uint8Array) => Promise<void>;
          close: () => Promise<void>;
          abort: () => Promise<void>;
        } | null = null;
        try {
          // Loop until a genuinely non-existent filename is found — never silently overwrite even under concurrent writes or case-insensitive FS
          let dupIdx = 1;
          while (true) {
            let existedBefore = false;
            try {
              await targetDir.getFileHandle(targetName, { create: false });
              existedBefore = true;
            } catch {
              existedBefore = false;
            }
            if (!existedBefore) break;
            takenKeys.add(targetName.normalize('NFC').toLowerCase());
            do {
              targetName = portableName(item.filename, ` (${dupIdx++})`);
            } while (takenKeys.has(targetName.normalize('NFC').toLowerCase()));
          }
          takenKeys.add(targetName.normalize('NFC').toLowerCase());
          const fileHandle = await targetDir.getFileHandle(targetName, { create: true });
          createdNew = true;
          writable = await fileHandle.createWritable();
          await writable.write(item.blob);
          await writable.close();
          writable = null;
        } catch (error) {
          if (writable) {
            await writable.abort().catch(() => undefined);
          }
          if (createdNew && typeof targetDir.removeEntry === 'function') {
            await targetDir.removeEntry(targetName).catch(() => undefined);
          }
          throw error;
        }
      }
    };
    try {
      await serializeWrite(async () => {
        if (navigator.locks) await navigator.locks.request('zerodrop-folder-write', saveBatch);
        else await saveBatch();
      });
    } catch (fsErr) {
      if (fsErr instanceof DOMException && fsErr.name === 'NotFoundError') {
        await clearWebSaveDirectory();
        throw new Error(
          options.locale === 'zh'
            ? '原保存目录已移动或删除，已重置绑定，请再次点击「保存本地」重新选择'
            : 'Saved folder was moved or deleted — cleared link, click "Save Local" to pick again'
        );
      }
      throw fsErr;
    }

    return {
      count: rawValidFiles.length,
      mode: 'web-fs',
      locationLabel: actualWebSubfolder ? `${dirHandle.name}/${actualWebSubfolder}` : dirHandle.name,
    };
  }

  // 5. Fallback Desktop Web Browser (Firefox / Safari without directory picker):
  // Pack multi-file batch into ONE clean ZIP so browser Downloads never gets flooded with loose files!
  const validFiles = dedupeBatchFilenames(rawValidFiles);
  if (validFiles.length === 1) {
    downloadBlob(validFiles[0].blob, validFiles[0].filename);
    return {
      count: 1,
      mode: 'browser-download',
      locationLabel: options.locale === 'zh' ? '浏览器下载目录' : 'Browser Downloads',
    };
  }

  const zip = new JSZip();
  const folder = resolvedSubfolder ? zip.folder(resolvedSubfolder) || zip : zip;
  for (const item of validFiles) {
    folder.file(item.filename, item.blob);
  }
  const zipBlob = await zip.generateAsync({ type: 'blob' });
  const zipName = `${resolvedSubfolder || buildBatchFolderName('ZeroDrop')}.zip`;
  downloadBlob(zipBlob, zipName);
  return {
    count: validFiles.length,
    mode: 'browser-download',
    locationLabel: zipName,
  };
}
