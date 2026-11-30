declare module 'onnxruntime-web' {
  import type * as ortCommon from 'onnxruntime-common';
  export * from 'onnxruntime-common';
  export const env: typeof ortCommon.env & {
    wasm: {
      numThreads?: number;
      proxy?: boolean;
      simd?: boolean;
      wasmPaths?: string | Record<string, string>;
    };
  };
}
