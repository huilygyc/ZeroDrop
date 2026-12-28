import { isMobilePlatform } from './mobilePlatform';

function createAbortError(): Error {
  if (typeof DOMException !== 'undefined') {
    return new DOMException('Aborted', 'AbortError');
  }
  const err = new Error('Aborted');
  err.name = 'AbortError';
  return err;
}

/**
 * Computes safe bounded parallelism for batch file processing:
 * - Always `1` on mobile / Android WebView (conserves RAM & avoids ANR)
 * - Always `1` when `heavy` is true (e.g. AI segmentation, watermark CV, single pixel worker)
 * - Bounded `1..3` (`min(3, max(1, hardwareConcurrency - 1))`) on Desktop multi-core CPUs
 */
export function getBatchConcurrency(heavy = false): number {
  if (heavy || isMobilePlatform()) return 1;
  const cores =
    typeof navigator !== 'undefined' &&
    typeof navigator.hardwareConcurrency === 'number' &&
    Number.isFinite(navigator.hardwareConcurrency) &&
    navigator.hardwareConcurrency > 0
      ? Math.floor(navigator.hardwareConcurrency)
      : 4;
  return Math.min(3, Math.max(1, cores - 1));
}

/**
 * Executes `worker` over `items` with at most `concurrency` in-flight tasks,
 * preserving exact deterministic index ordering in the returned results array.
 * Stops dispatching new items immediately when `signal` aborts and rejects with `AbortError`.
 */
export async function runBoundedPool<T, R>(
  items: readonly T[],
  concurrency: number,
  worker: (item: T, index: number) => Promise<R>,
  signal?: AbortSignal
): Promise<R[]> {
  const count = items.length;
  if (signal?.aborted) {
    throw createAbortError();
  }
  if (count === 0) return [];

  const limit = Math.max(1, Math.min(count, Math.floor(concurrency) || 1));
  const results = new Array<R>(count);
  let nextIndex = 0;
  let hasError = false;
  let firstError: unknown = null;

  const runWorker = async () => {
    while (true) {
      if (signal?.aborted || hasError) return;
      const idx = nextIndex++;
      if (idx >= count) return;
      try {
        const value = await worker(items[idx], idx);
        if (signal?.aborted) return;
        results[idx] = value;
      } catch (err) {
        if (!hasError) {
          hasError = true;
          firstError = err;
        }
        return;
      }
    }
  };

  await Promise.all(Array.from({ length: limit }, () => runWorker()));

  if (signal?.aborted) {
    throw createAbortError();
  }
  if (hasError) {
    throw firstError;
  }

  return results;
}
