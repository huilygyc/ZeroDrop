import type { AiMetadataReport } from '../../lib/aiMetadata';
import type { PrivacyMode } from '../../lib/pixelPrivacy';

export function ModePicker({
  zh,
  mode,
  flatten,
  disabled,
  change,
}: {
  zh: boolean;
  mode: PrivacyMode;
  flatten: boolean;
  disabled: boolean;
  change: (mode: PrivacyMode, flatten: boolean) => void;
}) {
  const choices = [
    [
      'standard',
      '无损优先',
      'Lossless first',
      '清除常规元数据，保留像素隐写。方向校正或不支持无损的格式会重编码。',
      'Strip metadata blocks. Pixel messages can remain. Orientation correction and some formats require re-encoding.',
    ],
    [
      'deep',
      '深度清理',
      'Deep',
      '清除已识别的 Alpha / RGB 隐写数据并保留透明背景；未检出隐写且方向正常时保持无损剥离。',
      'Clear recognized Alpha / RGB stealth payloads while keeping transparency. Stays lossless when no markers or rotation are found.',
    ],
    [
      'strong',
      '强力清理',
      'Strong',
      '处理整张图的 RGB 和透明度最低位，颜色、透明度可能轻微变化。',
      'Reset low bits throughout the image. Colors and transparency may change slightly.',
    ],
  ] as const;
  const active = choices.find((c) => c[0] === mode)!;
  return (
    <fieldset disabled={disabled} className="min-w-0 space-y-2">
      <legend className="text-xs font-semibold">
        {zh ? '清理模式 · 应用于全部图片' : 'Cleaning mode · all images'}
      </legend>
      <div className="grid grid-cols-3 gap-1 rounded-xl bg-slate-500/10 p-1">
        {choices.map((c) => (
          <button
            type="button"
            key={c[0]}
            aria-pressed={mode === c[0]}
            onClick={() => change(c[0], c[0] === 'strong' ? flatten : false)}
            className={
              'rounded-lg px-1 py-2 text-xs font-semibold disabled:opacity-60 ' +
              (mode === c[0] ? 'bg-violet-600 text-white shadow-sm' : 'hover:bg-violet-500/10')
            }
          >
            {c[zh ? 1 : 2]}
          </button>
        ))}
      </div>
      <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">
        {active[zh ? 3 : 4]}
        {mode === 'deep' &&
          (zh
            ? ' 仅在清除隐写或校正方向时导出静态 8 位 PNG（会移除 ICC 等附加信息）。'
            : ' Exports a static 8-bit PNG (without ICC) only when clearing stealth data or baking orientation.')}
        {mode === 'strong' &&
          (zh
            ? ' 导出静态 8 位 PNG，移除 ICC 等附加信息，色彩和文件大小可能变化。'
            : ' Exports a static 8-bit PNG without ICC or extra data. Color and file size may change.')}
      </p>
      {mode === 'strong' && (
        <label className="flex items-center gap-2 text-xs font-medium">
          <input
            type="checkbox"
            checked={flatten}
            onChange={(e) => change(mode, e.target.checked)}
          />
          {zh ? '用白底替换透明背景' : 'Replace transparency with white'}
        </label>
      )}
    </fieldset>
  );
}

type ReportRowKind = 'privacy-count' | 'privacy-flag' | 'privacy-stego' | 'attribute';

