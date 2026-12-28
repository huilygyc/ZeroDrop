import { useLayoutEffect, useRef, useState } from 'react';
import { FileDown, FileUp, Plus, X } from 'lucide-react';
import type { StepRule, WorkflowStep } from '../../lib/batchImageWorkflow';
import { decodeWorkflow, encodeWorkflow, formats } from '../../lib/workflowPlan';
import { downloadBlob, sanitizeFilename } from '../../lib/format';
import { clipName } from '../../lib/localSave';

const input = 'min-w-0 rounded-lg border border-slate-500/20 bg-white px-2 py-1.5 text-xs dark:bg-[#13151A]';
const button = 'inline-flex items-center gap-1.5 rounded-lg px-2 py-1.5 text-xs font-semibold text-violet-700 hover:bg-violet-500/10 disabled:opacity-40 dark:text-violet-300';

export function WorkflowFiles({ name, steps, disabled, zh, apply }: {
  name: string; steps: WorkflowStep[]; disabled: boolean; zh: boolean;
  apply: (imported: ReturnType<typeof decodeWorkflow>) => void;
}) {
  const ref = useRef<HTMLInputElement>(null);
  const [imported, setImported] = useState<ReturnType<typeof decodeWorkflow> | null>(null);
  const [error, setError] = useState('');
  const [exporting, setExporting] = useState(false);
  const [includeText, setIncludeText] = useState(false);
  const readId = useRef(0);
  // Revoke consent before displaying any edits to the reviewed workflow.
  useLayoutEffect(() => {
    setExporting(false);
    setIncludeText(false);
    setImported(null);
    setError('');
    return () => { readId.current++; };
  }, [name, steps]);

  const hasText = steps.some(s => s.type === 'watermark' || s.type === 'rename');
  const read = async (file: File) => {
    const id = ++readId.current;
    setImported(null);
    setExporting(false);
    setError('');
    try {
      if (file.size > 262144) throw Error();
      const text = await new Promise<string>((resolve, reject) => {
        const reader = new FileReader();
        reader.onerror = reject;
        reader.onload = () => resolve(String(reader.result));
        reader.readAsText(file);
      });
      if (id === readId.current) setImported(decodeWorkflow(text));
    } catch {
      if (id !== readId.current) return;
      setError(zh ? '无法导入。请使用有效的 ZeroDrop 流程 JSON（版本 1，最多 100 步、256 KB）。'
        : 'Use a valid ZeroDrop workflow JSON (version 1, up to 100 steps and 256 KB).');
    }
  };
  function save() {
    const safe = steps.map(s => {
      if (includeText) return s;
      if (s.type === 'watermark') return { ...s, text: '', enabled: false };
      if (s.type === 'rename') return { ...s, prefix: '', suffix: '', template: '{name}_{index:02}' };
      return s;
    });
    const json = encodeWorkflow(name, safe);
    const blob = new Blob([json], { type: 'application/json' });
    try {
      decodeWorkflow(json);
      if (blob.size > 262144) throw Error();
    } catch {
      setError(zh ? '请检查参数、名称长度和步骤数量，导出上限为 100 步、256 KB。' : 'Check values and name length. Limit: 100 steps, 256 KB.');
      return;
    }
    const stem = clipName(sanitizeFilename(name.trim() || 'ZeroDrop'), 96).replace(/[. ]+$/, '') || 'ZeroDrop';
    downloadBlob(blob, `${stem}.workflow.json`);
    setExporting(false);
    setError('');
  }
  return <fieldset disabled={disabled} className="mt-3 min-w-0 border-t border-slate-500/15 pt-2">
    <div className="flex flex-wrap items-center gap-1">
      <button type="button" className={button} onClick={() => ref.current?.click()}>
        <FileUp size={15}/>{zh ? '导入流程' : 'Import flow'}
      </button>
      <button type="button" className={button} disabled={!steps.length} onClick={() => {
        readId.current++;
        setImported(null); setError(''); setIncludeText(false); setExporting(true);
      }}><FileDown size={15}/>{zh ? '导出流程' : 'Export flow'}</button>
      <span className="ml-auto text-[11px] text-slate-500 dark:text-slate-400">{zh ? '仅分享设置，不含图片' : 'Settings only · no images'}</span>
    </div>
    {imported && <div className="mt-2 flex flex-wrap items-center gap-2 rounded-xl bg-violet-500/10 p-3 text-xs">
      <strong className="break-all">
        {imported.name.trim() || (zh ? '未命名流程' : 'Untitled')} · {imported.steps.length}{' '}
        {zh ? '步' : imported.steps.length === 1 ? 'step' : 'steps'}
      </strong>
      <span>{zh ? '替换当前编辑内容，已保存的流程不受影响。' : 'Replace current settings. Saved workflows are unchanged.'}</span>
      <button type="button" className={button} onClick={() => { apply(imported); setImported(null); }}>{zh ? '载入流程' : 'Load workflow'}</button>
      <button type="button" className={button} onClick={() => setImported(null)}>{zh ? '取消' : 'Cancel'}</button>
    </div>}
    {exporting && <div className="mt-2 space-y-1 rounded-xl bg-violet-500/10 p-3 text-xs">
      <strong className="block break-all">
        {name.trim() || 'ZeroDrop'} · {steps.length} {zh ? '步' : steps.length === 1 ? 'step' : 'steps'}
      </strong>
      <p>{zh ? '包含流程名称、步骤顺序、开关、参数和执行条件。' : 'Includes the workflow name, order, switches, settings and conditions.'}</p>
      {hasText && <label className="flex items-center gap-2 py-1">
        <input type="checkbox" checked={includeText} onChange={e => setIncludeText(e.target.checked)}/>
        {zh ? '包含水印文字和命名规则（默认清空并禁用文字水印，重置命名内容）' :
          'Include watermark and naming text. Otherwise text watermarks are cleared and disabled, and names reset.'}
      </label>}
      <button type="button" className={button} onClick={save}>{zh ? '下载 JSON' : 'Download JSON'}</button>
      <button type="button" className={button} onClick={() => setExporting(false)}>{zh ? '取消' : 'Cancel'}</button>
    </div>}
    {error && <p role="alert" className="mt-2 text-xs text-rose-600 dark:text-rose-400">{error}</p>}
    <input hidden type="file" accept=".json,application/json" ref={ref} onChange={e => {
      const file = e.target.files?.[0]; e.target.value = ''; if (file) void read(file);
    }}/>
  </fieldset>;
}

