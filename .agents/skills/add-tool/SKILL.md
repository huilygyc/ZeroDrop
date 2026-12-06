---
name: add-tool
description: Step-by-step standard procedure for adding a new 100% local tool to ZeroDrop (engine, UI component, registry, mobile vault, bilingual docs, and QA verification).
---

# Add a New Tool to ZeroDrop

Follow this checklist whenever adding a new tool to ZeroDrop so every tool matches the codebase architecture, mobile/desktop UX, and Android 7–9 compatibility standards.

## 1. Branch From Latest `future`
- Run `git fetch origin` and create a dedicated feature branch from `origin/future`:
  `git checkout -b feat/<your-name>-<tool-id> origin/future`
- Never commit directly to `main` or `future`.

## 2. Build the Pure-TypeScript Engine (`src/lib/<feature>.ts`)
- Keep core processing logic separated from React UI inside `src/lib/`.
- Reuse existing engines instead of adding redundant packages:
  - Audio/Video: `runFFmpegTask` from `src/lib/ffmpeg.ts` (automatically uses native multi-core FFmpeg on Desktop and classic/ESM WASM on Web/Android).
  - OCR: `runPaddleOcrOnCanvas` + `warmupPaddleOcr` from `src/lib/ocr.ts` (automatically uses Turbo Batched PP-OCRv4 or Android 7–9 non-SIMD Tesseract fallback).
  - PDF rendering: `openPdfForRender` / `renderPdfPageToCanvas` from `src/lib/pdf.ts` (always call `await doc.destroy()` in `finally`).
  - Archives / OOXML: `jszip`.
- Always clean up temporary canvases (`canvas.width = 0; canvas.height = 0`) and revoke object URLs.

## 3. Create the Lazy-Loaded Tool Component (`src/tools/<tool-id>/<ToolName>Tool.tsx`)
- Accept `ToolComponentProps` (`initialFiles`, `onConsumeInitialFiles`) and wire `useInitialFiles` so homepage SmartDropzone handoff works out of the box.
- Use shared components: `FileDropArea`, `ProgressBar`, and `MobileSaveToVaultButton` (strictly mobile-only — never render a desktop "Save Local" button).
- Support both `zh` and `en` via `useLanguage()`.
- Support `Ctrl+V` / `⌘V` screenshot paste if the tool accepts images.
- Ensure responsive layout (`grid-cols-1 lg:grid-cols-12`) with `0px` horizontal overflow at `390px` mobile width.

## 4. Register in `src/tools/registry.ts`
- Add `lazy(() => import('./<tool-id>/<ToolName>Tool'))`.
- Register a `ToolDefinition` entry with accurate `id`, `category`, `secondaryCategories`, `icon`, `accent`, `acceptedMimeTypes`, `acceptedExtensions`, `formatBadges`, `dropPriority`, bilingual `name` / `shortAction` / `description` / `keywords`.
- Update `getEffectiveDropPriority()` if appropriate so SmartDropzone ranks the tool cleanly.

## 5. Update Documentation
- Update the tool count and feature table in both `README.md` and `README_zh.md`.

## 6. Verify Before Pushing PR to `future`
1. `npm run typecheck` — 0 TypeScript errors.
2. `npm run build` — 0 Vite/PWA build errors.
3. Preview via `npx vite preview --port 4173 --host 127.0.0.1` and verify:
   - Real end-to-end file input → processing → valid downloadable output.
   - Desktop (`1280px`): clean layout, `保存本地` hidden, 0 console/page errors.
   - Mobile (`390px`): `0px` horizontal overflow, `保存本地` visible.
4. Push branch and open a Pull Request targeting **`future`** (`base: future`).
