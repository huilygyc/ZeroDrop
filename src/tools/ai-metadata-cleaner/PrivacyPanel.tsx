import type { AiMetadataReport } from '../../lib/aiMetadata';
import type { PrivacyMode } from '../../lib/pixelPrivacy';

export function ModePicker({ zh, mode, flatten, disabled, change }: {
  zh: boolean; mode: PrivacyMode; flatten: boolean; disabled: boolean;
  change: (mode: PrivacyMode, flatten: boolean) => void;
}) {
  const choices = [
    ['standard', '无损优先', 'Lossless first', '清除常规元数据，保留像素隐写。方向校正或不支持无损的格式会重编码。',
      'Strip metadata blocks. Pixel messages can remain. Orientation correction and some formats require re-encoding.'],
    ['deep', '深度清理', 'Deep', '清除已识别的 Alpha / RGB 隐写数据，保留透明背景。',
      'Also clear recognized Alpha / RGB payload bits while keeping the transparent background.'],
    ['strong', '强力清理', 'Strong', '处理整张图的 RGB 和透明度最低位，颜色、透明度可能轻微变化。',
      'Reset low bits throughout the image. Colors and transparency may change slightly.'],
  ] as const;
  const active = choices.find(c => c[0] === mode)!;
  return <fieldset disabled={disabled} className="min-w-0 space-y-2">
    <legend className="text-xs font-semibold">{zh ? '清理模式 · 应用于全部图片' : 'Cleaning mode · all images'}</legend>
    <div className="grid grid-cols-3 gap-1 rounded-xl bg-slate-500/10 p-1">
      {choices.map(c => <button type="button" key={c[0]} aria-pressed={mode === c[0]}
        onClick={() => change(c[0], false)}
        className={'rounded-lg px-1 py-2 text-xs font-semibold disabled:opacity-60 ' +
          (mode === c[0] ? 'bg-violet-600 text-white shadow-sm' : 'hover:bg-violet-500/10')}>
        {c[zh ? 1 : 2]}
      </button>)}
    </div>
    <p className="text-xs leading-relaxed text-slate-600 dark:text-slate-300">{active[zh ? 3 : 4]}
      {mode !== 'standard' && (zh
        ? ' 导出静态 8 位 PNG，移除 ICC 等附加信息，色彩和文件大小可能变化。'
        : ' Exports a static 8-bit PNG without ICC or extra data. Color and file size may change.')}
    </p>
    {mode === 'strong' && <label className="flex items-center gap-2 text-xs font-medium">
      <input type="checkbox" checked={flatten} onChange={e => change(mode, e.target.checked)} />
      {zh ? '用白底替换透明背景' : 'Replace transparency with white'}
    </label>}
  </fieldset>;
}

export function PrivacyReport({ before, after, zh, lossless }: {
  before: AiMetadataReport; after?: AiMetadataReport; zh: boolean; lossless?: boolean;
}) {
  const label = (cn: string, en: string) => zh ? cn : en;
  const unknown = label('未检测', 'Not scanned');
  const found = label('检出', 'Found');
  const absent = label('未检出', 'Not found');
  const rows: [string, (r: AiMetadataReport) => string][] = [
    [label('元数据块', 'Metadata blocks'), r => String(r.rawChunks.length)],
    ['EXIF / XMP', r => r.rawChunks.some(c => /exif|xmp/i.test(c.chunkType + c.key)) || r.exifTagCount ? found : absent],
    [label('正向提示词', 'Positive prompt'), r => r.positivePrompt ? found : absent],
    [label('负向提示词', 'Negative prompt'), r => r.negativePrompt ? found : absent],
    [label('生成参数', 'Parameters'), r => r.generationParams.length ? found : absent],
    [label('模型 / 种子', 'Model / seed'), r => r.generationParams.some(([k]) => /model|seed|checkpoint/i.test(k)) ? found : absent],
    [label('工作流', 'Workflow'), r => r.hasWorkflow ? found : absent],
    ['C2PA / AIGC', r => r.hasC2pa || r.hasAigcDeclaration ? found : absent],
    [label('已知隐写标记', 'Stealth markers'), r => !r.pixels ? unknown : r.pixels.signatures.map(s => s.split(' · ')[1]).join(' / ') || absent],
    [label('透明像素', 'Transparency'), r => !r.pixels ? unknown : r.pixels.transparent ? found : absent],
    [label('ICC 色彩配置', 'ICC profile'), r => r.format === 'avif' || r.format === 'other' ? unknown : r.container.icc ? found : absent],
    ['PNG pHYs', r => r.format !== 'png' ? '—' : r.container.physical ? found : absent],
  ];
  return <section className="overflow-hidden rounded-xl border border-slate-500/20 text-xs">
    <div className="flex flex-wrap items-center justify-between gap-2 bg-violet-500/10 px-3 py-3 font-semibold">
      <h3>{label('元数据检测报告', 'Metadata report')}</h3>
      {after && <span>{lossless ? label('像素未重编码', 'Original pixels') : label('已重编码', 'Re-encoded')}</span>}
    </div>
    <table className="w-full table-fixed text-left [overflow-wrap:anywhere]">
      <thead><tr><th className="w-[38%] p-2">{label('检测项', 'Check')}</th>
        <th className="p-2">{label('清理前', 'Before')}</th><th className="p-2">{label('清理后', 'After')}</th></tr></thead>
      <tbody>{rows.map(([name, get]) => {
        const old = get(before), next = after ? get(after) : '—';
        return <tr key={name} className="border-t border-slate-500/10">
          <th scope="row" className="p-2 font-medium">{name}</th><td className="p-2">{old}</td>
          <td className={'p-2 ' + (next === unknown || next.includes('Alpha') || next.includes('RGB') ? 'text-amber-600 dark:text-amber-400'
            : old !== next && after ? 'font-semibold text-teal-700 dark:text-teal-300' : '')}>{next}</td>
        </tr>;
      })}</tbody>
    </table>
    <div className="space-y-1 border-t border-slate-500/15 p-3 leading-relaxed">
      {!!before.pixels?.signatures.length && <p className="break-all font-mono">{before.pixels.signatures.join(', ')}</p>}
      {!before.pixels && <p className="text-amber-700 dark:text-amber-300">{label(
        '原图像素未检测。动画、超过 1677 万像素或无法解码的图片会跳过像素扫描。',
        'Original pixels not scanned. Animations, images above 16.7 MP or decoding failures skip this check.')}</p>}
      {after && <p className="font-semibold">{after.pixels?.signatures.length
        ? label('仍有隐写标记，建议切换深度或强力模式。', 'Stealth data remains. Try Deep or Strong.')
        : after.isClean ? label('复检未发现已知提示词、元数据块或隐写标记。', 'No recognized metadata blocks or stealth markers found on rescan.')
        : label('仍有元数据或未完成检测的项目，请查看上表。', 'Some data remains or checks were skipped. Review the table.')}</p>}
      <p>{label('隐写检测仅识别常见 NovelAI / Stealth PNGInfo 标记，不解析隐藏内容，无法保证清除未知隐写或水印。',
        'Only known NovelAI / Stealth PNGInfo markers are checked. Hidden text is not parsed. Unknown encodings and watermarks may remain.')}</p>
    </div>
  </section>;
}
