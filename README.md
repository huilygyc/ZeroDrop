<div align="center">
  <img src="public/favicon.svg" alt="ZeroDrop Logo" width="72" height="72" />
  <h1>ZeroDrop</h1>
  <p><strong>Drop anything. Leave zero trace.</strong></p>
  <p>
    100% client-side, zero-upload file toolkit powered by WebAssembly.<br />
    Compress images &amp; videos, remove backgrounds with local AI, and edit PDFs — completely offline in your browser.
  </p>

  <p>
    <strong>English</strong> · <a href="./README_zh.md">简体中文</a>
  </p>

  <p>
    <img src="https://img.shields.io/badge/Privacy-100%25%20Local%20%C2%B7%20Zero%20Upload-059669?style=flat-square" alt="100% Local" />
    <img src="https://img.shields.io/badge/Offline-PWA%20Ready-2563EB?style=flat-square" alt="PWA Offline Ready" />
    <img src="https://img.shields.io/badge/Stack-Vite%20%2B%20React%20%2B%20WASM-111827?style=flat-square" alt="Vite React WASM" />
    <img src="https://img.shields.io/badge/License-MIT-6366F1?style=flat-square" alt="MIT License" />
  </p>

  <p>
    <a href="https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fhuilygyc%2FZeroDrop">
      <img src="https://vercel.com/button" alt="Deploy with Vercel" height="32" />
    </a>
    &nbsp;
    <a href="https://deploy.workers.cloudflare.com/?url=https://github.com/huilygyc/ZeroDrop">
      <img src="https://deploy.workers.cloudflare.com/button" alt="Deploy to Cloudflare Pages" height="32" />
    </a>
  </p>
</div>

---

## Why ZeroDrop?

Most online "free file tools" bombard you with pop-up ads, force uploads of private IDs, contracts, or videos to unknown servers, cap file counts behind paywalls, and stop working without Wi-Fi.

**ZeroDrop flips that model:**
- **Zero Upload, By Architecture** — There is no backend server, no database, no login, and no upload endpoint. Disconnect your Wi-Fi and watch every tool keep running.
- **Instant Smart Universal Dropzone** — Drag any image, video, or PDF onto the homepage (or hit `Ctrl+V` / `⌘V` to paste a screenshot). ZeroDrop detects the file format and launches the right tool with your file preloaded.
- **Real Client-Side Engines (Zero Fake Compression)** — True UPNG palette quantization for PNGs, single-threaded FFmpeg.wasm for H.264/GIF/MP3/WAV, local ONNX Runtime AI matting, and native `pdf-lib` + `pdfjs-dist` PDF manipulation.
- **Installable Offline PWA** — Install ZeroDrop as a lightweight desktop/mobile web app and process sensitive files air-gapped.

---

## Built-in Tools (27 Essential Local Utilities)

