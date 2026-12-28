import { getFileExtension, sanitizeFilename } from './format';

export type VaultFileCategory = 'image' | 'pdf' | 'video' | 'audio' | 'other';

export interface MobileVaultMeta {
  id: string;
  name: string;
  mimeType: string;
  size: number;
  category: VaultFileCategory;
  sourceToolId: string;
  sourceToolNameZh: string;
  sourceToolNameEn: string;
  thumbDataUrl?: string;
  createdAt: number;
}

export interface MobileVaultItem extends MobileVaultMeta {
  /** Lazily loaded from `vault_blobs` via `getMobileVaultBlob(id)` — omitted by `listMobileVaultFiles()` */
  blob?: Blob;
}

export interface MobileVaultSummary {
  count: number;
  totalBytes: number;
  recentThumbs: string[];
}

interface MobileVaultBlobRecord {
  id: string;
  blob: Blob;
}

const DB_NAME = 'ZeroDropMobileVaultV1';
const DB_VERSION = 2;
const LEGACY_STORE_NAME = 'files';
const META_STORE_NAME = 'vault_meta';
const BLOB_STORE_NAME = 'vault_blobs';

const VAULT_CHANGED_EVENT = 'zerodrop-mobile-vault-changed';
const OPEN_VAULT_EVENT = 'zerodrop-open-mobile-vault';

function toValidCategory(raw: unknown, mimeType: string, filename: string): VaultFileCategory {
  if (raw === 'image' || raw === 'pdf' || raw === 'video' || raw === 'audio' || raw === 'other') {
    return raw;
  }
  return detectVaultCategory(mimeType, filename);
}

function openDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      const tx = req.transaction;

      const metaStore = db.objectStoreNames.contains(META_STORE_NAME)
        ? tx!.objectStore(META_STORE_NAME)
        : db.createObjectStore(META_STORE_NAME, { keyPath: 'id' });
      if (!metaStore.indexNames.contains('createdAt')) {
        metaStore.createIndex('createdAt', 'createdAt', { unique: false });
      }

      const blobStore = db.objectStoreNames.contains(BLOB_STORE_NAME)
        ? tx!.objectStore(BLOB_STORE_NAME)
        : db.createObjectStore(BLOB_STORE_NAME, { keyPath: 'id' });

      // Atomic v1 -> v2 cursor migration from legacy `files` store into `vault_meta` + `vault_blobs`
      if (db.objectStoreNames.contains(LEGACY_STORE_NAME) && tx) {
        const legacyStore = tx.objectStore(LEGACY_STORE_NAME);
        let pendingPuts = 0;
        let cursorDone = false;
        let migrationFailed = false;

        const maybeCleanupLegacy = () => {
          if (cursorDone && pendingPuts === 0 && !migrationFailed) {
            if (db.objectStoreNames.contains(LEGACY_STORE_NAME)) {
              db.deleteObjectStore(LEGACY_STORE_NAME);
            }
          }
        };

        const abortMigration = () => {
          migrationFailed = true;
          try {
            tx.abort();
          } catch {
            // ignore if already aborting
          }
        };

        const trackPut = (putReq: IDBRequest) => {
          pendingPuts++;
          putReq.onsuccess = () => {
            pendingPuts--;
            maybeCleanupLegacy();
          };
          putReq.onerror = () => {
            abortMigration();
          };
        };

        const cursorReq = legacyStore.openCursor();
        cursorReq.onsuccess = () => {
          if (migrationFailed) return;
          const cursor = cursorReq.result;
          if (!cursor) {
            cursorDone = true;
            maybeCleanupLegacy();
            return;
          }

          const raw = cursor.value as Record<string, unknown> | null;
          if (raw && typeof raw.id === 'string') {
            const rawBlob = raw.blob;
            const name = typeof raw.name === 'string' && raw.name ? raw.name : 'file';
            const mimeType =
              typeof raw.mimeType === 'string' && raw.mimeType
                ? raw.mimeType
                : typeof Blob !== 'undefined' && rawBlob instanceof Blob && rawBlob.type
                  ? rawBlob.type
                  : 'application/octet-stream';
            const size =
              typeof raw.size === 'number' && Number.isFinite(raw.size)
                ? raw.size
                : typeof Blob !== 'undefined' && rawBlob instanceof Blob
                  ? rawBlob.size
                  : 0;

            const meta: MobileVaultMeta = {
              id: raw.id,
              name,
              mimeType,
              size,
              category: toValidCategory(raw.category, mimeType, name),
              sourceToolId: typeof raw.sourceToolId === 'string' ? raw.sourceToolId : '',
              sourceToolNameZh: typeof raw.sourceToolNameZh === 'string' ? raw.sourceToolNameZh : '',
              sourceToolNameEn: typeof raw.sourceToolNameEn === 'string' ? raw.sourceToolNameEn : '',
              createdAt:
                typeof raw.createdAt === 'number' && Number.isFinite(raw.createdAt)
                  ? raw.createdAt
                  : Date.now(),
            };
            if (typeof raw.thumbDataUrl === 'string' && raw.thumbDataUrl) {
              meta.thumbDataUrl = raw.thumbDataUrl;
            }

            trackPut(metaStore.put(meta));
            if (rawBlob !== undefined && rawBlob !== null) {
              trackPut(blobStore.put({ id: raw.id, blob: rawBlob }));
            }
          }

          cursor.continue();
        };
        cursorReq.onerror = () => {
          abortMigration();
        };
      }
    };
    req.onsuccess = () => {
      const db = req.result;
      db.onversionchange = () => {
        try {
          db.close();
        } catch {
          // ignore
        }
      };
      resolve(db);
    };
    req.onerror = () => reject(req.error || new Error('Failed to open mobile file vault'));
    req.onblocked = () => reject(new Error('Local file vault is busy in another tab'));
  });
}

