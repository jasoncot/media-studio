import { useCallback, useEffect, useRef, useState } from 'react';
import type { AnalysisJob, Purpose } from '../../../shared/analysisDtos';
import type { BatchSummary } from '../../../shared/batchDtos';
import { describeError, describeReason } from '../messages';
import type { Message } from '../messages';
import Problem from '../Problem';
import { ReviewApiError } from '../request';
import { routeHash } from '../route';
import type { StudioApi } from '../studioApi';
import AnalysisOutcomes from './AnalysisOutcomes';
import { shouldAutoContinue } from './autoContinue';
import type { Stage } from './nextAction';
import { useStepKey } from './stepKeys';

const POLL_MS = 3000;
// A background tab checks less often but keeps going: continuing is what keeps a long batch moving.
const HIDDEN_POLL_MS = 30_000;
export const PURPOSE_LABELS: Record<Purpose, string> = { crop_review: 'Face crops (for grouping by model)', exclusion_review: 'People masked out (for grouping by location)' };
const PURPOSES: Purpose[] = ['crop_review', 'exclusion_review'];
const EVIDENCE_HINT = "where the models' permission for these photos is recorded, for example 'Release forms, binder 3'";
const isAuthFailure = (error: unknown): boolean => error instanceof ReviewApiError && (error.status === 401 || error.status === 403);

export interface AnalysisFlow {
  busy: boolean; authorizeError: Message | null; startError: Message | null;
  authorize: (purposes: Purpose[], evidenceRef: string) => void; retryStart: () => void;
}

// Authorize, then analyse: two requests, two step keys, and a failure reported under the step that failed.
export function useAnalysisFlow({ api, batch, onChanged, onUnauthorized }: { api: StudioApi; batch: BatchSummary | null; onChanged: () => void; onUnauthorized: () => void }): AnalysisFlow {
  const [busy, setBusy] = useState(false); const [authorizeError, setAuthorizeError] = useState<Message | null>(null); const [startError, setStartError] = useState<Message | null>(null);
  const grantKey = useStepKey('grant'), analysisKey = useStepKey('analysis'); const chosen = useRef<Purpose[] | null>(null);
  const report = (error: unknown, set: (message: Message) => void): void => { if (isAuthFailure(error)) onUnauthorized(); else set(describeError(error)); };
  const start = async (submissionId: string, purposes: Purpose[]): Promise<void> => {
    try { await api.startAnalysis(submissionId, purposes, analysisKey.key); analysisKey.renew(); chosen.current = null; } catch (error) { report(error, setStartError); }
  };
  const authorize = (purposes: Purpose[], evidenceRef: string): void => {
    if (!batch || busy) return; setBusy(true); setAuthorizeError(null); setStartError(null); chosen.current = purposes;
    void (async () => {
      try { await api.grant(batch.submissionId, purposes, evidenceRef.trim(), grantKey.key); grantKey.renew(); }
      catch (error) { report(error, setAuthorizeError); setBusy(false); return; }
      await start(batch.submissionId, purposes); setBusy(false); onChanged();
    })();
  };
  const retryStart = (): void => {
    if (!batch || busy) return; setBusy(true); setStartError(null);
    void start(batch.submissionId, chosen.current ?? batch.purposes).finally(() => { setBusy(false); onChanged(); });
  };
  return { busy, authorizeError, startError, authorize, retryStart };
}

// Step 4: which purposes, and where the models' permission is recorded.
export function AuthorizeForm({ flow }: { flow: AnalysisFlow }): React.JSX.Element {
  const [purposes, setPurposes] = useState<Purpose[]>(PURPOSES); const [evidence, setEvidence] = useState('');
  const toggle = (purpose: Purpose, on: boolean): void => setPurposes(current => PURPOSES.filter(item => (item === purpose ? on : current.includes(item))));
  const ready = purposes.length > 0 && evidence.trim() !== '' && !flow.busy;
  return <div className="step-body">
    {PURPOSES.map(purpose => <label key={purpose} className="checkbox"><input type="checkbox" checked={purposes.includes(purpose)} onChange={event => toggle(purpose, event.target.checked)} />{PURPOSE_LABELS[purpose]}</label>)}
    <label>Permission record<input value={evidence} maxLength={512} required onChange={event => setEvidence(event.target.value)} /></label>
    <span className="hint">{EVIDENCE_HINT}</span>
    {flow.authorizeError && <Problem message={flow.authorizeError} />}
    <button className="primary" disabled={!ready} onClick={() => { if (ready) flow.authorize(purposes, evidence); }}>{flow.busy ? 'Authorizing…' : 'Authorize & analyse'}</button>
  </div>;
}

