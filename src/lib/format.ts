import { Capacitor } from '@capacitor/core';

export function formatBytes(bytes: number): string {
  if (!Number.isFinite(bytes) || bytes < 0) return '0 B';
  if (bytes < 1024) return `${Math.round(bytes)} B`;
  const kb = bytes / 1024;
  if (kb < 1024) return `${kb < 10 ? kb.toFixed(2) : kb < 100 ? kb.toFixed(1) : Math.round(kb)} KB`;
  const mb = kb / 1024;
  if (mb < 1024) return `${mb < 10 ? mb.toFixed(2) : mb.toFixed(1)} MB`;
  const gb = mb / 1024;
  return `${gb.toFixed(2)} GB`;
}

export function calcSavingsPercent(originalBytes: number, newBytes: number): number {
  if (originalBytes <= 0) return 0;
  return Math.round(((originalBytes - newBytes) / originalBytes) * 100);
}

export function formatSavingsLabel(originalBytes: number, newBytes: number): string {
  const pct = calcSavingsPercent(originalBytes, newBytes);
  if (pct > 0) return `-${pct}%`;
  if (pct < 0) return `+${Math.abs(pct)}%`;
  return '0%';
}

export function formatDuration(seconds: number): string {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const mins = Math.floor(seconds / 60);
  const secs = Math.floor(seconds % 60);
  return `${mins}:${secs.toString().padStart(2, '0')}`;
}

export function getFileExtension(filename: string): string {
  const lastDot = filename.lastIndexOf('.');
  if (lastDot <= 0) return '';
  return filename.slice(lastDot + 1).toLowerCase();
}

export function getBaseName(filename: string): string {
  const lastDot = filename.lastIndexOf('.');
  return lastDot > 0 ? filename.slice(0, lastDot) : filename;
}

export function sanitizeFilename(name: string): string {
  return name.replace(/[<>:"/\\|?*\x00-\x1F]/g, '_').trim() || 'zerodrop-file';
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

// Serialize native Android share/download calls to prevent concurrent Share.share rejections
let nativeShareQueue: Promise<void> = Promise.resolve();

/**
 * Memory-safe chunked Base64 write (2 MB slices) into Capacitor Cache so large files (50-200 MB+)
 * never spike 4-6x RAM or crash Android WebView with OOM, plus automatic pruning of old cache files.
 */
async function writeBlobToCapacitorCacheChunked(
  blob: Blob,
  safeName: string
): Promise<{ uri: string }> {
  const { Filesystem, Directory } = await import('@capacitor/filesystem');
  const dirPath = 'zerodrop';

  // Prune old cached share exports (keep max 6 most recent so cache never bloats storage)
  try {
    const listed = await Filesystem.readdir({ path: dirPath, directory: Directory.Cache });
    const oldFiles = listed.files
      .filter((f) => f.type === 'file')
      .sort((a, b) => (a.mtime || 0) - (b.mtime || 0));
    while (oldFiles.length > 6) {
      const oldest = oldFiles.shift();
      if (oldest) {
        await Filesystem.deleteFile({
          path: `${dirPath}/${oldest.name}`,
          directory: Directory.Cache,
        }).catch(() => {});
      }
    }
  } catch {
    // Directory may not exist yet
  }

  const targetPath = `${dirPath}/${Date.now()}-${safeName}`;
  const CHUNK_BYTES = 2 * 1024 * 1024; // 2 MiB chunks (~2.67 MiB Base64 each — 100% OOM-safe!)

  if (blob.size <= CHUNK_BYTES) {
    const base64 = await blobToBase64(blob);
    return Filesystem.writeFile({
      path: targetPath,
      data: base64,
      directory: Directory.Cache,
      recursive: true,
    });
  }

  let offset = 0;
  let resultUri = '';
  while (offset < blob.size) {
    const slice = blob.slice(offset, Math.min(blob.size, offset + CHUNK_BYTES));
    const chunkBase64 = await blobToBase64(slice);
    if (offset === 0) {
      const written = await Filesystem.writeFile({
        path: targetPath,
        data: chunkBase64,
        directory: Directory.Cache,
        recursive: true,
      });
      resultUri = written.uri;
    } else {
      await Filesystem.appendFile({
        path: targetPath,
        data: chunkBase64,
        directory: Directory.Cache,
      });
    }
    offset += CHUNK_BYTES;
  }

  return { uri: resultUri };
}

export function downloadBlob(blob: Blob, filename: string): void {
  const safeName = sanitizeFilename(filename);

  // On Android / iOS Capacitor native apps, write in 2 MB OOM-safe chunks to cache & open system Share / Save sheet
  if (Capacitor.isNativePlatform()) {
    const runNativeShare = async () => {
      try {
        const [{ Share }, saved] = await Promise.all([
          import('@capacitor/share'),
          writeBlobToCapacitorCacheChunked(blob, safeName),
        ]);
        await Share.share({
          title: safeName,
          url: saved.uri,
          dialogTitle: safeName,
        });
      } catch (err) {
        const msg = err instanceof Error ? err.message : String(err);
        // Ignore user canceling the Android system share sheet; log genuine export failures clearly
        if (!/cancel|dismiss/i.test(msg)) {
          console.error('[ZeroDrop] Native download/share failed:', err);
        }
      }
    };
    nativeShareQueue = nativeShareQueue.then(runNativeShare, runNativeShare);
    return;
  }

  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = safeName;
  document.body.appendChild(a);
  a.click();
  document.body.removeChild(a);
  setTimeout(() => URL.revokeObjectURL(url), 60000);
}

export async function copyImageBlobToClipboard(blob: Blob): Promise<boolean> {
  try {
    if (!navigator.clipboard || typeof ClipboardItem === 'undefined') {
      return false;
    }
    // Clipboard API requires image/png for broad browser compatibility
    let pngBlob = blob;
    if (blob.type !== 'image/png') {
      const bitmap = await createImageBitmap(blob);
      const canvas = document.createElement('canvas');
      canvas.width = bitmap.width;
      canvas.height = bitmap.height;
      try {
        const ctx = canvas.getContext('2d');
        if (!ctx) return false;
        ctx.drawImage(bitmap, 0, 0);
        pngBlob = await new Promise<Blob>((resolve, reject) => {
          canvas.toBlob(
            (b) => (b ? resolve(b) : reject(new Error('PNG conversion failed'))),
            'image/png'
          );
        });
      } finally {
        bitmap.close();
        canvas.width = 0;
        canvas.height = 0;
      }
    }
    await navigator.clipboard.write([new ClipboardItem({ 'image/png': pngBlob })]);
    return true;
  } catch {
    return false;
  }
}

export function replaceTemplate(template: string, vars: Record<string, string | number>): string {
  return template.replace(/\{(\w+)\}/g, (_, key: string) =>
    vars[key] !== undefined ? String(vars[key]) : `{${key}}`
  );
}
