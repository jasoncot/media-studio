import {useEffect,useMemo,useRef,useState} from 'react';
import type {GroupingPolicyDTO} from '../../shared/analysisDtos';
import type {Session} from './types';
import {createRequest} from './request';
import {requestKey} from './requestKey';
interface MatchBatch {matched:number;review:number;newGroups:number;unchanged:number;nextAfter:number|null}

export default function GroupingAutomation({session,onChanged}:{session:Session;onChanged:()=>void}) {
  const request=useMemo(()=>createRequest(()=>session.credential),[session.credential]);
  const [policies,setPolicies]=useState<GroupingPolicyDTO[]>([]),[revision,setRevision]=useState(0);
  const [busy,setBusy]=useState(false),[error,setError]=useState(''),[evidence,setEvidence]=useState(''),[attested,setAttested]=useState(false);
  const [status,setStatus]=useState(''),controller=useRef<AbortController|null>(null);
  useEffect(()=>{
    const abort=new AbortController();
    void request<{items:GroupingPolicyDTO[]}>('/api/v1/analysis/grouping/policies',abort.signal).then(page=>setPolicies(page.items))
      .catch(()=>{if(!abort.signal.aborted)setError('Could not load measured matching policies.');});
    return ()=>abort.abort();
  },[request,revision]);
  useEffect(()=>()=>controller.current?.abort(),[]);
  async function policyAction(policy:GroupingPolicyDTO,action:'approve'|'disable') {
    setBusy(true);setError('');
    try {
      await request(`/api/v1/analysis/grouping/policies/${encodeURIComponent(policy.id)}/${action}`,undefined,'POST',
        action==='approve'?{expectedRevision:policy.revision,evidence:evidence.trim()}:{},requestKey());
      setRevision(value=>value+1);onChanged();
    }catch{setError('The policy could not be changed. Refresh and check that its validation data is still current.');}
    finally{setBusy(false);}
  }
  async function run() {
    const abort=new AbortController();controller.current=abort;setBusy(true);setError('');
    let after:number|null=0,total=0;
    try {
      while(after!==null) {
        const page:MatchBatch=await request<MatchBatch>
          ('/api/v1/analysis/grouping/automation/run',abort.signal,'POST',{limit:100,after},requestKey());
        total+=page.matched+page.review+page.newGroups+page.unchanged;after=page.nextAfter;
        setStatus(`${total} faces processed${after===null?' — finished':''}.`);
      }
      onChanged();
    }catch{if(!abort.signal.aborted)setError('Matching stopped. Completed assignments are saved; you can run it again.');}
    finally{controller.current=null;setBusy(false);}
  }
  return <section aria-label="Automatic matching controls">
    <h2>Automatic matching</h2>
    <p>A policy can be enabled after its measured error bounds pass and you confirm that the validation sample represents this archive.</p>
    {!policies.length&&<p>No measured policies are available yet.</p>}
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
    {busy&&controller.current&&<button onClick={()=>controller.current?.abort()}>Stop after current batch</button>}
    <button disabled={busy} onClick={()=>setRevision(value=>value+1)}>Refresh policies</button>
    {status&&<p role="status">{status}</p>}{error&&<p role="alert">{error}</p>}
  </section>;
}
