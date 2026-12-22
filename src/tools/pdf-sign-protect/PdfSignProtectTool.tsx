import React, { useCallback, useEffect, useRef, useState } from 'react';
import { PDFDocument } from 'pdf-lib';
import {
  ChevronLeft,
  ChevronRight,
  Download,
  Eraser,
  Eye,
  EyeOff,
  Loader2,
  Lock,
  PenTool,
  RefreshCw,
  ShieldCheck,
  Trash2,
  Upload,
} from 'lucide-react';
import type { ToolComponentProps } from '../../types/tool';
import { useLanguage } from '../../i18n/LanguageContext';
import {
  drawImageInVisualCoords,
  getVisualPageSize,
  loadEditablePdfDocument,
  openPdfForRender,
  renderPdfPageToCanvas,
} from '../../lib/pdf';
import { downloadBlob, formatBytes, getBaseName } from '../../lib/format';
import { FileDropArea } from '../../components/FileDropArea';
import { MobileSaveToVaultButton } from '../../components/MobileSaveToVaultButton';
import { useInitialFiles, useUnmountCleanup } from '../../hooks/useInitialFiles';

type TabMode = 'sign' | 'protect';
type SigSourceMode = 'draw' | 'type' | 'upload';

function isPdfDocEncodingPassword(pw: string): boolean {
  // Standard RC4 128-bit PDFDocEncoding supports printable ASCII (0x20-0x7E) and Latin-1 (0xA0-0xFF)
  for (let i = 0; i < pw.length; i++) {
    const code = pw.charCodeAt(i);
    const valid = (code >= 0x20 && code <= 0x7e) || (code >= 0xa0 && code <= 0xff);
    if (!valid) return false;
  }
  return true;
}

interface PlacedSignature {
  id: string;
  pageNum: number; // 1-based
  dataUrl: string;
  aspectRatio: number; // width / height
  xNorm: number; // center X 0..1
  yNorm: number; // center Y 0..1 (from top)
  widthNorm: number; // width relative to page width (0.08..0.55)
}

const INK_COLORS = [
  { id: 'black', hex: '#0F172A', label: 'Ink' },
  { id: 'blue', hex: '#1D4ED8', label: 'Blue' },
  { id: 'red', hex: '#DC2626', label: 'Seal Red' },
];

