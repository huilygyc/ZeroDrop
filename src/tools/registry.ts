import { lazy } from 'react';
import {
  AppWindow,
  ArrowLeftRight,
  AudioLines,
  Clapperboard,
  Eraser,
  EyeOff,
  FileCode2,
  FileDown,
  FileImage,
  FileSpreadsheet,
  FileStack,
  Film,
  Frame,
  ImageDown,
  LayoutGrid,
  PenTool,
  Receipt,
  ScanLine,
  ScanText,
  Scissors,
  ShieldCheck,
  ShieldOff,
  Sliders,
  Sparkles,
  Stamp,
  UserSquare2,
  Workflow,
} from 'lucide-react';
import type { ToolDefinition } from '../types/tool';
import { getFileExtension } from '../lib/format';

const ImageCompressorTool = lazy(() => import('./image-compressor/ImageCompressorTool'));
const FormatConverterTool = lazy(() => import('./format-converter/FormatConverterTool'));
const AiBgRemoverTool = lazy(() => import('./ai-bg-remover/AiBgRemoverTool'));
const IdPhotoTool = lazy(() => import('./id-photo/IdPhotoTool'));
const ImageStudioTool = lazy(() => import('./image-studio/ImageStudioTool'));
const ScreenshotBeautifierTool = lazy(
  () => import('./screenshot-beautifier/ScreenshotBeautifierTool')
);
const PrivacyBlurTool = lazy(() => import('./privacy-blur/PrivacyBlurTool'));
const WatermarkRemoverTool = lazy(() => import('./watermark-remover/WatermarkRemoverTool'));
const ExifScrubberTool = lazy(() => import('./exif-scrubber/ExifScrubberTool'));
const AiMetadataCleanerTool = lazy(
  () => import('./ai-metadata-cleaner/AiMetadataCleanerTool')
);
const BatchImageWorkflowTool = lazy(
  () => import('./batch-image-workflow/BatchImageWorkflowTool')
);

const VideoCompressorTool = lazy(() => import('./video-compressor/VideoCompressorTool'));
const VideoToolkitTool = lazy(() => import('./video-toolkit/VideoToolkitTool'));
const VideoToGifTool = lazy(() => import('./video-to-gif/VideoToGifTool'));
const ExtractAudioTool = lazy(() => import('./extract-audio/ExtractAudioTool'));
const AudioStudioTool = lazy(() => import('./audio-studio/AudioStudioTool'));

const PdfOrganizeTool = lazy(() => import('./pdf-organize/PdfOrganizeTool'));
const PdfCompressorTool = lazy(() => import('./pdf-compressor/PdfCompressorTool'));
const PdfWatermarkTool = lazy(() => import('./pdf-watermark/PdfWatermarkTool'));
const ImagesToPdfTool = lazy(() => import('./images-to-pdf/ImagesToPdfTool'));
const PdfSignProtectTool = lazy(() => import('./pdf-sign-protect/PdfSignProtectTool'));
const DocScannerTool = lazy(() => import('./doc-scanner/DocScannerTool'));
const InvoiceLayoutTool = lazy(() => import('./invoice-layout/InvoiceLayoutTool'));
const FileToMarkdownTool = lazy(() => import('./file-to-markdown/FileToMarkdownTool'));
const ImageToExcelTool = lazy(() => import('./image-to-excel/ImageToExcelTool'));

const LocalOcrTool = lazy(() => import('./local-ocr/LocalOcrTool'));
const DevAssetsTool = lazy(() => import('./dev-assets/DevAssetsTool'));

