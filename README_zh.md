<div align="center">
  <img src="public/favicon.svg" alt="ZeroDrop Logo" width="72" height="72" />
  <h1>ZeroDrop</h1>
  <p><strong>文件一拖即用，绝不离开本机。</strong></p>
  <p>
    100% 浏览器本地运行的零上传全能文件处理箱（WebAssembly 驱动）。<br />
    图片/视频真压缩、本地 AI 一键抠图、PDF 合并压缩与防盗水印——断网可用、永久免费、零广告、零后端。
  </p>

  <p>
    <a href="./README.md">English</a> · <strong>简体中文</strong>
  </p>

  <p>
    <img src="https://img.shields.io/badge/隐私安全-100%25%20本地运行%20%C2%B7%20零上传-059669?style=flat-square" alt="100% 本地运行" />
    <img src="https://img.shields.io/badge/离线支持-PWA%20断网可用-2563EB?style=flat-square" alt="PWA 离线支持" />
    <img src="https://img.shields.io/badge/技术栈-Vite%20%2B%20React%20%2B%20WASM-111827?style=flat-square" alt="Vite React WASM" />
    <img src="https://img.shields.io/badge/开源协议-MIT-6366F1?style=flat-square" alt="MIT License" />
  </p>

  <p>
    <a href="https://vercel.com/new/clone?repository-url=https%3A%2F%2Fgithub.com%2Fhuilygyc%2FZeroDrop">
      <img src="https://vercel.com/button" alt="一键部署到 Vercel" height="32" />
    </a>
    &nbsp;
    <a href="https://deploy.workers.cloudflare.com/?url=https://github.com/huilygyc/ZeroDrop">
      <img src="https://deploy.workers.cloudflare.com/button" alt="一键部署到 Cloudflare Pages" height="32" />
    </a>
  </p>
</div>

---

## 为什么做 ZeroDrop？

传统在线文件工具站广告满天飞、强制要求把身份证/合同/私人视频上传到不明服务器、动辄限次收费，断网就彻底瘫痪。

**ZeroDrop 从架构上根除这些痛点：**
- **真正零上传，零后端架构**：无服务端 API、无数据库、无需注册登录。随时断开 Wi-Fi，所有工具依然正常运行。
- **首页「一拖即懂」智能投递区**：把任意图片、视频或 PDF 直接拖进首页（或按 `Ctrl+V` / `⌘V` 粘贴截图），自动识别格式并推荐最匹配的 3–4 个快捷操作，点击即带着文件进入对应工具，零重复上传。
- **全部真功能、真压缩**：拒绝假压缩！PNG 采用 UPNG 真实调色板量化；视频采用单线程 FFmpeg.wasm 真实编码；AI 抠图采用本地 ONNX 推理；PDF 采用本地 `pdf-lib` + `pdfjs-dist` 渲染处理。
- **支持 PWA 离线安装**：可一键安装到桌面或手机主屏幕，断网也能随时处理敏感文件。

---

## 内置 27 大本地全能神器