function notifyVaultChanged(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(VAULT_CHANGED_EVENT));
  }
}

export function subscribeMobileVault(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener(VAULT_CHANGED_EVENT, listener);
  return () => window.removeEventListener(VAULT_CHANGED_EVENT, listener);
}

export function requestOpenMobileVault(): void {
  if (typeof window !== 'undefined') {
    window.dispatchEvent(new Event(OPEN_VAULT_EVENT));
  }
}

export function subscribeOpenMobileVault(listener: () => void): () => void {
  if (typeof window === 'undefined') return () => {};
  window.addEventListener(OPEN_VAULT_EVENT, listener);
  return () => window.removeEventListener(OPEN_VAULT_EVENT, listener);
}

export function detectVaultCategory(mimeType: string, filename: string): VaultFileCategory {
  const mime = (mimeType || '').toLowerCase();
  const ext = getFileExtension(filename);
  if (mime.startsWith('image/') || ['png', 'jpg', 'jpeg', 'webp', 'gif', 'bmp', 'avif', 'svg', 'ico'].includes(ext)) {
    return 'image';
  }
  if (mime === 'application/pdf' || ext === 'pdf') {
    return 'pdf';
  }
  if (mime.startsWith('video/') || ['mp4', 'webm', 'mov', 'mkv', 'avi', 'm4v', 'flv', 'ts'].includes(ext)) {
    return 'video';
  }
  if (mime.startsWith('audio/') || ['mp3', 'wav', 'flac', 'm4a', 'ogg', 'aac', 'wma'].includes(ext)) {
    return 'audio';
  }
  return 'other';
}

function inferMimeType(blob: Blob, filename: string): string {
  if (blob.type) return blob.type;
  const ext = getFileExtension(filename);
  switch (ext) {
    case 'jpg':
    case 'jpeg':
      return 'image/jpeg';
    case 'png':
      return 'image/png';
    case 'webp':
      return 'image/webp';
    case 'gif':
      return 'image/gif';
    case 'svg':
      return 'image/svg+xml';
    case 'pdf':
      return 'application/pdf';
    case 'mp4':
      return 'video/mp4';
    case 'webm':
      return 'video/webm';
    case 'mov':
      return 'video/quicktime';
    case 'mp3':
      return 'audio/mpeg';
    case 'wav':
      return 'audio/wav';
    case 'm4a':
      return 'audio/mp4';
    case 'flac':
      return 'audio/flac';
    case 'ogg':
      return 'audio/ogg';
    case 'zip':
      return 'application/zip';
    default:
      return 'application/octet-stream';
  }
}