export const TOOLS_REGISTRY: ToolDefinition[] = [
  // A. Image Processing Group (11)
  {
    id: 'image-compressor',
    category: 'image',
    icon: ImageDown,
    accent: 'emerald',
    acceptedMimeTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/avif', 'image/bmp'],
    acceptedExtensions: ['png', 'jpg', 'jpeg', 'webp', 'avif', 'bmp'],
    formatBadges: ['PNG', 'JPG', 'WEBP'],
    dropPriority: 100,
    name: { en: 'Image Compressor', zh: '专业图片压缩' },
    shortAction: { en: 'Compress Image', zh: '压缩图片' },
    description: {
      en: 'Real UPNG palette & WebP/JPEG compression with live split preview and batch ZIP.',
      zh: 'UPNG 真实调色板与 WebP/JPG 压缩，支持分屏画质对比与批量打包下载。',
    },
    keywords: {
      en: ['compress', 'image', 'png', 'jpg', 'jpeg', 'webp', 'shrink', 'optimize', 'batch', 'tinypng'],
      zh: ['压缩', '图片', '变小', '体积', '批量', 'webp', 'png', 'jpg'],
    },
    component: ImageCompressorTool,
  },
  {
    id: 'format-converter',
    category: 'image',
    secondaryCategories: ['video', 'pdf'],
    icon: ArrowLeftRight,
    accent: 'cyan',
    acceptedMimeTypes: [
      'image/png',
      'image/jpeg',
      'image/webp',
      'image/avif',
      'image/bmp',
      'image/gif',
      'image/svg+xml',
      'image/x-icon',
      'audio/*',
      'application/epub+zip',
      'application/x-mobipocket-ebook',
      'text/plain',
      'text/html',
      'text/markdown',
    ],
    acceptedExtensions: [
      'png', 'jpg', 'jpeg', 'webp', 'avif', 'bmp', 'gif', 'svg', 'ico',
      'mp3', 'wav', 'flac', 'm4a', 'ogg', 'opus', 'aac', 'wma', 'aiff', 'aif', 'amr', 'mka',
      'txt', 'epub', 'mobi', 'azw', 'azw3', 'prc', 'html', 'htm', 'md', 'markdown',
    ],
    formatBadges: ['IMG', 'AUDIO', 'E-BOOK'],
    formatBadgesZh: ['图片互转', '音频互转', '电子书'],
    dropPriority: 97,
    name: { en: 'Universal Format Converter', zh: '全能格式转换（图片/音频/电子书）' },
    shortAction: { en: 'Convert Image / Audio / E-Book', zh: '图片 / 音频 / 电子书互转' },
    description: {
      en: 'Batch convert images (7 formats), audio (7 formats) & e-books (TXT/EPUB/MOBI/AZW3/HTML/MD) locally with smart chapters.',
      zh: '一站式本地批量转换：7 种图片互转 + 7 种音频互转 + TXT/EPUB/MOBI/AZW3/HTML/MD 电子书互转与智能分章。',
    },
    keywords: {
      en: [
        'convert', 'converter', 'format', 'image', 'audio', 'ebook', 'book', 'kindle', 'batch',
        'jpg', 'png', 'webp', 'bmp', 'ico', 'gif', 'avif', 'svg',
        'mp3', 'wav', 'flac', 'm4a', 'ogg', 'opus', 'aac', 'wma',
        'txt', 'epub', 'mobi', 'azw', 'azw3', 'html', 'md',
      ],
      zh: [
        '格式转换', '转格式', '图片转换', '音频转换', '电子书', '电子书转换', '小说', '批量转换', '互转',
        'jpg', 'png', 'webp', 'bmp', 'ico', 'gif', 'avif', 'svg',
        'mp3', 'wav', 'flac', 'm4a', 'ogg', 'opus', 'aac', 'wma',
        'txt', 'epub', 'mobi', 'azw', 'azw3', 'kindle', '微信读书', '分章', '乱码',
      ],
    },
    component: FormatConverterTool,
  },
  {
    id: 'ai-bg-remover',
    category: 'image',
    icon: Scissors,
    accent: 'violet',
    acceptedMimeTypes: ['image/png', 'image/jpeg', 'image/webp'],
    acceptedExtensions: ['png', 'jpg', 'jpeg', 'webp'],
    formatBadges: ['BATCH AI', 'PNG'],
    dropPriority: 92,
    name: { en: 'AI Background Remover', zh: '本地 AI 批量抠图' },
    shortAction: { en: 'Remove Background (AI)', zh: 'AI 一键抠图' },
    description: {
      en: 'Batch on-device neural cutout with offline model preloading, solid/gradient backgrounds & ZIP.',
      zh: '支持多图队列本地 AI 抠图与离线预缓存模型，可替换纯色/渐变背景并打包 ZIP。',
    },
    keywords: {
      en: ['ai', 'background', 'remove', 'cutout', 'transparent', 'png', 'batch', 'matting'],
      zh: ['抠图', '去背景', '透明', '批量', '证件照', 'ai', '人像'],
    },
    component: AiBgRemoverTool,
  },
  {
    id: 'watermark-remover',
    category: 'image',
    secondaryCategories: ['video'],
    icon: Eraser,
    accent: 'rose',
    acceptedMimeTypes: [
      'image/png',
      'image/jpeg',
      'image/webp',
      'image/avif',
      'image/bmp',
      'video/mp4',
      'video/webm',
      'video/quicktime',
      'video/x-matroska',
      'video/*',
    ],
    acceptedExtensions: [
      'png',
      'jpg',
      'jpeg',
      'webp',
      'avif',
      'bmp',
      'mp4',
      'mov',
      'webm',
      'mkv',
      'm4v',
      'avi',
      'ts',
      'flv',
    ],
    formatBadges: ['IMAGE', 'VIDEO'],
    formatBadgesZh: ['图片', '视频'],
    dropPriority: 94,
    name: { en: 'Smart Image & Video Watermark Remover', zh: '图片 / 视频智能去水印' },
    shortAction: { en: 'Remove Image / Video Watermark', zh: '图片 / 视频去水印' },
    description: {
      en: 'Remove image & video watermarks locally: PatchMatch + Poisson for photos; multi-frame inverse matte, auto-jump (Douyin/TikTok), drift tracking & GPU export for videos.',
      zh: '一站式本地图片与视频去水印：图片多尺度 PatchMatch 无痕修补；视频多帧反推无损去水印、抖音自动寻跳、漂移水印追踪、精细笔画掩码与桌面 GPU 硬编。',
    },
    keywords: {
      en: [
        'watermark',
        'video watermark',
        'remove',
        'eraser',
        'inpaint',
        'clean',
        'retouch',
        'object',
        'logo',
        'text',
        'magic eraser',
        'delogo',
        'removelogo',
        'douyin',
        'tiktok',
        'bilibili',
        'veo',
        'gemini',
        'sora',
        'drift',
        'video',
      ],
      zh: [
        '去水印',
        '视频去水印',
        '图片去水印',
        '消除笔',
        '擦除',
        '去字',
        '去角标',
        '去杂物',
        '去路人',
        '修图',
        '水印',
        '无痕',
        'p图',
        '日期',
        '抖音去水印',
        '快手去水印',
        'b站去水印',
        '豆包去水印',
        '即梦',
        'gemini',
        'veo',
        '漂移水印',
        '跳动水印',
        '视频',
      ],
    },
    component: WatermarkRemoverTool,
  },
  {
    id: 'id-photo',
    category: 'image',
    icon: UserSquare2,
    accent: 'blue',
    acceptedMimeTypes: ['image/png', 'image/jpeg', 'image/webp'],
    acceptedExtensions: ['png', 'jpg', 'jpeg', 'webp'],
    formatBadges: ['1"/2" ID', '4×6" PRINT'],
    formatBadgesZh: ['1寸/2寸', '6寸排版'],
    dropPriority: 91,
    name: { en: 'ID Photo & Print Layout', zh: '证件照制作 & 6寸排版' },
    shortAction: { en: 'Make ID Photo', zh: '制作证件照' },
    description: {
      en: 'Local AI cutout, red/blue/white backgrounds, 300 DPI standard sizes, KB cap & 4×6" print sheet.',
      zh: '本地 AI 抠图换红/蓝/白底，一寸/二寸/考公/护照精准裁剪，支持限体积导出与 6 寸冲印排版。',
    },
    keywords: {
      en: ['id photo', 'passport', 'visa', '1 inch', '2 inch', 'portrait', 'print', 'background', 'resume'],
      zh: ['证件照', '一寸', '二寸', '护照', '考公', '换底色', '红底', '蓝底', '白底', '6寸', '排版', '冲印'],
    },
    component: IdPhotoTool,
  },
  {
    id: 'image-studio',
    category: 'image',
    icon: LayoutGrid,
    accent: 'cyan',
    acceptedMimeTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/avif', 'image/bmp'],
    acceptedExtensions: ['png', 'jpg', 'jpeg', 'webp', 'avif', 'bmp', 'gif'],
    formatBadges: ['CONVERT', 'STITCH', '9-GRID'],
    dropPriority: 94,
    name: { en: 'Image Studio & Long Stitch', zh: '图片万能处理 & 拼长图' },
    shortAction: { en: 'Convert / Crop / Stitch', zh: '转格式 / 裁剪 / 拼长图' },
    description: {
      en: 'Batch format convert & resize, aspect crop/rotate, long screenshot stitch, 9-grid slice & ID watermark.',
      zh: '批量格式互转缩放、比例裁剪旋转、多图无缝拼长图、九宫格切图与身份证防盗斜纹水印。',
    },
    keywords: {
      en: ['convert', 'resize', 'crop', 'rotate', 'stitch', 'long image', 'grid', '9 grid', 'watermark', 'webp', 'jpg'],
      zh: ['格式转换', '改尺寸', '裁剪', '旋转', '拼长图', '长图', '九宫格', '切图', '证件水印', '防盗水印', 'webp转jpg'],
    },
    component: ImageStudioTool,
  },
  {
    id: 'batch-image-workflow',
    category: 'image',
    icon: Workflow,
    accent: 'blue',
    acceptedMimeTypes: [
      'image/png',
      'image/jpeg',
      'image/webp',
      'image/avif',
      'image/bmp',
      'image/gif',
    ],
    acceptedExtensions: ['png', 'jpg', 'jpeg', 'webp', 'avif', 'bmp', 'gif'],
    formatBadges: ['WORKFLOW', 'BATCH', 'ZIP'],
    dropPriority: 93,
    name: { en: 'Batch Image Workflow', zh: '自定义图片批处理流程' },
    shortAction: { en: 'Run Custom Image Workflow', zh: '自定义图片批处理' },
    description: {
      en: 'Freely combine 17 local photo tools (Resize, Crop, Rotate, Flip, AI Cutout, Fill BG, Mockup, Filter, Doc Scan, Border, Watermark, Auto-Remove WM, Privacy Blur, EXIF/AI Strip, Compress, Convert, Rename) into reusable batch pipelines with 1-folder local save or ZIP.',
      zh: '自由添加并排序 17 种本地照片工具（限制长边、居中裁剪、旋转、翻转、AI 抠图、填充背景、截图套壳、滤镜调色、文档增白、加边框、文字水印、自动去水印、隐私打码、去定位/AI 元数据、压缩、转格式、批量命名），一键同目录保存本地或打包 ZIP。',
    },
    keywords: {
      en: [
        'batch',
        'workflow',
        'pipeline',
        'automation',
        'action',
        'macro',
        'preset',
        'resize',
        'crop',
        'watermark',
        'rename',
        'convert',
        'compress',
        'zip',
        'folder',
        'bulk',
        'condition',
        'rule',
        'undo',
        'redo',
        'json',
        'import',
        'export',
        'preflight',
        'report',
      ],
      zh: [
        '批处理',
        '批量',
        '工作流',
        '自定义流程',
        '流水线',
        '自动化',
        '预设',
        '批量缩放',
        '批量裁剪',
        '批量加水印',
        '批量重命名',
        '批量压缩',
        '批量转格式',
        '同目录',
        '保存本地',
        'zip',
        '条件',
        '规则',
        '撤销',
        '重做',
        '导入',
        '导出',
        '检查',
        '报告',
      ],
    },
    component: BatchImageWorkflowTool,
  },
  {
    id: 'exif-scrubber',
    category: 'image',
    icon: ShieldOff,
    accent: 'rose',
    acceptedMimeTypes: ['image/jpeg', 'image/png', 'image/webp'],
    acceptedExtensions: ['jpg', 'jpeg', 'png', 'webp'],
    formatBadges: ['GPS', 'EXIF', 'LOSSLESS'],
    dropPriority: 88,
    name: { en: 'EXIF & GPS Privacy Scrubber', zh: '照片隐私 EXIF/GPS 抹除' },
    shortAction: { en: 'Scrub GPS / EXIF', zh: '抹除定位与相机隐私' },
    description: {
      en: 'Inspect hidden GPS coordinates & camera metadata, then strip losslessly with 0-tag verification.',
      zh: '可视化检测照片隐藏 GPS 经纬度与设备信息，二进制 100% 无损剥离并二次校验清零。',
    },
    keywords: {
      en: ['exif', 'gps', 'metadata', 'privacy', 'scrub', 'remove', 'location', 'camera', 'photo'],
      zh: ['exif', 'gps', '定位', '隐私', '清除', '元数据', '原图', '抹除', '相机'],
    },
    component: ExifScrubberTool,
  },
  {
    id: 'ai-metadata-cleaner',
    category: 'image',
    secondaryCategories: ['dev'],
    icon: ShieldCheck,
    accent: 'violet',
    acceptedMimeTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/avif'],
    acceptedExtensions: ['png', 'jpg', 'jpeg', 'webp', 'avif'],
    formatBadges: ['AI', 'C2PA', 'LOSSLESS'],
    dropPriority: 87,
    name: { en: 'AI Image Metadata Cleaner', zh: 'AI 图片元数据清理' },
    shortAction: { en: 'Strip AI Metadata', zh: '清理 AI 元数据' },
    description: {
      en: 'Inspect ComfyUI workflows, SD prompts, C2PA credentials & AIGC tags, check for NovelAI markers and compare results.',
      zh: '深度识别 ComfyUI 工作流、SD 提示词、C2PA 凭证与 AIGC 隐式标识，检测常见 NovelAI 隐写并对比清理前后结果。',
    },
    keywords: {
      en: [
        'ai',
        'aigc',
        'metadata',
        'prompt',
        'comfyui',
        'workflow',
        'stable diffusion',
        'sd',
        'midjourney',
        'novelai',
        'c2pa',
        'content credentials',
        'lossless',
        'strip',
        'clean',
        'png info',
        'flux',
      ],
      zh: [
        'ai',
        'aigc',
        '元数据',
        '提示词',
        'prompt',
        'comfyui',
        '工作流',
        'sd',
        'stable diffusion',
        'midjourney',
        'novelai',
        'c2pa',
        '无损',
        '去ai',
        '隐式标识',
        '豆包',
        '即梦',
        '去参数',
        '清除',
      ],
    },
    component: AiMetadataCleanerTool,
  },
  {
    id: 'screenshot-beautifier',
    category: 'image',
    icon: Frame,
    accent: 'blue',
    acceptedMimeTypes: ['image/png', 'image/jpeg', 'image/webp'],
    acceptedExtensions: ['png', 'jpg', 'jpeg', 'webp'],
    formatBadges: ['PNG', 'MACOS'],
    dropPriority: 80,
    name: { en: 'Screenshot Beautifier', zh: '截图套壳美化' },
    shortAction: { en: 'Beautify Screenshot', zh: '套壳美化截图' },
    description: {
      en: 'Wrap screenshots in studio gradients, rounded corners, realistic shadows, and macOS chrome.',
      zh: '自动套上高质感渐变背景、圆角、阴影与 macOS 窗口栏，一键复制或导出高清 PNG。',
    },
    keywords: {
      en: ['screenshot', 'mockup', 'beautify', 'gradient', 'macos', 'frame', 'shadow', 'social'],
      zh: ['截图', '美化', '套壳', '圆角', '渐变', '阴影', 'macos'],
    },
    component: ScreenshotBeautifierTool,
  },
  {
    id: 'privacy-blur',
    category: 'image',
    icon: EyeOff,
    accent: 'amber',
    acceptedMimeTypes: ['image/png', 'image/jpeg', 'image/webp'],
    acceptedExtensions: ['png', 'jpg', 'jpeg', 'webp'],
    formatBadges: ['MOSAIC', 'BLUR'],
    dropPriority: 70,
    name: { en: 'Privacy Blur & Mosaic', zh: '隐私图片打码' },
    shortAction: { en: 'Blur / Mosaic Privacy', zh: '隐私马赛克打码' },
    description: {
      en: 'Box-select or brush-paint mosaic and Gaussian blur for IDs, chats, and receipts.',
      zh: '画布直接框选或自由涂抹马赛克/高斯模糊，适合身份证、聊天记录与订单脱敏。',
    },
    keywords: {
      en: ['blur', 'mosaic', 'redact', 'privacy', 'censor', 'hide', 'pixelate', 'sensitive'],
      zh: ['打码', '马赛克', '模糊', '隐私', '脱敏', '遮挡', '身份证'],
    },
    component: PrivacyBlurTool,
  },

  // B. Video & Audio Group (5)
  {
    id: 'video-compressor',
    category: 'video',
    icon: Film,
    accent: 'blue',
    acceptedMimeTypes: ['video/mp4', 'video/webm', 'video/quicktime', 'video/x-matroska', 'video/*'],
    acceptedExtensions: ['mp4', 'webm', 'mov', 'mkv', 'm4v', 'avi'],
    formatBadges: ['MP4', 'MOV', 'H.264'],
    dropPriority: 100,
    name: { en: 'Video Compressor', zh: '本地视频压缩' },
    shortAction: { en: 'Compress Video', zh: '压缩视频' },
    description: {
      en: 'Native multi-core FFmpeg on desktop & WASM on web — CRF control, 1080p/720p/480p & mute.',
      zh: '桌面版原生多核 FFmpeg 加速、网页版 WASM 编码，支持三档预设、CRF 与分辨率缩放。',
    },
    keywords: {
      en: ['video', 'compress', 'mp4', 'mov', 'webm', 'ffmpeg', 'crf', 'shrink', 'h264'],
      zh: ['视频', '压缩', '瘦身', 'mp4', 'mov', 'ffmpeg', '转码'],
    },
    component: VideoCompressorTool,
  },
  {
    id: 'video-toolkit',
    category: 'video',
    icon: Clapperboard,
    accent: 'violet',
    acceptedMimeTypes: ['video/mp4', 'video/webm', 'video/quicktime', 'video/x-matroska', 'video/*'],
    acceptedExtensions: ['mp4', 'webm', 'mov', 'mkv', 'm4v', 'avi', 'flv', 'ts'],
    formatBadges: ['LOSSLESS CUT', 'CONVERT', 'MERGE'],
    dropPriority: 98,
    name: { en: 'Video Lossless Trim & Convert', zh: '视频无损秒剪 & 格式转换' },
    shortAction: { en: 'Trim / Convert / Merge', zh: '秒剪 / 转格式 / 合并' },
    description: {
      en: 'Instant stream-copy trimming, 90° rotate/flip, MKV/MOV/WebM to MP4 convert & multi-clip merge.',
      zh: '支持无损极速秒剪、旋转镜像去原声、MKV/MOV/FLV/WebM 万能转 MP4 与多段视频拼接合并。',
    },
    keywords: {
      en: ['video', 'trim', 'cut', 'lossless', 'convert', 'mkv', 'mov', 'mp4', 'merge', 'concat', 'rotate'],
      zh: ['视频', '裁剪', '无损', '秒剪', '格式转换', '转mp4', 'mkv', 'mov', '合并', '拼接', '旋转'],
    },
    component: VideoToolkitTool,
  },
  {
    id: 'video-to-gif',
    category: 'video',
    icon: Sparkles,
    accent: 'cyan',
    acceptedMimeTypes: ['video/mp4', 'video/webm', 'video/quicktime', 'video/*'],
    acceptedExtensions: ['mp4', 'webm', 'mov', 'mkv', 'm4v'],
    formatBadges: ['MP4 → GIF'],
    dropPriority: 90,
    name: { en: 'Video to HD GIF', zh: '视频转高清 GIF' },
    shortAction: { en: 'Convert to GIF', zh: '视频转 GIF' },
    description: {
      en: 'Trim exact start/end clips and encode crisp GIFs using 2-pass FFmpeg palette optimization.',
      zh: '支持时间段裁剪、自定义 FPS 与宽度，双通道调色板优化让色彩清晰且体积小巧。',
    },
    keywords: {
      en: ['gif', 'video', 'convert', 'trim', 'fps', 'palette', 'animation', 'clip'],
      zh: ['gif', '动图', '视频转gif', '裁剪', '表情包'],
    },
    component: VideoToGifTool,
  },
  {
    id: 'extract-audio',
    category: 'video',
    icon: AudioLines,
    accent: 'emerald',
    acceptedMimeTypes: ['video/mp4', 'video/webm', 'video/quicktime', 'video/*'],
    acceptedExtensions: ['mp4', 'webm', 'mov', 'mkv', 'm4v'],
    formatBadges: ['MP3', 'WAV', 'M4A'],
    dropPriority: 80,
    name: { en: 'Extract Audio', zh: '视频提取音频' },
    shortAction: { en: 'Extract Audio (MP3/WAV)', zh: '提取 MP3 / WAV 音频' },
    description: {
      en: 'Pull crisp MP3, lossless WAV, or M4A audio tracks from any video with instant playback.',
      zh: '从视频快速提取高音质 MP3、无损 WAV 或 M4A 音频，支持页面试听与一键下载。',
    },
    keywords: {
      en: ['audio', 'extract', 'mp3', 'wav', 'm4a', 'sound', 'music', 'track'],
      zh: ['提取', '音频', 'mp3', 'wav', '声音', '音轨'],
    },
    component: ExtractAudioTool,
  },
  {
    id: 'audio-studio',
    category: 'video',
    icon: Sliders,
    accent: 'violet',
    acceptedMimeTypes: ['audio/*', 'video/*'],
    acceptedExtensions: ['mp3', 'wav', 'flac', 'm4a', 'ogg', 'aac', 'wma', 'mp4', 'mov'],
    formatBadges: ['MP3', 'FLAC', 'WAV'],
    dropPriority: 96,
    name: { en: 'Audio Trim & Converter', zh: '音频剪辑与格式互转' },
    shortAction: { en: 'Trim / Convert Audio', zh: '剪辑 / 转换音频' },
    description: {
      en: 'Visual waveform trim, lossless FLAC/WAV/MP3/M4A/OGG conversion, speed & loudness normalize.',
      zh: '可视化音频波形裁剪、MP3/WAV/FLAC/M4A/OGG 互转、变速与智能响度增强。',
    },
    keywords: {
      en: ['audio', 'trim', 'cut', 'convert', 'flac', 'mp3', 'wav', 'ogg', 'loudnorm', 'speed'],
      zh: ['音频', '剪辑', '裁剪', '格式转换', 'flac', 'wav', 'mp3', '音量', '变速'],
    },
    component: AudioStudioTool,
  },

  // C. PDF & Document Group (9)
  {
    id: 'doc-scanner',
    category: 'pdf',
    icon: ScanLine,
    accent: 'blue',
    acceptedMimeTypes: ['image/jpeg', 'image/png', 'image/webp'],
    acceptedExtensions: ['jpg', 'jpeg', 'png', 'webp'],
    formatBadges: ['AUTO SCAN', 'B&W', 'PDF'],
    dropPriority: 86,
    name: { en: 'Document Scanner', zh: '全能文档扫描王' },
    shortAction: { en: 'Scan & High-Contrast B&W', zh: '文档扫描 / 白底黑字' },
    description: {
      en: 'Wide-angle live auto-edge capture, studio RGB & Sauvola B&W sharpening, clean A4 PDF & OCR.',
      zh: '4:3 广角智能巡边自动抓拍、超清白底黑字/试卷强对比锐化，一键导出无水印 PDF 与 OCR 提字。',
    },
    keywords: {
      en: ['scan', 'scanner', 'camscanner', 'camera', 'document', 'bw', 'black and white', 'contrast', 'vault', 'pdf'],
      zh: ['扫描', '扫描全能王', '拍照', '文档扫描', '白底黑字', '黑白扫描', '高对比度', '试卷', '文档库', '去阴影'],
    },
    component: DocScannerTool,
  },
  {
    id: 'invoice-layout',
    category: 'pdf',
    icon: Receipt,
    accent: 'emerald',
    acceptedMimeTypes: ['application/pdf', 'image/png', 'image/jpeg', 'image/webp'],
    acceptedExtensions: ['pdf', 'png', 'jpg', 'jpeg', 'webp'],
    formatBadges: ['2-IN-1', '4-IN-1', 'A4 PRINT'],
    formatBadgesZh: ['2合1', '4合1', 'A4 打印'],
    dropPriority: 94,
    name: { en: 'Invoice PDF A4 Print Layout', zh: '电子发票 PDF 拼版打印' },
    shortAction: { en: 'Arrange Invoices on A4', zh: '发票 2合1 / 4合1 拼版' },
    description: {
      en: 'Impose multiple electronic invoice PDFs or receipts 2-in-1 / 4-in-1 onto A4 with dashed cut lines.',
      zh: '将多张电子发票 PDF 或报销小票一键 2合1 / 4合1 矢量拼版到 A4 纸，自动加裁剪虚线省一半纸。',
    },
    keywords: {
      en: ['invoice', 'receipt', 'pdf', '2 in 1', '4 in 1', 'imposition', 'print', 'a4', 'merge', 'cut line'],
      zh: ['发票', '电子发票', '拼版', '打印', '2合1', '4合1', '报销', 'a4', '裁剪线', 'pdf'],
    },
    component: InvoiceLayoutTool,
  },
  {
    id: 'pdf-organize',
    category: 'pdf',
    icon: FileStack,
    accent: 'rose',
    acceptedMimeTypes: ['application/pdf'],
    acceptedExtensions: ['pdf'],
    formatBadges: ['MERGE', 'SPLIT'],
    dropPriority: 100,
    name: { en: 'PDF Merge & Organize', zh: 'PDF 合并与重排/拆分' },
    shortAction: { en: 'Merge / Reorder / Split', zh: '合并 / 重排 / 拆分' },
    description: {
      en: 'Visual page thumbnails with drag-to-reorder, rotate, delete, merge, and range/ZIP split.',
      zh: '渲染每页缩略图，支持拖拽排序、单页旋转、删除页面，一键合并或按页拆分导出。',
    },
    keywords: {
      en: ['pdf', 'merge', 'combine', 'split', 'reorder', 'rotate', 'organize', 'pages'],
      zh: ['pdf', '合并', '拆分', '排序', '旋转', '删除', '重排'],
    },
    component: PdfOrganizeTool,
  },
  {
    id: 'images-to-pdf',
    category: 'pdf',
    icon: FileImage,
    accent: 'blue',
    acceptedMimeTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/bmp'],
    acceptedExtensions: ['png', 'jpg', 'jpeg', 'webp', 'bmp'],
    formatBadges: ['IMG → PDF', 'A4'],
    dropPriority: 76,
    name: { en: 'Images to PDF', zh: '多图合订为 PDF' },
    shortAction: { en: 'Combine Images to PDF', zh: '合订成 PDF' },
    description: {
      en: 'Turn receipts, IDs, and scans into a neat A4, Letter, or Fit-to-Image PDF with drag ordering.',
      zh: '将多张发票、扫描件或证件照拖拽排序旋转，一键合成标准 A4 / 自适应尺寸 PDF。',
    },
    keywords: {
      en: ['image', 'pdf', 'jpg to pdf', 'png to pdf', 'combine', 'invoice', 'scan', 'a4'],
      zh: ['图片转pdf', '合订', '发票', '证件', '扫描', 'a4', 'pdf'],
    },
    component: ImagesToPdfTool,
  },
  {
    id: 'pdf-compressor',
    category: 'pdf',
    icon: FileDown,
    accent: 'emerald',
    acceptedMimeTypes: ['application/pdf'],
    acceptedExtensions: ['pdf'],
    formatBadges: ['PDF', 'SHRINK'],
    dropPriority: 90,
    name: { en: 'PDF Compressor', zh: 'PDF 体积压缩' },
    shortAction: { en: 'Compress PDF', zh: '压缩 PDF 体积' },
    description: {
      en: 'Light, Balanced, and Extreme DPI optimization with automatic lossless fallback.',
      zh: '提供轻度/均衡/极限三档 DPI 与图像重编码压缩，智能对比并保留更小体积。',
    },
    keywords: {
      en: ['pdf', 'compress', 'shrink', 'reduce', 'size', 'dpi', 'optimize'],
      zh: ['pdf', '压缩', '变小', '瘦身', '体积'],
    },
    component: PdfCompressorTool,
  },
  {
    id: 'pdf-watermark',
    category: 'pdf',
    icon: Stamp,
    accent: 'amber',
    acceptedMimeTypes: ['application/pdf'],
    acceptedExtensions: ['pdf'],
    formatBadges: ['WATERMARK', 'TO PNG'],
    dropPriority: 85,
    name: { en: 'PDF Watermark & To Images', zh: 'PDF 防盗水印 & 转图片' },
    shortAction: { en: 'Watermark / Export PNG', zh: '加水印 / 转高清图' },
    description: {
      en: 'Diagonal tiled CJK & Emoji watermarks via crisp canvas overlay, plus HD PNG/JPG export.',
      zh: '高清透明 Canvas 图层支持任意中文/Emoji 斜纹平铺水印，并支持逐页导出高清图片。',
    },
    keywords: {
      en: ['pdf', 'watermark', 'stamp', 'confidential', 'png', 'jpg', 'export', 'image', 'chinese'],
      zh: ['pdf', '水印', '防盗', '斜纹', '转图片', 'png', 'jpg', '导出'],
    },
    component: PdfWatermarkTool,
  },
  {
    id: 'pdf-sign-protect',
    category: 'pdf',
    icon: PenTool,
    accent: 'violet',
    acceptedMimeTypes: ['application/pdf'],
    acceptedExtensions: ['pdf'],
    formatBadges: ['SIGN', 'ENCRYPT'],
    dropPriority: 82,
    name: { en: 'PDF Sign & Password Protect', zh: 'PDF 电子签名与加密' },
    shortAction: { en: 'Sign / Lock PDF', zh: '电子签章 / 设密码' },
    description: {
      en: 'Draw signatures, drag transparent stamps onto pages, or lock PDFs with 128-bit passwords.',
      zh: '手写签名或上传透明公章拖拽定位盖章，并支持为机密 PDF 设置 128-bit 打开密码。',
    },
    keywords: {
      en: ['pdf', 'sign', 'signature', 'stamp', 'seal', 'encrypt', 'password', 'lock', 'protect'],
      zh: ['pdf', '签名', '电子签章', '盖章', '公章', '加密', '密码', '保护'],
    },
    component: PdfSignProtectTool,
  },

  {
    id: 'file-to-markdown',
    category: 'pdf',
    secondaryCategories: ['dev'],
    icon: FileCode2,
    accent: 'emerald',
    acceptedMimeTypes: [
      'application/pdf',
      'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
      'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
      'application/vnd.openxmlformats-officedocument.presentationml.presentation',
      'application/epub+zip',
      'application/x-mobipocket-ebook',
      'text/plain',
      'text/html',
      'text/csv',
      'text/tab-separated-values',
      'text/markdown',
      'application/json',
      'application/xml',
      'text/xml',
      'image/png',
      'image/jpeg',
      'image/webp',
    ],
    acceptedExtensions: [
      'pdf', 'docx', 'xlsx', 'pptx', 'epub', 'mobi', 'azw', 'azw3', 'prc',
      'txt', 'html', 'htm', 'csv', 'tsv', 'json', 'xml', 'rtf', 'md', 'markdown',
      'yaml', 'yml', 'sql', 'log', 'js', 'ts', 'tsx', 'py', 'java', 'go', 'rs', 'css',
      'png', 'jpg', 'jpeg', 'webp', 'bmp', 'avif',
    ],
    formatBadges: ['DOCX/PDF', 'EPUB/XLSX', '→ .MD'],
    dropPriority: 92,
    name: { en: 'Universal File to Markdown', zh: '万能文件提取转 Markdown' },
    shortAction: { en: 'Extract to Markdown (.md)', zh: '提取文本生成 .MD' },
    description: {
      en: 'Extract clean Markdown (.md) from PDF (with OCR fallback), DOCX, XLSX, PPTX, EPUB, MOBI, HTML, CSV, JSON & images.',
      zh: '上传 PDF/Word/Excel/PPT/电子书/HTML/CSV/JSON/TXT/图片，纯本地提取结构化文本并导出或合并为标准 .md（适配 Obsidian/AI 知识库）。',
    },
    keywords: {
      en: [
        'markdown', 'md', 'extract', 'text', 'docx', 'word', 'xlsx', 'excel', 'pptx', 'ppt',
        'pdf to md', 'epub', 'mobi', 'csv', 'html', 'json', 'obsidian', 'notion', 'rag', 'ai',
      ],
      zh: [
        'markdown', 'md', '提取文本', '转md', '生成md', '文档提取', 'word', 'docx', 'excel', 'xlsx',
        'ppt', 'pptx', 'pdf转md', '电子书', '表格', '知识库', 'obsidian', 'notion', 'ai', '纯文本',
      ],
    },
    component: FileToMarkdownTool,
  },
  {
    id: 'image-to-excel',
    category: 'pdf',
    secondaryCategories: ['image', 'dev'],
    icon: FileSpreadsheet,
    accent: 'emerald',
    acceptedMimeTypes: [
      'image/png',
      'image/jpeg',
      'image/webp',
      'image/avif',
      'image/bmp',
      'application/pdf',
    ],
    acceptedExtensions: ['png', 'jpg', 'jpeg', 'webp', 'avif', 'bmp', 'pdf'],
    formatBadges: ['IMG → XLSX', 'TABLE OCR', 'CSV'],
    formatBadgesZh: ['IMG → XLSX', '表格识别', 'CSV'],
    dropPriority: 89,
    name: { en: 'Image to Excel (.xlsx)', zh: '图片转 Excel 表格' },
    shortAction: { en: 'Extract Table to .XLSX', zh: '识别表格转 .XLSX' },
    description: {
      en: 'Recognize bordered & borderless tables from screenshots, photos, or PDFs locally — edit live and export styled .xlsx / .csv.',
      zh: '纯本地识别表格截图/照片/PDF（支持有框表、无框表、三线表），支持在线校对单元格与灵敏度重排，一键导出带样式的 .xlsx / .csv。',
    },
    keywords: {
      en: [
        'excel', 'xlsx', 'table', 'spreadsheet', 'csv', 'tsv', 'ocr', 'image to excel',
        'photo to excel', 'pdf to excel', 'grid', 'rows', 'columns', 'wps',
      ],
      zh: [
        'excel', 'xlsx', '表格', '图片转表格', '图片转excel', '图转excel', '表格识别', '识表',
        '转xlsx', 'csv', '电子表格', '报表', '账单', '三线表', 'ocr', 'wps', 'pdf转excel',
      ],
    },
    component: ImageToExcelTool,
  },
  // D. OCR & Developer Tools (2)
  {
    id: 'local-ocr',
    category: 'dev',
    icon: ScanText,
    accent: 'cyan',
    acceptedMimeTypes: ['image/png', 'image/jpeg', 'image/webp', 'application/pdf'],
    acceptedExtensions: ['png', 'jpg', 'jpeg', 'webp', 'pdf'],
    formatBadges: ['BATCH OCR', 'EN · ZH'],
    formatBadgesZh: ['批量 OCR', 'EN · 中文'],
    dropPriority: 74,
    name: { en: 'Local OCR Text Extractor', zh: '本地截图 OCR 识字' },
    shortAction: { en: 'Extract Text (OCR)', zh: 'OCR 提取文字' },
    description: {
      en: 'Batch local PaddleOCR v4 with blurriest-first trial, tall-image tiling, tilted receipt deskew & numeric/amount proofread.',
      zh: '支持多图批量识别（自动标出最模糊先试跑）、长图切片、倾斜票据纠偏与数字/金额放大核对，100% 本地离线。',
    },
    keywords: {
      en: ['ocr', 'text', 'extract', 'tesseract', 'scan', 'screenshot', 'chinese', 'copy', 'batch', 'receipt', 'invoice', 'amount'],
      zh: ['ocr', '识字', '文字识别', '提取文字', '截图转文字', '扫描件', '批量识别', '票据', '发票', '金额核对', '证件'],
    },
    component: LocalOcrTool,
  },
  {
    id: 'dev-assets',
    category: 'dev',
    icon: AppWindow,
    accent: 'blue',
    acceptedMimeTypes: ['image/svg+xml', 'image/png', 'image/jpeg', 'image/webp'],
    acceptedExtensions: ['svg', 'png', 'jpg', 'jpeg', 'webp'],
    formatBadges: ['ICO', 'SVGO', 'ANDROID'],
    dropPriority: 95,
    name: { en: 'App Icons & SVG Optimizer', zh: '全平台图标生成 & SVG 压缩' },
    shortAction: { en: 'Icons / Optimize SVG', zh: '生成图标 / 压缩 SVG' },
    description: {
      en: 'Generate multi-size .ico, PWA & Android launcher packs, or optimize SVGs locally with SVGO.',
      zh: '一键生成 Windows .ico / macOS / PWA / Android 全套图标包，内置浏览器端 SVGO 压缩。',
    },
    keywords: {
      en: ['icon', 'ico', 'favicon', 'pwa', 'android', 'svg', 'svgo', 'minify', 'developer'],
      zh: ['图标', 'ico', 'favicon', 'svg', '压缩', 'svgo', '开发者', '安卓图标'],
    },
    component: DevAssetsTool,
  },
];