// Step 5: the newest run's progress, cancel, retry, and continuing by itself while this page is open.
export default function AnalyseStep({ api, batch, stage, flow, onChanged, onUnauthorized }: { api: StudioApi; batch: BatchSummary; stage: Stage; flow: AnalysisFlow; onChanged: () => void; onUnauthorized: () => void }): React.JSX.Element {
  const [job, setJob] = useState<AnalysisJob | null>(null); const [problem, setProblem] = useState<Message | null>(null);
  // A failed read clears with the next good one; continueFailed holds the run whose continue was refused.
  const [pollProblem, setPollProblem] = useState<Message | null>(null); const [continueFailed, setContinueFailed] = useState<string | null>(null);
  const [enabled, setEnabled] = useState(true); const [runs, setRuns] = useState(0); const [busy, setBusy] = useState(false);
  const continued = useRef(new Set<string>()), enabledRef = useRef(enabled); enabledRef.current = enabled;
  const continueKey = useStepKey('continue'), retryKey = useStepKey('retry'), cancelKey = useStepKey('cancel');
  const restartKey=useStepKey('restart-remaining');
  const [runtimeChanged,setRuntimeChanged]=useState(false);
  const callbacks = useRef({ onChanged, onUnauthorized }); callbacks.current = { onChanged, onUnauthorized };
  const jobId = batch.analysis?.jobId ?? null;
  const fail = useCallback((error: unknown): void => { if(error instanceof ReviewApiError&&error.code==='analysis_version_mismatch')setRuntimeChanged(true);if (isAuthFailure(error)) callbacks.current.onUnauthorized(); else setProblem(describeError(error)); }, []);

  const continueJob = useCallback(async (target: AnalysisJob, automatic: boolean, currentRuntime=false): Promise<void> => {
    continued.current.add(target.id); setProblem(null);
    try { if(currentRuntime){await api.continueJob(target.id,restartKey.key,true);restartKey.renew();}
      else {await api.continueJob(target.id, continueKey.key); continueKey.renew();}setRuntimeChanged(false);if (automatic) setRuns(count => count + 1); }
    catch (error) {
      // Another tab (or an earlier visit) already continued it: follow the batch's newest run instead.
      if (error instanceof ReviewApiError && error.code === 'analysis_already_continued') { callbacks.current.onChanged(); return; }
      if (error instanceof TypeError) continued.current.delete(target.id); // lost connection: the next tick retries with the same key
      else setContinueFailed(target.id); // refused (queue full, restarting…): offer the button rather than retrying on every tick
      fail(error); return;
    }
    setContinueFailed(null); callbacks.current.onChanged();
  }, [api, continueKey, restartKey, fail]);
  const continueRef = useRef(continueJob); continueRef.current = continueJob;

  const polling = stage === 'analysing' || stage === 'continue';
  useEffect(() => {
    if (!jobId) return;
    let closed = false, controller: AbortController | undefined, last = 0;
    // The first read only shows the run; continuing waits for a tick, so the operator has a moment to Stop.
    const load = async (tick: boolean): Promise<void> => {
      controller = new AbortController(); last = Date.now();
      try {
        const value = await api.job(jobId, controller.signal); if (closed) return; setJob(value); setPollProblem(null);
        if (tick && shouldAutoContinue(value, enabledRef.current) && !continued.current.has(value.id)) await continueRef.current(value, true);
      } catch (error) {
        if (closed || controller.signal.aborted) return;
        if (isAuthFailure(error)) callbacks.current.onUnauthorized(); else setPollProblem(describeError(error));
      }
    };
    void load(false);
    const timer = polling ? window.setInterval(() => { if (document.visibilityState === 'visible' || Date.now() - last >= HIDDEN_POLL_MS) void load(true); }, POLL_MS) : undefined;
    return () => { closed = true; controller?.abort(); if (timer !== undefined) window.clearInterval(timer); };
  }, [api, jobId, polling, fail]);

  async function act(run: () => Promise<unknown>, renew: () => void): Promise<void> {
    if (busy) return; setBusy(true); setProblem(null);
    try { await run(); renew(); callbacks.current.onChanged(); } catch (error) { fail(error); } finally { setBusy(false); }
  }
  const current = job && job.id === jobId ? job : null;
  // Whole-batch progress: each continuation run holds only the images it carried over.
  const totals = batch.analysis?.totals;
  const done = totals ? totals.proposed + totals.incomplete + totals.failed : 0;
  const qualifies = current !== null && shouldAutoContinue(current, true);
  const refused = current !== null && continueFailed === current.id;
  const pending = qualifies && enabled && !refused && !continued.current.has(current.id);
  const autoRun = pending ? runs + 1 : runs;
  const stalled = stage === 'continue' && current !== null && !qualifies;

  if (stage === 'authorize') return <div className="step-body">
    {flow.startError && <Problem message={flow.startError}><button disabled={flow.busy} onClick={flow.retryStart}>Retry</button></Problem>}
    {!flow.startError && <button className="primary" disabled={flow.busy} onClick={flow.retryStart}>Start analysis</button>}
  </div>;
  return <div className="step-body">
    {totals && <p>{stage === 'ready' ? 'Analysed' : 'Analysing'} {done} of {totals.entries} images{totals.failed ? ` · ${totals.failed} failed` : ''}{totals.incomplete ? ` · ${totals.incomplete} incomplete` : ''}{current && stage === 'analysing' ? ` · ${current.state.replace(/_/g, ' ')}` : ''}</p>}
    {enabled && !refused && autoRun > 0 && (stage === 'analysing' || stage === 'continue') && <div className="actions"><span role="status">Continuing automatically · run {autoRun}</span><button onClick={() => setEnabled(false)}>Stop</button></div>}
    {stage === 'continue' && (!enabled || stalled || refused) && <div className="actions">
      {stalled && <span>The last run finished no images, so it won't continue by itself.</span>}
      <button className="primary" disabled={busy || !current} onClick={() => { if (current) void continueJob(current, false); }}>Continue analysis</button>
    </div>}
    {stage === 'retry' && <Problem message={describeReason(batch.analysis?.reasonCode ?? null)}><button disabled={busy || !jobId} onClick={() => void act(() => api.retryJob(jobId!, retryKey.key), retryKey.renew)}>Retry</button></Problem>}
    {runtimeChanged&&(stage==='continue'||stage==='retry')&&<button disabled={busy||!current} onClick={()=>{if(current)void continueJob(current,false,true);}}>Continue remaining with current build</button>}
    {stage === 'analysing' && jobId && <button disabled={busy} onClick={() => { if (window.confirm('Cancel this analysis run? Images it already finished keep their results.')) void act(() => api.cancelJob(jobId, cancelKey.key), cancelKey.renew); }}>Cancel analysis</button>}
    {stage !== 'ready' && batch.analysis && <a className="button-link" href={routeHash({page:'review',submissionId:batch.submissionId})}>Review available images</a>}
    {stage === 'ready' && <a className="button-link" href={routeHash({ page: 'review', submissionId: batch.submissionId })}>Open in review</a>}
    {problem && <Problem message={problem} />}
    {!problem && pollProblem && <Problem message={pollProblem} />}
    {jobId && <AnalysisOutcomes key={jobId} api={api} jobId={jobId} importId={batch.import?.id ?? null} onUnauthorized={() => callbacks.current.onUnauthorized()} />}
  </div>;
}
