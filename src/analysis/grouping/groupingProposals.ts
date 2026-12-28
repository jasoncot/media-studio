import { createHash, randomUUID } from 'node:crypto';
import type { StudioDatabase } from '../../storage/storageTypes';
import { StudioError } from '../../errors';
import type { createGroupingStore, RecognitionObservation } from './groupingStore';
import { matchFace, validateMatchingPolicy, type MatchingPolicy, type FaceMatch } from './groupingMatcher';
import {canonicalGroupId} from './groupingGroupIds';

export interface GroupingCandidate extends MatchingPolicy {
  minimumFacePixels:number; minimumSharpness:number; minimumDetectorScore:number;
}
export interface GroupingSuggestion {
  id:string; embeddingId:string; decision:FaceMatch; candidateDigest:string;
  galleryDigest:string; automationApplied:false;
}
const digest=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** Evaluates and persists suggestions only. The candidate's enabled flag controls
 * evaluation of the matcher; it grants no authority to apply assignments. */
export function createGroupingProposals({db,store,now}: {
  db:StudioDatabase;store:ReturnType<typeof createGroupingStore>;now:()=>number;
}) {
  const c=db.connection;
  const snapshotDigests=new WeakMap<ReturnType<typeof store.references>,string>();
  function canonical(candidate:GroupingCandidate):GroupingCandidate {
    validateMatchingPolicy(candidate);
    if(!Number.isFinite(candidate.minimumFacePixels) || candidate.minimumFacePixels<=0 ||
      !Number.isFinite(candidate.minimumSharpness) || candidate.minimumSharpness<0 ||
      !Number.isFinite(candidate.minimumDetectorScore) || candidate.minimumDetectorScore<0 || candidate.minimumDetectorScore>1)
      throw new StudioError(400,'invalid_grouping_quality_policy');
    return {modelDigest:candidate.modelDigest,evaluationDigest:candidate.evaluationDigest,
      threshold:candidate.threshold,minimumMargin:candidate.minimumMargin,enabled:candidate.enabled,
      minimumFacePixels:candidate.minimumFacePixels,minimumSharpness:candidate.minimumSharpness,
      minimumDetectorScore:candidate.minimumDetectorScore};
  }
  function quality(observation:RecognitionObservation,candidate:GroupingCandidate):boolean {
    const q=observation.quality;
    return !q.clipped && Math.min(q.faceWidth,q.faceHeight)>=candidate.minimumFacePixels &&
      q.sharpness>=candidate.minimumSharpness && q.detectorScore>=candidate.minimumDetectorScore;
  }
  function context(embeddingId:string,candidate:GroupingCandidate,snapshot?:ReturnType<typeof store.references>) {
    const references=snapshot??store.references(candidate.modelDigest);
    let referenceSetDigest=snapshotDigests.get(references);
    if(!referenceSetDigest){referenceSetDigest=digest(references.filter(face=>face.trusted));snapshotDigests.set(references,referenceSetDigest);}
    const query=references.find(row=>row.id===embeddingId);
    if(!query)throw new StudioError(409,'grouping_embedding_unavailable');
    const rejected=new Set(c.prepare(`SELECT group_id FROM grouping_membership_reviews
      WHERE embedding_id=? AND decision='reject'`).all(embeddingId).map(row=>canonicalGroupId(db,String(row.group_id))));
    const gallery=references.filter(row=>row.id!==embeddingId && row.trusted && !rejected.has(row.groupId))
      .map(row=>({...row,qualityAccepted:quality(row,candidate)}));
    // The whole gallery binds runner-up ambiguity, labels and permission, not just the winner.
    return {query,gallery,galleryDigest:digest({query,referenceSetDigest,rejected:[...rejected].sort()}),candidateDigest:digest(candidate)};
  }
  function read(row:Record<string,unknown>):GroupingSuggestion {
    return {id:String(row.id),embeddingId:String(row.embedding_id),decision:JSON.parse(String(row.decision_json)) as FaceMatch,
      candidateDigest:String(row.candidate_digest),galleryDigest:String(row.gallery_digest),automationApplied:false};
  }
  return {
    assess(embeddingId:string,input:GroupingCandidate,snapshot?:ReturnType<typeof store.references>):GroupingSuggestion {
      const candidate=canonical(input);
      // Permission pruning occurs before starting the decision transaction.
      const {query,gallery,galleryDigest,candidateDigest}=context(embeddingId,candidate,snapshot);
      const decision=matchFace({...query,qualityAccepted:quality(query,candidate)},gallery,candidate);
      return db.transaction(()=>{
        store.assertBasis(query.basis);
        if(decision.kind==='match')store.assertBasis(gallery.find(row=>row.id===decision.referenceId)!.basis);
        const prior=c.prepare('SELECT * FROM grouping_match_proposals WHERE embedding_id=? AND candidate_digest=? AND gallery_digest=?')
          .get(embeddingId,candidateDigest,galleryDigest);
        if(prior)return read(prior);
        const id=randomUUID();
        c.prepare('INSERT INTO grouping_match_proposals VALUES(?,?,?,?,?,?,?,?)').run(id,embeddingId,
          decision.kind==='match'?decision.referenceId:null,candidateDigest,galleryDigest,JSON.stringify(candidate),JSON.stringify(decision),now());
        return {id,embeddingId,decision,candidateDigest,galleryDigest,automationApplied:false};
      });
    },
    current(embeddingId:string,snapshot?:ReturnType<typeof store.references>):GroupingSuggestion|null {
      const embedding=c.prepare('SELECT model_digest FROM grouping_embeddings WHERE id=?').get(embeddingId);
      if(!embedding)throw new StudioError(409,'grouping_embedding_unavailable');
      // Resolve current permission even if there is no suggestion yet.
      if(!(snapshot??store.references(String(embedding.model_digest))).some(row=>row.id===embeddingId))
        throw new StudioError(409,'grouping_embedding_unavailable');
      const row=c.prepare('SELECT * FROM grouping_match_proposals WHERE embedding_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1').get(embeddingId);
      if(!row)return null;
      const candidate=canonical(JSON.parse(String(row.candidate_json)) as GroupingCandidate);
      return context(embeddingId,candidate,snapshot).galleryDigest===row.gallery_digest?read(row):null;
    },
  };
}