export function getToolById(id: string): ToolDefinition | undefined {
  return TOOLS_REGISTRY.find((tool) => tool.id === id);
}

function fileMatchesTool(file: File, tool: ToolDefinition): boolean {
  const mime = (file.type || '').toLowerCase();
  const ext = getFileExtension(file.name);

  // Special case: .svg files match Dev Asset Kit and Format Converter (SVG -> PNG/JPG/WebP/ICO/GIF/BMP)
  if (ext === 'svg' || mime === 'image/svg+xml') {
    return tool.id === 'dev-assets' || tool.id === 'format-converter';
  }

  // Audio-only files match Audio Studio and Format Converter
  if (
    (mime.startsWith('audio/') ||
      ['mp3', 'wav', 'flac', 'm4a', 'ogg', 'opus', 'aac', 'wma', 'aiff', 'aif', 'amr', 'mka'].includes(ext)) &&
    (tool.category === 'video' || tool.id === 'format-converter')
  ) {
    return tool.id === 'audio-studio' || tool.id === 'format-converter';
  }

  if (mime) {
    for (const accepted of tool.acceptedMimeTypes) {
      if (accepted === mime) return true;
      if (accepted.endsWith('/*') && mime.startsWith(accepted.slice(0, -1))) {
        return true;
      }
    }
  }
  if (ext && tool.acceptedExtensions.includes(ext)) {
    return true;
  }
  return false;
}

