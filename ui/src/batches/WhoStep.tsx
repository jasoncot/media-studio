import { useEffect, useState } from 'react';
import Problem from '../Problem';
import type { NamedRecord, NamedRecordPage } from '../../../shared/batchDtos';
import { describeError } from '../messages';
import type { Message } from '../messages';
import type { StudioApi } from '../studioApi';
import { useStepKey } from './stepKeys';

export const MAX_ZIP_BYTES = 1_000_000_000;
const MAX_LIST_PAGES = 20;
export interface BatchPick { photographerId: string; projectId: string; name: string; file: File }
export const limitSentence = (bytes: number): string => `This ZIP is ${bytes.toLocaleString('en-US')} bytes; the limit is 1,000,000,000 bytes (1 GB).`;

async function loadAll(load: (after: number) => Promise<NamedRecordPage>): Promise<NamedRecord[]> {
  const items: NamedRecord[] = []; let after: number | null = 0;
  for (let page = 0; after !== null && page < MAX_LIST_PAGES; page++) { const result = await load(after); items.push(...result.items); after = result.nextAfter; }
  return items;
}

// Choose an existing record or create one inline ("+ New").
function RecordPicker({ label, items, value, onChange, onCreate }: { label: string; items: NamedRecord[]; value: string; onChange: (id: string) => void; onCreate: (name: string) => Promise<void> }): React.JSX.Element {
  const [adding, setAdding] = useState(false); const [name, setName] = useState(''); const [busy, setBusy] = useState(false);
  async function create(): Promise<void> { setBusy(true); try { await onCreate(name.trim()); setAdding(false); setName(''); } finally { setBusy(false); } }
  return <div className="record-picker">
    <label>{label}<select value={value} onChange={event => onChange(event.target.value)}><option value="">Choose…</option>{items.map(item => <option key={item.id} value={item.id}>{item.name}</option>)}</select></label>
    {adding
      ? <span className="inline-new"><label>New {label.toLowerCase()} name<input value={name} maxLength={128} onChange={event => setName(event.target.value)} /></label><button disabled={!name.trim() || busy} onClick={() => void create()}>Add</button><button onClick={() => setAdding(false)}>Cancel</button></span>
      : <button onClick={() => setAdding(true)}>+ New {label.toLowerCase()}</button>}
  </div>;
}

// Step 1: who took the photos, for which project, and which ZIP (US-100 §3).
export default function WhoStep({ api, busy, onStart, onError }: { api: StudioApi; busy: boolean; onStart: (pick: BatchPick) => void; onError: (error: unknown) => void }): React.JSX.Element {
  const [photographers, setPhotographers] = useState<NamedRecord[]>([]); const [projects, setProjects] = useState<NamedRecord[]>([]);
  const [photographerId, setPhotographerId] = useState(''); const [projectId, setProjectId] = useState('');
  const [file, setFile] = useState<File | null>(null); const [name, setName] = useState(''); const [problem, setProblem] = useState<Message | null>(null);
  const photographerKey = useStepKey('photographer'), projectKey = useStepKey('project');
  useEffect(() => {
    let closed = false;
    Promise.all([loadAll(after => api.photographers(after)), loadAll(after => api.projects(after))])
      .then(([people, work]) => { if (!closed) { setPhotographers(people); setProjects(work); } }, error => { if (!closed) onError(error); });
    return () => { closed = true; };
  }, [api, onError]);
  async function createPhotographer(value: string): Promise<void> {
    try { const record = await api.createPhotographer(value, photographerKey.key); photographerKey.renew(); setPhotographers(items => [...items, record]); setPhotographerId(record.id); } catch (error) { setProblem(describeError(error)); onError(error); }
  }
  async function createProject(value: string): Promise<void> {
    try { const record = await api.createProject(value, projectKey.key); projectKey.renew(); setProjects(items => [...items, record]); setProjectId(record.id); } catch (error) { setProblem(describeError(error)); onError(error); }
  }
  function choose(next: File | null): void {
    setFile(next); setProblem(null);
    if (!next) return;
    if (next.size > MAX_ZIP_BYTES) { setProblem({ text: limitSentence(next.size), action: 'Split the photos into smaller ZIPs' }); return; }
    setName(current => (current && file && current !== file.name.replace(/\.zip$/i, '') ? current : next.name.replace(/\.zip$/i, '')));
  }
  const tooBig = file !== null && file.size > MAX_ZIP_BYTES;
  const ready = Boolean(photographerId && projectId && name.trim() && file) && !tooBig && !busy;
  return <div className="step-body">
    <RecordPicker label="Photographer" items={photographers} value={photographerId} onChange={setPhotographerId} onCreate={createPhotographer} />
    <RecordPicker label="Project" items={projects} value={projectId} onChange={setProjectId} onCreate={createProject} />
    <label>ZIP file<input type="file" accept=".zip,application/zip" onChange={event => choose(event.target.files?.[0] ?? null)} /></label>
    <label>Batch name<input value={name} maxLength={128} onChange={event => setName(event.target.value)} /></label>
    <p className="hint">One ZIP of up to 1,000,000,000 bytes (1 GB).</p>
    {problem && <Problem message={problem} />}
    <button className="primary" disabled={!ready} onClick={() => { if (ready && file) onStart({ photographerId, projectId, name: name.trim(), file }); }}>{busy ? 'Starting…' : 'Start upload'}</button>
  </div>;
}
