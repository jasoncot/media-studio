import { useEffect, useState } from 'react';
import type { GroupingPairCandidate, GroupingPairDecision, GroupingPairFace } from '../../shared/analysisDtos';
import type { ReviewApi, Session } from './types';
import { usePrivateMedia } from './usePrivateMedia';
import { requestKey } from './requestKey';
import { ReviewApiError } from './api';

function faceKey(face: GroupingPairFace) {
  return { entryId: face.entryId, regionId: face.regionId, reviewId: face.reviewId, cropId: face.cropId, grantId: face.grantId };
}

function FacePreview({ face, session, onReady }: { face: GroupingPairFace; session: Session; onReady: (ready: boolean) => void }) {
  const query = new URLSearchParams({ reviewId: face.reviewId, cropId: face.cropId, grantId: face.grantId });
  const url = `/api/v1/analysis/grouping/faces/${encodeURIComponent(face.entryId)}/${encodeURIComponent(face.regionId)}/media?${query}`;
  const media = usePrivateMedia(face.preview, 'crop_review', session, url);
  useEffect(() => { if (!media.url) onReady(false); }, [media.url]);
  return <div className="pair-face">
    {media.url ? <img src={media.url} alt="Face to compare" onLoad={() => onReady(true)} onError={() => onReady(false)}/>
      : <p>{media.state === 'loading' ? 'Loading face…' : 'Face preview unavailable'}</p>}
  </div>;
}