function getEffectiveDropPriority(
  file: File,
  tool: ToolDefinition,
  pinnedIds?: Set<string>,
  fileCount = 1
): number {
  const mime = (file.type || '').toLowerCase();
  const ext = getFileExtension(file.name);
  const isPdf = mime === 'application/pdf' || ext === 'pdf';
  const isSvg = mime === 'image/svg+xml' || ext === 'svg';
  const isImage =
    mime.startsWith('image/') ||
    ['png', 'jpg', 'jpeg', 'webp', 'avif', 'bmp', 'gif', 'ico'].includes(ext);
  const isEbook = ['epub', 'mobi', 'azw', 'azw3', 'prc', 'txt'].includes(ext);
  const isOfficeDoc = ['docx', 'xlsx', 'pptx', 'csv', 'tsv', 'json', 'xml', 'rtf'].includes(ext);

  let score = tool.dropPriority;
  if (isEbook) {
    if (tool.id === 'format-converter') score = 100;
    else if (tool.id === 'file-to-markdown') score = 96;
  } else if (isOfficeDoc) {
    if (tool.id === 'file-to-markdown') score = 100;
  } else if (isImage && !isSvg) {
    // Normal photos & screenshots: prioritize everyday image tools before specialized PDF/icon tools
    if (tool.id === 'batch-image-workflow') score = fileCount >= 2 ? 99 : 93;
    else if (tool.id === 'format-converter') score = 97;
    else if (tool.id === 'ai-bg-remover') score = 96;
    else if (tool.id === 'image-studio') score = 95;
    else if (tool.id === 'watermark-remover') score = 94;
    else if (tool.id === 'privacy-blur') score = 92;
    else if (tool.id === 'id-photo') score = 90;
    else if (tool.id === 'doc-scanner') score = 88;
    else if (tool.id === 'local-ocr') score = 86;
    else if (tool.id === 'image-to-excel') score = 85;
    else if (tool.id === 'screenshot-beautifier') score = 84;
    else if (tool.id === 'ai-metadata-cleaner') score = 82;
    else if (tool.id === 'exif-scrubber') score = 80;
    else if (tool.id === 'images-to-pdf') score = 76;
    else if (tool.id === 'file-to-markdown') score = 72;
    else if (tool.id === 'invoice-layout') score = 68;
    else if (tool.id === 'dev-assets') score = 62;
  } else if (isPdf) {
    if (tool.id === 'invoice-layout') score = 96;
    else if (tool.id === 'file-to-markdown') score = 88;
    else if (tool.id === 'image-to-excel') score = 86;
  }

  if (pinnedIds?.has(tool.id)) {
    score += 1000;
  }
  return score;
}

