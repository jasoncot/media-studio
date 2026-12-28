import { useEffect, useLayoutEffect, useMemo, useState } from 'react';
import type { GroupingFaceDTO, GroupingFacePage, GroupingFacePreview } from '../../shared/analysisDtos';
import type { ReviewApi, Session } from './types';
import { createRequest, ReviewApiError } from './request';
import { requestKey } from './requestKey';
import { usePrivateMedia } from './usePrivateMedia';
import { useModelProfiles } from './useModelProfiles';
import { RecordChoice } from './RecordSelect';
import GroupingAutomation from './GroupingAutomation';
import GroupCorrections from './GroupCorrections';
import RecognitionBackfill from './RecognitionBackfill';

function Face({face,session,onReady}:{face:GroupingFacePreview;session:Session;onReady:(ready:boolean)=>void}) {
  const media=usePrivateMedia(face.preview,'crop_review',session);
  useLayoutEffect(()=>{onReady(false);},[media.url]);
  return media.url?<svg viewBox={`0 0 ${face.uprightWidth} ${face.uprightHeight}`} style={{width:'100%',height:220}} role="img" aria-label="Face for group review">
    <image href={media.url} width={face.uprightWidth} height={face.uprightHeight} onLoad={()=>onReady(true)} onError={()=>onReady(false)}/>
    <rect {...face.box} fill="none" stroke="#ffd400" strokeWidth={Math.max(face.uprightWidth/250,1)}/>
  </svg>:<p>{media.state==='loading'?'Loading face…':'Face preview unavailable'}</p>;
}

