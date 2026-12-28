import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

function readPkgVersion(pkgPath: string, fallback: string): string {
  try {
    const raw = fs.readFileSync(path.resolve(pkgPath), 'utf8');
    const parsed = JSON.parse(raw) as { version?: string };
    return parsed.version || fallback;
  } catch {
    return fallback;
  }
}

const pkgVersion = readPkgVersion('package.json', '1.5.0');
const ortVersion = readPkgVersion('node_modules/onnxruntime-web/package.json', '1.21.0');
const tessCoreVersion = readPkgVersion('node_modules/tesseract.js-core/package.json', '7.0.0');

/**
 * Prevents Vite's `vite:asset-import-meta-url` from statically emitting the 23.9 MB unused
 * `ort-wasm-simd-threaded.jsep.wasm` and 3 duplicate `ort.*.bundle.min.mjs` copies into `dist/assets/`.
 * Both OCR (`src/lib/ocr.ts` -> `/ort/`) and `@imgly/background-removal` explicitly set `env.wasm.wasmPaths`
 * at runtime and never load from `file:` URLs.
 */
function slimOnnxRuntimeAssetsPlugin(): Plugin {
  const ortBundleRe = /onnxruntime-web[\\/]dist[\\/]ort(?:\.(?:wasm|webgpu))?\.bundle\.min\.mjs$/;
  const staticUrlRe =
    /new URL\(\s*"(ort-wasm-simd-threaded\.jsep\.wasm|ort(?:\.(?:wasm|webgpu))?\.bundle\.min\.mjs)"\s*,\s*import\.meta\.url\s*\)/g;
  return {
    name: 'zerodrop-slim-ort-assets',
    enforce: 'pre',
    transform(code, id) {
      if (!ortBundleRe.test(id)) return null;
      const replaced = code.replace(
        staticUrlRe,
        (_match, assetName: string) => `new URL(String(${JSON.stringify(assetName)}),import.meta.url)`
      );
      return replaced === code ? null : { code: replaced, map: null };
    },
  };
}

function localOcrModelsPlugin(): Plugin {
  const ocrDir = path.resolve('node_modules/@gutenye/ocr-models/assets');
  const ortDir = path.resolve('node_modules/onnxruntime-web/dist');
  const ffEsmDir = path.resolve('node_modules/@ffmpeg/core/dist/esm');
  const ffUmdDir = path.resolve('node_modules/@ffmpeg/core/dist/umd');
  const tessWorker = path.resolve('node_modules/tesseract.js/dist/worker.min.js');
  const tessCoreDir = path.resolve('node_modules/tesseract.js-core');

  const serveFile = (
    res: { statusCode: number; setHeader: (k: string, v: string | number) => void; end: (b?: Buffer) => void },
    full: string,
    file: string
  ) => {
    const data = fs.readFileSync(full);
    res.statusCode = 200;
    res.setHeader(
      'Content-Type',
      file.endsWith('.js') || file.endsWith('.mjs')
        ? 'application/javascript; charset=utf-8'
        : file.endsWith('.wasm')
          ? 'application/wasm'
          : file.endsWith('.txt')
            ? 'text/plain; charset=utf-8'
            : 'application/octet-stream'
    );
    res.setHeader('Content-Length', data.byteLength);
    res.end(data);
  };

  const handler = (
    req: { url?: string },
    res: { statusCode: number; setHeader: (k: string, v: string | number) => void; end: (b?: Buffer) => void },
    next: () => void
  ) => {
    if (!req.url) return next();
    const cleanUrl = req.url.split('?')[0];
    const file = path.basename(cleanUrl);

    if (cleanUrl.startsWith('/ocr/')) {
      const full = path.join(ocrDir, file);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) return serveFile(res, full, file);
    } else if (cleanUrl.startsWith('/ort/')) {
      const full = path.join(ortDir, file);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) return serveFile(res, full, file);
    } else if (cleanUrl.startsWith('/ffmpeg/')) {
      const full =
        file === 'ffmpeg-core-umd.js'
          ? path.join(ffUmdDir, 'ffmpeg-core.js')
          : path.join(ffEsmDir, file);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) return serveFile(res, full, file);
    } else if (cleanUrl.startsWith('/tesseract/')) {
      const full = file === 'worker.min.js' ? tessWorker : path.join(tessCoreDir, file);
      if (fs.existsSync(full) && fs.statSync(full).isFile()) return serveFile(res, full, file);
    }
    return next();
  };
  return {
    name: 'zerodrop-local-ocr-models',
    configureServer(server) {
      server.middlewares.use(handler);
    },
    configurePreviewServer(server) {
      server.middlewares.use(handler);
    },
    writeBundle(options) {
      // Emit lean CPU WASM runtime (12.6 MB vs 24 MB JSEP) into dist/ort/ for zero-CDN web, Electron & Android APK
      const outDir = options.dir ? path.resolve(options.dir) : path.resolve('dist');
      const destOrtDir = path.join(outDir, 'ort');
      fs.mkdirSync(destOrtDir, { recursive: true });
      for (const f of ['ort-wasm-simd-threaded.mjs', 'ort-wasm-simd-threaded.wasm']) {
        const src = path.join(ortDir, f);
        if (fs.existsSync(src)) {
          fs.copyFileSync(src, path.join(destOrtDir, f));
        }
      }
    },
  };
}

