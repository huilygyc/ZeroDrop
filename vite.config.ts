import fs from 'node:fs';
import path from 'node:path';
import { defineConfig, type Plugin } from 'vite';
import react from '@vitejs/plugin-react';
import { VitePWA } from 'vite-plugin-pwa';

function localOcrModelsPlugin(): Plugin {
  const ocrDir = path.resolve('node_modules/@gutenye/ocr-models/assets');
  const handler = (req: { url?: string }, res: { statusCode: number; setHeader: (k: string, v: string | number) => void; end: (b?: Buffer) => void }, next: () => void) => {
    if (!req.url || !req.url.startsWith('/ocr/')) return next();
    const file = path.basename(req.url.split('?')[0]);
    const full = path.join(ocrDir, file);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return next();
    const data = fs.readFileSync(full);
    res.statusCode = 200;
    res.setHeader(
      'Content-Type',
      file.endsWith('.txt') ? 'text/plain; charset=utf-8' : 'application/octet-stream'
    );
    res.setHeader('Content-Length', data.byteLength);
    res.end(data);
  };
  return {
    name: 'zerodrop-local-ocr-models',
    configureServer(server) {
      server.middlewares.use(handler);
    },
    configurePreviewServer(server) {
      server.middlewares.use(handler);
    },
  };
}

export default defineConfig({
  plugins: [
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
        globPatterns: ['**/*.{js,css,html,svg,png,woff2,mjs}'],
        maximumFileSizeToCacheInBytes: 6 * 1024 * 1024,
        runtimeCaching: [
          {
            urlPattern: /^https:\/\/(unpkg\.com|cdn\.jsdelivr\.net)\/@ffmpeg\/core.*/i,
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
            urlPattern: /^https:\/\/(unpkg\.com|cdn\.jsdelivr\.net)\/@gutenye\/ocr-models.*/i,
            handler: 'CacheFirst',
            options: {
              cacheName: 'zerodrop-ppocr-models',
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
  optimizeDeps: {
    exclude: ['@ffmpeg/ffmpeg', '@ffmpeg/util', 'onnxruntime-web'],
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
          pdfjs: ['pdfjs-dist'],
          image: ['browser-image-compression', 'upng-js', 'jszip'],
        },
      },
    },
  },
});
