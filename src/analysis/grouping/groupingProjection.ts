import type {StudioDatabase} from '../../storage/storageTypes';
import type {createGroupingAutomation} from './groupingAutomation';
import type {GroupedFaceIdentity} from '../../../shared/analysisDtos';
import pins from '../../../runtime/models.lock.json';

/** Cached metadata only; current grant expiry and every DB write invalidate it.
 * The store behind automation uses undecorated reports to avoid recursion. */
export function createGroupingProjection({db,automation,now}:{db:StudioDatabase;automation:ReturnType<typeof createGroupingAutomation>;now:()=>number}) {
  let token='',cachedAt=0,expires=0,result=new Map<string,GroupedFaceIdentity[]>();
  const currentToken=()=>`${String(db.connection.prepare('SELECT total_changes() n').get()?.n)}:${String(db.connection.prepare('PRAGMA data_version').get()?.data_version)}`;
  return ()=>{
    const stamp=now();
    if(token===currentToken()&&stamp>=cachedAt&&stamp<expires)return result;
    const next=new Map<string,GroupedFaceIdentity[]>();
    for(const face of automation.current(pins.sface.sha256)) {
      if(!face.trusted&&!face.automatic)continue;
      const values=next.get(face.basis.entryId)??[];
      values.push({regionId:face.basis.regionId,runId:face.basis.runId,preparedId:face.basis.preparedId,
        groupId:face.groupId,profileRef:face.profileRef,source:face.automatic?'automatic':'reviewed'});
      next.set(face.basis.entryId,values);
    }
    const expiry=db.connection.prepare(`SELECT MIN(g.expires_at) expiry FROM pilot_grants g
      JOIN pilot_purposes p ON p.grant_id=g.id WHERE p.purpose='crop_review' AND p.state='active' AND g.expires_at>?`).get(stamp)?.expiry;
    expires=expiry===null||expiry===undefined?Infinity:Number(expiry);cachedAt=stamp;token=currentToken();result=next;
    return result;
  };
}
