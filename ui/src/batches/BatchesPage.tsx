import { useEffect, useState } from 'react';
import Problem from '../Problem';
import type { BatchSummary } from '../../../shared/batchDtos';
import { describeError } from '../messages';
import type { Message } from '../messages';
import { ReviewApiError } from '../request';
import { routeHash } from '../route';
import type { StudioApi } from '../studioApi';
import { actionLabel, stageLine, stageOf } from './nextAction';

// Every batch, newest first, with where it is and its next action (US-100 §3).
export default function BatchesPage({ api, onUnauthorized }: { api: StudioApi; onUnauthorized?: () => void }): React.JSX.Element {
  const [items, setItems] = useState<BatchSummary[]>([]); const [nextAfter, setNextAfter] = useState<number | null>(null);
  const [loading, setLoading] = useState(true); const [error, setError] = useState<Message | null>(null); const [reload, setReload] = useState(0);
  const fail = (value: unknown): void => {
    if (value instanceof ReviewApiError && (value.status === 401 || value.status === 403)) { onUnauthorized?.(); return; }
    setError(describeError(value));
  };
  useEffect(() => {
    const controller = new AbortController(); setLoading(true); setError(null);
    api.batches(0, controller.signal).then(page => { setItems(page.items); setNextAfter(page.nextAfter); }, value => { if (!controller.signal.aborted) fail(value); }).finally(() => { if (!controller.signal.aborted) setLoading(false); });
    return () => controller.abort();
  }, [api, reload]);
  async function more(): Promise<void> {
    if (nextAfter === null || loading) return;
    setLoading(true);
    try { const page = await api.batches(nextAfter); setItems(previous => [...previous, ...page.items]); setNextAfter(page.nextAfter); } catch (value) { fail(value); } finally { setLoading(false); }
  }
  return <section className="batches-page">
    <div className="page-heading"><h1>Batches</h1><a className="button-link" href={routeHash({ page: 'batch', submissionId: null })}>+ New batch</a></div>
    {error && <Problem message={error}><button onClick={() => setReload(value => value + 1)}>Retry</button></Problem>}
    {!loading && !error && items.length === 0 && <p>No batches yet. Start with <a href="#/batches/new">a new batch</a>: one ZIP of photos from one photographer for one project.</p>}
    <ul className="batch-list">{items.map(item => {
      const stage = stageOf(item), label = actionLabel(stage, item);
      return <li key={item.submissionId} className="batch-row">
        <span className="batch-who">{item.project.name} · {item.photographer.name}</span>
        <span className="batch-name">{item.name}</span>
        <span className="batch-stage">{stageLine(item, stage)}</span>
        <a className="button-link" href={routeHash({ page: 'batch', submissionId: item.submissionId })}>{label ?? 'Details'}</a>
      </li>;
    })}</ul>
    {nextAfter !== null && <button disabled={loading} onClick={() => void more()}>Load more</button>}
  </section>;
}
