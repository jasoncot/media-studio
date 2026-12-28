import {useEffect,useMemo,useRef,useState} from 'react';
import type {GroupingPolicyDTO,GroupingMatchJobDTO} from '../../shared/analysisDtos';
import type {Session} from './types';
import {createRequest,ReviewApiError} from './request';
import {requestKey} from './requestKey';

export default function GroupingAutomation({session,onChanged}:{session:Session;onChanged:()=>void}) {
  const request=useMemo(()=>createRequest(()=>session.credential),[session.credential]);
  const [policies,setPolicies]=useState<GroupingPolicyDTO[]>([]),[revision,setRevision]=useState(0);
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[evidence,setEvidence]=useState(''),[attested,setAttested]=useState(false);
  const [job,setJob]=useState<GroupingMatchJobDTO|null>(null),startKey=useRef<string|null>(null);
  const [dataset,setDataset]=useState<unknown>(null),datasetKey=useRef<string|null>(null),datasetVersion=useRef(0);
  const changed=useRef(onChanged),completed=useRef(new Set<string>());changed.current=onChanged;
  useEffect(()=>{
    const abort=new AbortController();
    void request<{items:GroupingPolicyDTO[]}>('/api/v1/analysis/grouping/policies',abort.signal).then(page=>setPolicies(page.items))
      .catch(()=>{if(!abort.signal.aborted)setError('Could not load measured matching policies.');});
    return ()=>abort.abort();
  },[request,revision]);
  useEffect(()=>{
    const abort=new AbortController();let loading=false;
    async function poll() {
      if(loading||abort.signal.aborted)return;loading=true;
      try {
        const result=await request<{job:GroupingMatchJobDTO|null}>('/api/v1/analysis/grouping/automation/jobs',abort.signal);
        if(abort.signal.aborted)return;setJob(result.job??null);
        if(result.job&&['complete','failed','cancelled'].includes(result.job.state)&&!completed.current.has(`${result.job.id}:${result.job.pass}:${result.job.state}`)) {
          completed.current.add(`${result.job.id}:${result.job.pass}:${result.job.state}`);changed.current();
        }
      }catch{if(!abort.signal.aborted)setError('Could not refresh matching progress.');}finally{loading=false;}
    }
    void poll();const timer=window.setInterval(()=>void poll(),2000);
    return ()=>{abort.abort();window.clearInterval(timer);};
  },[request,revision]);
  async function policyAction(policy:GroupingPolicyDTO,action:'approve'|'disable') {
    setBusy(true);setError('');
    try {
      await request(`/api/v1/analysis/grouping/policies/${encodeURIComponent(policy.id)}/${action}`,undefined,'POST',
        action==='approve'?{expectedRevision:policy.revision,evidence:evidence.trim()}:{},requestKey());
      setRevision(value=>value+1);onChanged();
    }catch{setError('The policy could not be changed. Refresh and check that its validation data is still current.');}
    finally{setBusy(false);}
  }
  async function selectDataset(file:File|undefined) {
    const version=++datasetVersion.current;setDataset(null);datasetKey.current=null;setError('');setEvidence('');setAttested(false);if(!file)return;
    if(file.size>2_097_152){setError('Validation datasets must be no larger than 2 MiB.');return;}
    try {const parsed:unknown=JSON.parse(await file.text());if(version===datasetVersion.current)setDataset(parsed);}
    catch{if(version===datasetVersion.current)setError('This validation dataset is not valid JSON.');}
  }
  async function recordDataset() {
    if(!dataset)return;setBusy(true);setError('');const key=datasetKey.current??requestKey();datasetKey.current=key;
    try {
      await request('/api/v1/analysis/grouping/policies',undefined,'POST',dataset,key);
      setDataset(null);datasetKey.current=null;setEvidence('');setAttested(false);setRevision(value=>value+1);onChanged();
    }catch(error){setError(error instanceof ReviewApiError&&error.code==='evaluation_work_limit'
      ?'This dataset exceeds the interactive evaluation limit of 25,000 face comparisons.'
      :'Could not record this dataset. Check its settings and that its labeled faces and references are still available, then retry the same import.');}
    finally{setBusy(false);}
  }
  async function run() {
    setBusy(true);setError('');const key=startKey.current??requestKey();startKey.current=key;
    try {
      const result=await request<{job:GroupingMatchJobDTO}>('/api/v1/analysis/grouping/automation/jobs',undefined,'POST',{},key);
      setJob(result.job);startKey.current=null;setRevision(value=>value+1);
    }catch{setError('Matching could not be started. Retry to recover the same run.');}
    finally{setBusy(false);}
  }
  async function stop() {
    if(!job)return;setBusy(true);setError('');
    try {await request(`/api/v1/analysis/grouping/automation/jobs/${encodeURIComponent(job.id)}/cancel`,undefined,'POST',{},requestKey());setRevision(value=>value+1);}
    catch{setError('Could not stop this run. Refresh its progress.');}finally{setBusy(false);}
  }
  const processed=job?Object.values(job.counts).reduce((sum,n)=>sum+n,0):0;
  return <section aria-label="Automatic matching controls">
    <h2>Automatic matching</h2>
    <p>A policy can be enabled after its measured error bounds pass and you confirm that the validation sample represents this archive. Matching runs on the server and continues when you close this page.</p>
    {!policies.length&&<p>No measured policies are available yet.</p>}
    <label>Validation dataset file<input type="file" accept="application/json,.json" disabled={busy} onChange={event=>void selectDataset(event.target.files?.[0])}/></label>
    <button disabled={busy||!dataset} onClick={()=>void recordDataset()}>Record validation dataset</button>
    <p>The server recomputes measurements from current authorized faces. Imported policies require separate approval.</p>
    {policies.some(policy=>policy.active)&&<p>An existing policy remains enabled. Importing a dataset does not replace it.</p>}
    <label>Validation evidence<input value={evidence} maxLength={512} disabled={busy} onChange={event=>setEvidence(event.target.value)}/></label>
    <label><input type="checkbox" checked={attested} disabled={busy} onChange={event=>setAttested(event.target.checked)}/> I reviewed the validation examples and confirm they represent the archive</label>
    {policies.map(policy=><article key={policy.id}>
      <p>{policy.report.counts.samples} validation examples; {policy.report.counts.falseAssociations} wrong matches among {policy.report.counts.matched} assignments.</p>
      <p>Upper wrong-match rate: {(policy.report.bounds.falseAssociation*100).toFixed(2)}%. {policy.current?'Validation inputs are current.':'Validation inputs changed; reevaluation is required.'}</p>
      <p>{policy.active?'Enabled':policy.report.passed?'Measured gates passed':'Measured gates failed'}</p>
      {policy.active?<button disabled={busy} onClick={()=>void policyAction(policy,'disable')}>Disable automatic matching</button>:
        <button disabled={busy||!policy.current||!policy.report.passed||!attested||!evidence.trim()} onClick={()=>void policyAction(policy,'approve')}>Enable validated policy</button>}
    </article>)}
    <button disabled={busy||!policies.some(policy=>policy.active)} onClick={()=>void run()}>Apply automatic matches to extracted faces</button>
    {(job?.state==='queued'||job?.state==='running')&&<button disabled={busy} onClick={()=>void stop()}>Stop matching run</button>}
    <button disabled={busy} onClick={()=>setRevision(value=>value+1)}>Refresh policies</button>
    {job&&<p role="status">Pass {job.pass} · {processed} faces processed — {job.state==='complete'?'finished':job.state}.</p>}
    {job?.state==='failed'&&<p role="alert">Matching stopped because its policy or input data changed, or processing failed. Completed assignments remain saved and are shown only while their evidence is current.</p>}
    {error&&<p role="alert">{error}</p>}
  </section>;
}
