import { useEffect, useRef } from 'react';

/**
 * React 18 StrictMode-safe consumer for files handed off from the homepage SmartDropzone.
 * Prevents duplicate ingestion when StrictMode double-invokes mount effects in development.
 */
export function useInitialFiles(
  initialFiles: File[] | undefined,
  onConsume: (() => void) | undefined,
  handler: (files: File[]) => void
): void {
  const consumedRef = useRef<File[] | null>(null);
  const handlerRef = useRef(handler);
  handlerRef.current = handler;

  useEffect(() => {
    if (!initialFiles || initialFiles.length === 0) return;
    if (consumedRef.current === initialFiles) return;
    consumedRef.current = initialFiles;
    handlerRef.current(initialFiles);
    onConsume?.();
  }, [initialFiles, onConsume]);
}

/**
 * Runs a cleanup callback only on a genuine component unmount (survives React 18 StrictMode
 * synchronous mount -> unmount -> remount cycles without prematurely revoking live Blob URLs).
 */
export function useUnmountCleanup(cleanup: () => void): void {
  const mountedRef = useRef(false);
  const cleanupRef = useRef(cleanup);
  cleanupRef.current = cleanup;

  useEffect(() => {
    mountedRef.current = true;
    return () => {
      mountedRef.current = false;
      queueMicrotask(() => {
        if (!mountedRef.current) {
          cleanupRef.current();
        }
      });
    };
  }, []);
}
