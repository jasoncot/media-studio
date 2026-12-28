import {useEffect,useMemo,useState} from 'react';
import type {FaceGroupPage,FaceGroupSummary,GroupingFaceDTO} from '../../shared/analysisDtos';
import type {Session} from './types';
import {createRequest,ReviewApiError} from './request';
import {RecordChoice} from './RecordSelect';
import {requestKey} from './requestKey';

export default function GroupCorrections({face,session,models,onChanged}:{face:GroupingFaceDTO;session:Session;
  models:Array<{ref:string;name:string|null}>;onChanged:()=>void}) {
  const request=useMemo(()=>createRequest(()=>session.credential),[session.credential]);
  const [open,setOpen]=useState(false),[groups,setGroups]=useState<FaceGroupSummary[]>([]),[target,setTarget]=useState('');
  const [loading,setLoading]=useState(false),[busy,setBusy]=useState(false),[error,setError]=useState(''),[reload,setReload]=useState(0);
  const [pending,setPending]=useState<{kind:'merge'|'split';body:unknown;key:string}|null>(null);
  useEffect(()=>{
    if(!open)return;
    const controller=new AbortController();setLoading(true);setError('');setTarget('');
    async function load() {
      let cursor:number|null=0;const result:FaceGroupSummary[]=[],seen=new Set<number>();
      while(cursor!==null) {
        if(seen.has(cursor))throw Error('repeated_cursor');seen.add(cursor);
        const page:FaceGroupPage=await request<FaceGroupPage>(`/api/v1/analysis/grouping/groups?limit=100&after=${cursor}`,controller.signal);
        result.push(...page.items);cursor=page.nextAfter;
      }
      if(!controller.signal.aborted)setGroups(result);
    }
    void load().catch(()=>{if(!controller.signal.aborted)setError('Could not load existing groups.');})
      .finally(()=>{if(!controller.signal.aborted)setLoading(false);});
    return ()=>controller.abort();
  },[open,request,reload]);
  async function save(action:NonNullable<typeof pending>) {
    setBusy(true);setPending(action);setError('');
    try {
      await request(`/api/v1/analysis/grouping/groups/${encodeURIComponent(face.groupId)}/${action.kind}`,undefined,'POST',action.body,action.key);
      setPending(null);setOpen(false);onChanged();
    }catch(cause){setError(cause instanceof ReviewApiError&&cause.code==='reviewed_identity_conflict'
      ?'These faces have conflicting reviewed identities. Correct the original model assignments before merging or splitting.'
      :'The groups may have changed. Retry the same correction, or refresh the groups.');}
    finally{setBusy(false);}
  }
  const selected=groups.find(group=>group.id===target);
  return <section aria-label="Group corrections">
    <button disabled={busy} onClick={()=>setOpen(value=>!value)}>Group corrections</button>
    {open&&<>
      <RecordChoice label="Merge with existing group" value={target} onChange={setTarget}
        options={groups.filter(group=>group.id!==face.groupId).map(group=>({id:group.id,
          label:`${group.profileRef?models.find(model=>model.ref===group.profileRef)?.name??'Assigned model':`Anonymous group ${group.seq}`} · ${group.faces} faces`}))}
        disabled={loading||busy||!!pending}/>
      <button disabled={loading||busy||!!pending||!selected} onClick={()=>{if(selected)void save({kind:'merge',key:requestKey(),
        body:{targetGroupId:selected.id,expectedRevision:face.groupRevision,targetRevision:selected.revision}});}}>Merge groups</button>
      <button disabled={loading||busy||!!pending||face.automatic} onClick={()=>void save({kind:'split',key:requestKey(),
        body:{expectedRevision:face.groupRevision,faces:[{embeddingId:face.embeddingId,expectedRevision:face.membershipRevision}]}})}>Move this face to a separate group</button>
      {face.automatic&&<p>Use Undo group match to separate this automatic assignment.</p>}
      {pending&&<button disabled={busy} onClick={()=>void save(pending)}>Retry correction</button>}
      <button disabled={busy} onClick={()=>{setPending(null);setReload(value=>value+1);onChanged();}}>Refresh available groups</button>
      {loading&&<p role="status">Loading existing groups…</p>}{error&&<p role="alert">{error}</p>}
    </>}
  </section>;
}
