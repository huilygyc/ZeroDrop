import { lazy } from 'react';
import {
  AudioLines,
  EyeOff,
  FileDown,
  FileStack,
  Film,
  Frame,
  ImageDown,
  Scissors,
  Sparkles,
  Stamp,
} from 'lucide-react';
import type { ToolDefinition } from '../types/tool';
import { getFileExtension } from '../lib/format';

const ImageCompressorTool = lazy(
  () => import('./image-compressor/ImageCompressorTool')
);
const AiBgRemoverTool = lazy(() => import('./ai-bg-remover/AiBgRemoverTool'));
const ScreenshotBeautifierTool = lazy(
  () => import('./screenshot-beautifier/ScreenshotBeautifierTool')
);
const PrivacyBlurTool = lazy(() => import('./privacy-blur/PrivacyBlurTool'));
const VideoCompressorTool = lazy(
  () => import('./video-compressor/VideoCompressorTool')
);
const VideoToGifTool = lazy(() => import('./video-to-gif/VideoToGifTool'));
const ExtractAudioTool = lazy(() => import('./extract-audio/ExtractAudioTool'));
const PdfOrganizeTool = lazy(() => import('./pdf-organize/PdfOrganizeTool'));
const PdfCompressorTool = lazy(
  () => import('./pdf-compressor/PdfCompressorTool')
);
const PdfWatermarkTool = lazy(() => import('./pdf-watermark/PdfWatermarkTool'));

