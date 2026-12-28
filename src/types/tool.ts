import type { ComponentType } from 'react';
import type { LucideIcon } from 'lucide-react';

export type ToolCategory = 'image' | 'video' | 'pdf' | 'dev';

export interface ToolComponentProps {
  /** Files handed off seamlessly from the homepage Smart Universal Dropzone, clipboard, or another tool */
  initialFiles?: File[];
  /** Callback to clear handed-off files once consumed */
  onConsumeInitialFiles?: () => void;
  /** Seamlessly hand off generated output files directly into another tool */
  onHandoffToTool?: (toolId: string, files: File[]) => void;
}

export interface LocalizedText {
  en: string;
  zh: string;
}

export interface ToolDefinition {
  id: string;
  category: ToolCategory;
  /** Optional extra category tabs where this dual-purpose tool should also appear */
  secondaryCategories?: ToolCategory[];
  icon: LucideIcon;
  /** Short accent token for subtle icon tinting */
  accent: 'blue' | 'emerald' | 'violet' | 'amber' | 'rose' | 'cyan';
  /** Accepted MIME types or wildcards (e.g. 'image/*', 'video/*', 'application/pdf') */
  acceptedMimeTypes: string[];
  /** Accepted file extensions without leading dot (lowercase), used as fallback when browser MIME is empty */
  acceptedExtensions: string[];
  /** Format badges shown on tool cards (e.g., ['PNG', 'JPG', 'WEBP']) */
  formatBadges: string[];
  /** Optional Simplified Chinese format badges shown when UI locale is 'zh' */
  formatBadgesZh?: string[];
  /** Priority weight when matched by Smart Universal Dropzone (higher appears first) */
  dropPriority: number;
  name: LocalizedText;
  shortAction: LocalizedText;
  description: LocalizedText;
  keywords: {
    en: string[];
    zh: string[];
  };
  /** Lazy or eager React component implementing the tool */
  component: ComponentType<ToolComponentProps>;
}
