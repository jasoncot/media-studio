import { randomUUID } from 'node:crypto';
import type { StudioDatabase } from '../../storage/storageTypes';
import { StudioError } from '../../errors';
import type { Rect } from '../../../shared/geometryTypes';
import type { AnalysisReports } from '../analysisTypes';
import type { createGroupingEligibility } from './groupingEligibility';
import {canonicalGroupId} from './groupingGroupIds';

export interface GroupingBasis {
  entryId: string; regionId: string; runId: string; grantId: string; generation: number;
  preparedId: string; reviewId: string | null; cropId: string | null;
  box: Rect; profileRef: string | null; reviewed: boolean;
  uprightWidth: number; uprightHeight: number; analysisWidth: number; analysisHeight: number;
}
export interface RecognitionObservation {
  modelDigest: string; workerFingerprint: string; embedding: number[];
  quality: { faceWidth: number; faceHeight: number; sharpness: number; clipped: boolean; detectorScore: number };
}

export function validateRecognitionObservation(value: RecognitionObservation): void {
  const q = value.quality;
  if (!/^[a-f0-9]{64}$/.test(value.modelDigest) || !/^[a-f0-9]{64}$/.test(value.workerFingerprint) ||
      !Array.isArray(value.embedding) || value.embedding.length !== 128 ||
      value.embedding.some(v => !Number.isFinite(v)) || !value.embedding.some(v => v !== 0) ||
      !q || ![q.faceWidth,q.faceHeight,q.sharpness,q.detectorScore].every(Number.isFinite) ||
      q.faceWidth <= 0 || q.faceHeight <= 0 || q.sharpness < 0 || q.detectorScore < 0 || q.detectorScore > 1 ||
      typeof q.clipped !== 'boolean') throw new StudioError(422,'invalid_grouping_observation');
}

/** Internal worker-result store. No API accepts caller-supplied embeddings or
 * trusted flags. Every read and write resolves current permission and review. */
