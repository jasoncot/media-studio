import { useEffect, useState } from 'react';
import type { BatchPage, NamedRecordPage } from '../../shared/batchDtos';
import type { ReviewApi } from './types';
export interface RecordOption { id: string; label: string }
export function RecordChoice({ label, value, options, onChange, empty = 'Choose…', disabled = false }: {
  label: string; value: string; options: RecordOption[]; onChange: (id: string) => void; empty?: string; disabled?: boolean
}) {
  const [search, setSearch] = useState('');
  const query = search.trim().toLowerCase();
  const visible = options.filter(item => item.id === value || `${item.label} ${item.id}`.toLowerCase().includes(query));
  const duplicates = new Set(options.filter((item, index) => options.findIndex(other => other.label === item.label) !== index).map(item => item.label));
  return <div className="record-select">
    <label>Search {label.toLowerCase()}<input type="search" value={search} disabled={disabled} onChange={event => setSearch(event.target.value)}/></label>
    <label>{label}<select value={value} disabled={disabled} onChange={event => onChange(event.target.value)}>
      <option value="">{empty}</option>
      {value && !options.some(item => item.id === value) && <option value={value}>Current selection · {value}</option>}
      {visible.map(item => <option key={item.id} value={item.id}>{item.label}{duplicates.has(item.label) ? ` · ${item.id}` : ''}</option>)}
    </select></label>
    {query && !visible.length && <p>No matching records.</p>}
  </div>;
}
export default function RecordSelect({ api, kind, label, value, onChange, empty, disabled }: {
  api: ReviewApi; kind: 'batches' | 'projects' | 'photographers'; label: string; value: string;
  onChange: (id: string) => void; empty?: string; disabled?: boolean
}) {
  const [options, setOptions] = useState<RecordOption[]>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [revision, reload] = useState(0);
  useEffect(() => {
    const controller = new AbortController(); setOptions([]); setStatus('loading');
    void (async () => {
      const records = new Map<string, RecordOption>(); let after: number | null = 0;
      const cursors = new Set<number>();
      while (after !== null) {
        if (cursors.has(after)) throw new Error('Repeated record page');
        cursors.add(after);
        if (kind === 'batches') {
          const page: BatchPage = await api.batches(controller.signal, after);
          for (const item of page.items) records.set(item.submissionId, {id:item.submissionId,label:`${item.name} · ${item.project.name} · ${item.photographer.name}`});
          after = page.nextAfter;
        } else {
          const page: NamedRecordPage = await api[kind](controller.signal, after);
          for (const item of page.items) records.set(item.id, {id:item.id,label:item.name});
          after = page.nextAfter;
        }
        if (controller.signal.aborted) return;
        if (after !== null && (!Number.isSafeInteger(after) || after < 0)) throw new Error('Invalid record page');
      }
      setOptions([...records.values()]); setStatus('ready');
    })().catch(() => { if (!controller.signal.aborted) setStatus('error'); });
    return () => controller.abort();
  }, [api, kind, revision]);
  return <>
    <RecordChoice label={label} value={value} options={options} onChange={onChange} empty={empty} disabled={disabled || status !== 'ready'}/>
    {status === 'loading' && <p role="status">Loading {label.toLowerCase()}…</p>}
    {status === 'error' && <p role="alert">Could not load {label.toLowerCase()}. <button type="button" onClick={() => reload(value => value + 1)}>Retry {label.toLowerCase()}</button></p>}
    {status === 'ready' && !options.length && <p>No existing records available.</p>}
  </>;
}