export default function PairReview({ api, session, submissionId, onSubmissionChange = () => undefined, onClose }: { api: ReviewApi; session: Session; submissionId?: string; onSubmissionChange?: (id: string) => void; onClose: () => void }) {
  const [pair, setPair] = useState<GroupingPairCandidate | null>(null);
  const [loading, setLoading] = useState(true);
  const [reload, setReload] = useState(0);
  const [saving, setSaving] = useState(false);
  const [pending, setPending] = useState<{ pair: GroupingPairCandidate; decision: GroupingPairDecision; key: string } | null>(null);
  const [ready, setReady] = useState<[boolean, boolean]>([false, false]);
  const [error, setError] = useState('');
  const [evidenceRef, setEvidenceRef] = useState('');
  const [attested, setAttested] = useState(false);
  const [granting, setGranting] = useState(false);
  const [grantKey, setGrantKey] = useState<string | null>(null);
  const [grantMessage, setGrantMessage] = useState('');
  const [submissions, setSubmissions] = useState<Array<{id:string;label:string}>>([]);
  useEffect(() => {
    const controller = new AbortController();
    void (async () => {
      const values: Array<{id:string;label:string}> = []; let after: number | undefined;
      do { const page = await api.batches(controller.signal, after); values.push(...page.items.map(item => ({id:item.submissionId,label:`${item.name} · ${item.project.name} · ${item.photographer.name}`}))); after = page.nextAfter ?? undefined; } while (after !== undefined && !controller.signal.aborted);
      if (!controller.signal.aborted) setSubmissions(values);
    })().catch(() => undefined);
    return () => controller.abort();
  }, [api]);
  useEffect(() => {
    const controller = new AbortController();
    setLoading(true);
    setPair(null);
    setReady([false, false]);
    void api.nextGroupingPair(controller.signal).then(result => {
      if (!controller.signal.aborted) { setPair(result.pair); setLoading(false); setError(''); }
    }).catch(() => { if (!controller.signal.aborted) { setLoading(false); setError('Could not load face pairs.'); } });
    return () => controller.abort();
  }, [api, reload]);
  async function answer(decision: GroupingPairDecision, key = requestKey(), candidate = pair) {
    if (!candidate || saving || granting || !ready.every(Boolean)) return;
    setSaving(true); setError(''); setPending({ pair: candidate, decision, key });
    try {
      await api.recordGroupingPair(
        faceKey(candidate.first), faceKey(candidate.second), decision, key
      );
      setPending(null); setPair(null); setReady([false, false]); setReload(value => value + 1);
    } catch (cause) {
      if (cause instanceof ReviewApiError && ['grouping_not_authorized','face_pair_not_confirmed','face_pair_stale'].includes(cause.code)) {
        setPending(null); setPair(null); setReady([false, false]);
        setError('This comparison changed or permission ended. Finding another pair.');
        setReload(value => value + 1);
      } else setError('Could not save this comparison. Retry the same answer.');
    }
    finally { setSaving(false); }
  }
  async function grant(event: React.FormEvent) {
    event.preventDefault();
    if (!submissionId || !evidenceRef.trim() || !attested || granting || pending) return;
    const key = grantKey ?? requestKey();
    setGrantKey(key); setGranting(true); setGrantMessage('');
    try {
      const result = await api.grantGroupingSubmission(submissionId, evidenceRef.trim(), key);
      setGrantKey(null); setEvidenceRef(''); setAttested(false); setGrantMessage(`Grouping permission recorded for ${result.granted} images in submission ${submissionId}.`);
      if (!pending) setReload(value => value + 1);
    } catch { setGrantMessage('Could not record grouping permission. Check the evidence and retry.'); }
    finally { setGranting(false); }
  }
  return <main className="pair-review" aria-label="Compare faces">
    <header><h1>Compare faces</h1><button onClick={onClose}>Back to images</button></header>
    <p>Are these the same person? Comparisons come from permitted, confirmed faces across the studio. You do not need to know their model names.</p>
    {loading ? <p role="status">Finding a pair…</p> : !pair ? <><p role="status">No eligible confirmed face pairs are available in this sample.</p><button onClick={() => setReload(value => value + 1)}>Find another pair</button></> : <>
      <div className="pair-faces">
        <FacePreview key={pair.first.cropId} face={pair.first} session={session} onReady={value => setReady(previous => [value,previous[1]])}/>
        <FacePreview key={pair.second.cropId} face={pair.second} session={session} onReady={value => setReady(previous => [previous[0],value])}/>
      </div>
      <div className="pair-actions">
        <button disabled={saving || granting || !!pending || !ready.every(Boolean)} onClick={() => void answer('same')}>Same person</button>
        <button disabled={saving || granting || !!pending || !ready.every(Boolean)} onClick={() => void answer('different')}>Different people</button>
        <button disabled={saving || granting || !!pending || !ready.every(Boolean)} onClick={() => void answer('unsure')}>Unsure</button>
        <button disabled={saving || granting || !!pending} onClick={() => setReload(value => value + 1)}>Skip this pair</button>
        {pending && <button disabled={saving || !ready.every(Boolean)} onClick={() => void answer(pending.decision, pending.key, pending.pair)}>Retry answer</button>}
      </div>
    </>}
    <form onSubmit={event => void grant(event)}>
      <label>Submission<select value={submissionId ?? ''} onChange={event => onSubmissionChange(event.target.value)}><option value="">Choose submission</option>{submissions.map(item=><option key={item.id} value={item.id}>{item.label}</option>)}</select></label>
      {submissionId && <><h2>Record grouping permission for selected submission</h2>
      <p>Use this only when permission covers every visible person in every image in the submission. Automatic matching remains off until the comparison results are evaluated.</p>
      <label>Grouping permission evidence
        <input maxLength={512} value={evidenceRef} onChange={event => { setEvidenceRef(event.target.value); setGrantKey(null); }}/>
      </label>
      <label><input type="checkbox" checked={attested} onChange={event => { setAttested(event.target.checked); setGrantKey(null); }}/> I confirm permission covers every visible person in this submission</label>
      <button disabled={!evidenceRef.trim() || !attested || granting || !!pending}>Record grouping permission</button>
      {grantMessage && <p role="status">{grantMessage}</p>}
      </>}
    </form>
    {!submissionId && !pair && !loading && <p>Select an image or set a Submission ID in Collection, then reopen Compare faces to record grouping permission.</p>}
    {error && <p role="alert">{error}</p>}
  </main>;
}
