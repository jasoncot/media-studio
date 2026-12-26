import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { AnalysisJob, EntryAnalysisReport, EntryListItem, Purpose } from '../../shared/analysisDtos';
import { createReviewApi, ReviewApiError } from './api';
import { useSession } from './useSession';
import CollectionList, { useCollection } from './CollectionList';
import ImageWorkspace from './ImageWorkspace';
import RunPanel from './RunPanel';

// chrome=false drops the review top bar when the studio Shell (US-100) already shows one.
export default function App({ chrome = true, initialSubmissionId = '' }: { chrome?: boolean; initialSubmissionId?: string } = {}): React.JSX.Element {
  const session = useSession(); const api = useMemo(() => createReviewApi(() => session.credential), [session.credential]);
  const [refreshError,setRefreshError]=useState('');
  const [currentJob,setCurrentJob]=useState<AnalysisJob|null>(null);
  const activeRequest = useRef<AbortController | null>(null);
  const [credentialInput, setCredentialInput] = useState(''); const [purpose, setPurpose] = useState<Purpose>('crop_review'); const [selected, setSelected] = useState<EntryListItem | null>(null); const [report, setReport] = useState<EntryAnalysisReport | null>(null); const [jobId, setJobId] = useState(''); const [jobStatus, setJobStatus] = useState('');
  const dirty = useRef(false);
  const onDraft = useCallback((value:boolean)=>{dirty.current=value;},[]);
  function select(item:EntryListItem|null) {
    if(item && item.entryId===selected?.entryId)return true;
    if(dirty.current && !window.confirm('Discard unsaved edits and leave this image?'))return false;
    dirty.current=false;
    activeRequest.current?.abort();
    setReport(null);setRefreshError('');setSelected(item);return true;
  }
  const collection=useCollection(api,initialSubmissionId,purpose,selected,select);
  const refresh = useCallback(() => {
    if (!selected || !session.credential) { setReport(null); return; }
    activeRequest.current?.abort(); const controller = new AbortController(); activeRequest.current = controller; void api.entry(selected.entryId, purpose, controller.signal).then(value => { if (!controller.signal.aborted) { setReport(value);setRefreshError(''); } }).catch(error => { if (!controller.signal.aborted) { if(error instanceof ReviewApiError && (error.status===401||error.status===403)) { logout(true); } else setRefreshError('Could not refresh the image. Your local edits remain available.'); } }); return () => controller.abort();
  }, [api, purpose, selected, session.credential]);
  useEffect(() => refresh(), [refresh]);
  useEffect(() => {
    if (!selected || !session.credential) return;
    let timer: number | undefined;
    let stop: (() => void) | undefined;
    const poll = (): void => { if (document.visibilityState === 'visible') { stop?.(); stop = refresh(); } timer = window.setTimeout(poll, 3000); };
    timer = window.setTimeout(poll, 3000); return () => { stop?.(); if (timer !== undefined) window.clearTimeout(timer); };
  }, [refresh, selected, session.credential]);
  useEffect(() => {
    if (!jobId || !session.credential) return;
    let controller:AbortController|undefined,timer:number|undefined,closed=false,first=true;
    const poll=async():Promise<void>=>{
      if(closed)return;
      if(first||document.visibilityState==='visible'){
        first=false;controller=new AbortController();
        try{const job=await api.job(jobId,controller.signal);if(closed||controller.signal.aborted)return;setCurrentJob(job);setJobStatus(`${job.state} · ${job.counts.entries} entries${job.reasonCode?' · '+job.reasonCode:''}`);if(['completed','completed_with_issues','cancelled','withdrawn','interrupted'].includes(job.state))return;}
        catch(error){if(closed||controller.signal.aborted)return;if(error instanceof ReviewApiError&&(error.status===401||error.status===403)){logout(true);return;}setJobStatus('Job status could not refresh; retrying.');}
      }
      timer=window.setTimeout(()=>{void poll();},3000);
    };
    void poll();return ()=>{closed=true;controller?.abort();if(timer!==undefined)window.clearTimeout(timer);};
  }, [api, jobId, session.credential]);
  function logout(refused = false): void { if (refused) session.refuse(); else session.logout(); setSelected(null); setReport(null); setJobId(''); setJobStatus(''); setCurrentJob(null);setRefreshError('');setCredentialInput(''); }
  if (!session.credential) return <main className="login-screen"><h1>Private studio review</h1><p>Use the studio operator credential for this private deployment.</p>{session.refused && <p role="alert">The studio didn&apos;t accept that credential. Check it and try again.</p>}<form onSubmit={event => { event.preventDefault(); session.login(credentialInput); }}><label>Operator credential<input autoComplete="off" type="password" value={credentialInput} onChange={event => setCredentialInput(event.target.value)} /></label><button disabled={!credentialInput.trim()}>Open review workspace</button></form></main>;
  return <div className="app-shell">{chrome && <header className="topbar"><a href="/review/" className="brand">Studio review</a><span className="session-label">Private session</span><button onClick={() => logout()}>Log out</button></header>}
    <div className="app-layout"><div className="left-rail"><CollectionList collection={collection} purpose={purpose} onPurpose={value=>{if(select(null))setPurpose(value);}}/>
      <div className="management"><RunPanel api={api} selected={selected} purposes={[purpose]} onRevoked={() => { setReport(null); setSelected(null); }} onStarted={id => { setJobId(id);setCurrentJob(null);setJobStatus('queued'); }} />{jobStatus && <p role="status">Job {jobId.slice(0, 8)}: {jobStatus}</p>}{currentJob?.id===jobId&&currentJob.outcomes&&<details open><summary>Entry outcomes</summary><ul>{currentJob.outcomes.map(item=><li key={item.ordinal}>{item.entryId}: {item.state}{item.completeness?' · '+item.completeness:''}{item.reasonCodes.length?' · '+item.reasonCodes.join(', '):''}{item.prepared&&item.state==='failed'?' · Prepared preview available for manual review.':''}</li>)}</ul>{currentJob.nextOutcomeAfter!==null&&currentJob.nextOutcomeAfter!==undefined&&<button onClick={()=>{const id=jobId;void api.job(id,undefined,currentJob.nextOutcomeAfter!).then(next=>setCurrentJob(previous=>previous?.id===id?{...next,outcomes:[...(previous.outcomes??[]),...(next.outcomes??[])]}:previous)).catch(()=>setJobStatus('Could not load more entry outcomes.'));}}>Load more entry outcomes</button>}</details>}</div></div>
      <div className="viewer">{refreshError&&<p role="alert">{refreshError}</p>}<ImageWorkspace key={selected?.entryId} onDraft={onDraft} onSaved={(advance,reviewed)=>{
        collection.saved(advance,reviewed);
        if(!advance)refresh();
      }} onPrevious={collection.previous} onNext={collection.next} api={api} session={session} selected={selected} purpose={purpose} report={report} onRefresh={() => { refresh(); }} /></div>
    </div>
  </div>;
}