export function createGroupingStore({db,eligibility,reports,now}: {
  db: StudioDatabase; eligibility: ReturnType<typeof createGroupingEligibility>;
  reports: Pick<AnalysisReports,'entry'>; now: () => number;
}) {
  const c=db.connection;
  function basis(entryId:string,regionId:string): GroupingBasis {
    const permit=eligibility.require(entryId,regionId);
    const report=reports.entry(entryId,'crop_review');
    if (report.status !== 'available' || !report.prepared || !report.machine || report.machine.id !== permit.runId)
      throw new StudioError(409,'grouping_basis_changed');
    const region=report.machine.faceRegions.find(face=>face.id===regionId);
    if (!region) throw new StudioError(409,'grouping_basis_changed');
    const review=report.review && 'crops' in report.review ? report.review : null;
    const crop=review?.crops.find(item=>item.proposalId===regionId);
    if (crop?.disposition === 'excluded') throw new StudioError(409,'grouping_face_excluded');
    const box=crop?.box??region.box;
    if(permit.authorizedBox&&['x','y','width','height'].some(key=>box[key as keyof Rect]!==permit.authorizedBox![key as keyof Rect]))
      throw new StudioError(403,'grouping_not_authorized');
    return {entryId,regionId,runId:permit.runId,grantId:permit.grantId,generation:permit.generation,
      preparedId:report.prepared.id,reviewId:review?.id??null,cropId:crop?.id??null,
      box,profileRef:crop?.profileRef??null,reviewed:crop?.disposition==='accepted',
      uprightWidth:report.prepared.uprightWidth,uprightHeight:report.prepared.uprightHeight,
      analysisWidth:report.prepared.analysisWidth,analysisHeight:report.prepared.analysisHeight};
  }
  function same(a:GroupingBasis,b:GroupingBasis):boolean {
    return a.entryId===b.entryId && a.regionId===b.regionId && a.runId===b.runId && a.grantId===b.grantId &&
      a.generation===b.generation && a.preparedId===b.preparedId && a.reviewId===b.reviewId &&
      a.cropId===b.cropId && a.profileRef===b.profileRef && a.reviewed===b.reviewed &&
      a.uprightWidth===b.uprightWidth && a.uprightHeight===b.uprightHeight &&
      a.analysisWidth===b.analysisWidth && a.analysisHeight===b.analysisHeight &&
      ['x','y','width','height'].every(key=>a.box[key as keyof Rect]===b.box[key as keyof Rect]);
  }
  function prune():void {
    c.prepare(`UPDATE face_groups SET profile_ref=NULL WHERE profile_ref IS NOT NULL
      AND NOT EXISTS(SELECT 1 FROM face_memberships m WHERE m.group_id=face_groups.id)`).run();
    c.prepare(`DELETE FROM face_groups WHERE NOT EXISTS(SELECT 1 FROM face_memberships m WHERE m.group_id=face_groups.id)
      AND NOT EXISTS(SELECT 1 FROM grouping_membership_reviews v WHERE v.group_id=face_groups.id)
      AND NOT EXISTS(SELECT 1 FROM face_group_redirects r WHERE r.source_id=face_groups.id OR r.target_id=face_groups.id)
      AND NOT EXISTS(SELECT 1 FROM grouping_auto_memberships a WHERE a.group_id=face_groups.id)
      AND NOT EXISTS(SELECT 1 FROM grouping_separations s WHERE s.first_group_id=face_groups.id OR s.second_group_id=face_groups.id)`).run();
  }
  return {
    basis,
    assertBasis(expected:GroupingBasis) {
      const current=basis(expected.entryId,expected.regionId);
      if (!same(expected,current)) throw new StudioError(409,'grouping_basis_changed');
      return current;
    },
    isCompleted(expected:GroupingBasis,modelDigest:string) {
      const current=basis(expected.entryId,expected.regionId);
      if(!same(expected,current))throw new StudioError(409,'grouping_basis_changed');
      for(const table of ['grouping_embeddings','grouping_abstentions'] as const) {
        const row=c.prepare(`SELECT basis_json FROM ${table} WHERE entry_id=? AND region_id=? AND model_digest=?`)
          .get(expected.entryId,expected.regionId,modelDigest);
        if(row&&same(JSON.parse(String(row.basis_json)) as GroupingBasis,current))return true;
      }
      return false;
    },
    recordReview(expected:GroupingBasis,modelDigest:string,reason:string) {
      if(!/^[a-f0-9]{64}$/.test(modelDigest) || !['ambiguous_face','invalid_face','invalid_landmarks','face_not_redetected'].includes(reason))
        throw new StudioError(422,'invalid_recognition_result');
      db.transaction(()=>{
        if(!same(expected,basis(expected.entryId,expected.regionId)))throw new StudioError(409,'grouping_basis_changed');
        c.prepare('INSERT OR REPLACE INTO grouping_abstentions VALUES(?,?,?,?,?,?,?,?)')
          .run(expected.entryId,expected.regionId,modelDigest,expected.grantId,expected.runId,JSON.stringify(expected),reason,now());
      });
    },
    completed(modelDigest:string):string[] {
      const keys=this.references(modelDigest).map(reference=>`${reference.basis.entryId}:${reference.basis.regionId}`);
      for(const row of c.prepare('SELECT * FROM grouping_abstentions WHERE model_digest=?').all(modelDigest)) {
        const saved=JSON.parse(String(row.basis_json)) as GroupingBasis;
        try {
          if(same(saved,basis(saved.entryId,saved.regionId))) {keys.push(`${saved.entryId}:${saved.regionId}`);continue;}
        } catch(error) {if(!(error instanceof StudioError))throw error;}
        c.prepare('DELETE FROM grouping_abstentions WHERE entry_id=? AND region_id=? AND model_digest=?').run(row.entry_id,row.region_id,modelDigest);
      }
      return keys;
    },
    save(expected:GroupingBasis,observation:RecognitionObservation) {
      validateRecognitionObservation(observation);
      return db.transaction(()=>{
        const current=basis(expected.entryId,expected.regionId);
        if (!same(expected,current)) throw new StudioError(409,'grouping_basis_changed');
        const existing=c.prepare(`SELECT e.id,e.basis_json,m.group_id FROM grouping_embeddings e
          JOIN face_memberships m ON m.embedding_id=e.id WHERE e.entry_id=? AND e.region_id=? AND e.model_digest=?`)
          .get(current.entryId,current.regionId,observation.modelDigest);
        if (existing && same(JSON.parse(String(existing.basis_json)) as GroupingBasis,current))
          return {id:String(existing.id),groupId:String(existing.group_id)};
        c.prepare('DELETE FROM grouping_embeddings WHERE entry_id=? AND region_id=? AND model_digest=?')
          .run(current.entryId,current.regionId,observation.modelDigest);
        prune();
        let groupId=current.reviewed && current.profileRef
          ? c.prepare('SELECT id FROM face_groups WHERE profile_ref=?').get(current.profileRef)?.id : undefined;
        if (!groupId) {
          groupId=randomUUID();
          c.prepare('INSERT INTO face_groups(id,profile_ref,created_at) VALUES(?,?,?)').run(groupId,current.reviewed?current.profileRef:null,now());
        }
        const id=randomUUID();
        c.prepare('INSERT INTO grouping_embeddings VALUES(?,?,?,?,?,?,?,?,?,?)').run(id,current.entryId,current.regionId,
          current.runId,current.grantId,current.reviewId,observation.modelDigest,JSON.stringify(current),JSON.stringify(observation),now());
        c.prepare('INSERT INTO face_memberships VALUES(?,?,?,?)').run(id,groupId,current.reviewed?'reviewed':'provisional',now());
        return {id,groupId:String(groupId)};
      });
    },
    references(modelDigest:string) {
      const result=[];
      for (const row of c.prepare(`SELECT e.*,m.group_id,m.source FROM grouping_embeddings e
        JOIN face_memberships m ON m.embedding_id=e.id WHERE e.model_digest=? ORDER BY e.id`).all(modelDigest)) {
        const saved=JSON.parse(String(row.basis_json)) as GroupingBasis;
        try {
          if (!same(saved,basis(saved.entryId,saved.regionId))) {
            c.prepare('DELETE FROM grouping_embeddings WHERE id=?').run(row.id); continue;
          }
        } catch(error) {
          if (!(error instanceof StudioError) || !['grouping_not_authorized','grouping_basis_changed','grouping_face_excluded'].includes(error.code)) throw error;
          c.prepare('DELETE FROM grouping_embeddings WHERE id=?').run(row.id); continue;
        }
        const observation=JSON.parse(String(row.observation_json)) as RecognitionObservation;
        const group=c.prepare('SELECT profile_ref,label_revision FROM face_groups WHERE id=?').get(row.group_id);
        const reviewed=row.source==='reviewed';
        result.push({id:String(row.id),groupId:String(row.group_id),profileRef:saved.profileRef??(group?.profile_ref?String(group.profile_ref):null),
          groupRevision:Number(group?.label_revision??0),trusted:reviewed,anchorId:reviewed?String(row.id):null,
          membershipRevision:0,automatic:false,eligible:true as const,basis:saved,...observation});
      }
      // All bases are checked before resolving dependent reviews. An accepted
      // likeness uses the original independently reviewed anchor, never a chain.
      const seeds=new Map(result.map(row=>[row.id,{...row}]));
      for(const face of result) {
        const review=c.prepare('SELECT * FROM grouping_membership_reviews WHERE embedding_id=? ORDER BY revision DESC LIMIT 1').get(face.id);
        if(!review)continue;
        face.membershipRevision=Number(review.revision);
        if(review.decision!=='accept')continue;
        const anchor=seeds.get(String(review.anchor_id));
        if(!anchor?.trusted || anchor.groupId!==canonicalGroupId(db,String(review.group_id)) ||
          face.trusted && face.profileRef && face.profileRef!==anchor.profileRef)continue;
        face.groupId=anchor.groupId;face.groupRevision=anchor.groupRevision;face.profileRef=anchor.profileRef;face.trusted=true;face.anchorId=anchor.id;
      }
      prune();
      return result;
    },
  };
}