export default function PdfSignProtectTool({
  initialFiles,
  onConsumeInitialFiles,
}: ToolComponentProps) {
  const { locale, t } = useLanguage();
  const [tab, setTab] = useState<TabMode>('sign');
  const [file, setFile] = useState<File | null>(null);
  const [rawBytes, setRawBytes] = useState<Uint8Array | null>(null);
  const [pageCount, setPageCount] = useState(0);
  const [currentPage, setCurrentPage] = useState(1);

  // Signature creation state
  const [sigMode, setSigMode] = useState<SigSourceMode>('draw');
  const [inkColor, setInkColor] = useState('#0F172A');
  const [typedText, setTypedText] = useState('');
  const [activeSigUrl, setActiveSigUrl] = useState<string | null>(null);
  const [activeSigAspect, setActiveSigAspect] = useState<number>(2.5);
  const [sigWidthPct, setSigWidthPct] = useState<number>(24);
  const [placements, setPlacements] = useState<PlacedSignature[]>([]);
  const [selectedPlacementId, setSelectedPlacementId] = useState<string | null>(null);

  // Protect (Encrypt) state
  const [userPassword, setUserPassword] = useState('');
  const [ownerPassword, setOwnerPassword] = useState('');
  const [showPass, setShowPass] = useState(false);
  const [allowPrinting, setAllowPrinting] = useState(true);
  const [allowCopying, setAllowCopying] = useState(false);
  const [allowModifying, setAllowModifying] = useState(false);

  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [successMsg, setSuccessMsg] = useState<string | null>(null);

  const pageCanvasRef = useRef<HTMLCanvasElement>(null);
  const pageContainerRef = useRef<HTMLDivElement>(null);
  const padCanvasRef = useRef<HTMLCanvasElement>(null);
  const drawingRef = useRef(false);
  const draggingPlacementRef = useRef<string | null>(null);
  const uploadSigInputRef = useRef<HTMLInputElement>(null);

  const releasePageCanvas = useCallback(() => {
    if (pageCanvasRef.current) {
      pageCanvasRef.current.width = 0;
      pageCanvasRef.current.height = 0;
    }
  }, []);

  useUnmountCleanup(() => {
    releasePageCanvas();
  });

  const loadFiles = useCallback(async (incoming: File[]) => {
    const f = incoming[0];
    if (!f) return;
    setError(null);
    setSuccessMsg(null);
    try {
      const bytes = new Uint8Array(await f.arrayBuffer());
      const doc = await openPdfForRender(bytes);
      try {
        setFile(f);
        setRawBytes(bytes);
        setPageCount(doc.numPages);
        setCurrentPage(1);
        setPlacements([]);
        setSelectedPlacementId(null);
      } finally {
        await doc.destroy();
      }
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    }
  }, []);

  useInitialFiles(initialFiles, onConsumeInitialFiles, (files) => {
    void loadFiles(files);
  });

  // Render active PDF page preview
  useEffect(() => {
    if (!rawBytes || tab !== 'sign') return;
    let cancelled = false;

    const renderPage = async () => {
      try {
        const doc = await openPdfForRender(rawBytes);
        let canvas: HTMLCanvasElement | null = null;
        try {
          const rendered = await renderPdfPageToCanvas(doc, currentPage, 1.4, 2200);
          canvas = rendered.canvas;
        } finally {
          await doc.destroy();
        }
        try {
          if (cancelled || !pageCanvasRef.current || !canvas) return;
          const out = pageCanvasRef.current;
          out.width = canvas.width;
          out.height = canvas.height;
          const ctx = out.getContext('2d');
          if (ctx) ctx.drawImage(canvas, 0, 0);
        } finally {
          if (canvas) {
            canvas.width = 0;
            canvas.height = 0;
          }
        }
      } catch (err) {
        if (!cancelled) setError(err instanceof Error ? err.message : String(err));
      }
    };

    void renderPage();
    return () => {
      cancelled = true;
    };
  }, [rawBytes, currentPage, tab]);

  // Drawing pad handlers
  const clearPad = () => {
    const c = padCanvasRef.current;
    if (!c) return;
    const ctx = c.getContext('2d');
    ctx?.clearRect(0, 0, c.width, c.height);
  };

  const getPadPoint = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const c = padCanvasRef.current!;
    const rect = c.getBoundingClientRect();
    return {
      x: ((e.clientX - rect.left) / rect.width) * c.width,
      y: ((e.clientY - rect.top) / rect.height) * c.height,
    };
  };

  const handlePadDown = (e: React.PointerEvent<HTMLCanvasElement>) => {
    const c = padCanvasRef.current;
    if (!c) return;
    e.currentTarget.setPointerCapture(e.pointerId);
    drawingRef.current = true;
    const ctx = c.getContext('2d')!;
    const pt = getPadPoint(e);
    ctx.strokeStyle = inkColor;
    ctx.lineWidth = 4;
    ctx.lineCap = 'round';
    ctx.lineJoin = 'round';
    ctx.beginPath();
    ctx.moveTo(pt.x, pt.y);
  };

  const handlePadMove = (e: React.PointerEvent<HTMLCanvasElement>) => {
    if (!drawingRef.current || !padCanvasRef.current) return;
    const ctx = padCanvasRef.current.getContext('2d')!;
    const pt = getPadPoint(e);
    ctx.lineTo(pt.x, pt.y);
    ctx.stroke();
  };

  const handlePadUp = () => {
    if (!drawingRef.current || !padCanvasRef.current) return;
    drawingRef.current = false;
    const url = padCanvasRef.current.toDataURL('image/png');
    setActiveSigUrl(url);
    setActiveSigAspect(padCanvasRef.current.width / padCanvasRef.current.height);
  };

  // Generate typed signature PNG
  const buildTypedSig = (text: string, color: string) => {
    const trimmed = text.trim();
    if (!trimmed) {
      setActiveSigUrl(null);
      return;
    }
    const canvas = document.createElement('canvas');
    canvas.width = 640;
    canvas.height = 200;
    try {
      const ctx = canvas.getContext('2d');
      if (!ctx) return;
      ctx.clearRect(0, 0, canvas.width, canvas.height);
      ctx.fillStyle = color;
      ctx.font = 'italic 600 72px Georgia, "Songti SC", "KaiTi", serif';
      ctx.textAlign = 'center';
      ctx.textBaseline = 'middle';
      ctx.fillText(trimmed, canvas.width / 2, canvas.height / 2, canvas.width - 32);
      setActiveSigUrl(canvas.toDataURL('image/png'));
      setActiveSigAspect(canvas.width / canvas.height);
    } finally {
      canvas.width = 0;
      canvas.height = 0;
    }
  };

  const handleUploadSig = (e: React.ChangeEvent<HTMLInputElement>) => {
    const f = e.target.files?.[0];
    if (!f) return;
    const objUrl = URL.createObjectURL(f);
    const img = new Image();
    img.onload = () => {
      try {
        const nw = Math.max(1, img.naturalWidth);
        const nh = Math.max(1, img.naturalHeight);
        // Always normalize uploaded JPG/WebP/PNG stamps into crisp PNG (capped at 1200px) so pdf-lib embedPng never fails!
        const scale = Math.min(1, 1200 / Math.max(nw, nh));
        const canvas = document.createElement('canvas');
        canvas.width = Math.max(1, Math.round(nw * scale));
        canvas.height = Math.max(1, Math.round(nh * scale));
        try {
          const ctx = canvas.getContext('2d');
          if (!ctx) return;
          ctx.clearRect(0, 0, canvas.width, canvas.height);
          ctx.drawImage(img, 0, 0, canvas.width, canvas.height);
          setActiveSigUrl(canvas.toDataURL('image/png'));
          setActiveSigAspect(nw / nh);
        } finally {
          canvas.width = 0;
          canvas.height = 0;
        }
      } finally {
        URL.revokeObjectURL(objUrl);
      }
    };
    img.onerror = () => {
      URL.revokeObjectURL(objUrl);
      setError(locale === 'zh' ? '无法读取该签名/印章图片' : 'Failed to decode uploaded signature image');
    };
    img.src = objUrl;
    e.target.value = '';
  };

  const placeSignatureOnPage = () => {
    if (!activeSigUrl) return;
    const id = `sig-${Date.now()}-${Math.random().toString(36).slice(2, 6)}`;
    setPlacements((prev) => [
      ...prev,
      {
        id,
        pageNum: currentPage,
        dataUrl: activeSigUrl,
        aspectRatio: activeSigAspect,
        xNorm: 0.72,
        yNorm: 0.82,
        widthNorm: sigWidthPct / 100,
      },
    ]);
    setSelectedPlacementId(id);
  };

  // Drag placement over PDF preview
  const handleStagePointerMove = (e: React.PointerEvent<HTMLDivElement>) => {
    const dragId = draggingPlacementRef.current;
    if (!dragId || !pageContainerRef.current) return;
    const rect = pageContainerRef.current.getBoundingClientRect();
    const xNorm = Math.max(0.05, Math.min(0.95, (e.clientX - rect.left) / rect.width));
    const yNorm = Math.max(0.05, Math.min(0.95, (e.clientY - rect.top) / rect.height));
    setPlacements((prev) =>
      prev.map((p) => (p.id === dragId ? { ...p, xNorm, yNorm } : p))
    );
  };

  const handleStagePointerUp = () => {
    draggingPlacementRef.current = null;
  };

  const updateSelectedWidth = (pct: number) => {
    setSigWidthPct(pct);
    if (selectedPlacementId) {
      setPlacements((prev) =>
        prev.map((p) => (p.id === selectedPlacementId ? { ...p, widthNorm: pct / 100 } : p))
      );
    }
  };

  const buildSignedPdfBlob = async (): Promise<Blob | null> => {
    if (!rawBytes || !file || placements.length === 0) return null;
    const { pdfDoc } = await loadEditablePdfDocument(rawBytes);
    const pages = pdfDoc.getPages();
    const imgCache = new Map<string, Awaited<ReturnType<typeof pdfDoc.embedPng>>>();

    for (const item of placements) {
      const page = pages[item.pageNum - 1];
      if (!page) continue;
      let embedded = imgCache.get(item.dataUrl);
      if (!embedded) {
        const resp = await fetch(item.dataUrl);
        const arr = new Uint8Array(await resp.arrayBuffer());
        const isPng =
          arr.length >= 4 && arr[0] === 0x89 && arr[1] === 0x50 && arr[2] === 0x4e && arr[3] === 0x47;
        embedded = isPng ? await pdfDoc.embedPng(arr) : await pdfDoc.embedJpg(arr);
        imgCache.set(item.dataUrl, embedded);
      }

      const { width: vw, height: vh } = getVisualPageSize(page);
      const drawW = vw * item.widthNorm;
      const drawH = drawW / Math.max(0.1, item.aspectRatio);
      const vx = item.xNorm * vw - drawW / 2;
      const vy = item.yNorm * vh - drawH / 2;

      drawImageInVisualCoords(page, embedded, {
        x: vx,
        y: vy,
        width: drawW,
        height: drawH,
      });
    }

    const outBytes = await pdfDoc.save({ useObjectStreams: true });
    return new Blob([outBytes as BlobPart], { type: 'application/pdf' });
  };

  const handleExportSignedPdf = async () => {
    if (!rawBytes || !file || placements.length === 0) return;
    setBusy(true);
    setError(null);
    setSuccessMsg(null);

    try {
      const blob = await buildSignedPdfBlob();
      if (!blob) return;
      downloadBlob(blob, `${getBaseName(file.name)}-signed.pdf`);
      setSuccessMsg(locale === 'zh' ? '已导出签章 PDF！' : 'Signed PDF exported!');
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const buildEncryptedPdfBlob = async (): Promise<Blob | null> => {
    if (!rawBytes || !file || !userPassword.trim()) return null;
    const effectiveOwner = ownerPassword.trim() || userPassword;
    if (!isPdfDocEncodingPassword(userPassword) || !isPdfDocEncodingPassword(effectiveOwner)) {
      throw new Error(
        locale === 'zh'
          ? 'RC4 128-bit PDF 加密密码仅支持英文、数字和常见半角符号（暂不支持中文或 Emoji）。'
          : 'RC4 128-bit PDF passwords only support ASCII / Latin-1 characters (letters, digits, and standard symbols).'
      );
    }

    // Normalize already-encrypted / owner-locked PDFs into clean unencrypted bytes first
    // so @pdfsmaller/pdf-encrypt-lite never throws AlreadyEncryptedError!
    let sourceBytes = rawBytes;
    try {
      const probe = await PDFDocument.load(rawBytes, {
        ignoreEncryption: false,
        throwOnInvalidObject: false,
      });
      if (probe.isEncrypted) {
        throw new Error('Encrypted source PDF');
      }
    } catch {
      const { pdfDoc } = await loadEditablePdfDocument(rawBytes);
      sourceBytes = await pdfDoc.save({ useObjectStreams: false });
    }

    const { encryptPDF } = await import('@pdfsmaller/pdf-encrypt-lite');
    // Explicitly pass all 8 permission booleans because pdf-encrypt-lite defaults omitted flags to true!
    const encrypted = await encryptPDF(sourceBytes, userPassword, {
      ownerPassword: effectiveOwner,
      allowPrinting,
      allowHighQualityPrint: allowPrinting,
      allowCopying,
      allowExtraction: allowCopying,
      allowModifying,
      allowAnnotating: allowModifying,
      allowFillingForms: allowModifying,
      allowAssembly: allowModifying,
    });
    return new Blob([encrypted as BlobPart], { type: 'application/pdf' });
  };

  const handleEncryptPdf = async () => {
    if (!rawBytes || !file) return;
    if (!userPassword.trim()) {
      setError(locale === 'zh' ? '请输入打开密码' : 'Please enter an open password');
      return;
    }

    setBusy(true);
    setError(null);
    setSuccessMsg(null);

    try {
      const blob = await buildEncryptedPdfBlob();
      if (!blob) return;
      downloadBlob(blob, `${getBaseName(file.name)}-protected.pdf`);
      setSuccessMsg(
        locale === 'zh'
          ? '已使用 RC4 128-bit 加密并下载受保护 PDF！'
          : 'PDF encrypted with RC4 128-bit password protection!'
      );
    } catch (err) {
      setError(err instanceof Error ? err.message : String(err));
    } finally {
      setBusy(false);
    }
  };

  const handleReset = () => {
    releasePageCanvas();
    setFile(null);
    setRawBytes(null);
    setPageCount(0);
    setPlacements([]);
    setSelectedPlacementId(null);
    setError(null);
    setSuccessMsg(null);
  };

  if (!file || !rawBytes) {
    return (
      <div className="mx-auto max-w-3xl space-y-4">
        <div className="flex justify-center">
          <div className="inline-flex rounded-xl border border-slate-900/[0.08] bg-white p-1 shadow-sm dark:border-white/[0.08] dark:bg-[#13151A]">
            <button
              type="button"
              onClick={() => setTab('sign')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-semibold transition-colors ${
                tab === 'sign' ? 'bg-blue-600 text-white' : 'text-slate-600 dark:text-slate-300'
              }`}
            >
              <PenTool className="h-3.5 w-3.5" />
              <span>{locale === 'zh' ? '电子签名 / 盖章' : 'E-Sign & Stamp'}</span>
            </button>
            <button
              type="button"
              onClick={() => setTab('protect')}
              className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-semibold transition-colors ${
                tab === 'protect' ? 'bg-blue-600 text-white' : 'text-slate-600 dark:text-slate-300'
              }`}
            >
              <Lock className="h-3.5 w-3.5" />
              <span>{locale === 'zh' ? 'PDF 密码加密' : 'Password Protect'}</span>
            </button>
          </div>
        </div>

        <FileDropArea
          accept="application/pdf,.pdf"
          onFiles={(f) => void loadFiles(f)}
          title={t.common.dropOrClick}
          subtitle={
            locale === 'zh'
              ? '手写签名、上传透明公章并自由拖拽定位到合同任意页；或为机密 PDF 设置 128-bit 打开密码与权限控制'
              : 'Draw signatures, place transparent PNG stamps anywhere on PDF pages, or lock sensitive PDFs with 128-bit password encryption'
          }
        />
      </div>
    );
  }

  const pagePlacements = placements.filter((p) => p.pageNum === currentPage);

  return (
    <div className="space-y-5">
      {/* Mode Switch Header */}
      <div className="flex flex-wrap items-center justify-between gap-3">
        <div className="inline-flex rounded-xl border border-slate-900/[0.08] bg-white p-1 shadow-sm dark:border-white/[0.08] dark:bg-[#13151A]">
          <button
            type="button"
            onClick={() => setTab('sign')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-semibold transition-colors ${
              tab === 'sign' ? 'bg-blue-600 text-white' : 'text-slate-600 dark:text-slate-300'
            }`}
          >
            <PenTool className="h-3.5 w-3.5" />
            <span>{locale === 'zh' ? '电子签名 / 盖章' : 'E-Sign & Stamp'}</span>
          </button>
          <button
            type="button"
            onClick={() => setTab('protect')}
            className={`inline-flex items-center gap-1.5 rounded-lg px-4 py-2 text-xs font-semibold transition-colors ${
              tab === 'protect' ? 'bg-blue-600 text-white' : 'text-slate-600 dark:text-slate-300'
            }`}
          >
            <Lock className="h-3.5 w-3.5" />
            <span>{locale === 'zh' ? 'PDF 密码加密' : 'Password Protect'}</span>
          </button>
        </div>

        <div className="flex items-center gap-3">
          <span className="font-mono text-xs text-slate-500 dark:text-slate-400">
            {file.name} · {formatBytes(file.size)} · {pageCount}p
          </span>
          <button
            type="button"
            onClick={handleReset}
            className="inline-flex items-center gap-1.5 rounded-lg border border-slate-900/[0.08] bg-white px-2.5 py-1.5 text-xs font-medium text-slate-600 dark:border-white/10 dark:bg-[#13151A] dark:text-slate-300"
          >
            <RefreshCw className="h-3.5 w-3.5" />
            <span>{t.common.reset}</span>
          </button>
        </div>
      </div>

      {error && (
        <div className="rounded-xl border border-rose-500/30 bg-rose-500/[0.07] p-3.5 text-xs text-rose-700 dark:text-rose-300">
          {error}
        </div>
      )}

      {successMsg && (
        <div className="flex items-center gap-2 rounded-xl border border-emerald-500/30 bg-emerald-500/[0.08] p-3.5 text-xs font-semibold text-emerald-700 dark:text-emerald-300">
          <ShieldCheck className="h-4 w-4" />
          <span>{successMsg}</span>
        </div>
      )}

      {tab === 'sign' ? (
        <div className="grid grid-cols-1 gap-6 lg:grid-cols-12">
          {/* Interactive PDF Page Placement Stage */}
          <div className="lg:col-span-7">
            <div className="zd-panel p-4 sm:p-5">
              <div className="mb-3 flex items-center justify-between">
                <span className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                  {locale === 'zh'
                    ? `第 ${currentPage} / ${pageCount} 页（可拖动签名调整位置）`
                    : `Page ${currentPage} / ${pageCount} (drag signature to reposition)`}
                </span>
                {pageCount > 1 && (
                  <div className="flex items-center gap-1">
                    <button
                      type="button"
                      disabled={currentPage <= 1}
                      onClick={() => setCurrentPage((p) => Math.max(1, p - 1))}
                      className="rounded-lg border border-slate-900/10 p-1.5 disabled:opacity-40 dark:border-white/10"
                    >
                      <ChevronLeft className="h-4 w-4" />
                    </button>
                    <button
                      type="button"
                      disabled={currentPage >= pageCount}
                      onClick={() => setCurrentPage((p) => Math.min(pageCount, p + 1))}
                      className="rounded-lg border border-slate-900/10 p-1.5 disabled:opacity-40 dark:border-white/10"
                    >
                      <ChevronRight className="h-4 w-4" />
                    </button>
                  </div>
                )}
              </div>

              <div className="flex min-h-[400px] items-center justify-center overflow-hidden rounded-xl border border-slate-900/[0.06] bg-well-light p-4 dark:border-white/[0.06] dark:bg-well-dark">
                <div
                  ref={pageContainerRef}
                  onPointerMove={handleStagePointerMove}
                  onPointerUp={handleStagePointerUp}
                  onPointerCancel={handleStagePointerUp}
                  className="relative inline-block max-w-full select-none touch-none"
                >
                  <canvas
                    ref={pageCanvasRef}
                    className="block max-h-[580px] max-w-full rounded border border-slate-900/10 bg-white shadow-md"
                  />

                  {/* Draggable Placed Signatures */}
                  {pagePlacements.map((pl) => (
                    <div
                      key={pl.id}
                      onPointerDown={(e) => {
                        e.stopPropagation();
                        e.currentTarget.setPointerCapture(e.pointerId);
                        draggingPlacementRef.current = pl.id;
                        setSelectedPlacementId(pl.id);
                        setSigWidthPct(Math.round(pl.widthNorm * 100));
                      }}
                      style={{
                        left: `${pl.xNorm * 100}%`,
                        top: `${pl.yNorm * 100}%`,
                        width: `${pl.widthNorm * 100}%`,
                        transform: 'translate(-50%, -50%)',
                      }}
                      className={`group absolute cursor-move rounded-md border-2 p-0.5 transition-shadow ${
                        selectedPlacementId === pl.id
                          ? 'border-blue-500 bg-blue-500/5 shadow-md'
                          : 'border-dashed border-blue-400/60 hover:border-blue-500'
                      }`}
                    >
                      <img
                        src={pl.dataUrl}
                        alt="Signature"
                        draggable={false}
                        className="pointer-events-none block h-auto w-full"
                      />
                      <button
                        type="button"
                        onPointerDown={(e) => e.stopPropagation()}
                        onClick={() =>
                          setPlacements((prev) => prev.filter((item) => item.id !== pl.id))
                        }
                        className="absolute -right-2.5 -top-2.5 flex h-5 w-5 items-center justify-center rounded-full bg-rose-600 text-white shadow hover:bg-rose-700"
                        title={locale === 'zh' ? '移除此签名' : 'Remove'}
                      >
                        <Trash2 className="h-3 w-3" />
                      </button>
                    </div>
                  ))}
                </div>
              </div>
            </div>
          </div>

          {/* Right Signature Creator & Export */}
          <div className="space-y-4 lg:col-span-5">
            <div className="zd-panel space-y-4 p-5">
              {/* Source Tabs: Draw / Type / Upload */}
              <div className="grid grid-cols-3 gap-1.5">
                {(
                  [
                    { id: 'draw', label: locale === 'zh' ? '手写签名' : 'Draw' },
                    { id: 'type', label: locale === 'zh' ? '输入生成' : 'Type' },
                    { id: 'upload', label: locale === 'zh' ? '上传印章' : 'Upload PNG' },
                  ] as const
                ).map((m) => (
                  <button
                    key={m.id}
                    type="button"
                    onClick={() => setSigMode(m.id)}
                    className={`rounded-lg border px-2 py-2 text-xs font-semibold transition-colors ${
                      sigMode === m.id
                        ? 'border-blue-600 bg-blue-600 text-white'
                        : 'border-slate-900/[0.08] bg-well-light text-slate-700 dark:border-white/[0.08] dark:bg-well-dark dark:text-slate-300'
                    }`}
                  >
                    {m.label}
                  </button>
                ))}
              </div>

              {/* Ink Colors */}
              {sigMode !== 'upload' && (
                <div className="flex items-center justify-between">
                  <span className="text-xs font-medium text-slate-600 dark:text-slate-300">
                    {locale === 'zh' ? '笔迹颜色' : 'Ink Color'}
                  </span>
                  <div className="flex items-center gap-2">
                    {INK_COLORS.map((c) => (
                      <button
                        key={c.id}
                        type="button"
                        onClick={() => {
                          setInkColor(c.hex);
                          if (sigMode === 'type' && typedText) buildTypedSig(typedText, c.hex);
                        }}
                        style={{ backgroundColor: c.hex }}
                        className={`h-6 w-6 rounded-full border-2 ${
                          inkColor === c.hex
                            ? 'scale-110 border-blue-500 ring-2 ring-blue-500/30'
                            : 'border-white/50'
                        }`}
                        title={c.label}
                      />
                    ))}
                  </div>
                </div>
              )}

              {/* Draw Pad */}
              {sigMode === 'draw' && (
                <div>
                  <div className="relative overflow-hidden rounded-xl border border-slate-900/10 bg-white dark:border-white/15">
                    <canvas
                      ref={padCanvasRef}
                      width={520}
                      height={180}
                      onPointerDown={handlePadDown}
                      onPointerMove={handlePadMove}
                      onPointerUp={handlePadUp}
                      onPointerCancel={handlePadUp}
                      className="h-36 w-full cursor-crosshair touch-none"
                    />
                    <button
                      type="button"
                      onClick={() => {
                        clearPad();
                        setActiveSigUrl(null);
                      }}
                      className="absolute right-2 top-2 inline-flex items-center gap-1 rounded-lg border border-slate-200 bg-white/90 px-2 py-1 text-[10px] font-medium text-slate-600 hover:bg-slate-100"
                    >
                      <Eraser className="h-3 w-3" />
                      <span>{t.common.clear}</span>
                    </button>
                  </div>
                </div>
              )}

              {/* Typed Signature */}
              {sigMode === 'type' && (
                <div>
                  <input
                    type="text"
                    value={typedText}
                    onChange={(e) => {
                      setTypedText(e.target.value);
                      buildTypedSig(e.target.value, inkColor);
                    }}
                    placeholder={locale === 'zh' ? '输入姓名或签章文字...' : 'Type your name...'}
                    className="w-full rounded-xl border border-slate-900/10 bg-well-light px-3.5 py-2.5 text-sm text-slate-900 dark:border-white/10 dark:bg-well-dark dark:text-white"
                  />
                </div>
              )}

              {/* Upload Stamp PNG */}
              {sigMode === 'upload' && (
                <div>
                  <input
                    ref={uploadSigInputRef}
                    type="file"
                    accept="image/png,image/webp,image/jpeg"
                    onChange={handleUploadSig}
                    className="hidden"
                  />
                  <button
                    type="button"
                    onClick={() => uploadSigInputRef.current?.click()}
                    className="flex w-full items-center justify-center gap-2 rounded-xl border border-dashed border-slate-300 bg-well-light py-6 text-xs font-semibold text-slate-700 hover:border-blue-500 dark:border-white/15 dark:bg-well-dark dark:text-slate-200"
                  >
                    <Upload className="h-4 w-4 text-blue-500" />
                    <span>
                      {locale === 'zh' ? '选择透明 PNG 签名 / 电子公章' : 'Select PNG Signature / Stamp'}
                    </span>
                  </button>
                </div>
              )}

              {/* Size Slider */}
              <div>
                <div className="mb-1 flex justify-between text-xs">
                  <span className="font-medium text-slate-600 dark:text-slate-300">
                    {locale === 'zh' ? '签名 / 印章大小' : 'Signature Size'}
                  </span>
                  <span className="font-mono text-slate-500">{sigWidthPct}%</span>
                </div>
                <input
                  type="range"
                  min={8}
                  max={50}
                  value={sigWidthPct}
                  onChange={(e) => updateSelectedWidth(Number(e.target.value))}
                  className="zd-range"
                />
              </div>

              <button
                type="button"
                disabled={!activeSigUrl}
                onClick={placeSignatureOnPage}
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-blue-600 px-4 py-2.5 text-xs font-semibold text-white hover:bg-blue-700 disabled:opacity-40"
              >
                <PenTool className="h-3.5 w-3.5" />
                <span>
                  {locale === 'zh'
                    ? `盖到当前第 ${currentPage} 页`
                    : `Place on Page ${currentPage}`}
                </span>
              </button>

              <div className="space-y-2 border-t border-slate-900/[0.07] pt-4 dark:border-white/[0.07]">
                <button
                  type="button"
                  disabled={placements.length === 0 || busy}
                  onClick={() => void handleExportSignedPdf()}
                  className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-sm font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:opacity-40"
                >
                  {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Download className="h-4 w-4" />}
                  <span>
                    {locale === 'zh'
                      ? `导出签章 PDF（共 ${placements.length} 处）`
                      : `Export Signed PDF (${placements.length})`}
                  </span>
                </button>
                <MobileSaveToVaultButton
                  sourceToolId="pdf-sign-protect"
                  disabled={placements.length === 0 || busy}
                  resetKey={`${file.name}-${placements.map((p) => `${p.id}:${p.xNorm.toFixed(2)}:${p.yNorm.toFixed(2)}:${p.widthNorm.toFixed(2)}`).join(',')}`}
                  className="w-full"
                  getFiles={async () => {
                    const blob = await buildSignedPdfBlob();
                    if (!blob) return [];
                    return [{ blob, filename: `${getBaseName(file.name)}-signed.pdf` }];
                  }}
                />
              </div>
            </div>
          </div>
        </div>
      ) : (
        /* TAB 2: PASSWORD PROTECT PDF */
        <div className="mx-auto max-w-xl">
          <div className="zd-panel space-y-5 p-6">
            <div>
              <h2 className="font-display text-base font-bold text-slate-900 dark:text-white">
                {locale === 'zh' ? '为 PDF 设置本地加密密码' : 'Encrypt PDF with Password'}
              </h2>
              <p className="mt-1 text-xs text-slate-500 dark:text-slate-400">
                {locale === 'zh'
                  ? '采用 RC4 128-bit 标准 PDF 加密算法，密码与文件全程仅在本地内存中处理。'
                  : 'Uses standard RC4 128-bit PDF encryption locally in memory — your password and document never touch a server.'}
              </p>
            </div>

            <div className="space-y-3">
              <div>
                <label className="mb-1.5 block text-xs font-semibold text-slate-700 dark:text-slate-200">
                  {locale === 'zh' ? '打开密码（必填）' : 'Open Password (Required)'}
                </label>
                <div className="relative">
                  <input
                    type={showPass ? 'text' : 'password'}
                    value={userPassword}
                    onChange={(e) => setUserPassword(e.target.value)}
                    placeholder={locale === 'zh' ? '输入打开文档所需密码...' : 'Enter password to open PDF...'}
                    className="w-full rounded-xl border border-slate-900/10 bg-well-light py-2.5 pl-3.5 pr-10 text-sm text-slate-900 dark:border-white/10 dark:bg-well-dark dark:text-white"
                  />
                  <button
                    type="button"
                    onClick={() => setShowPass((v) => !v)}
                    className="absolute right-3 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600"
                  >
                    {showPass ? <EyeOff className="h-4 w-4" /> : <Eye className="h-4 w-4" />}
                  </button>
                </div>
              </div>

              <div>
                <label className="mb-1.5 block text-xs font-semibold text-slate-700 dark:text-slate-200">
                  {locale === 'zh' ? '权限管理密码（可选，留空则与打开密码相同）' : 'Owner Password (Optional)'}
                </label>
                <input
                  type={showPass ? 'text' : 'password'}
                  value={ownerPassword}
                  onChange={(e) => setOwnerPassword(e.target.value)}
                  placeholder={locale === 'zh' ? '可选...' : 'Optional...'}
                  className="w-full rounded-xl border border-slate-900/10 bg-well-light px-3.5 py-2.5 text-sm text-slate-900 dark:border-white/10 dark:bg-well-dark dark:text-white"
                />
              </div>
            </div>

            <div className="space-y-2 rounded-xl border border-slate-900/[0.07] bg-well-light/60 p-3.5 dark:border-white/[0.07] dark:bg-well-dark">
              <p className="text-xs font-semibold text-slate-700 dark:text-slate-200">
                {locale === 'zh' ? '文档权限设置' : 'Document Permissions'}
              </p>
              <label className="flex cursor-pointer items-center justify-between text-xs text-slate-600 dark:text-slate-300">
                <span>{locale === 'zh' ? '允许打印文档' : 'Allow printing'}</span>
                <input
                  type="checkbox"
                  checked={allowPrinting}
                  onChange={(e) => setAllowPrinting(e.target.checked)}
                  className="h-4 w-4 rounded text-blue-600"
                />
              </label>
              <label className="flex cursor-pointer items-center justify-between text-xs text-slate-600 dark:text-slate-300">
                <span>{locale === 'zh' ? '允许复制文字与图片' : 'Allow copying text & images'}</span>
                <input
                  type="checkbox"
                  checked={allowCopying}
                  onChange={(e) => setAllowCopying(e.target.checked)}
                  className="h-4 w-4 rounded text-blue-600"
                />
              </label>
              <label className="flex cursor-pointer items-center justify-between text-xs text-slate-600 dark:text-slate-300">
                <span>{locale === 'zh' ? '允许修改页面内容' : 'Allow modifying document'}</span>
                <input
                  type="checkbox"
                  checked={allowModifying}
                  onChange={(e) => setAllowModifying(e.target.checked)}
                  className="h-4 w-4 rounded text-blue-600"
                />
              </label>
            </div>

            <div className="space-y-2">
              <button
                type="button"
                disabled={busy || !userPassword.trim()}
                onClick={() => void handleEncryptPdf()}
                className="inline-flex w-full items-center justify-center gap-2 rounded-xl bg-emerald-600 px-4 py-3 text-sm font-semibold text-white shadow-sm hover:bg-emerald-700 disabled:opacity-50"
              >
                {busy ? <Loader2 className="h-4 w-4 animate-spin" /> : <Lock className="h-4 w-4" />}
                <span>{locale === 'zh' ? '加密并下载 PDF' : 'Encrypt & Download PDF'}</span>
              </button>
              <MobileSaveToVaultButton
                sourceToolId="pdf-sign-protect"
                disabled={busy || !userPassword.trim()}
                resetKey={`${file.name}-${userPassword}-${ownerPassword}-${allowPrinting}-${allowCopying}-${allowModifying}`}
                labelZh="加密并保存本地"
                labelEn="Encrypt & Save Local"
                className="w-full"
                getFiles={async () => {
                  const blob = await buildEncryptedPdfBlob();
                  if (!blob) return [];
                  return [{ blob, filename: `${getBaseName(file.name)}-protected.pdf` }];
                }}
              />
            </div>
          </div>
        </div>
      )}
    </div>
  );
}
