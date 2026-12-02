import type { QuadCorners, ScanFilterId } from './documentScanner';

export interface VaultPageRecord {
  id: string;
  name: string;
  rawBlob: Blob;
  enhancedBlob: Blob;
  corners: QuadCorners;
  filter: ScanFilterId;
  strength: number;
}

export interface VaultDocument {
  id: string;
  title: string;
  createdAt: number;
  updatedAt: number;
  pages: VaultPageRecord[];
  ocrNotes?: Record<string, string>;
}

const DB_NAME = 'zerodrop-doc-vault';
const DB_VERSION = 1;
const STORE_NAME = 'documents';

function openVaultDb(): Promise<IDBDatabase> {
  return new Promise((resolve, reject) => {
    if (typeof indexedDB === 'undefined') {
      reject(new Error('IndexedDB unavailable'));
      return;
    }
    const req = indexedDB.open(DB_NAME, DB_VERSION);
    req.onupgradeneeded = () => {
      const db = req.result;
      if (!db.objectStoreNames.contains(STORE_NAME)) {
        db.createObjectStore(STORE_NAME, { keyPath: 'id' });
      }
    };
    req.onsuccess = () => resolve(req.result);
    req.onerror = () => reject(req.error || new Error('Failed to open local vault'));
  });
}

export async function listVaultDocuments(): Promise<VaultDocument[]> {
  try {
    const db = await openVaultDb();
    return await new Promise<VaultDocument[]>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readonly');
      const store = tx.objectStore(STORE_NAME);
      const req = store.getAll();
      req.onsuccess = () => {
        const docs = (req.result as VaultDocument[]) || [];
        docs.sort((a, b) => b.updatedAt - a.updatedAt);
        resolve(docs);
      };
      req.onerror = () => reject(req.error);
    });
  } catch {
    return [];
  }
}

export async function saveVaultDocument(doc: VaultDocument): Promise<boolean> {
  try {
    const db = await openVaultDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.put(doc);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return true;
  } catch {
    return false;
  }
}

export async function deleteVaultDocument(id: string): Promise<boolean> {
  try {
    const db = await openVaultDb();
    await new Promise<void>((resolve, reject) => {
      const tx = db.transaction(STORE_NAME, 'readwrite');
      const store = tx.objectStore(STORE_NAME);
      store.delete(id);
      tx.oncomplete = () => resolve();
      tx.onerror = () => reject(tx.error);
    });
    return true;
  } catch {
    return false;
  }
}
