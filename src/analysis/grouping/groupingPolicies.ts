import { createHash,randomUUID } from 'node:crypto';
import type { StudioDatabase } from '../../storage/storageTypes';
import { StudioError } from '../../errors';
import { requireUuid } from '../../submissions/validation';
import { actionDigest,readAction,recordAnalysisAction } from '../analysisActions';
import { evaluateMatching } from './groupingEvaluation';
import { validateMatchingPolicy } from './groupingMatcher';
import type { createGroupingStore,RecognitionObservation } from './groupingStore';
import type { GroupingCandidate } from './groupingProposals';

export type CandidateSettings=Omit<GroupingCandidate,'enabled'|'evaluationDigest'>;
export interface EvaluationLimits {
  confidence:number;minimumMatches:number;minimumKnown:number;minimumNovel:number;
  maximumFalseAssociation:number;maximumMissedMatch:number;maximumManualReview:number;
  requiredStrata:string[];minimumPerStratum:number;
}
export interface EvaluationCase {embeddingId:string;expectedGroupId:string|null;stratum:string}
const hash=(value:unknown)=>createHash('sha256').update(JSON.stringify(value)).digest('hex');

/** One-sided exact binomial upper confidence limit, obtained by inverting CDF. */
export function binomialUpper(errors:number,total:number,confidence:number):number {
  if(!Number.isInteger(errors)||!Number.isInteger(total)||errors<0||errors>total||total<0||total>10000||
    !Number.isFinite(confidence)||confidence<=0||confidence>=1)throw new StudioError(400,'invalid_evaluation_counts');
  if(!total||errors===total)return 1;
  if(errors===0)return -Math.expm1(Math.log1p(-confidence)/total);
  const target=Math.log1p(-confidence);
  function logCdf(p:number) {
    let term=total*Math.log1p(-p),sum=term;
    for(let k=1;k<=errors;k++) {
      term+=Math.log(total-k+1)-Math.log(k)+Math.log(p)-Math.log1p(-p);
      const largest=Math.max(sum,term);sum=largest+Math.log(Math.exp(sum-largest)+Math.exp(term-largest));
    }
    return sum;
  }
  let lo=errors/total,hi=1;
  for(let i=0;i<60;i++) {const mid=(lo+hi)/2;if(logCdf(mid)>target)lo=mid;else hi=mid;}
  return hi;
}

export function qualityPass(observation:RecognitionObservation,candidate:CandidateSettings):boolean {
  const q=observation.quality;
  return !q.clipped&&Math.min(q.faceWidth,q.faceHeight)>=candidate.minimumFacePixels&&
    q.sharpness>=candidate.minimumSharpness&&q.detectorScore>=candidate.minimumDetectorScore;
}

