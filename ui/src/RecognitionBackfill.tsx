import {useEffect,useMemo,useRef,useState} from 'react';
import type {RecognitionBackfillDTO} from '../../shared/analysisDtos';
import type {Session} from './types';
import {createRequest} from './request';
import {requestKey} from './requestKey';

export default function RecognitionBackfill({session}:{session:Session}) {
  const request=useMemo(()=>createRequest(()=>session.credential),[session.credential]);
  const [status,setStatus]=useState<RecognitionBackfillDTO|null>(null),[busy,setBusy]=useState(false),[error,setError]=useState('');
  const key=useRef<string|null>(null),mutation=useRef(0);
  useEffect(()=>{
    const abort=new AbortController();let loading=false;
    async function poll(){
      if(loading||abort.signal.aborted)return;loading=true;const version=mutation.current;
      try {const value=await request<RecognitionBackfillDTO>('/api/v1/analysis/grouping/recognition',abort.signal);
        if(!abort.signal.aborted&&mutation.current===version)setStatus(value);
      }catch{if(!abort.signal.aborted)setError('Could not load recognition progress.');}finally{loading=false;}
    }
    void poll();const timer=window.setInterval(()=>void poll(),2000);
    return ()=>{abort.abort();window.clearInterval(timer);};
  },[request]);
  async function action(stop=false){
    setBusy(true);setError('');mutation.current++;
    const actionKey=stop?requestKey():key.current??requestKey();if(!stop)key.current=actionKey;
    try {
      const value=await request<RecognitionBackfillDTO>(`/api/v1/analysis/grouping/recognition${stop?'/stop':''}`,undefined,'POST',{},actionKey);
      mutation.current++;setStatus(value);if(!stop)key.current=null;
    }catch{setError(stop?'Could not confirm the recognition pass has stopped. Retry stop.':'Could not start this pass. Retry to recover the same request.');}
    finally{setBusy(false);}
  }
  return <section aria-label="Archive recognition controls">
    <h2>Process analyzed images</h2>
    <p>Extract face likenesses from authorized images that have already been analyzed. Images with no faces skip this pass. Processing continues on the server when this page is closed and follows new analysis and face corrections until stopped.</p>
    <p>Automatic group assignments use a separately validated matching policy.</p>
    {status&&!status.runtime.available&&<p>This build needs the optional recognition runtime before this pass can start.</p>}
    <button disabled={busy||!status?.runtime.available} onClick={()=>void action()}>{status?.enabled?'Rescan analyzed images':'Process analyzed images'}</button>
    {status?.enabled&&<button disabled={busy} onClick={()=>void action(true)}>Stop recognition pass</button>}
    {status&&<><p role="status">Pass {status.pass} · {status.checked} images checked — {status.state}.</p>
      <p>{status.embedded} faces extracted · {status.needsReview} need face review</p></>}
    {status?.state==='paused'&&<p role="alert">Recognition paused ({status.reasonCode}). Completed results are saved. Rescan after resolving the cause.</p>}
    {error&&<p role="alert">{error}</p>}
  </section>;
}