export default function GroupReview({api,session,onClose}:{api:ReviewApi;session:Session;onClose:()=>void}) {
  const request=useMemo(()=>createRequest(()=>session.credential),[session.credential]);
  const profiles=useModelProfiles(api,true);
  const [items,setItems]=useState<GroupingFaceDTO[]>([]),[after,setAfter]=useState<number|null>(0);
  const [loading,setLoading]=useState(false),[error,setError]=useState(''),[revision,setRevision]=useState(0);
  const [pending,setPending]=useState<{face:GroupingFaceDTO;decision:'accept'|'reject'|'detach'|'label';key:string;profileRef?:string}|null>(null);
  const [labels,setLabels]=useState<Record<string,string>>({});
  const [saving,setSaving]=useState(false),[ready,setReady]=useState<Record<string,boolean>>({});
  const [settings,setSettings]=useState(false),[automationEnabled,setAutomationEnabled]=useState(false);
  const [recognition,setRecognition]=useState(false);
  function name(ref:string|null) {return ref?profiles.models.find(model=>model.ref===ref)?.name??'Assigned model':'Anonymous group';}
  useEffect(()=>{
    const controller=new AbortController();setLoading(true);setError('');
    void request<GroupingFacePage>('/api/v1/analysis/grouping/faces?limit=50',controller.signal)
      .then(page=>{if(!controller.signal.aborted){setItems(page.items);setAfter(page.nextAfter);setAutomationEnabled(page.automationEnabled);}})
      .catch(()=>{if(!controller.signal.aborted)setError('Could not load face groups.');})
      .finally(()=>{if(!controller.signal.aborted)setLoading(false);});
    return ()=>controller.abort();
  },[request,revision]);
  async function more() {
    if(after===null || loading)return;setLoading(true);
    try {const page=await request<GroupingFacePage>(`/api/v1/analysis/grouping/faces?limit=50&after=${after}`);
      setItems(previous=>[...previous,...page.items.filter(face=>!previous.some(item=>item.embeddingId===face.embeddingId))]);setAfter(page.nextAfter);
    }catch{setError('Could not load more faces.');}finally{setLoading(false);}
  }
  async function save(action:NonNullable<typeof pending>) {
    setSaving(true);setPending(action);setError('');
    try {
      if(action.decision==='label')await request(`/api/v1/analysis/grouping/groups/${encodeURIComponent(action.face.groupId)}/label`,undefined,'POST',
        {profileRef:action.profileRef,expectedRevision:action.face.groupRevision,reviewedFaceId:action.face.embeddingId},action.key);
      else await request(`/api/v1/analysis/grouping/faces/${encodeURIComponent(action.face.embeddingId)}/membership`,undefined,'POST',
        {expectedRevision:action.face.membershipRevision,proposalId:action.decision==='detach'?null:action.face.suggestion?.id??null,decision:action.decision},action.key);
      setPending(null);setRevision(value=>value+1);
    }catch(cause){
      setError(cause instanceof ReviewApiError && cause.code==='profile_already_grouped'
        ?'That model already has a group. Review a suggested likeness to join its existing group.'
        :cause instanceof ReviewApiError && cause.code==='reviewed_identity_conflict'
          ?'This would replace a reviewed identity. Correct the original identity before joining these groups.'
          :'Could not save this decision. Retry it, or refresh to load current face groups.');
    }
    finally{setSaving(false);}
  }
  return <main aria-label="Face groups">
    <header><h1>Face groups</h1><button disabled={saving} onClick={onClose}>Back to images</button></header>
    <p>Review suggested likenesses and the model attached to each group. Automatic assignments are {automationEnabled?'enabled under a validated policy':'currently disabled'}.</p>
    <button disabled={saving} onClick={()=>setRecognition(value=>!value)}>Archive recognition</button>
    {recognition&&<RecognitionBackfill session={session}/>}
    <button disabled={saving} onClick={()=>setSettings(value=>!value)}>Automatic matching settings</button>
    {settings&&<GroupingAutomation session={session} onChanged={()=>setRevision(value=>value+1)}/>}
    <button disabled={saving||loading} onClick={()=>{setPending(null);setRevision(value=>value+1);}}>Refresh groups</button>
    {error&&<p role="alert">{error}</p>}
    {pending&&<button disabled={saving} onClick={()=>void save(pending)}>Retry decision</button>}
    {!loading&&!items.length&&<p>No extracted faces are available yet. Recognition backfill must run before groups appear here.</p>}
    {items.map(face=><section key={face.embeddingId} style={{border:'1px solid #777',padding:16,marginBlock:16}}>
      <h2>{name(face.profileRef)}</h2><p>{face.reviewed?'Reviewed reference':face.automatic?'Automatic match — awaiting confirmation':'Awaiting confirmation'}</p>
      <Face key={`${face.embeddingId}:${revision}`} face={face} session={session} onReady={value=>setReady(previous=>({...previous,[face.embeddingId]:value}))}/>
      <RecordChoice label="Group model" value={labels[face.groupId]??face.profileRef??''}
        options={profiles.models.map(model=>({id:model.ref,label:model.name??'Unnamed model'}))}
        onChange={value=>setLabels(previous=>({...previous,[face.groupId]:value}))}
        disabled={loading||saving||!!pending||profiles.status!=='ready'}/>
      <button disabled={loading||saving||!!pending||!ready[face.embeddingId]||!labels[face.groupId]||face.canLabel===false}
        onClick={()=>void save({face,decision:'label',profileRef:labels[face.groupId],key:requestKey()})}>Assign model to group</button>
      {face.canLabel===false&&<p>Confirm the suggested likeness first, or assign the model while reviewing the group's reference face.</p>}
      {face.suggestion&&<><h3>Suggested likeness: {name(face.suggestion.profileRef)}</h3>
        <Face key={`${face.embeddingId}:reference:${revision}`} face={face.suggestion.reference} session={session} onReady={value=>setReady(previous=>({...previous,[`${face.embeddingId}:reference`]:value}))}/>
        <button disabled={loading||saving||!!pending||!ready[face.embeddingId]||!ready[`${face.embeddingId}:reference`]} onClick={()=>void save({face,decision:'accept',key:requestKey()})}>Same person — join group</button>
        <button disabled={loading||saving||!!pending||!ready[face.embeddingId]||!ready[`${face.embeddingId}:reference`]} onClick={()=>void save({face,decision:'reject',key:requestKey()})}>Different people</button>
      </>}
      {(face.membershipRevision>0||face.automatic)&&<button disabled={loading||saving||!!pending} onClick={()=>void save({face,decision:'detach',key:requestKey()})}>Undo group match</button>}
      <GroupCorrections key={`${face.embeddingId}:corrections:${revision}`} face={face} session={session} models={profiles.models} onChanged={()=>setRevision(value=>value+1)}/>
    </section>)}
    {loading&&<p role="status">Loading face groups…</p>}
    {after!==null&&<button disabled={loading||saving||!!pending} onClick={()=>void more()}>Load more faces</button>}
  </main>;
}
