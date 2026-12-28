# ZeroDrop — Team & Antigravity Engineering Rules

This file is automatically loaded by Antigravity for every collaborator working on **ZeroDrop** (`https://github.com/huilygyc/ZeroDrop`). Follow every rule strictly.

---

## 1. Git Branching & Release Safety (MANDATORY)

- **NEVER commit or push directly to `main` or `future`.** Both branches are protected on GitHub.
- **Always branch from the latest `origin/future`** before starting any feature or bugfix:
  ```bash
  git fetch origin
  git checkout -b feat/<your-name>-<short-topic> origin/future
  # or: git checkout -b fix/<your-name>-<short-topic> origin/future
  ```
- **Always open Pull Requests targeting `future`** (`base: future`), NOT `main`. Only the repository admin merges `future` → `main` for releases.
- **NEVER bump versions or push `v*` tags** (`package.json`, `package-lock.json`, `android/app/build.gradle`) unless explicitly instructed by the repository admin during an official release. Pushing a `v*` tag triggers full 4-platform installer releases.
- **Never commit build outputs or scratch artifacts** (`dist/`, `release/`, temporary test scripts/images).

---

## 2. Core Architecture & Non-Negotiable Product Constraints

ZeroDrop is a **100% client-side, zero-upload, offline-capable** universal file toolkit built with **Vite + React 18 + TypeScript + Tailwind CSS + Electron (Desktop) + Capacitor (Android)**.

1. **100% Local / Zero Upload**:
   - Never add backend APIs, cloud uploads, telemetry, analytics, or user tracking.
   - All file processing must happen strictly in-browser (Canvas, WebAssembly, Web Workers) or via the local Electron native FFmpeg bridge.
   - Avoid adding heavy npm dependencies when existing libraries (`JSZip`, `pdf-lib`, `pdfjs-dist`, `upng-js`, `@ffmpeg/ffmpeg`, `onnxruntime-web/wasm`, `tesseract.js`, `lucide-react`) already cover the need.
2. **Desktop vs. Mobile UI & Local Save Separation**:
   - **Desktop MUST strictly hide** the in-app "Local File Vault" (`本地文件库`, `MobileFileVault`) via `useIsMobilePlatform()`.
   - Every tool exposes the click-only universal `"保存本地"` (`SaveToLocalButton` / `MobileSaveToVaultButton`): on Electron Desktop it writes to the user's configured local folder (default `Downloads/ZeroDrop`), on Desktop Chrome/Edge via File System Access API, on Android APK to `Documents/<configured folder>` via `LocalSavePlugin` (+ optional Vault), and on Mobile Web into the in-app Local File Vault. Never auto-save without an explicit click.
   - **Mobile (390px viewport)** MUST have `0px` horizontal overflow and show both the in-app Local File Vault and `"保存本地"` on tool outputs.
3. **Android 7–9 (Chrome 66–79 WebView) Compatibility**:
   - `vite.config.ts` targets `['es2018', 'chrome66']` and `worker: { format: 'iife' }`. Never change worker output to ESM modules.
   - **FFmpeg** (`src/lib/ffmpeg.ts`): Must preserve `ClassicFFmpegClient` + UMD `ffmpeg-core-umd.js` fallback for WebViews lacking `{ type: 'module' }` DedicatedWorkers.
   - **OCR** (`src/lib/ocr.ts`): Must preserve `supportsWasmSimd()` detection + non-SIMD `tesseract.js` (`tesseract-core-lstm.wasm.js`) fallback for WebViews lacking WASM SIMD, AND keep lean `onnxruntime-web/wasm` served from same-origin `/ort/`.
   - Any new offline binary assets needed on Android must also be copied in `scripts/sync-android-ffmpeg.mjs`.
4. **Memory & Performance Discipline**:
   - Always release temporary `<canvas>` elements (`canvas.width = 0; canvas.height = 0`), revoke `URL.createObjectURL(...)` on unmount/reset, and call `doc.destroy()` on `pdfjs-dist` documents.
   - Delete temporary files in FFmpeg virtual FS inside `finally` blocks (`runFFmpegTask` already handles this — always route FFmpeg tasks through `runFFmpegTask`).
   - Keep heavy pixel/ML algorithms off the main thread or yield regularly (`setTimeout(..., 0)`) so Android WebView never freezes or triggers ANR.
5. **Bilingual UI (zh / en)**:
   - Every tool name, description, badge, keyword, button, and error state must support both Simplified Chinese (`zh`) and English (`en`) via `useLanguage()`.

---

## 3. Project Structure Map

- `src/tools/<tool-id>/` — Self-contained React tool components (lazy-loaded).
- `src/lib/` — Pure-TypeScript processing engines (`ffmpeg.ts`, `ocr.ts`, `imageToExcel.ts`, `ebookConverter.ts`, `markdownExtractor.ts`, `pdf.ts`, `documentScanner.ts`, `watermarkRemoverCore.ts`, etc.).
- `src/tools/registry.ts` — Central registry of all tools, accepted MIME/extensions, drop priority, and search keywords.
- `src/components/` — Shared UI (`FileDropArea`, `ProgressBar`, `MobileSaveToVaultButton`, `BeforeAfterSlider`, `Header`, `SmartDropzone`).
- `electron/main.cjs` & `electron-builder.yml` — Desktop shell, local static server, native multi-core FFmpeg IPC, and packaging.
- `android/` & `scripts/sync-android-ffmpeg.mjs` — Capacitor Android shell and offline asset bundler.

---

## 4. Mandatory Verification Before Opening a PR

Before committing or pushing your branch, ALWAYS run and verify **0 errors**:

```bash
npm run typecheck
npm run build
```

When adding or modifying UI/tools:
- Test on both Desktop (`1280px`) and Mobile (`390px`, `0px` horizontal overflow, zero console/page errors).
- Use Windows PowerShell-safe commands (`npm.cmd`, `npx.cmd`) if developing on Windows.
- See `.agents/skills/add-tool/SKILL.md` when adding a new tool, and `.agents/skills/release/SKILL.md` for official releases (admin only).
