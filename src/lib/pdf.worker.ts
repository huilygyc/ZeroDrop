// Classic IIFE Web Worker wrapper for pdfjs-dist legacy build.
// Polyfills Promise.withResolvers inside Worker scope (window polyfills do not cross into Workers)
// so all PDF tools work cleanly on Android 7–13 WebViews (< Chrome 119) and Safari < 17.4.
const PromiseWithResolvers = Promise as unknown as {
  withResolvers?: <T>() => {
    promise: Promise<T>;
    resolve: (value: T | PromiseLike<T>) => void;
    reject: (reason?: unknown) => void;
  };
};

if (typeof PromiseWithResolvers.withResolvers !== 'function') {
  PromiseWithResolvers.withResolvers = function withResolvers<T>() {
    let resolve!: (value: T | PromiseLike<T>) => void;
    let reject!: (reason?: unknown) => void;
    const promise = new Promise<T>((res, rej) => {
      resolve = res;
      reject = rej;
    });
    return { promise, resolve, reject };
  };
}

import 'pdfjs-dist/legacy/build/pdf.worker.mjs';