| Category | Tool | Engine | Key Capabilities |
| :--- | :--- | :--- | :--- |
| **Image** | **Image Compressor** | `upng-js` + `browser-image-compression` + Canvas | Real PNG palette quantization, WebP/JPEG conversion, resize limits, interactive Before/After split slider, batch ZIP download |
| **Universal** | **Universal Format Converter (Image / Audio / E-Book)** | Pure-TS BMP/GIF89a/ICO + Pure-TS EPUB 3 / MOBI 6 + Canvas + Native/`FFmpeg.wasm` | Dedicated 3-in-1 batch converter: 7 image formats (`JPG/PNG/WebP/BMP/ICO/GIF/AVIF`), 7 audio formats (`MP3/WAV/FLAC/M4A/OGG/OPUS/AAC`), and 5 e-book formats (`TXT/EPUB/MOBI/AZW3/HTML/MD` with auto GBK/UTF-8 & smart chapters) |
| **Image** | **AI Background Remover (Batch)** | `@imgly/background-removal` (ONNX) | Batch queue on-device cutout, 1-click offline model preloading, checkerboard preview, solid/gradient backgrounds, ZIP export & 1-click handoff |
| **Image** | **Smart Watermark Remover** | Off-Thread Web Worker PatchMatch + Criminisi Priority + Poisson Seamless Blend + Inverse-Alpha | Auto-detects light/dark/colored translucent watermarks preserving background details, 1-click full-image tiled sweep, local Restore Brush, Retry texture seed, 1–3× zoom pan & split compare |
| **Image** | **ID Photo & Print Layout** | Local AI Cutout + Canvas + Binary-Search JPG | Standard 1-inch / 2-inch / Passport / Visa presets, red/blue/gradient/white bg, target KB size cap (`≤50/100/200KB`), 4×6" 300 DPI printable sheet with cut lines |
| **Image** | **Image Studio & Long Stitch** | HTML5 Canvas 2D + JSZip | 4-in-1 studio: batch format convert & resize (ZIP), social aspect crop & rotate/flip, long image stitch & 9-grid slice (ZIP), anti-theft ID card diagonal watermark |
| **Image** | **Batch Image Workflow** | Composable 17-Tool Pipeline (Canvas 2D + Local ONNX AI Cutout + `applyScanFilter` + Tiled WM Sweep + `upng-js` + Lossless Scrubber + `JSZip`) | Freely combine & drag-reorder 17 local photo tools (Resize, Crop, Rotate, Flip, AI Cutout, Fill BG, Screenshot Mockup, Tone/Filter, Document Scan Enhance, Border, Watermark, Auto Watermark Removal, Privacy Blur, EXIF/AI Strip, Compress, Convert, Batch Rename) + saved custom flows; click-only save into one dedicated local subfolder or ZIP |
| **Image** | **EXIF & GPS Privacy Scrubber** | `exifr` + Pure Binary Stripper | Inspect hidden GPS coordinates & camera metadata, 100% lossless binary scrubbing for JPEG/PNG/WebP with independent 0-tag re-verification |
| **Image** | **AI Image Metadata Cleaner** | Pure-TS PNG/JPEG/WebP Binary Parser & Stripper + `exifr` + Classic Web Worker Pixel Stego Engine | Inspect ComfyUI workflows, SD/Forge/Midjourney/NovelAI prompts, C2PA Content Credentials (`caBX`/`APP11`/`C2PA`), AIGC tags & NovelAI Stealth PNGInfo pixel stego; 3 modes (Lossless / Deep / Force), prompt/workflow JSON backup & before/after verification report |
| **Image** | **Screenshot Beautifier** | HTML5 Canvas 2D | Studio gradients, rounded corners, realistic shadows, macOS window chrome, custom title, 1-click Copy PNG |
| **Image** | **Privacy Blur & Mosaic** | Pure-JS 3-Pass Box Blur + Canvas | Box-select & freehand brush mosaic, GPU-safe Gaussian blur, solid redaction, Undo/Redo, lossless HD PNG export |
| **Video & Audio** | **Video Compressor** | Native Multi-Core FFmpeg (Desktop) / `FFmpeg.wasm` (Web) | 3 presets + custom CRF (18–35), 1080p/720p/480p downscaling, optional audio removal, 5–10× desktop multi-core acceleration |
| **Video & Audio** | **Video Lossless Trim & Converter** | Native FFmpeg / `FFmpeg.wasm` | Instant lossless trim (`-c copy`) & rotation, universal format conversion (MP4/MOV/MKV/WEBM/AVI remux & encode), multi-clip merge |
| **Video & Audio** | **Video to HD GIF** | Native FFmpeg / `FFmpeg.wasm` (`palettegen`/`paletteuse`) | Start/end clip trimming, 8–24 FPS, custom output width, 2-pass Lanczos palette optimization |
| **Video & Audio** | **Extract Audio** | Native FFmpeg / `FFmpeg.wasm` | Extract MP3 (128k/192k/320k), lossless WAV, or M4A with in-page audio preview |
| **Video & Audio** | **Audio Trim & Converter** | Web Audio Waveform + FFmpeg | Interactive waveform trim, MP3/WAV/FLAC/M4A/OGG conversion, playback speed & auto loudness normalization (`loudnorm`) |
| **PDF** | **Document Scanner (CamScanner)** | Directional Edge CV + Optical Deconvolution + Crease Removal + `PaddleOCR v4` | Wide 4:3 framing, directional sub-pixel auto-edge crop, fold-crease flattening & optical clarity enhancement preserving red stamps, gap collage (vertical/horizontal/grid/A4 2-in-1 & 4-in-1) with drag-to-reorder & reversible merge/split, watermark-free PDF & OCR (plus universal mobile-only Local File Vault across all tools) |
| **PDF** | **Electronic Invoice PDF Imposition** | `pdf-lib` (`embedPage`) + `pdfjs-dist` | Vector-preserving A4 2-in-1 (portrait/landscape) & 4-in-1 imposition for electronic PDF/image invoices with dashed scissors cut lines & live A4 preview |
| **PDF** | **PDF Merge & Organize** | `pdf-lib` + `pdfjs-dist` | Visual page thumbnails, drag-to-reorder, rotate individual pages, delete, merge, custom range extract & split-all ZIP |
| **PDF** | **Images to PDF** | `pdf-lib` + Canvas | Turn receipts, IDs & scans into A4, Letter, or Fit-to-Image PDFs with drag reordering and rotation |
| **PDF** | **PDF Compressor** | `pdf-lib` + `pdfjs-dist` | Light (150 DPI), Balanced (120 DPI), and Extreme (96 DPI) re-encoding with automatic lossless fallback |
| **PDF** | **PDF Watermark & To Images** | `pdf-lib` + `pdfjs-dist` + Canvas | Diagonal tiled watermarks supporting full CJK & Emoji via crisp transparent PNG layers + HD PNG/JPG page export to ZIP |
| **PDF** | **PDF Sign & Password Protect** | `pdf-lib` + `@pdfsmaller/pdf-encrypt-lite` | Hand-drawn/typed/PNG stamp signatures dragged directly onto PDF pages + standard RC4 128-bit password encryption |
| **Docs & AI** | **Universal File to Markdown (`.md`)** | Pure-TS OOXML (`DOCX/XLSX/PPTX`) + `pdfjs-dist` + `PaddleOCR v4` + E-Book Parser | Extract clean structured Markdown (`.md`) from PDF (with scanned OCR fallback), Word, Excel, PowerPoint, EPUB/MOBI, HTML, CSV, JSON, TXT & images — editable preview, YAML frontmatter, batch ZIP or 1-file merge |
| **Docs & AI** | **Image to Excel (`.xlsx`)** | Visual Grid-Line CV + `PaddleOCR v4` (with Android 7–9 non-SIMD fallback) + Pure-TS OOXML `.xlsx` | Recognize bordered, three-line, and borderless tables from screenshots, photos, or PDFs locally — interactive spreadsheet editor, live column-split sensitivity slider, styled `.xlsx` (frozen header, borders, numeric cells), UTF-8 `.csv` & 1-click TSV copy |
| **OCR & Dev** | **Local OCR Text Extractor** | `PaddleOCR v4` (lean `onnxruntime-web/wasm`) + non-SIMD `Tesseract` fallback + `pdfjs-dist` | Neural text detection & recognition with bounding boxes & region crop — accurately reads game UIs, dark screenshots, CN/EN text & PDFs, with automatic non-SIMD fallback for Android 7–9 |
| **OCR & Dev** | **App Icons & SVG Optimizer** | Binary ICO Encoder + `svgo/browser` | Generate multi-size `.ico`, macOS, PWA & 5-density Android icons in one ZIP + real browser-side SVGO vector optimization |