async function createImageThumbnail(blob: Blob, maxSide = 280): Promise<string | undefined> {
  if (typeof document === 'undefined') return undefined;
  const url = URL.createObjectURL(blob);
  try {
    const img = await new Promise<HTMLImageElement>((resolve, reject) => {
      const el = new Image();
      const timer = window.setTimeout(() => {
        el.onload = null;
        el.onerror = null;
        reject(new Error('thumb decode timeout'));
      }, 3000);
      el.onload = () => {
        window.clearTimeout(timer);
        resolve(el);
      };
      el.onerror = () => {
        window.clearTimeout(timer);
        reject(new Error('thumb decode failed'));
      };
      el.src = url;
    });
    const natW = img.naturalWidth || img.width;
    const natH = img.naturalHeight || img.height;
    if (!natW || !natH) return undefined;
    const scale = Math.min(1, maxSide / Math.max(natW, natH));
    const w = Math.max(1, Math.round(natW * scale));
    const h = Math.max(1, Math.round(natH * scale));
    const canvas = document.createElement('canvas');
    canvas.width = w;
    canvas.height = h;
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) return undefined;
      if (blob.type === 'image/png' || blob.type === 'image/webp') {
        ctx.drawImage(img, 0, 0, w, h);
        return canvas.toDataURL('image/png');
      }
      ctx.fillStyle = '#FFFFFF';
      ctx.fillRect(0, 0, w, h);
      ctx.drawImage(img, 0, 0, w, h);
      return canvas.toDataURL('image/jpeg', 0.78);
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  } catch {
    return undefined;
  } finally {
    URL.revokeObjectURL(url);
  }
}

export interface SaveVaultPayload {
  blob: Blob;
  filename: string;
  sourceToolId: string;
  sourceToolNameZh: string;
  sourceToolNameEn: string;
}

export async function saveFilesToMobileVault(
  payloads: SaveVaultPayload[]
): Promise<MobileVaultItem[]> {
  if (payloads.length === 0) return [];
  const entries: Array<{ meta: MobileVaultMeta; blob: Blob }> = [];
  const baseTime = Date.now();

  for (let i = 0; i < payloads.length; i++) {
    const p = payloads[i];
    const safeName = sanitizeFilename(p.filename);
    const mimeType = inferMimeType(p.blob, safeName);
    const category = detectVaultCategory(mimeType, safeName);
    const thumbDataUrl =
      category === 'image' ? await createImageThumbnail(p.blob) : undefined;

    const meta: MobileVaultMeta = {
      id: `mv-${baseTime + i}-${Math.random().toString(36).slice(2, 7)}`,
      name: safeName,
      mimeType,
      size: p.blob.size,
      category,
      sourceToolId: p.sourceToolId,
      sourceToolNameZh: p.sourceToolNameZh,
      sourceToolNameEn: p.sourceToolNameEn,
      ...(thumbDataUrl ? { thumbDataUrl } : {}),
      createdAt: baseTime + i,
    };

    entries.push({ meta, blob: p.blob });
  }

  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([META_STORE_NAME, BLOB_STORE_NAME], 'readwrite');
      const metaStore = tx.objectStore(META_STORE_NAME);
      const blobStore = tx.objectStore(BLOB_STORE_NAME);
      for (const entry of entries) {
        metaStore.put(entry.meta);
        blobStore.put({ id: entry.meta.id, blob: entry.blob } satisfies MobileVaultBlobRecord);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Failed to write mobile vault items'));
      tx.onabort = () => reject(tx.error || new Error('Storage transaction aborted (quota exceeded?)'));
    });
  } finally {
    db.close();
  }

  notifyVaultChanged();
  return entries.map((e) => ({ ...e.meta, blob: e.blob }));
}

/**
 * Lists all saved vault file metadata sorted newest-first WITHOUT loading any binary Blobs into RAM.
 * Call `getMobileVaultBlob(id)` lazily when previewing, exporting, or handing off a file.
 */
export async function listMobileVaultFiles(): Promise<MobileVaultItem[]> {
  try {
    const db = await openDb();
    try {
      const list = await new Promise<MobileVaultMeta[]>((resolve, reject) => {
        const tx = db.transaction(META_STORE_NAME, 'readonly');
        const req = tx.objectStore(META_STORE_NAME).getAll();
        req.onsuccess = () => resolve((req.result as MobileVaultMeta[]) || []);
        req.onerror = () => reject(req.error || new Error('Failed to list mobile vault'));
        tx.onabort = () => reject(tx.error || new Error('Failed to list mobile vault'));
      });
      return list.sort((a, b) => b.createdAt - a.createdAt);
    } finally {
      db.close();
    }
  } catch {
    return [];
  }
}