export default defineConfig({
  define: {
    __APP_VERSION__: JSON.stringify(pkgVersion),
  },
  plugins: [
    slimOnnxRuntimeAssetsPlugin(),
    localOcrModelsPlugin(),
    react(),
    VitePWA({
      registerType: 'autoUpdate',
      includeAssets: ['favicon.svg', 'pwa-192x192.png', 'pwa-512x512.png'],
      manifest: {
        name: 'ZeroDrop — 100% Local Zero-Upload File Toolkit',
        short_name: 'ZeroDrop',
        description:
          'Compress images & videos, remove backgrounds with local AI, edit PDFs — 100% in your browser. Zero upload, works offline.',
        theme_color: '#0B0C0F',
        background_color: '#0B0C0F',
        display: 'standalone',
        orientation: 'any',
        start_url: '/',
        icons: [
          {
            src: 'pwa-192x192.png',
            sizes: '192x192',
            type: 'image/png',
          },
          {
            src: 'pwa-512x512.png',
            sizes: '512x512',
            type: 'image/png',
            purpose: 'any maskable',
          },
        ],
      },
      workbox: {
        cleanupOutdatedCaches: true,
        navigateFallbackDenylist: [/^\/(?:ort|ocr|ffmpeg|tesseract)\//],
        globPatterns: ['**/*.{js,css,html,svg,png,woff2,mjs}'],
        globIgnores: [
          '**/node_modules/**/*',
          'ort/**',
          'assets/pdf.worker-*.js',
          'assets/pdf.worker.min-*.mjs',
          'assets/ort.bundle.min-*.js',
          'assets/ort.webgpu.bundle.min-*.js',
        ],
        maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
        runtimeCaching: [
          {
            urlPattern: /\/assets\/ort\.(?:webgpu\.)?bundle\.min-.*\.(?:js|mjs)$/i,
            handler: 'CacheFirst',
            options: {
              cacheName: `zerodrop-lazy-engines-${pkgVersion}`,
              expiration: {
                maxEntries: 8,
                maxAgeSeconds: 60 * 60 * 24 * 60,
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
          {
            urlPattern: /\/assets\/pdf\.worker-.*\.js$/i,
            handler: 'CacheFirst',
            options: {
              cacheName: `zerodrop-pdf-worker-${pkgVersion}`,
              expiration: {
                maxEntries: 4,
                maxAgeSeconds: 60 * 60 * 24 * 60,
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
          {
            urlPattern: /\/ort\/ort-wasm-.*\.(?:wasm|mjs)(?:\?.*)?$/i,
            handler: 'CacheFirst',
            options: {
              cacheName: `zerodrop-ort-wasm-${ortVersion}`,
              expiration: {
                maxEntries: 6,
                maxAgeSeconds: 60 * 60 * 24 * 90,
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
          {
            urlPattern: /^https:\/\/(?:unpkg\.com|(?:cdn|fastly)\.jsdelivr\.net\/npm)\/@ffmpeg\/core.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'zerodrop-ffmpeg-core',
              expiration: {
                maxEntries: 10,
                maxAgeSeconds: 60 * 60 * 24 * 60,
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
          {
            urlPattern:
              /^https:\/\/(?:(?:unpkg\.com|(?:cdn|fastly)\.jsdelivr\.net\/npm)\/tesseract\.js(?:-core)?|(?:cdn|fastly)\.jsdelivr\.net\/gh\/naptha\/tessdata|tessdata\.projectnaptha\.com\/).*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'zerodrop-tesseract-assets',
              expiration: {
                maxEntries: 20,
                maxAgeSeconds: 60 * 60 * 24 * 90,
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
          {
            urlPattern: /\/tesseract\/.*\.(?:js|wasm)(?:\?.*)?$/i,
            handler: 'CacheFirst',
            options: {
              cacheName: `zerodrop-tesseract-local-${tessCoreVersion}`,
              expiration: {
                maxEntries: 8,
                maxAgeSeconds: 60 * 60 * 24 * 90,
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
          {
            urlPattern: /^https:\/\/staticimgly\.com\/.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'zerodrop-ai-models',
              expiration: {
                maxEntries: 30,
                maxAgeSeconds: 60 * 60 * 24 * 60,
              },
              cacheableResponse: {
                statuses: [0, 200],
              },
            },
          },
          {
            urlPattern: /^https:\/\/fonts\.(googleapis|gstatic)\.com\/.*/i,
            handler: 'StaleWhileRevalidate',
            options: {
              cacheName: 'zerodrop-fonts',
              expiration: {
                maxEntries: 20,
                maxAgeSeconds: 60 * 60 * 24 * 365,
              },
            },
          },
        ],
      },
    }),
  ],
  worker: {
    format: 'iife',
  },
  optimizeDeps: {
    exclude: ['@ffmpeg/ffmpeg', '@ffmpeg/util', 'onnxruntime-web', 'onnxruntime-web/wasm'],
  },
  build: {
    target: ['es2018', 'chrome66'],
    cssTarget: 'chrome66',
    chunkSizeWarningLimit: 650,
    rollupOptions: {
      output: {
        manualChunks: {
          react: ['react', 'react-dom'],
          'pdf-lib': ['pdf-lib'],
          pdfjs: ['pdfjs-dist/legacy/build/pdf.mjs'],
          image: ['browser-image-compression', 'upng-js', 'jszip'],
        },
      },
    },
  },
});