export function createGroupingPolicies({db,store,now}:{db:StudioDatabase;store:ReturnType<typeof createGroupingStore>;now:()=>number}) {
  const c=db.connection;
  function snapshot(modelDigest:string,ids:string[]) {
    const records=new Map(store.references(modelDigest).map(face=>[face.id,face]));
    return ids.map(id=>{
      const record=records.get(id);if(!record)throw new StudioError(409,'evaluation_input_stale');
      // Unrelated members can change a group's UI revision without changing
      // this evaluated appearance, its identity, or its review authority.
      const {groupRevision,...face}=record;void groupRevision;return face;
    });
  }
  function inputDigest(input:ReturnType<typeof snapshot>,referenceIds:string[]) {
    const gallery=new Set(referenceIds);
    return hash(input.map(face=>gallery.has(face.id)?{...face,profileRef:null}:face));
  }
  function current(row:Record<string,unknown>):boolean {
    try {
      const scope=JSON.parse(String(row.inputs_json)) as string[]|{ids:string[];referenceIds:string[]};
      if(Array.isArray(scope))return hash(snapshot(String(row.model_digest),scope).map(face=>{
        const {automatic,...legacy}=face;void automatic;return legacy;
      }))===row.inputs_digest;
      if(!Array.isArray(scope.ids)||!Array.isArray(scope.referenceIds))return false;
      return inputDigest(snapshot(String(row.model_digest),scope.ids),scope.referenceIds)===row.inputs_digest;
    }
    catch(error) {if(error instanceof StudioError)return false;throw error;}
  }
  return {
    isCurrent(id:string) {
      const row=c.prepare('SELECT * FROM grouping_policies WHERE id=?').get(id);return !!row&&current(row);
    },
    list() {
      return c.prepare('SELECT * FROM grouping_policies ORDER BY created_at DESC,rowid DESC LIMIT 100').all().map(row=>({
        id:String(row.id),modelDigest:String(row.model_digest),revision:Number(row.revision),active:!!row.active&&current(row),
        current:current(row),report:JSON.parse(String(row.report_json)) as ReturnType<typeof evaluateMatching>&
          {bounds:{falseAssociation:number;missedMatch:number;manualReview:number};passed:boolean},
      }));
    },
    record(candidate:CandidateSettings,cases:EvaluationCase[],referenceIds:string[],limits:EvaluationLimits) {
      validateMatchingPolicy({...candidate,enabled:true,evaluationDigest:'0'.repeat(64)});
      if(!Number.isFinite(candidate.minimumFacePixels)||candidate.minimumFacePixels<=0||!Number.isFinite(candidate.minimumSharpness)||candidate.minimumSharpness<0||
        !Number.isFinite(candidate.minimumDetectorScore)||candidate.minimumDetectorScore<0||candidate.minimumDetectorScore>1)
        throw new StudioError(400,'invalid_grouping_quality_policy');
      const limitFields=['confidence','minimumMatches','minimumKnown','minimumNovel','maximumFalseAssociation','maximumMissedMatch','maximumManualReview','requiredStrata','minimumPerStratum'];
      if(!limits||typeof limits!=='object'||Array.isArray(limits)||Object.keys(limits).length!==limitFields.length||Object.keys(limits).some(key=>!limitFields.includes(key)))
        throw new StudioError(400,'invalid_evaluation_limits');
      if(!Number.isFinite(limits.confidence)||limits.confidence<=0||limits.confidence>=1||
        [limits.minimumMatches,limits.minimumKnown,limits.minimumNovel,limits.minimumPerStratum].some(n=>!Number.isInteger(n)||n<1)||
        [limits.maximumFalseAssociation,limits.maximumMissedMatch,limits.maximumManualReview].some(n=>!Number.isFinite(n)||n<0||n>=1)||
        !Array.isArray(limits.requiredStrata)||!limits.requiredStrata.length||limits.requiredStrata.length>32||new Set(limits.requiredStrata).size!==limits.requiredStrata.length||limits.requiredStrata.some(s=>typeof s!=='string'||!s.trim()||s.length>64)||
        !cases.length||cases.length>10000||!referenceIds.length)throw new StudioError(400,'invalid_evaluation_limits');
      if(cases.length*referenceIds.length>25000)throw new StudioError(400,'evaluation_work_limit');
      const ids=[...referenceIds,...cases.map(sample=>sample.embeddingId)];
      if(new Set(ids).size!==ids.length)throw new StudioError(400,'evaluation_reference_overlap');
      const input=snapshot(candidate.modelDigest,ids),byId=new Map(input.map(face=>[face.id,face]));
      const references=referenceIds.map(id=>byId.get(id)!);
      if(references.some(face=>!face.trusted))throw new StudioError(400,'evaluation_reference_unreviewed');
      const samples=cases.map(sample=>{
        const face=byId.get(sample.embeddingId)!;
        if(sample.expectedGroupId!==null&&!references.some(reference=>reference.groupId===sample.expectedGroupId))
          throw new StudioError(400,'evaluation_unknown_identity');
        return {id:sample.embeddingId,stratum:sample.stratum,expectedGroupId:sample.expectedGroupId,
          query:{...face,qualityAccepted:qualityPass(face,candidate)}};
      });
      const evaluation=evaluateMatching(samples,references.map(face=>({...face,qualityAccepted:qualityPass(face,candidate)})),candidate);
      const counts=evaluation.counts;
      const bounds={falseAssociation:binomialUpper(counts.falseAssociations,counts.matched,limits.confidence),
        missedMatch:binomialUpper(counts.missedMatches,counts.known,limits.confidence),
        manualReview:binomialUpper(counts.review,counts.samples,limits.confidence)};
      const passed=counts.matched>=limits.minimumMatches&&counts.known>=limits.minimumKnown&&
        counts.samples-counts.known>=limits.minimumNovel&&bounds.falseAssociation<=limits.maximumFalseAssociation&&
        bounds.missedMatch<=limits.maximumMissedMatch&&bounds.manualReview<=limits.maximumManualReview&&
        limits.requiredStrata.every(stratum=>(evaluation.strata[stratum]?.counts.samples??0)>=limits.minimumPerStratum);
      const report={...evaluation,bounds,limits,passed};
      const policy={...candidate,evaluationDigest:hash({report,quality:candidate}),enabled:true};
      const id=randomUUID();
      c.prepare('INSERT INTO grouping_policies(id,model_digest,candidate_json,report_json,inputs_json,inputs_digest,created_at) VALUES(?,?,?,?,?,?,?)')
        .run(id,candidate.modelDigest,JSON.stringify(policy),JSON.stringify(report),JSON.stringify({ids,referenceIds}),inputDigest(input,referenceIds),now());
      return {id,report,revision:0,active:false};
    },
    approve(id:string,expectedRevision:number,evidence:string,key:string) {
      requireUuid(id,'invalid_policy_id');requireUuid(key,'invalid_idempotency_key');
      if(!Number.isInteger(expectedRevision)||expectedRevision<0||typeof evidence!=='string'||!evidence.trim()||evidence.length>512)
        throw new StudioError(400,'invalid_policy_approval');
      const row=c.prepare('SELECT * FROM grouping_policies WHERE id=?').get(id);
      if(!row||!current(row))throw new StudioError(409,'evaluation_input_stale');
      if(!(JSON.parse(String(row.report_json)) as {passed:boolean}).passed)throw new StudioError(409,'evaluation_gate_failed');
      const digest=actionDigest('grouping_policy_approval',{id,expectedRevision,evidence});
      return db.transaction(()=>{
        const replay=readAction<{revision:number;replayed:boolean}>(db,key,'grouping_policy_approval',digest);
        if(replay) {if(!row.active||row.revision!==replay.revision)throw new StudioError(409,'policy_revision_conflict');return {...replay,replayed:true};}
        if(Number(row.revision)!==expectedRevision)throw new StudioError(409,'policy_revision_conflict');
        c.prepare('UPDATE grouping_policies SET active=0 WHERE model_digest=?').run(row.model_digest);
        const revision=expectedRevision+1;
        c.prepare('UPDATE grouping_policies SET active=1,revision=?,approval_evidence=? WHERE id=?').run(revision,evidence.trim(),id);
        const result={revision,replayed:false};recordAnalysisAction(db,key,'grouping_policy_approval',digest,result);return result;
      });
    },
    active(modelDigest:string) {
      const row=c.prepare('SELECT * FROM grouping_policies WHERE model_digest=? AND active=1').get(modelDigest);
      return row&&current(row)?{id:String(row.id),candidate:JSON.parse(String(row.candidate_json)) as GroupingCandidate}:null;
    },
    disable(id:string) {requireUuid(id,'invalid_policy_id');c.prepare('UPDATE grouping_policies SET active=0,revision=revision+1 WHERE id=?').run(id);},
  };
}