export function PrivacyReport({
  before,
  after,
  zh,
  lossless,
  stale = false,
}: {
  before: AiMetadataReport;
  after?: AiMetadataReport;
  zh: boolean;
  lossless?: boolean;
  stale?: boolean;
}) {
  const label = (cn: string, en: string) => (zh ? cn : en);
  const unknown = label('未检测', 'Not scanned');
  const found = label('检出', 'Found');
  const absent = label('未检出', 'Not found');

  const formatStego = (r: AiMetadataReport) => {
    if (!r.pixels) return unknown;
    const channels = Array.from(
      new Set(r.pixels.signatures.map((s) => s.split(' · ')[1]).filter(Boolean))
    );
    return channels.join(' / ') || absent;
  };

  const rows: Array<[string, (r: AiMetadataReport) => string, ReportRowKind]> = [
    [label('元数据块', 'Metadata blocks'), (r) => String(r.rawChunks.length), 'privacy-count'],
    [
      'EXIF / XMP',
      (r) =>
        r.rawChunks.some((c) => /exif|xmp/i.test(c.chunkType + c.key)) || r.exifTagCount
          ? found
          : absent,
      'privacy-flag',
    ],
    [label('正向提示词', 'Positive prompt'), (r) => (r.positivePrompt ? found : absent), 'privacy-flag'],
    [label('负向提示词', 'Negative prompt'), (r) => (r.negativePrompt ? found : absent), 'privacy-flag'],
    [label('生成参数', 'Parameters'), (r) => (r.generationParams.length ? found : absent), 'privacy-flag'],
    [
      label('模型 / 种子', 'Model / seed'),
      (r) =>
        r.generationParams.some(([k]) => /model|seed|checkpoint/i.test(k)) ? found : absent,
      'privacy-flag',
    ],
    [label('工作流', 'Workflow'), (r) => (r.hasWorkflow ? found : absent), 'privacy-flag'],
    [
      'C2PA / AIGC',
      (r) => (r.hasC2pa || r.hasAigcDeclaration ? found : absent),
      'privacy-flag',
    ],
    [label('已知隐写标记', 'Stealth markers'), formatStego, 'privacy-stego'],
    [
      label('透明像素', 'Transparency'),
      (r) => (!r.pixels ? unknown : r.pixels.transparent ? found : absent),
      'attribute',
    ],
    [
      label('ICC 色彩配置', 'ICC profile'),
      (r) =>
        r.format === 'avif' || r.format === 'other'
          ? unknown
          : r.container.icc
            ? found
            : absent,
      'attribute',
    ],
    [
      'PNG pHYs',
      (r) => (r.format !== 'png' ? '—' : r.container.physical ? found : absent),
      'attribute',
    ],
  ];

  const getAfterCellClass = (oldVal: string, nextVal: string, kind: ReportRowKind): string => {
    if (!after) return '';
    if (nextVal === unknown) return 'text-amber-600 dark:text-amber-400';
    if (kind === 'attribute') {
      return 'text-slate-600 dark:text-slate-300';
    }
    const stillPresent =
      kind === 'privacy-count'
        ? Number(nextVal) > 0
        : kind === 'privacy-stego'
          ? nextVal !== absent
          : nextVal === found;
    if (stillPresent) {
      return 'font-semibold text-amber-600 dark:text-amber-400';
    }
    if (oldVal !== nextVal) {
      return 'font-semibold text-teal-700 dark:text-teal-300';
    }
    return '';
  };

  return (
    <section className="overflow-hidden rounded-xl border border-slate-500/20 text-xs">
      <div className="flex flex-wrap items-center justify-between gap-2 bg-violet-500/10 px-3 py-3 font-semibold">
        <h3>{label('元数据检测报告', 'Metadata report')}</h3>
        <div className="flex flex-wrap items-center gap-1.5">
          {after && stale && (
            <span className="rounded-md bg-amber-500/20 px-1.5 py-0.5 text-[10px] font-semibold text-amber-800 dark:text-amber-300">
              {label('旧模式结果', 'Previous mode')}
            </span>
          )}
          {after && (
            <span>
              {lossless ? label('像素未重编码', 'Original pixels') : label('已重编码', 'Re-encoded')}
            </span>
          )}
        </div>
      </div>
      <table className="w-full table-fixed break-words text-left">
        <thead>
          <tr>
            <th className="w-[38%] p-2">{label('检测项', 'Check')}</th>
            <th className="p-2">{label('清理前', 'Before')}</th>
            <th className="p-2">{label('清理后', 'After')}</th>
          </tr>
        </thead>
        <tbody>
          {rows.map(([name, get, kind]) => {
            const old = get(before);
            const next = after ? get(after) : '—';
            return (
              <tr key={name} className="border-t border-slate-500/10">
                <th scope="row" className="break-words p-2 font-medium">
                  {name}
                </th>
                <td className="break-words p-2">{old}</td>
                <td className={`break-words p-2 ${getAfterCellClass(old, next, kind)}`}>{next}</td>
              </tr>
            );
          })}
        </tbody>
      </table>
      <div className="space-y-1 border-t border-slate-500/15 p-3 leading-relaxed">
        {!!before.pixels?.signatures.length && (
          <p className="break-all font-mono">{before.pixels.signatures.join(', ')}</p>
        )}
        {!before.pixels && (
          <p className="text-amber-700 dark:text-amber-300">
            {label(
              '原图像素未检测。动画、超过 1677 万像素或无法解码的图片会跳过像素扫描。',
              'Original pixels not scanned. Animations, images above 16.7 MP or decoding failures skip this check.'
            )}
          </p>
        )}
        {after && (
          <p className="font-semibold">
            {after.pixels?.signatures.length
              ? label('仍有隐写标记，建议切换深度或强力模式。', 'Stealth data remains. Try Deep or Strong.')
              : after.isClean
                ? label(
                    '复检未发现已知提示词、元数据块或隐写标记。',
                    'No recognized metadata blocks or stealth markers found on rescan.'
                  )
                : label(
                    '仍有元数据或未完成检测的项目，请查看上表。',
                    'Some data remains or checks were skipped. Review the table.'
                  )}
          </p>
        )}
        <p>
          {label(
            '隐写检测仅识别常见 NovelAI / Stealth PNGInfo 标记，不解析隐藏内容，无法保证清除未知隐写或水印。',
            'Only known NovelAI / Stealth PNGInfo markers are checked. Hidden text is not parsed. Unknown encodings and watermarks may remain.'
          )}
        </p>
      </div>
    </section>
  );
}
