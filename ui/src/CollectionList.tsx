import { useEffect, useRef, useState } from 'react';
import type { EntryFilter, EntryListItem, Purpose } from '../../shared/analysisDtos';
import type { ReviewApi } from './types';

interface Props { api: ReviewApi; purpose: Purpose; onPurpose: (purpose: Purpose) => void; onSelect: (item: EntryListItem) => void; activeId: string | null; initialSubmissionId?: string }
export default function CollectionList({ api, purpose, onPurpose, onSelect, activeId, initialSubmissionId = '' }: Props): React.JSX.Element {
  const [nextAfter,setNextAfter] = useState<number|null>(null); const [reload,setReload] = useState(0);
  const [loadingMore,setLoadingMore] = useState(false); const scopeRef = useRef('');
  const [submissionId, setSubmissionId] = useState(initialSubmissionId); const [projectId, setProjectId] = useState(''); const [photographerId, setPhotographerId] = useState(''); const [items, setItems] = useState<EntryListItem[]>([]); const [error, setError] = useState('');
  scopeRef.current = JSON.stringify([purpose,submissionId,projectId,photographerId,reload]);
  useEffect(() => { const controller = new AbortController(); const filter: EntryFilter = { purpose, ...(submissionId ? { submissionId } : {}), ...(projectId ? { projectId } : {}), ...(photographerId ? { photographerId } : {}) }; void api.entries(filter, controller.signal).then(page => { setNextAfter(page.nextAfter); setItems(page.items.filter((item): item is EntryListItem => item.status === 'available')); setError(''); }).catch(() => { if (!controller.signal.aborted) setError('Could not load this collection.'); }); return () => controller.abort(); }, [api, purpose, submissionId, projectId, photographerId, reload]);
  async function more(): Promise<void> { if (nextAfter === null || loadingMore) return; const scope = scopeRef.current; setLoadingMore(true); try { const page = await api.entries({purpose,...(submissionId?{submissionId}:{}),...(projectId?{projectId}:{}),...(photographerId?{photographerId}:{})},undefined,nextAfter); if (scope !== scopeRef.current) return; setItems(values => [...values,...page.items.filter((item): item is EntryListItem => item.status === 'available')]); setNextAfter(page.nextAfter); } catch { if (scope === scopeRef.current) setError('Could not load the next page.'); } finally { setLoadingMore(false); } }
  return <aside className="collection-list" aria-label="Collection filters">
    <h2>Collections</h2><button onClick={() => setReload(value => value+1)}>Refresh collection</button>
    <label>Purpose<select value={purpose} onChange={event => onPurpose(event.target.value as Purpose)}><option value="crop_review">Crop review</option><option value="exclusion_review">Exclusion review</option></select></label>
    <label>Submission ID<input value={submissionId} onChange={event => setSubmissionId(event.target.value)} /></label>
    <label>Project ID<input value={projectId} onChange={event => setProjectId(event.target.value)} /></label>
    <label>Photographer ID<input value={photographerId} onChange={event => setPhotographerId(event.target.value)} /></label>
    {error && <p role="alert">{error}</p>}
    <ul>{items.map(item => <li key={item.entryId}><button className={activeId === item.entryId ? 'selected' : ''} onClick={() => onSelect(item)}><span>{item.displayName || 'Image'}</span><small>{item.reviewState} review · {item.renderState} render</small>{item.hasNewProposals && <small>New proposals available</small>}</button></li>)}</ul>
    {nextAfter !== null && <button disabled={loadingMore} onClick={() => void more()}>Load more images</button>}
  </aside>;
}