| 分组 | 工具名称 | 本地底层引擎 | 核心能力 |
| :--- | :--- | :--- | :--- |
| **图片处理** | **专业图片压缩** | `upng-js` + `browser-image-compression` + Canvas | PNG 真实调色板量化、WebP/JPEG 转换、尺寸缩放、左右分屏画质对比滑块、批量打包 ZIP |
| **全能互转** | **全能格式转换（图片/音频/电子书）** | 纯手写 BMP/GIF89a/ICO + 纯手写 EPUB 3 / MOBI 6 + Canvas + 原生/`FFmpeg.wasm` | 三合一批量格式互转工作台：7 种图片输出（`JPG/PNG/WebP/BMP/ICO/GIF/AVIF`）+ 7 种音频输出（`MP3/WAV/FLAC/M4A/OGG/OPUS/AAC`）+ 电子书互转（`TXT/EPUB/MOBI/AZW3/HTML/MD`，自动识别 GBK/UTF-8 编码零乱码与智能分章目录） |
| **图片处理** | **本地 AI 批量抠图** | `@imgly/background-removal` (ONNX) | 支持多图批量排队抠图 + 一键预缓存离线模型、棋盘格预览、纯色/渐变背景替换、ZIP 打包与一键转入下游工具 |
| **图片处理** | **图片智能去水印** | Web Worker 多尺度 PatchMatch + Criminisi 结构优先 + 泊松光影无缝融合 + 逆向透明扣字 | 自动识别豆包/小红书/抖音等半透明及彩色字迹保底图、一键清除满屏斜纹水印，支持局部还原笔、换纹理重试、1–3× 放大抓手拖拽、毫秒级撤销重做与分屏对比 |
| **图片处理** | **证件照制作 & 排版打印** | 本地 AI 抠图 + Canvas + 二分法控体积 | 一寸/小一寸/二寸/护照/考公/签证全规格，红蓝渐变白灰换底，精准限制 `≤50/100/200KB`，一键生成 6 寸 300DPI 冲印排版照 |
| **图片处理** | **图片万能处理 & 拼长图** | HTML5 Canvas 2D + JSZip | 四合一工作室：批量格式互转缩放（ZIP）、社交比例裁剪旋转翻转、多图拼长图与九宫格切图（ZIP）、身份证防盗斜纹水印 |
| **图片处理** | **自定义图片批处理流程** | 17 合一可编排本地流水线（Canvas + 本地 ONNX AI 抠图 + 文档增白 + 自动去水印 + `upng-js` + 无损去元数据 + `JSZip`） | 自由点击添加并拖拽排序 17 种本地照片处理步骤（限制长边、居中裁剪、旋转、翻转、AI 抠图、填充背景、截图套壳、滤镜调色、文档增白、加边框、文字水印、自动去水印、隐私打码、清除定位/AI 元数据、压缩、转格式、批量命名）+ 保存常用流程；支持一键全部归入同一本地子目录（点击才保存）或打包 ZIP |
| **图片处理** | **照片隐私 EXIF/GPS 抹除** | `exifr` + 纯二进制剥离引擎 | 检测隐藏的 GPS 定位坐标与相机参数，JPEG/PNG/WebP 100% 无损二进制剥离并二次校验 0 残留 |
| **图片处理** | **AI 图片元数据清理** | 纯手写 PNG/JPEG/WebP 二进制解析与剥离引擎 + `exifr` + 经典 Web Worker 像素隐写引擎 | 深度识别 ComfyUI 工作流、SD/Forge/Midjourney/NovelAI 提示词、C2PA 内容凭证（`caBX`/`APP11`/`C2PA`）、AIGC 隐式标识与 NovelAI Stealth PNGInfo 像素隐写；支持无损优先 / 深度清理 / 强力清理三档模式、一键备份提示词与工作流 JSON 及清理前后对比报告 |
| **图片处理** | **截图套壳美化** | HTML5 Canvas 2D | 精选渐变画布、圆角、真实阴影、macOS 窗口栏、自定义标题、一键复制高清 PNG |
| **图片处理** | **隐私图片打码** | 纯 JS 三遍高斯模糊 + Canvas | 矩形框选与自由涂抹马赛克/防黑屏高斯模糊/纯黑遮挡，支持撤销重做、超长截图滚动与无损导出 |
| **视频与音频** | **本地视频压缩** | 桌面原生多核 FFmpeg / 网页 `FFmpeg.wasm` | 桌面版自动启用多核原生 FFmpeg 提速 5–10 倍并支持大视频；三档预设、CRF 与分辨率缩放 |
| **视频与音频** | **视频无损秒剪 & 格式互转** | 原生 FFmpeg / `FFmpeg.wasm` | 无损秒级截取与画面旋转（`-c copy`）、万能格式互转（支持 MP4 极速无损封装）、多段视频无缝合并 |
| **视频与音频** | **视频转高清 GIF** | 原生 FFmpeg / `FFmpeg.wasm` | 起止时间段裁剪、8–24 FPS 与宽度调节，`palettegen/paletteuse` 色彩清晰体积小 |
| **视频与音频** | **视频提取音频** | 原生 FFmpeg / `FFmpeg.wasm` | 快速提取 MP3（128k/192k/320k）、无损 WAV 或 M4A，支持页面在线试听下载 |
| **视频与音频** | **音频剪辑与格式互转** | Web Audio 波形 + FFmpeg | 可视化波形裁剪、MP3/WAV/FLAC/M4A/OGG 互转、倍速调节与智能响度标准化（`loudnorm`） |
| **PDF 处理** | **全能文档扫描王** | 方向梯度巡边 + 光学反卷积去折痕 + 透视矫正 + `PaddleOCR v4` | 原生 4:3 广角巡边与高分辨率抓拍（自动排除桌面边与阴影）、纸张折痕/褶皱消除与超清增白锐化（保留红章/蓝字）、扫描全能王同款上下/左右带隙拼接与按住拖动调序、合并后一键拆分还原、零水印 PDF 与 OCR 提字（手机端全局通用本地文件库支持全部工具一键保存本地） |
| **PDF 处理** | **电子发票 PDF 拼版打印** | `pdf-lib`（无损 `embedPage`）+ `pdfjs-dist` | 批量导入电子发票 PDF/图片，矢量无损 2 合 1（竖排/横排）与 4 合 1 A4 拼版，自带虚线剪裁线与实时整页预览 |
| **PDF 处理** | **PDF 合并与重排/拆分** | `pdf-lib` + `pdfjs-dist` | 渲染每页缩略图，拖拽重排、单页旋转、删除、合并、按页码提取与逐页拆分 ZIP |
| **PDF 处理** | **多图合订为 PDF** | `pdf-lib` + Canvas | 批量拖入发票/扫描件/证件照拖拽排序旋转，一键合成标准 A4 / Letter / 自适应 PDF |
| **PDF 处理** | **PDF 体积压缩** | `pdf-lib` + `pdfjs-dist` | 轻度（150 DPI）/ 均衡（120 DPI）/ 极限（96 DPI）重编码压缩，智能对比自动保留更小体积 |
| **PDF 处理** | **PDF 防盗水印 & 转图片** | `pdf-lib` + `pdfjs-dist` + Canvas | 基于高分辨率透明 Canvas 图层合成，完美支持任意中文/日韩文/Emoji 斜纹水印，并支持逐页导出高清 PNG/JPG |
| **PDF 处理** | **PDF 电子签名与加密** | `pdf-lib` + `@pdfsmaller/pdf-encrypt-lite` | 手写/打字/透明 PNG 公章自由拖拽盖章，支持 RC4 128-bit 密码加密与打印/复制权限控制 |
| **文档提取** | **万能文件提取转 Markdown** | 纯手写 OOXML (`DOCX/XLSX/PPTX`) + `pdfjs-dist` + `PaddleOCR v4` + 电子书引擎 | 上传 PDF（支持扫描件本地 OCR 兜底）/ DOCX / XLSX / PPTX / EPUB / MOBI / HTML / CSV / JSON / TXT / 图片，纯本地提取结构化文本并导出或一键合并为标准 `.md`（支持 YAML Frontmatter 与实时排版预览） |
| **文档提取** | **图片转 Excel 表格（`.xlsx`）** | 视觉框线检测 + `PaddleOCR v4`（含安卓 7–9 非 SIMD 兼容回退）+ 纯手写 OOXML `.xlsx` | 纯本地识别有框表、三线表与无框表格（支持图片/截图/PDF），实时在线校对单元格与列拆分灵敏度重排，一键导出带表头样式/冻结首行/真数值格式的 `.xlsx`、UTF-8 `.csv` 或直贴 Excel/WPS |
| **OCR & 开发** | **本地截图 OCR 识字** | `PaddleOCR v4`（ONNX 神经网络）+ 非 SIMD `Tesseract` 兼容回退 + `pdfjs-dist` | 内置 DBNet 文本检测 + SVTR 识别与框选区域识字，无惧游戏界面/深色背景/复杂插画，中英高精度离线提取，旧版安卓 7–9 自动无缝回退兼容引擎 |
| **OCR & 开发** | **全平台图标 & SVG 压缩** | 二进制 ICO 编码 + `svgo/browser` | 一键打包 Windows 多尺寸 `.ico` + macOS + PWA + Android 5 套图标，内置浏览器端 SVGO 压缩 |

