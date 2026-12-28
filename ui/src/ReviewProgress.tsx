import { useEffect, useMemo, useState } from 'react';
import type { BatchSummary } from '../../shared/batchDtos';
import type { useCollection } from './CollectionList';
import { useSession } from './useSession';
import { createStudioApi } from './studioApi';
import { stageOf } from './batches/nextAction';
import { useStepKey } from './batches/stepKeys';
import { ReviewApiError } from './request';
import { routeHash } from './route';

export default function ReviewProgress({ collection }: { collection: ReturnType<typeof useCollection> }) {
  const { progress, filter, selected } = collection;
  const id = filter.submissionId;
  const session = useSession();
  const api = useMemo(() => createStudioApi(() => session.credential), [session.credential]);
  const [batch, setBatch] = useState<BatchSummary | null>(null);
  const [revision, reload] = useState(0);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [runtimeChanged,setRuntimeChanged]=useState(false);
  const stage = batch ? stageOf(batch) : null;
  const job = batch?.analysis?.jobId;
  const action = useStepKey('continue-' + job);
  const restartAction=useStepKey('restart-'+job);

  useEffect(() => {
    if (!id) return;
    const controller = new AbortController();
    void api
      .batch(id, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) setBatch(value ?? null);
      })
      .catch(() => {
        if (!controller.signal.aborted) setBatch(null);
      });
    return () => controller.abort();
  }, [api, id, revision]);

  useEffect(() => {
    const active = stage === 'analysing';
    const timer = window.setInterval(
      () => {
        if (document.visibilityState === 'visible') {
          if (id) reload((value) => value + 1);
          void collection.sync();
        }
      },
      active ? 6000 : 30000
    );
    return () => window.clearInterval(timer);
  }, [id, stage, collection.sync]);

  async function resume(currentRuntime=false) {
    if (!job || stage !== 'continue' || busy) return;
    setBusy(true);
    setError('');
    try {
      if(currentRuntime){await api.continueJob(job,restartAction.key,true);restartAction.renew();}
      else {await api.continueJob(job, action.key);action.renew();}
      setRuntimeChanged(false);
    } catch (reason) {
      if (!(reason instanceof ReviewApiError && reason.code === 'analysis_already_continued')) {
        if(reason instanceof ReviewApiError&&reason.code==='analysis_version_mismatch') {
          setRuntimeChanged(true);setError('This job used an older build. Continue its unfinished images with the current build.');
        }else setError('Could not resume. Check this batch or retry.');
        return;
      }
    } finally {
      setBusy(false);
    }
    setBatch(null);
    reload((value) => value + 1);
  }
  const target = id || selected?.submissionId;
  return (
    <div className="review-progress">
      {progress && (
        <>
          <progress aria-label="Prepared images" max={progress.total || 1} value={progress.prepared} />
          <span>
            {progress.prepared.toLocaleString('en-US')} of {progress.total.toLocaleString('en-US')} prepared
          </span>
        </>
      )}
      {stage === 'continue' && (
        <button disabled={busy} onClick={() => void resume(runtimeChanged)}>
          {runtimeChanged?'Continue remaining with current build':'Resume'}
        </button>
      )}
      {stage === 'analysing' && <span>Analysing…</span>}
      {error && <span role="alert">{error}</span>}
      <a href={target ? routeHash({ page: 'batch', submissionId: target }) : '#/batches'}>
        {target ? 'Manage batch' : 'Manage batches'}
      </a>
    </div>
  );
}
