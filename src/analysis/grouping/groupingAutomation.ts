import type { StudioDatabase } from '../../storage/storageTypes';
import { StudioError } from '../../errors';
import type { createGroupingStore } from './groupingStore';
import type { createGroupingPolicies } from './groupingPolicies';
import type { createGroupingProposals } from './groupingProposals';

/** Automatic results remain provisional. Only a separate human decision may
 * turn a result into an independently trusted recognition reference. */
export function createGroupingAutomation({db,store,policies,proposals,now}: {
  db:StudioDatabase;store:ReturnType<typeof createGroupingStore>;policies:ReturnType<typeof createGroupingPolicies>;
  proposals:ReturnType<typeof createGroupingProposals>;now:()=>number;
}) {
  const c=db.connection;
  return {
    current(modelDigest:string) {
      const faces=store.references(modelDigest),policy=policies.active(modelDigest);
      if(!policy)return faces;
      const byId=new Map(faces.map(face=>[face.id,face]));
      return faces.map(face=>{
        if(face.profileRef!==null||face.membershipRevision>0)return face;
        const automatic=c.prepare('SELECT * FROM grouping_auto_memberships WHERE embedding_id=? AND policy_id=?').get(face.id,policy.id);
        if(!automatic)return face;
        const proposal=proposals.current(face.id,faces);
        if(!proposal || proposal.id!==automatic.proposal_id || proposal.decision.kind!=='match')return face;
        const anchor=byId.get(String(automatic.anchor_id)),reference=byId.get(String(automatic.reference_id));
        if(!anchor?.trusted||anchor.anchorId!==anchor.id||!reference?.trusted||reference.anchorId!==anchor.id||anchor.groupId!==automatic.group_id)
          return face;
        return {...face,groupId:anchor.groupId,profileRef:anchor.profileRef,groupRevision:anchor.groupRevision,
          anchorId:anchor.id,trusted:false,automatic:true};
      });
    },
    run(modelDigest:string,limit:number,after=0) {
      if(!Number.isInteger(limit)||limit<1||limit>1000||!Number.isSafeInteger(after)||after<0)throw new StudioError(400,'invalid_grouping_limit');
      const policy=policies.active(modelDigest);
      if(!policy)throw new StudioError(409,'grouping_automation_disabled');
      const counts={matched:0,review:0,newGroups:0,unchanged:0};
      const faces=store.references(modelDigest),byId=new Map(faces.map(face=>[face.id,face]));
      const pending=c.prepare('SELECT id,rowid seq FROM grouping_embeddings WHERE model_digest=? AND rowid>? ORDER BY rowid').all(modelDigest,after)
        .flatMap(row=>{const face=byId.get(String(row.id));return face&&face.profileRef===null&&face.membershipRevision===0?[{face,seq:Number(row.seq)}]:[];});
      for(const {face:query} of pending.slice(0,limit)) {
        const suggestion=proposals.assess(query.id,policy.candidate,faces),match=suggestion.decision;
        if(match.kind!=='match') {
          c.prepare('DELETE FROM grouping_auto_memberships WHERE embedding_id=?').run(query.id);
          if(match.kind==='review')counts.review++;else counts.newGroups++;
          continue;
        }
        const reference=byId.get(match.referenceId),anchor=reference?.anchorId?byId.get(reference.anchorId):undefined;
        if(!reference?.trusted||!anchor?.trusted||anchor.anchorId!==anchor.id)throw new StudioError(409,'grouping_reference_stale');
        db.transaction(()=>{
          store.assertBasis(query.basis);store.assertBasis(reference.basis);store.assertBasis(anchor.basis);
          const prior=c.prepare('SELECT * FROM grouping_auto_memberships WHERE embedding_id=?').get(query.id);
          if(prior?.policy_id===policy.id&&prior.proposal_id===suggestion.id&&prior.reference_id===reference.id&&prior.anchor_id===anchor.id&&prior.group_id===anchor.groupId) {
            counts.unchanged++;return;
          }
          c.prepare('INSERT OR REPLACE INTO grouping_auto_memberships VALUES(?,?,?,?,?,?,?,?)')
            .run(query.id,suggestion.id,anchor.id,reference.id,policy.id,anchor.groupId,match.score,now());
          counts.matched++;
        });
      }
      return {...counts,policyId:policy.id,nextAfter:pending.length>limit?pending[limit-1].seq:null};
    },
  };
}