---

## How Privacy Works

ZeroDrop runs strictly inside your browser's sandbox:

1. **Images** are processed via in-memory `ImageBitmap`, Canvas 2D, and WebAssembly/JS codecs (`upng-js`).
2. **Videos & Audio** run inside a single-threaded `@ffmpeg/core` WebAssembly virtual filesystem; every temporary file is wiped immediately via `deleteFile()` after completion to prevent memory bloat.
3. **AI Background Removal** downloads the quantized ONNX model once directly to your browser's Cache Storage, then executes segmentation locally on CPU/WebGL.
4. **PDFs** are parsed with a locally bundled `pdfjs-dist` worker and modified via `pdf-lib` in RAM.
5. **Live Offline Indicator**: Watch the `● 100% Local · Zero Upload` pill in the navbar switch to **`Offline Ready — Still Working!`** the moment you go offline.

---

## Quick Start (Web, Desktop & Android)

### Web / PWA
```bash
# 1. Clone the repository
git clone https://github.com/huilygyc/ZeroDrop.git
cd ZeroDrop

# 2. Install dependencies
npm install

# 3. Start development server
npm run dev

# 4. Production web build
npm run build
```

### Desktop Installers (Windows `.exe`, macOS `.dmg` & Linux `.AppImage`/`.deb`)
Desktop builds bundle native FFmpeg & PaddleOCR v4 directly inside the installer for **100% offline execution on first launch**:

```bash
# Run desktop app locally
npm run desktop:start

# Package Windows installers (ZeroDrop-Windows-Setup.exe + Portable.exe)
npm run build:win

# Package macOS installers (Apple Silicon arm64 + Intel x64 .dmg) — run on macOS
npm run build:mac

# Package Linux installers (.AppImage + .deb) — run on Linux
npm run build:linux
```

### Android App (`.apk`)
```bash
# Sync web assets to the native Android project
npm run build:android

# Build APK via Gradle (or open in Android Studio with `npm run open:android`)
cd android && ./gradlew assembleDebug
```

> **Automated Multi-Platform Releases**: Push a version tag (e.g. `git tag v1.0.0 && git push --tags`) or trigger `.github/workflows/release.yml` manually in GitHub Actions to build **Windows `.exe`**, **macOS `.dmg` (arm64 + x64)**, **Linux `.AppImage`/`.deb`**, and **Android `.apk`** automatically in the cloud.

---

## Plugin Architecture — Add a New Tool in 5 Minutes

ZeroDrop is designed for effortless community contributions. Every tool is self-contained under `src/tools/<tool-id>/` and registered in `src/tools/registry.ts`.

### Step 1: Create your tool component

Create `src/tools/my-new-tool/MyNewTool.tsx` accepting `ToolComponentProps`:

```tsx
import type { ToolComponentProps } from '../../types/tool';

export default function MyNewTool({ initialFiles, onConsumeInitialFiles }: ToolComponentProps) {
  // Handle initialFiles handed off from the homepage SmartDropzone
  return <div>Your 100% local tool UI here</div>;
}
```

### Step 2: Register it in `src/tools/registry.ts`

```ts
const MyNewTool = lazy(() => import('./my-new-tool/MyNewTool'));

// Add to TOOLS_REGISTRY:
{
  id: 'my-new-tool',
  category: 'image', // 'image' | 'video' | 'pdf' | 'dev'
  icon: Wand2,
  accent: 'blue',
  acceptedMimeTypes: ['image/png', 'image/jpeg'],
  acceptedExtensions: ['png', 'jpg', 'jpeg'],
  formatBadges: ['PNG', 'JPG'],
  dropPriority: 60,
  name: { en: 'My New Tool', zh: '我的新工具' },
  shortAction: { en: 'Run My Tool', zh: '使用新工具' },
  description: {
    en: 'Does something awesome 100% locally.',
    zh: '100% 浏览器本地完成精彩处理。',
  },
  keywords: { en: ['demo'], zh: ['示例'] },
  component: MyNewTool,
}
```

That's it! Your tool automatically appears in:
- The homepage Bento Grid & category tabs
- The `⌘K / Ctrl+K` Command Palette (EN & ZH search)
- The Smart Universal Dropzone auto-routing when matching files are dropped
- Direct URL routing at `/tool/my-new-tool`

See [CONTRIBUTING.md](./CONTRIBUTING.md) for guidelines.

---

## Roadmap

- [x] EXIF metadata viewer & one-click privacy scrubber
- [x] Local SVG optimizer (SVGO in browser) & App Icon pack generator
- [x] Audio trimmer, format converter & volume normalizer via FFmpeg
- [x] PDF password protect & e-signature stamp
- [x] Neural local OCR (PaddleOCR v4 ONNX) & CamScanner-style Mobile Document Scanner
- [x] Batch image watermark, social aspect cropper, long stitch & ID photo studio
- [x] Electronic invoice A4 PDF imposition & lossless video trim/converter/merger
- [x] CamScanner-style live auto-edge capture, in-app offline vault & customizable tool order
- [ ] Local Whisper / WebGPU audio transcription (experimental)

---

## License

MIT © [ZeroDrop Contributors](./LICENSE)