---

## 隐私安全原理

ZeroDrop 100% 在浏览器沙盒内存中运行：

1. **图片处理**完全基于内存 `ImageBitmap`、Canvas 2D 与 `upng-js` 编解码器。
2. **音视频处理**采用单线程 `@ffmpeg/core` WebAssembly（无需 `SharedArrayBuffer`，兼容 GitHub Pages / Cloudflare Pages / Vercel），每次任务结束后自动调用 `deleteFile()` 释放虚拟文件系统内存，杜绝 OOM。
3. **本地 AI 抠图**仅首次加载缓存一次量化模型至浏览器缓存，推理过程完全在本地设备执行。
4. **PDF 处理**使用本地打包的 `pdfjs-dist` Worker（杜绝 CDN 加载失败）与 `pdf-lib` 内存操作。
5. **实时离线监测**：顶部常驻 `● 100% 本地运行 · 零上传` 徽章，断网瞬间自动切换为 **`离线模式 — 依然可用！`**。

---

## 本地运行与多端打包（Web / Windows / macOS / Linux / Android）

### Web / PWA 网页版
```bash
# 1. 克隆项目
git clone https://github.com/huilygyc/ZeroDrop.git
cd ZeroDrop

# 2. 安装依赖
npm install

# 3. 启动本地开发服务器
npm run dev

# 4. 生产环境构建
npm run build
```