/**
 * Lazily reads the raw binary Blob for a single vault file from `vault_blobs`.
 */
export async function getMobileVaultBlob(id: string): Promise<Blob | null> {
  try {
    const db = await openDb();
    try {
      return await new Promise<Blob | null>((resolve, reject) => {
        const tx = db.transaction(BLOB_STORE_NAME, 'readonly');
        const req = tx.objectStore(BLOB_STORE_NAME).get(id);
        req.onsuccess = () => {
          const rec = req.result as MobileVaultBlobRecord | undefined;
          resolve(rec?.blob ?? null);
        };
        req.onerror = () => reject(req.error || new Error('Failed to read vault blob'));
        tx.onabort = () => reject(tx.error || new Error('Failed to read vault blob'));
      });
    } finally {
      db.close();
    }
  } catch {
    return null;
  }
}

/**
 * Summarizes file count, total bytes, and recent thumbnails reading ONLY `vault_meta` (0 Blob bytes loaded).
 */
export async function getMobileVaultSummary(): Promise<MobileVaultSummary> {
  try {
    const db = await openDb();
    try {
      const summary = await new Promise<MobileVaultSummary>((resolve, reject) => {
        const tx = db.transaction(META_STORE_NAME, 'readonly');
        const store = tx.objectStore(META_STORE_NAME);
        const index = store.index('createdAt');
        let count = 0;
        let totalBytes = 0;
        const recentThumbs: string[] = [];
        const req = index.openCursor(null, 'prev');
        req.onsuccess = () => {
          const cursor = req.result;
          if (!cursor) {
            resolve({ count, totalBytes, recentThumbs });
            return;
          }
          const item = cursor.value as MobileVaultMeta;
          count++;
          totalBytes += item.size || 0;
          if (item.thumbDataUrl && recentThumbs.length < 3) {
            recentThumbs.push(item.thumbDataUrl);
          }
          cursor.continue();
        };
        req.onerror = () => reject(req.error || new Error('Failed to summarize mobile vault'));
        tx.onabort = () => reject(tx.error || new Error('Failed to summarize mobile vault'));
      });
      return summary;
    } finally {
      db.close();
    }
  } catch {
    return { count: 0, totalBytes: 0, recentThumbs: [] };
  }
}

export async function renameMobileVaultFile(id: string, nextName: string): Promise<void> {
  const clean = sanitizeFilename(nextName);
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(META_STORE_NAME, 'readwrite');
      const store = tx.objectStore(META_STORE_NAME);
      const getReq = store.get(id);
      getReq.onsuccess = () => {
        const existing = getReq.result as MobileVaultMeta | undefined;
        if (existing) {
          existing.name = clean;
          store.put(existing);
        }
      };
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Failed to rename vault item'));
      tx.onabort = () => reject(tx.error || new Error('Failed to rename vault item'));
    });
  } finally {
    db.close();
  }
  notifyVaultChanged();
}

export async function deleteMobileVaultFiles(ids: string[]): Promise<void> {
  if (ids.length === 0) return;
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([META_STORE_NAME, BLOB_STORE_NAME], 'readwrite');
      const metaStore = tx.objectStore(META_STORE_NAME);
      const blobStore = tx.objectStore(BLOB_STORE_NAME);
      for (const id of ids) {
        metaStore.delete(id);
        blobStore.delete(id);
      }
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Failed to delete vault items'));
      tx.onabort = () => reject(tx.error || new Error('Failed to delete vault items'));
    });
  } finally {
    db.close();
  }
  notifyVaultChanged();
}

export async function clearMobileVault(): Promise<void> {
  const db = await openDb();
  try {
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction([META_STORE_NAME, BLOB_STORE_NAME], 'readwrite');
      tx.objectStore(META_STORE_NAME).clear();
      tx.objectStore(BLOB_STORE_NAME).clear();
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error || new Error('Failed to clear mobile vault'));
      tx.onabort = () => reject(tx.error || new Error('Failed to clear mobile vault'));
    });
  } finally {
    db.close();
  }
  notifyVaultChanged();
}
