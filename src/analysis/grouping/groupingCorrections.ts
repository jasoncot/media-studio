import {randomUUID} from 'node:crypto';
import type {StudioDatabase} from '../../storage/storageTypes';
import {StudioError} from '../../errors';
import {requireUuid} from '../../submissions/validation';
import {actionDigest,readAction,recordAnalysisAction} from '../analysisActions';
import type {createGroupingStore} from './groupingStore';

interface CorrectionReceipt {groupId:string;revision:number;inputIds:string[];replayed:boolean}
export function createGroupingCorrections({db,store,now,faces}:{db:StudioDatabase;store:ReturnType<typeof createGroupingStore>;now:()=>number;
  faces?:(model:string)=>ReturnType<typeof store.references>}) {
  const c=db.connection;
  function all() {return c.prepare('SELECT DISTINCT model_digest FROM grouping_embeddings').all().flatMap(row=>faces?faces(String(row.model_digest)):store.references(String(row.model_digest)));}
  function version(id:string,expected:number) {
    if(!Number.isSafeInteger(expected)||expected<0)throw new StudioError(400,'invalid_revision');
    const row=c.prepare('SELECT * FROM face_groups WHERE id=?').get(id);
    if(!row||Number(row.label_revision)!==expected)throw new StudioError(409,'group_revision_conflict');
    return row;
  }
  function replay(key:string,operation:string,digest:string,faces:ReturnType<typeof all>) {
    const saved=readAction<CorrectionReceipt>(db,key,operation,digest);
    if(!saved)return null;
    if(!saved.inputIds.every(id=>faces.some(face=>face.id===id&&face.groupId===saved.groupId)))
      throw new StudioError(409,'group_correction_stale');
    version(saved.groupId,saved.revision);
    return {groupId:saved.groupId,revision:saved.revision,replayed:true};
  }
  function materialize(face:ReturnType<typeof all>[number],groupId:string) {
    c.prepare("UPDATE face_memberships SET group_id=?,source='reviewed' WHERE embedding_id=?").run(groupId,face.id);
    c.prepare('INSERT INTO grouping_membership_reviews VALUES(?,?,?,?,NULL,NULL,NULL,?)')
      .run(randomUUID(),face.id,face.membershipRevision+1,'detach',now());
  }
  return {
    groups() {
      const grouped=new Map<string,{id:string;profileRef:string|null;revision:number;faces:number}>();
      for(const face of all()) {
        const group=grouped.get(face.groupId);
        if(group)group.faces++;
        else grouped.set(face.groupId,{id:face.groupId,profileRef:face.profileRef,revision:face.groupRevision,faces:1});
      }
      return [...grouped.values()];
    },
    merge(sourceId:string,targetId:string,expectedRevision:number,targetRevision:number,key:string) {
      requireUuid(sourceId,'invalid_group_id');requireUuid(targetId,'invalid_group_id');requireUuid(key,'invalid_idempotency_key');
      if(sourceId===targetId)throw new StudioError(400,'same_group');
      const digest=actionDigest('grouping_merge',{sourceId,targetId,expectedRevision,targetRevision}),faces=all();
      const old=replay(key,'grouping_merge',digest,faces);if(old)return old;
      const source=version(sourceId,expectedRevision),target=version(targetId,targetRevision);
      const sourceFaces=faces.filter(face=>face.groupId===sourceId),targetFaces=faces.filter(face=>face.groupId===targetId);
      if(!sourceFaces.length||!targetFaces.length)throw new StudioError(409,'grouping_group_unavailable');
      if(source.profile_ref&&target.profile_ref&&source.profile_ref!==target.profile_ref)
        throw new StudioError(409,'reviewed_identity_conflict');
      const profile=target.profile_ref??source.profile_ref;
      if([...sourceFaces,...targetFaces].some(face=>face.basis.profileRef&&face.basis.profileRef!==profile))
        throw new StudioError(409,'reviewed_identity_conflict');
      return db.transaction(()=>{
        version(sourceId,expectedRevision);version(targetId,targetRevision);
        for(const face of [...sourceFaces,...targetFaces])store.assertBasis(face.basis);
        c.prepare('UPDATE face_groups SET profile_ref=NULL,label_revision=label_revision+1 WHERE id=?').run(sourceId);
        const revision=targetRevision+1;
        c.prepare('UPDATE face_groups SET profile_ref=?,label_revision=? WHERE id=?').run(profile,revision,targetId);
        for(const face of [...sourceFaces,...targetFaces])materialize(face,targetId);
        c.prepare('INSERT INTO face_group_redirects VALUES(?,?,?)').run(sourceId,targetId,now());
        c.prepare('DELETE FROM grouping_auto_memberships WHERE group_id IN (?,?)').run(sourceId,targetId);
        const saved={groupId:targetId,revision,inputIds:sourceFaces.map(face=>face.id),replayed:false};
        recordAnalysisAction(db,key,'grouping_merge',digest,saved);
        return {groupId:targetId,revision,replayed:false};
      });
    },
    split(sourceId:string,expectedRevision:number,selection:Array<{embeddingId:string;expectedRevision:number}>,key:string) {
      requireUuid(sourceId,'invalid_group_id');requireUuid(key,'invalid_idempotency_key');
      if(!Array.isArray(selection)||!selection.length||selection.length>100||selection.some(face=>!face||typeof face!=='object')||new Set(selection.map(face=>face.embeddingId)).size!==selection.length)
        throw new StudioError(400,'invalid_split_selection');
      for(const face of selection){requireUuid(face.embeddingId,'invalid_embedding_id');if(!Number.isSafeInteger(face.expectedRevision)||face.expectedRevision<0)throw new StudioError(400,'invalid_revision');}
      const ordered=[...selection].sort((a,b)=>a.embeddingId.localeCompare(b.embeddingId));
      const digest=actionDigest('grouping_split',{sourceId,expectedRevision,selection:ordered}),faces=all();
      const old=replay(key,'grouping_split',digest,faces);if(old)return old;
      version(sourceId,expectedRevision);
      const selected=ordered.map(item=>{
        const face=faces.find(face=>face.id===item.embeddingId&&face.groupId===sourceId);
        if(!face)throw new StudioError(409,'group_correction_stale');
        if(face.membershipRevision!==item.expectedRevision)throw new StudioError(409,'membership_revision_conflict');
        if(face.basis.profileRef)throw new StudioError(409,'reviewed_identity_conflict');
        return face;
      });
      const selectedIds=new Set(selected.map(face=>face.id));
      const otherFaces=faces.filter(face=>face.groupId===sourceId&&!selectedIds.has(face.id));
      const remaining=faces.filter(face=>face.groupId===sourceId&&!selectedIds.has(face.id)&&face.trusted);
      return db.transaction(()=>{
        version(sourceId,expectedRevision);
        for(const face of [...selected,...remaining])store.assertBasis(face.basis);
        // The split confirms the unselected human-reviewed remainder as one
        // group; it must not disappear merely because its original anchor moved.
        for(const face of remaining)materialize(face,sourceId);
        const groupId=randomUUID();
        c.prepare('INSERT INTO face_groups(id,profile_ref,created_at) VALUES(?,NULL,?)').run(groupId,now());
        const separated=new Set([sourceId,...otherFaces.map(face=>String(c.prepare('SELECT group_id FROM face_memberships WHERE embedding_id=?').get(face.id)!.group_id))]);
        for(const oldGroup of separated)c.prepare('INSERT OR IGNORE INTO grouping_separations VALUES(?,?,?)').run(oldGroup,groupId,now());
        for(const face of selected) {
          materialize(face,groupId);
          c.prepare('DELETE FROM grouping_auto_memberships WHERE embedding_id=? OR anchor_id=? OR reference_id=?').run(face.id,face.id,face.id);
        }
        c.prepare('UPDATE face_groups SET label_revision=label_revision+1 WHERE id=?').run(sourceId);
        const saved={groupId,revision:0,inputIds:selected.map(face=>face.id),replayed:false};
        recordAnalysisAction(db,key,'grouping_split',digest,saved);
        return {groupId,revision:0,replayed:false};
      });
    },
  };
}
