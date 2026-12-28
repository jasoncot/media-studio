import { randomUUID } from 'node:crypto';
import type { StudioDatabase } from '../../storage/storageTypes';
import { StudioError } from '../../errors';
import { requireUuid } from '../../submissions/validation';
import { actionDigest, readAction, recordAnalysisAction } from '../analysisActions';
import type { createGroupingStore } from './groupingStore';
import type { createGroupingProposals } from './groupingProposals';

export function createGroupingMemberships({db,store,proposals,now}: {
  db:StudioDatabase;store:ReturnType<typeof createGroupingStore>;
  proposals:ReturnType<typeof createGroupingProposals>;now:()=>number;
}) {
  const c=db.connection;
  return {
    label(groupId:string,profileRef:string,expectedRevision:number,key:string,reviewedFaceId?:string) {
      requireUuid(groupId,'invalid_group_id');requireUuid(key,'invalid_idempotency_key');
      if(typeof profileRef!=='string'||!profileRef || !Number.isSafeInteger(expectedRevision)||expectedRevision<0)
        throw new StudioError(400,'invalid_group_label');
      if(!c.prepare("SELECT 1 FROM media_references WHERE kind='profile' AND ref=?").get(profileRef))
        throw new StudioError(404,'profile_not_found');
      const models=c.prepare('SELECT DISTINCT model_digest FROM grouping_embeddings').all();
      const members=models.flatMap(row=>store.references(String(row.model_digest))).filter(face=>face.groupId===groupId);
      if(!members.length)throw new StudioError(409,'grouping_group_unavailable');
      if(reviewedFaceId!==undefined&&!members.some(face=>face.id===reviewedFaceId))throw new StudioError(409,'grouping_label_requires_reference');
      if(members.some(face=>face.basis.profileRef && face.basis.profileRef!==profileRef))
        throw new StudioError(409,'reviewed_identity_conflict');
      const digest=actionDigest('grouping_group_label',{groupId,profileRef,expectedRevision,...(reviewedFaceId?{reviewedFaceId}:{})});
      return db.transaction(()=>{
        const group=c.prepare('SELECT * FROM face_groups WHERE id=?').get(groupId);
        const replay=readAction<{revision:number;replayed:boolean}>(db,key,'grouping_group_label',digest);
        if(replay) {
          if(group?.profile_ref!==profileRef || group.label_revision!==replay.revision)throw new StudioError(409,'group_revision_conflict');
          return {...replay,replayed:true};
        }
        if(!group||Number(group.label_revision)!==expectedRevision)throw new StudioError(409,'group_revision_conflict');
        if(c.prepare('SELECT 1 FROM face_groups WHERE profile_ref=? AND id!=?').get(profileRef,groupId))
          throw new StudioError(409,'profile_already_grouped');
        for(const member of members)store.assertBasis(member.basis);
        const revision=expectedRevision+1;
        c.prepare('UPDATE face_groups SET profile_ref=?,label_revision=? WHERE id=?').run(profileRef,revision,groupId);
        c.prepare("UPDATE face_memberships SET source='reviewed' WHERE group_id=?").run(groupId);
        const result={revision,replayed:false};
        recordAnalysisAction(db,key,'grouping_group_label',digest,result);
        return result;
      });
    },
    review(embeddingId:string,expectedRevision:number,proposalId:string|null,decision:'accept'|'reject'|'detach',key:string) {
      requireUuid(embeddingId,'invalid_embedding_id');requireUuid(key,'invalid_idempotency_key');
      if(!Number.isSafeInteger(expectedRevision)||expectedRevision<0||!['accept','reject','detach'].includes(decision))
        throw new StudioError(400,'invalid_membership_review');
      if(proposalId!==null)requireUuid(proposalId,'invalid_proposal_id');
      const embedding=c.prepare('SELECT model_digest FROM grouping_embeddings WHERE id=?').get(embeddingId);
      if(!embedding)throw new StudioError(409,'grouping_embedding_unavailable');
      const references=store.references(String(embedding.model_digest)),query=references.find(face=>face.id===embeddingId);
      if(!query)throw new StudioError(409,'grouping_embedding_unavailable');
      const digest=actionDigest('grouping_membership_review',{embeddingId,expectedRevision,proposalId,decision});
      const replay=readAction<{id:string;revision:number;replayed:boolean}>(db,key,'grouping_membership_review',digest);
      if(replay) {
        const saved=c.prepare('SELECT * FROM grouping_membership_reviews WHERE id=? AND embedding_id=?').get(replay.id,embeddingId);
        if(query.membershipRevision!==replay.revision || !saved)
          throw new StudioError(409,'membership_revision_conflict');
        if(saved.decision==='accept' && (!saved.anchor_id || query.anchorId!==saved.anchor_id))
          throw new StudioError(409,'grouping_proposal_stale');
        return {...replay,replayed:true};
      }
      if(query.membershipRevision!==expectedRevision)throw new StudioError(409,'membership_revision_conflict');
      const proposal=decision==='detach'?null:proposals.current(embeddingId);
      if(decision!=='detach' && (!proposal || proposal.id!==proposalId || proposal.decision.kind!=='match'))
        throw new StudioError(409,'grouping_proposal_stale');
      const match=proposal?.decision.kind==='match'?proposal.decision:null;
      const target=match?references.find(face=>face.id===match.referenceId):undefined;
      const provisionalSeed=target&&!target.trusted&&target.profileRef===null&&target.membershipRevision===0&&
        c.prepare("SELECT 1 FROM grouping_auto_memberships WHERE embedding_id=? AND anchor_id=embedding_id AND reference_id=embedding_id AND kind='seed'").get(target.id);
      const anchor=provisionalSeed?target:target?.anchorId?references.find(face=>face.id===target.anchorId):undefined;
      if(decision==='accept' && (!anchor || !provisionalSeed&&(!anchor.trusted || anchor.anchorId!==anchor.id) ||
        query.trusted && query.profileRef && query.profileRef!==anchor.profileRef))
        throw new StudioError(409,'reviewed_identity_conflict');
      return db.transaction(()=>{
        store.assertBasis(query.basis);
        if(anchor)store.assertBasis(anchor.basis);
        const latest=c.prepare('SELECT COALESCE(MAX(revision),0) n FROM grouping_membership_reviews WHERE embedding_id=?').get(embeddingId);
        if(Number(latest?.n)!==expectedRevision)throw new StudioError(409,'membership_revision_conflict');
        const id=randomUUID(),revision=expectedRevision+1;
        if(decision==='accept'&&provisionalSeed)c.prepare("UPDATE face_memberships SET source='reviewed' WHERE embedding_id=?").run(anchor!.id);
        c.prepare('INSERT INTO grouping_membership_reviews VALUES(?,?,?,?,?,?,?,?)').run(id,embeddingId,revision,decision,
          proposal?.id??null,anchor?.id??null,target?.groupId??null,now());
        const physical=c.prepare('SELECT group_id FROM face_memberships WHERE embedding_id=?').get(embeddingId);
        const automatic=c.prepare('SELECT group_id FROM grouping_auto_memberships WHERE embedding_id=?').get(embeddingId);
        for(const groupId of new Set([query.groupId,target?.groupId,physical?String(physical.group_id):undefined,automatic?String(automatic.group_id):undefined]))
          if(groupId)c.prepare('UPDATE face_groups SET label_revision=label_revision+1 WHERE id=?').run(groupId);
        const result={id,revision,replayed:false};
        recordAnalysisAction(db,key,'grouping_membership_review',digest,result,{entryId:query.basis.entryId});
        return result;
      });
    },
  };
}