export const TOOLS_REGISTRY: ToolDefinition[] = [
  // A. Image Processing Group
  {
    id: 'image-compressor',
    category: 'image',
    icon: ImageDown,
    accent: 'emerald',
    acceptedMimeTypes: ['image/png', 'image/jpeg', 'image/webp', 'image/avif', 'image/bmp'],
    acceptedExtensions: ['png', 'jpg', 'jpeg', 'webp', 'avif', 'bmp'],
    formatBadges: ['PNG', 'JPG', 'WEBP'],
    dropPriority: 100,
    name: {
      en: 'Image Compressor',
      zh: '专业图片压缩',
    },
    shortAction: {
      en: 'Compress Image',
      zh: '压缩图片',
    },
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
    id: 'ai-bg-remover',
    category: 'image',
    icon: Scissors,
    accent: 'violet',
    acceptedMimeTypes: ['image/png', 'image/jpeg', 'image/webp'],
    acceptedExtensions: ['png', 'jpg', 'jpeg', 'webp'],
    formatBadges: ['PNG', 'JPG', 'AI'],
    dropPriority: 90,
    name: {
      en: 'AI Background Remover',
      zh: '本地 AI 一键抠图',
    },
    shortAction: {
      en: 'Remove Background (AI)',
      zh: 'AI 一键抠图',
    },
    description: {
      en: 'On-device neural cutout with checkerboard preview, solid/gradient backgrounds & alpha PNG.',
      zh: '浏览器本地 AI 神经网络推理去背景，支持透明导出或一键替换纯色/渐变背景。',
    },
    keywords: {
      en: ['ai', 'background', 'remove', 'cutout', 'transparent', 'png', 'portrait', 'matting'],
      zh: ['抠图', '去背景', '透明', '证件照', 'ai', '人像'],
    },
    component: AiBgRemoverTool,
  },
  {
    id: 'screenshot-beautifier',
    category: 'image',
    icon: Frame,
    accent: 'blue',
    acceptedMimeTypes: ['image/png', 'image/jpeg', 'image/webp'],
    acceptedExtensions: ['png', 'jpg', 'jpeg', 'webp'],
    formatBadges: ['PNG', 'CLIPBOARD'],
    dropPriority: 80,
    name: {
      en: 'Screenshot Beautifier',
      zh: '截图套壳美化',
    },
    shortAction: {
      en: 'Beautify Screenshot',
      zh: '套壳美化截图',
    },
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
    name: {
      en: 'Privacy Blur & Mosaic',
      zh: '隐私图片打码',
    },
    shortAction: {
      en: 'Blur / Mosaic Privacy',
      zh: '隐私马赛克打码',
    },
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

  // B. Video & Audio Processing Group
  {
    id: 'video-compressor',
    category: 'video',
    icon: Film,
    accent: 'blue',
    acceptedMimeTypes: ['video/mp4', 'video/webm', 'video/quicktime', 'video/x-matroska', 'video/*'],
    acceptedExtensions: ['mp4', 'webm', 'mov', 'mkv', 'm4v', 'avi'],
    formatBadges: ['MP4', 'MOV', 'WEBM'],
    dropPriority: 100,
    name: {
      en: 'Video Compressor',
      zh: '本地视频压缩',
    },
    shortAction: {
      en: 'Compress Video',
      zh: '压缩视频',
    },
    description: {
      en: 'Local FFmpeg.wasm H.264 encoder with CRF control, 1080p/720p/480p scaling, and mute option.',
      zh: '基于 FFmpeg.wasm 本地真实编码，支持三档预设、自定义 CRF、缩放与移除音轨。',
    },
    keywords: {
      en: ['video', 'compress', 'mp4', 'mov', 'webm', 'ffmpeg', 'crf', 'shrink', 'h264'],
      zh: ['视频', '压缩', '瘦身', 'mp4', 'mov', 'ffmpeg', '转码'],
    },
    component: VideoCompressorTool,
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
    name: {
      en: 'Video to HD GIF',
      zh: '视频转高清 GIF',
    },
    shortAction: {
      en: 'Convert to GIF',
      zh: '视频转 GIF',
    },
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
    acceptedMimeTypes: ['video/mp4', 'video/webm', 'video/quicktime', 'video/*', 'audio/*'],
    acceptedExtensions: ['mp4', 'webm', 'mov', 'mkv', 'm4v', 'm4a', 'wav', 'mp3'],
    formatBadges: ['MP3', 'WAV', 'M4A'],
    dropPriority: 80,
    name: {
      en: 'Extract Audio',
      zh: '视频提取音频',
    },
    shortAction: {
      en: 'Extract Audio (MP3/WAV)',
      zh: '提取 MP3 / WAV 音频',
    },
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

  // C. PDF Processing Group
  {
    id: 'pdf-organize',
    category: 'pdf',
    icon: FileStack,
    accent: 'rose',
    acceptedMimeTypes: ['application/pdf'],
    acceptedExtensions: ['pdf'],
    formatBadges: ['MERGE', 'SPLIT'],
    dropPriority: 100,
    name: {
      en: 'PDF Merge & Organize',
      zh: 'PDF 合并与重排/拆分',
    },
    shortAction: {
      en: 'Merge / Reorder / Split',
      zh: '合并 / 重排 / 拆分',
    },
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
    id: 'pdf-compressor',
    category: 'pdf',
    icon: FileDown,
    accent: 'emerald',
    acceptedMimeTypes: ['application/pdf'],
    acceptedExtensions: ['pdf'],
    formatBadges: ['PDF', 'SHRINK'],
    dropPriority: 90,
    name: {
      en: 'PDF Compressor',
      zh: 'PDF 体积压缩',
    },
    shortAction: {
      en: 'Compress PDF',
      zh: '压缩 PDF 体积',
    },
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
    name: {
      en: 'PDF Watermark & To Images',
      zh: 'PDF 防盗水印 & 转图片',
    },
    shortAction: {
      en: 'Add Watermark / Export PNG',
      zh: '加防盗水印 / 转高清图',
    },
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
];

export function getToolById(id: string): ToolDefinition | undefined {
  return TOOLS_REGISTRY.find((tool) => tool.id === id);
}

function fileMatchesTool(file: File, tool: ToolDefinition): boolean {
  const mime = (file.type || '').toLowerCase();
  const ext = getFileExtension(file.name);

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

/**
 * Smart Universal Dropzone routing: inspects dropped files and returns the top matching tools.
 */
export function matchToolsForFiles(files: File[]): ToolDefinition[] {
  if (files.length === 0) return [];
  const primary = files[0];
  return TOOLS_REGISTRY.filter((tool) => fileMatchesTool(primary, tool))
    .sort((a, b) => b.dropPriority - a.dropPriority)
    .slice(0, 4);
}

export function searchTools(query: string): ToolDefinition[] {
  const q = query.trim().toLowerCase();
  if (!q) return TOOLS_REGISTRY;

  return TOOLS_REGISTRY.filter((tool) => {
    const haystack = [
      tool.id,
      tool.category,
      tool.name.en,
      tool.name.zh,
      tool.description.en,
      tool.description.zh,
      ...tool.formatBadges,
      ...tool.keywords.en,
      ...tool.keywords.zh,
    ]
      .join(' ')
      .toLowerCase();
    return haystack.includes(q);
  });
}
