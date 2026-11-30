# Contributing to ZeroDrop

Thank you for considering contributing to **ZeroDrop**! Our goal is to build the cleanest, fastest, 100% local file toolkit on the web — zero uploads, zero tracking, zero ads.

## Core Principles

Before opening a pull request, please ensure your contribution respects these principles:

1. **100% Client-Side Only**: Never upload user files to any third-party server or backend API. All processing must run locally via Web APIs, Canvas, Web Workers, or WebAssembly.
2. **No Mock or Fake Behavior**: Every control, progress bar, and compression metric must reflect genuine client-side execution.
3. **Offline & Static-Host Friendly**: Do not rely on `SharedArrayBuffer` (COOP/COEP headers) or fragile remote workers unless gracefully cached.
4. **Bilingual Ready (EN + ZH)**: Include concise English and Simplified Chinese labels in `ToolDefinition` and `src/i18n/locales.ts`.
5. **Memory Hygiene**: Revoke `URL.createObjectURL(...)` URLs on unmount/reset and call `ffmpeg.deleteFile(...)` in `finally` blocks after FFmpeg tasks.

## Adding a New Local Tool

1. Create a folder under `src/tools/<your-tool-id>/`.
2. Export a default React component accepting `ToolComponentProps` (`initialFiles`, `onConsumeInitialFiles`) from `src/types/tool.ts`.
3. Register the lazy-loaded tool in `src/tools/registry.ts` with accurate `acceptedMimeTypes`, `acceptedExtensions`, `dropPriority`, and bilingual metadata.
4. Reuse shared UI components (`FileDropArea`, `ProgressBar`, `BeforeAfterSlider`) so the workbench stays cohesive in both Light and Dark themes.
5. Verify everything builds cleanly:

```bash
npm run typecheck
npm run build
```

## Pull Request Checklist

- [ ] Works in both **Light** and **Dark** themes
- [ ] Works in both **English** and **简体中文**
- [ ] Responsive on desktop and mobile viewports
- [ ] Zero TypeScript errors (`npm run typecheck`) and clean production build (`npm run build`)
- [ ] No console errors or uncaught promise rejections
