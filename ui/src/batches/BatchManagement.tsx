import { useEffect, useMemo, useState } from 'react';
import type { AnalysisJob, EntryListItem, Purpose } from '../../../shared/analysisDtos';
import { createReviewApi, ReviewApiError } from '../api';
import { useSession } from '../useSession';
import RunPanel from '../RunPanel';

export default function BatchManagement({ submissionId }: { submissionId: string }) {
  const session = useSession();
  const api = useMemo(() => createReviewApi(() => session.credential), [session.credential]);
  const [purpose, setPurpose] = useState<Purpose>('crop_review');
  const [selected, setSelected] = useState<EntryListItem | null>(null);
  const [search, setSearch] = useState('');
  const [items, setItems] = useState<EntryListItem[]>([]);
  const [revision, reload] = useState(0);
  const [cursor, setCursor] = useState(0);
  const [more, setMore] = useState<number | null>(null);
  const [error, setError] = useState('');
  const [jobId, setJobId] = useState('');
  const [jobStatus, setJobStatus] = useState('');
  const [currentJob, setCurrentJob] = useState<AnalysisJob | null>(null);
  useEffect(() => {
    const controller = new AbortController();
    setItems([]);
    setMore(null);
    setSelected(null);
    setError('');
    const timer = window.setTimeout(
      () => {
        void api
          .entries({ submissionId, purpose, queue: 'all', search }, controller.signal, cursor)
          .then((page) => {
            if (controller.signal.aborted) return;
            setItems(page.items.filter((item): item is EntryListItem => item.status === 'available'));
            setMore(page.nextAfter);
          })
          .catch(() => {
            if (!controller.signal.aborted) setError('Could not load individual images.');
          });
      },
      search ? 250 : 0
    );
    return () => {
      controller.abort();
      window.clearTimeout(timer);
    };
  }, [api, submissionId, purpose, search, revision, cursor]);
  useEffect(() => {
    if (!jobId || !session.credential) return;
    let controller: AbortController | undefined,
      timer: number | undefined,
      closed = false,
      first = true;
    const poll = async (): Promise<void> => {
      if (closed) return;
      if (first || document.visibilityState === 'visible') {
        first = false;
        controller = new AbortController();
        try {
          const job = await api.job(jobId, controller.signal);
          if (closed || controller.signal.aborted) return;
          setCurrentJob(job);
          setJobStatus(`${job.state} · ${job.counts.entries} entries${job.reasonCode ? ' · ' + job.reasonCode : ''}`);
          if (['completed', 'completed_with_issues', 'cancelled', 'withdrawn', 'interrupted'].includes(job.state))
            return;
        } catch (error) {
          if (closed || controller.signal.aborted) return;
          if (error instanceof ReviewApiError && (error.status === 401 || error.status === 403)) {
            session.refuse();
            return;
          }
          setJobStatus('Job status could not refresh; retrying.');
        }
      }
      timer = window.setTimeout(() => {
        void poll();
      }, 3000);
    };
    void poll();
    return () => {
      closed = true;
      controller?.abort();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [api, jobId, session.credential]);

  return (
    <section className="batch-management">
      <label>
        Purpose
        <select
          value={purpose}
          onChange={(event) => {
            setPurpose(event.target.value as Purpose);
            setCursor(0);
          }}
        >
          <option value="crop_review">Crop review</option>
          <option value="exclusion_review">Exclusion review</option>
        </select>
      </label>
      <label>
        Search authorized images
        <input
          type="search"
          value={search}
          onChange={(event) => {
            setSearch(event.target.value);
            setCursor(0);
          }}
        />
      </label>
      <label>
        Individual image
        <select
          value={selected?.entryId ?? ''}
          onChange={(event) => setSelected(items.find((row) => row.entryId === event.target.value) ?? null)}
        >
          <option value="">Choose an authorized image</option>
          {items.map((item) => (
            <option key={item.entryId} value={item.entryId}>
              {item.displayName}
            </option>
          ))}
        </select>
      </label>
      {more !== null && <button onClick={() => setCursor(more)}>Next images</button>}
      {cursor > 0 && <button onClick={() => setCursor(0)}>First images</button>}
      {error && <p role="alert">{error}</p>}
      <RunPanel
        onGranted={() => reload((value) => value + 1)}
        fixedSubmission={submissionId}
        api={api}
        selected={selected}
        purposes={[purpose]}
        onRevoked={() => {
          setSelected(null);
          reload((value) => value + 1);
        }}
        onStarted={(id) => {
          setJobId(id);
          setCurrentJob(null);
          setJobStatus('queued');
        }}
      />
      {jobStatus && (
        <p role="status">
          Job {jobId.slice(0, 8)}: {jobStatus}
        </p>
      )}
      {currentJob?.id === jobId && currentJob.outcomes && (
        <details open>
          <summary>Entry outcomes</summary>
          <ul>
            {currentJob.outcomes.map((item) => (
              <li key={item.ordinal}>
                {item.entryId}: {item.state}
                {item.completeness ? ' · ' + item.completeness : ''}
                {item.reasonCodes.length ? ' · ' + item.reasonCodes.join(', ') : ''}
                {item.prepared && item.state === 'failed' ? ' · Prepared preview available for manual review.' : ''}
              </li>
            ))}
          </ul>
          {currentJob.nextOutcomeAfter !== null && currentJob.nextOutcomeAfter !== undefined && (
            <button
              onClick={() => {
                const id = jobId;
                void api
                  .job(id, undefined, currentJob.nextOutcomeAfter!)
                  .then((next) =>
                    setCurrentJob((previous) =>
                      previous?.id === id
                        ? { ...next, outcomes: [...(previous.outcomes ?? []), ...(next.outcomes ?? [])] }
                        : previous
                    )
                  )
                  .catch(() => setJobStatus('Could not load more entry outcomes.'));
              }}
            >
              Load more entry outcomes
            </button>
          )}
        </details>
      )}
    </section>
  );
}
