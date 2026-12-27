import { useEffect, useState } from 'react';
import type { EntryListItem, GrantPage, GrantSummary, Purpose } from '../../shared/analysisDtos';
import type { ReviewApi } from './types';

interface Props { fixedSubmission?:string; api: ReviewApi; selected: EntryListItem | null; purposes: Purpose[]; onStarted: (jobId: string) => void; onGranted?:()=>void; onRevoked?: () => void }
export default function RunPanel({ fixedSubmission, api, selected, purposes, onStarted, onGranted, onRevoked }: Props): React.JSX.Element {
  const [submissionId, setSubmissionId] = useState(''), [evidenceRef, setEvidenceRef] = useState('');
  const [materialKind, setMaterialKind] = useState<'synthetic' | 'authorized_pilot'>('authorized_pilot');
  const [mode, setMode] = useState<'automatic' | 'manual'>('automatic'), [busy, setBusy] = useState(false), [error, setError] = useState('');
  const [reload,setReload]=useState(0),[grantPage,setGrantPage]=useState<{submissionId:string;page:GrantPage}|null>(null);
  const [submissions,setSubmissions]=useState<Array<{id:string;label:string}>>([]);
  const [selection,setSelection]=useState<{submissionId:string;grantId:string}|null>(null),[revokePurposes,setRevokePurposes]=useState<Purpose[]>([]);
  const scopeSubmission=fixedSubmission||submissionId||selected?.submissionId||'';
  const page=grantPage?.submissionId===scopeSubmission?grantPage.page:null;
  const chosen=selection?.submissionId===scopeSubmission?page?.items.find(item=>item.grantId===selection.grantId):undefined;
  const effectiveRevokePurposes=revokePurposes.filter(purpose=>chosen?.scope.some(item=>item.purpose===purpose));
  useEffect(()=>{
    if(fixedSubmission)return;
    const controller=new AbortController();
    void (async()=>{const values:Array<{id:string;label:string}>=[];let after:number|undefined;do{const page=await api.batches(controller.signal,after);values.push(...page.items.map(item=>({id:item.submissionId,label:`${item.name} · ${item.project.name} · ${item.photographer.name}`})));after=page.nextAfter??undefined;}while(after!==undefined&&!controller.signal.aborted);if(!controller.signal.aborted)setSubmissions(values);})().catch(()=>undefined);
    return ()=>controller.abort();
  },[api,fixedSubmission]);
  useEffect(()=>{
    if(!scopeSubmission){setGrantPage(null);return;}
    const controller=new AbortController();
    void api.grants(scopeSubmission,controller.signal).then(value=>{if(!controller.signal.aborted)setGrantPage({submissionId:scopeSubmission,page:value});}).catch(()=>{if(!controller.signal.aborted)setError('Could not load existing authorizations. Refresh them before revoking.');});
    return ()=>controller.abort();
  },[api,scopeSubmission,reload]);
  async function moreGrants():Promise<void>{
    if(!page||page.nextAfter===null||busy)return;setBusy(true);const scope=scopeSubmission;
    try{const next=await api.grants(scope,undefined,page.nextAfter);setGrantPage(previous=>previous?.submissionId===scope?{submissionId:scope,page:{items:[...previous.page.items,...next.items],nextAfter:next.nextAfter}}:previous);}catch{setError('Could not load more authorizations.');}finally{setBusy(false);}
  }
  function choose(grantId:string):void {
    setSelection({submissionId:scopeSubmission,grantId});const grant=page?.items.find(item=>item.grantId===grantId);
    const available=grant?.scope.map(item=>item.purpose)??[];
    const initial=purposes.filter(purpose=>available.includes(purpose));setRevokePurposes(initial.length?initial:available.slice(0,1));
  }
  async function start(): Promise<void> { if (!selected) return; setBusy(true); setError(''); try { const job = await api.start({ submissionId: selected.submissionId, entryIds: [selected.entryId], purposes, mode }); onStarted(job.id); } catch { setError('The analysis job could not be started.'); } finally { setBusy(false); } }
  async function grant(): Promise<void> {
    setBusy(true);setError('');try{const receipt=await api.grant({submissionId:scopeSubmission,entryIds:null,purposes,evidenceRef,materialKind,expiresAt:null});setSelection({submissionId:scopeSubmission,grantId:receipt.grantId});setRevokePurposes(purposes);setReload(value=>value+1);onGranted?.();setError('Purpose authorization saved.');}catch{setError('Could not save purpose authorization.');}finally{setBusy(false);}
  }
  async function revoke(grant:GrantSummary):Promise<void>{
    onRevoked?.();setBusy(true);setError('');try{await api.revoke(grant.grantId,{expectedRevision:grant.revision,purposes:effectiveRevokePurposes,entryIds:null});setSelection(null);setReload(value=>value+1);setError('Selected purpose access revoked.');}catch{setReload(value=>value+1);setError('Could not complete revocation. Refresh authorization status before retrying.');}finally{setBusy(false);}
  }
  return <section className="run-panel" aria-label="Analysis controls">
    <h2>Purpose authorization</h2><p>Authorize the selected purpose for a contributed submission.</p>
    {!fixedSubmission && <label>Submission to authorize<select value={submissionId || selected?.submissionId || ''} onChange={event=>setSubmissionId(event.target.value)}><option value="">Choose an existing submission</option>{submissions.map(item=><option key={item.id} value={item.id}>{item.label}</option>)}</select></label>}
    <label>Evidence reference<input value={evidenceRef} onChange={event=>setEvidenceRef(event.target.value)}/></label>
    <label>Material<select value={materialKind} onChange={event=>setMaterialKind(event.target.value as typeof materialKind)}><option value="authorized_pilot">Authorized pilot</option><option value="synthetic">Synthetic</option></select></label>
    <button disabled={busy||!evidenceRef.trim()||!scopeSubmission} onClick={()=>void grant()}>Authorize {purposes.join(', ')}</button>
    <h2>Existing authorizations</h2><button disabled={!scopeSubmission||busy} onClick={()=>setReload(value=>value+1)}>Refresh authorizations</button>
    <label>Existing authorization<select disabled={busy||!page} value={chosen?.grantId??''} onChange={event=>choose(event.target.value)}><option value="">Choose an authorization</option>{page?.items.map(item=><option key={item.grantId} value={item.grantId}>{item.grantId} · {item.status}</option>)}</select></label>
    {page?.nextAfter!==null&&page?.nextAfter!==undefined&&<button disabled={busy} onClick={()=>void moreGrants()}>Load more authorizations</button>}
    {chosen&&<div className="grant-scope"><p>Submission: {chosen.submissionId}</p><p>Evidence: {chosen.evidenceRef} · revision {chosen.revision} · {chosen.status}</p><p>Scope: {chosen.totalEntryCount} distinct entries under this authorization. Revocation applies across this scope.</p>{chosen.expiresAt!==null&&<p>Expires: {new Date(chosen.expiresAt).toISOString()}</p>}{chosen.scope.map(item=><label key={item.purpose}><input type="checkbox" checked={revokePurposes.includes(item.purpose)} onChange={event=>setRevokePurposes(values=>event.target.checked?[...values,item.purpose]:values.filter(value=>value!==item.purpose))}/>{item.purpose}: {item.entryCount} entries</label>)}</div>}
    <button disabled={!chosen||chosen.status!=='active'||!effectiveRevokePurposes.length||busy} onClick={()=>{if(chosen)void revoke(chosen);}}>Revoke selected purposes</button>
    <h2>Analysis</h2><label>Analysis mode<select value={mode} onChange={event=>setMode(event.target.value as 'automatic'|'manual')}><option value="automatic">Automatic proposals</option><option value="manual">Prepare for manual review</option></select></label>
    <button disabled={!selected||busy||purposes.length===0} onClick={()=>void start()}>{busy?'Starting…':'Start analysis'}</button>{error&&<p role="alert">{error}</p>}
  </section>;
}