### 桌面客户端（Windows `.exe`、macOS `.dmg` 与 Linux `.AppImage`/`.deb`）
桌面安装包已内置原生多核 FFmpeg 与 PaddleOCR v4 模型，实现**双击开箱即用、首次启动即 100% 离线**：

```bash
# 本地以独立桌面窗口启动
npm run desktop:start

# 打包 Windows 安装版 (ZeroDrop-Windows-Setup.exe) + 绿色单文件便携版 (Portable.exe)
npm run build:win

# 打包 macOS 安装包 (Apple Silicon arm64 + Intel x64 .dmg，需在 macOS 上运行)
npm run build:mac

# 打包 Linux 安装包 (.AppImage 通用版 + .deb Ubuntu/Debian 版，需在 Linux 上运行)
npm run build:linux
```

### Android 安卓安装包（`.apk`）
```bash
# 构建前端并同步到原生 Android 工程
npm run build:android

# 使用 Gradle 打出 APK（或运行 npm run open:android 用 Android Studio 打开）
cd android && ./gradlew assembleDebug
```

> **一键云端四端发版**：推送版本标签（如 `git tag v1.0.0 && git push --tags`）或在 GitHub Actions 手动运行 `.github/workflows/release.yml`，即可自动编译并发布 **Windows `.exe`**、**macOS `.dmg`（Apple Silicon + Intel）**、**Linux `.AppImage`/`.deb`** 与 **Android `.apk`** 安装包到 GitHub Releases。

---

## 插件化架构：5 分钟贡献一个新工具

所有工具均采用独立目录（`src/tools/<tool-id>/`）+ 统一注册表（`src/tools/registry.ts`）管理：

1. 在 `src/tools/<your-tool>/` 新建接收 `ToolComponentProps` 的 React 组件。
2. 在 `src/tools/registry.ts` 中通过 `React.lazy` 注册工具元信息（ID、分类、支持的 MIME 与后缀、中英文文案与关键词）。
3. 完成后新工具将自动接入：**首页工具卡片**、**`⌘K` 全局命令搜索**、**首页智能拖放自动路由**以及 `/tool/<your-tool>` 独立路径！

欢迎阅读 [CONTRIBUTING.md](./CONTRIBUTING.md) 提交 PR。

---

## Roadmap 路线图

- [x] 图片 EXIF 隐私元数据查看与一键清除
- [x] 本地 SVG 极致压缩（浏览器端 SVGO）与全平台应用图标打包
- [x] FFmpeg 音频剪辑、格式互转与音量标准化
- [x] PDF 密码加密与本地电子签名盖章
- [x] 本地神经网络 OCR（PaddleOCR v4）与手机拍照全能文档扫描王
- [x] 批量图片防盗水印、社交比例裁剪、拼长图/九宫格与证件照排版制作
- [x] 电子发票 PDF A4 无损拼版打印与视频无损秒剪/格式互转/合并
- [x] 扫描全能王式自动巡边抓拍、应用内本地文档库与自定义工具排序置顶
- [ ] 本地 WebGPU 语音转字幕（实验性）

---

## 开源协议

基于 [MIT License](./LICENSE) 开源。