const fields = {
  size: ['文件大小', 'File size'], width: ['宽度', 'Width'], height: ['高度', 'Height'],
  edge: ['最长边', 'Long edge'], format: ['格式', 'Format'],
};
function initial(field: StepRule['field']): StepRule {
  return field === 'format' ? { field, op: 'is', value: 'png' }
    : { field, op: 'gt', value: field === 'size' ? 2 : 1920 };
}

export function Conditions({ rules = [], zh, count, change }: {
  rules?: StepRule[]; zh: boolean; count: string; change: (rules: StepRule[]) => void;
}) {
  function replace(i: number, next: StepRule) {
    change(rules.map((r, index) => index === i ? next : r));
  }
  return <div className="mt-3 space-y-2 border-t border-slate-500/15 pt-2">
    <div className="flex flex-wrap items-center justify-between gap-1 text-xs">
      <span className="font-semibold">{zh ? '执行条件' : 'Run when'} · {rules.length ?
        (zh ? '原图满足全部条件' : 'Original meets all') : (zh ? '所有图片' : 'All images')}</span>
      {count && <span className="text-violet-600 dark:text-violet-300">{zh ? '匹配 ' : 'Matches '}{count}</span>}
    </div>
    {rules.map((rule, i) => <div key={i} className="flex flex-wrap items-center gap-1">
      <select aria-label={zh ? '条件属性' : 'Property'} className={input + ' flex-1'} value={rule.field}
        onChange={e => replace(i, initial(e.target.value as StepRule['field']))}>
        {Object.entries(fields).map(([k,v]) => <option value={k} key={k}>{v[zh ? 0 : 1]}</option>)}
      </select>
      <select aria-label={zh ? '比较方式' : 'Operator'} className={input} value={rule.op}
        onChange={e => replace(i, { ...rule, op: e.target.value } as StepRule)}>
        {rule.field === 'format' ? <>
          <option value="is">{zh ? '是' : 'Is'}</option><option value="not">{zh ? '不是' : 'Is not'}</option>
        </> : <>
          <option value="gt">&gt;</option><option value="lt">&lt;</option><option value="eq">=</option>
        </>}
      </select>
      {rule.field === 'format' ? <select className={input} aria-label={zh ? '输入格式' : 'Input format'} value={rule.value}
        onChange={e => replace(i, { ...rule, value: e.target.value })}>
        {formats.map(f => <option value={f} key={f}>{f.toUpperCase()}</option>)}
      </select> : <label className="flex items-center gap-1 text-[11px]">
        <input type="number" min={0} max={1000000} step={rule.field === 'size' ? 'any' : 1}
          aria-label={zh ? '条件数值' : 'Threshold'} value={Number.isFinite(rule.value) ? rule.value : 0} className={input + ' w-[74px]'}
          onChange={e => {
            const raw = e.target.value;
            const parsed = raw === '' ? 0 : Number(raw);
            if (!Number.isFinite(parsed)) return;
            replace(i, { ...rule, value: Math.min(1000000, Math.max(0, parsed)) });
          }}/>
        {rule.field === 'size' ? 'MB' : 'px'}
      </label>}
      <button type="button" className="rounded p-1 hover:text-rose-500" aria-label={zh ? '移除条件' : 'Remove condition'}
        onClick={() => change(rules.filter((_, j) => i !== j))}><X size={14}/></button>
    </div>)}
    {rules.length < 6 && <button type="button" className={button} onClick={() => change([...rules, initial('size')])}>
      <Plus size={14}/>{zh ? '添加条件' : 'Add condition'}
    </button>}
  </div>;
}
