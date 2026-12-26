import { useCallback, useEffect, useRef, useState } from 'react';
import BatchManagement from './BatchManagement';
import Problem from '../Problem';
import type { PropsWithChildren } from 'react';
import type { BatchSummary } from '../../../shared/batchDtos';
import { formatBytes } from '../format';
import { describeError } from '../messages';
import type { Message } from '../messages';
import { ReviewApiError } from '../request';
import type { Route } from '../route';
import type { StudioApi } from '../studioApi';
import AnalyseStep, { AuthorizeForm, PURPOSE_LABELS, useAnalysisFlow } from './AnalyseStep';
import ImportStep from './ImportStep';
import { stageOf } from './nextAction';
import type { Stage } from './nextAction';
import UploadStep, { useUploadFlow } from './UploadStep';
import WhoStep from './WhoStep';

const POLL_MS = 3000;
const WAITING: ReadonlySet<Stage> = new Set(['verifying', 'importing', 'analysing']);
const SECTION_OF: Record<Stage, number> = { register: 0, upload: 1, verifying: 1, upload_failed: 1, import: 2, importing: 2, import_issues: 2, authorize: 3, analysing: 4, continue: 4, retry: 4, ready: 4, withdrawn: 5 };

function Step({ index, current, title, summary, children }: PropsWithChildren<{ index: number; current: number; title: string; summary?: string }>): React.JSX.Element {
  const state = index < current ? 'done' : index === current ? 'current' : 'later';
  return <section className={`step ${state}`} aria-label={title} aria-current={state === 'current' ? 'step' : undefined}>
    <h2>{index + 1}. {title}{state === 'done' && <span className="step-check"> ✓</span>}</h2>
    {state === 'done' && summary && <p className="step-summary">{summary}</p>}
    {state === 'current' && children}
  </section>;
}

// One page per batch: a new batch and an existing one share it, one section per step (US-100 §3).
export default function BatchPage({ api, submissionId: initialId, onReplaceRoute, onUnauthorized }: { api: StudioApi; submissionId: string | null; onReplaceRoute: (route: Route) => void; onUnauthorized: () => void }): React.JSX.Element {
  const [manage,setManage]=useState(false);
  const [submissionId, setSubmissionId] = useState(initialId); const [batch, setBatch] = useState<BatchSummary | null>(null);
  const [loadError, setLoadError] = useState<Message | null>(null); const [version, setVersion] = useState(0);
  const unauthorized = useRef(onUnauthorized); unauthorized.current = onUnauthorized;
  const refresh = useCallback(() => setVersion(value => value + 1), []);
  const fail = useCallback((error: unknown): void => {
    if (error instanceof ReviewApiError && (error.status === 401 || error.status === 403)) unauthorized.current(); else setLoadError(describeError(error));
  }, []);
  const flow = useUploadFlow({
    api, onChanged: refresh, onUnauthorized: () => unauthorized.current(),
    // Replace, not push, so Back doesn't return to a half-made new batch; the page stays mounted.
    onRegistered: id => { onReplaceRoute({ page: 'batch', submissionId: id }); setSubmissionId(id); },
  });
  const analysis = useAnalysisFlow({ api, batch, onChanged: refresh, onUnauthorized: () => unauthorized.current() });
  useEffect(() => {
    if (!submissionId) return;
    const controller = new AbortController();
    api.batch(submissionId, controller.signal).then(value => { setBatch(value); setLoadError(null); }, error => { if (!controller.signal.aborted) fail(error); });
    return () => controller.abort();
  }, [api, submissionId, version, fail]);
  const stage: Stage = batch ? stageOf(batch) : 'register';
  useEffect(() => {
    if (!submissionId || !WAITING.has(stage)) return;
    const timer = window.setInterval(() => { if (document.visibilityState === 'visible') refresh(); }, POLL_MS);
    return () => window.clearInterval(timer);
  }, [submissionId, stage, refresh]);

  const uploading = flow.phase !== 'idle' && flow.phase !== 'complete';
  // Once purposes are granted, a batch still waiting to start analysis is on the Analyse step.
  const current = !submissionId ? 0 : uploading ? 1 : !batch ? 1 : stage === 'authorize' && batch.purposes.length > 0 ? 4 : SECTION_OF[stage];
  if (submissionId && !batch && loadError) return <section className="batch-page"><Problem message={loadError} /><a href="#/batches">Back to Batches</a></section>;
  const skipped = batch?.import ? batch.import.rejected + batch.import.ignored : 0;
  return <section className="batch-page">
    <a href="#/batches">← Batches</a>
    <h1>{batch ? batch.name : 'New batch'}</h1>
    {stage === 'withdrawn' && <p className="notice">This batch was withdrawn: its photos and analysis were removed from the studio.</p>}
    {loadError && batch && <Problem message={loadError} />}
    <Step index={0} current={current} title="Who and what" summary={batch ? `${batch.project.name} · ${batch.photographer.name} · ${batch.name}` : undefined}>
      <WhoStep api={api} busy={flow.phase === 'registering'} onStart={flow.start} onError={fail} />
      {!submissionId && flow.error && <Problem message={flow.error} />}
    </Step>
    <Step index={1} current={current} title="Upload" summary={batch ? `Uploaded ${formatBytes(batch.declaredBytes)}${batch.upload?.actualSha256 ? ` · SHA-256 ${batch.upload.actualSha256.slice(0, 12)}…` : ''}` : undefined}>
      <UploadStep flow={flow} batch={batch} stage={stage} />
    </Step>
    <Step index={2} current={current} title="Import" summary={batch?.import ? `Imported ${batch.import.importedImages} images${skipped ? `, ${skipped} skipped` : ''}` : undefined}>
      {batch && <ImportStep api={api} batch={batch} stage={stage} onChanged={refresh} onError={fail} />}
    </Step>
    <Step index={3} current={current} title="Authorize" summary={batch?.purposes.length ? batch.purposes.map(purpose => PURPOSE_LABELS[purpose]).join(' · ') : undefined}>
      <AuthorizeForm flow={analysis} />
    </Step>
    <Step index={4} current={current} title="Analyse" summary={batch?.analysis ? `${batch.analysis.totals.entries} images analysed` : undefined}>
      {batch && <AnalyseStep api={api} batch={batch} stage={stage} flow={analysis} onChanged={refresh} onUnauthorized={() => unauthorized.current()} />}
    </Step>
    {batch && !batch.withdrawn && batch.import && ['completed','completed_with_issues'].includes(batch.import.state) &&
      <details onToggle={event=>setManage(event.currentTarget.open)}>
        <summary>Manage access and individual images</summary>
        {manage&&<BatchManagement submissionId={batch.submissionId}/>}
      </details>}
  </section>;
}