export function matchToolsForFiles(files: File[], pinnedIds?: Set<string>): ToolDefinition[] {
  if (files.length === 0) return [];
  const primary = files[0];
  const matchedAll =
    files.length > 1
      ? TOOLS_REGISTRY.filter((tool) => files.every((file) => fileMatchesTool(file, tool)))
      : [];
  const candidates =
    matchedAll.length > 0
      ? matchedAll
      : TOOLS_REGISTRY.filter((tool) => fileMatchesTool(primary, tool));

  const hasPdf = files.some(
    (f) => (f.type || '').toLowerCase() === 'application/pdf' || getFileExtension(f.name) === 'pdf'
  );
  const hasImage = files.some((f) => {
    const mime = (f.type || '').toLowerCase();
    const ext = getFileExtension(f.name);
    return (
      (mime.startsWith('image/') && mime !== 'image/svg+xml') ||
      ['png', 'jpg', 'jpeg', 'webp', 'avif', 'bmp', 'gif', 'ico'].includes(ext)
    );
  });
  const isMixedPdfAndImage = files.length > 1 && hasPdf && hasImage;

  const scoreTool = (tool: ToolDefinition): number => {
    let score = getEffectiveDropPriority(primary, tool, pinnedIds, files.length);
    if (isMixedPdfAndImage) {
      if (tool.id === 'invoice-layout') score += 40;
      else if (tool.id === 'file-to-markdown') score += 30;
    }
    return score;
  };

  return candidates.sort((a, b) => scoreTool(b) - scoreTool(a));
}

export function searchTools(query: string): ToolDefinition[] {
  const q = query.trim().toLowerCase();
  if (!q) return TOOLS_REGISTRY;
  const tokens = q.split(/\s+/).filter(Boolean);

  return TOOLS_REGISTRY.filter((tool) => {
    const haystack = [
      tool.id,
      tool.category,
      ...(tool.secondaryCategories || []),
      tool.name.en,
      tool.name.zh,
      tool.shortAction.en,
      tool.shortAction.zh,
      tool.description.en,
      tool.description.zh,
      ...tool.formatBadges,
      ...(tool.formatBadgesZh || []),
      ...tool.keywords.en,
      ...tool.keywords.zh,
    ]
      .join(' ')
      .toLowerCase();
    return tokens.every((tok) => haystack.includes(tok));
  });
}
