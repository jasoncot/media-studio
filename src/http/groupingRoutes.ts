import type { OperatorRoutes } from './operatorRoutes';
import { operatorBody, operatorPage, sendOperatorJson } from './operatorRoutes';
import type { StudioDatabase } from '../storage/storageTypes';
import type { createGroupingStore } from '../analysis/grouping/groupingStore';
import type { createGroupingProposals } from '../analysis/grouping/groupingProposals';
import type { createGroupingMemberships } from '../analysis/grouping/groupingMemberships';
import type { AnalysisReports } from '../analysis/analysisTypes';
import type { GroupingFacePage } from '../../shared/analysisDtos';
import pins from '../../runtime/models.lock.json';
import type {createGroupingPolicies} from '../analysis/grouping/groupingPolicies';
import type {createGroupingAutomation} from '../analysis/grouping/groupingAutomation';
import {StudioError} from '../errors';
import type {createGroupingCorrections} from '../analysis/grouping/groupingCorrections';
import type {FaceGroupPage} from '../../shared/analysisDtos';
import type {createGroupingMatchJobs} from '../analysis/grouping/groupingMatchJobs';
import type {createRecognitionQueue} from '../analysis/grouping/recognitionQueue';
import {requireUuid} from '../submissions/validation';
import {actionDigest,readAction,recordAnalysisAction} from '../analysis/analysisActions';
import type {CandidateSettings,EvaluationCase,EvaluationLimits} from '../analysis/grouping/groupingPolicies';
import {validateMatchingPolicy} from '../analysis/grouping/groupingMatcher';

export function createGroupingRoutes({db,store,proposals,memberships,reports,policies,automation,corrections,matchJobs,recognitionQueue}: {
  db:StudioDatabase;store:ReturnType<typeof createGroupingStore>;proposals:ReturnType<typeof createGroupingProposals>;
  memberships:ReturnType<typeof createGroupingMemberships>;reports:Pick<AnalysisReports,'entry'>;
  policies?:ReturnType<typeof createGroupingPolicies>;automation?:ReturnType<typeof createGroupingAutomation>;
  corrections?:ReturnType<typeof createGroupingCorrections>;
  matchJobs?:ReturnType<typeof createGroupingMatchJobs>;
  recognitionQueue?:ReturnType<typeof createRecognitionQueue>;
}):OperatorRoutes {
  return {async handle(request,response,signal) {
    const url=new URL(request.url??'/','http://studio.invalid');
    if(url.pathname==='/api/v1/analysis/grouping/recognition') {
      if(!recognitionQueue)throw new StudioError(503,'recognition_unavailable');
      if(request.method==='GET'){sendOperatorJson(response,200,await recognitionQueue.status());return true;}
      if(request.method==='POST'){
        await operatorBody(request,signal,[]);await recognitionQueue.request(request.headers['idempotency-key']?.toString()??'');
        sendOperatorJson(response,202,await recognitionQueue.status());return true;
      }
    }
    if(url.pathname==='/api/v1/analysis/grouping/recognition/stop'&&request.method==='POST'){
      if(!recognitionQueue)throw new StudioError(503,'recognition_unavailable');await operatorBody(request,signal,[]);
      await recognitionQueue.stop();sendOperatorJson(response,200,await recognitionQueue.status());return true;
    }
    if(url.pathname==='/api/v1/analysis/grouping/faces' && request.method==='GET') {
      const {after,limit}=operatorPage(url),references=store.references(pins.sface.sha256);
      const projected=new Map((automation?.current(pins.sface.sha256)??references).map(face=>[face.id,face]));
      const page:GroupingFacePage={items:[],nextAfter:null,automationEnabled:!!policies?.active(pins.sface.sha256)};
      const rows=db.connection.prepare('SELECT id,rowid seq FROM grouping_embeddings WHERE model_digest=? AND rowid>? ORDER BY rowid').iterate(pins.sface.sha256,after);
      for(const row of rows) {
        const face=projected.get(String(row.id));
        const original=references.find(item=>item.id===row.id);
        if(!face)continue;
        if(page.items.length===limit)break;
        const report=reports.entry(face.basis.entryId,'crop_review');
        if(report.status!=='available')continue;
        const proposal=proposals.current(face.id,references),match=proposal?.decision.kind==='match'?proposal.decision:null;
        const reference=match?references.find(item=>item.id===match.referenceId):null;
        const referenceReport=reference?reports.entry(reference.basis.entryId,'crop_review'):null;
        page.items.push({embeddingId:face.id,entryId:face.basis.entryId,groupId:face.groupId,profileRef:face.profileRef,canLabel:original?.groupId===face.groupId,
          reviewed:face.trusted,membershipRevision:face.membershipRevision,groupRevision:face.groupRevision,box:face.basis.box,
          automatic:face.automatic,
          uprightWidth:face.basis.uprightWidth,uprightHeight:face.basis.uprightHeight,
          preview:report.media.find(media=>media.kind==='preview')??null,
          suggestion:proposal&&match&&reference&&referenceReport?.status==='available'&&match.groupId!==original?.groupId?{id:proposal.id,groupId:match.groupId,
            profileRef:match.profileRef,score:match.score,reference:{box:reference.basis.box,uprightWidth:reference.basis.uprightWidth,
              uprightHeight:reference.basis.uprightHeight,preview:referenceReport.media.find(media=>media.kind==='preview')??null}}:null});
        page.nextAfter=Number(row.seq);
      }
      if(page.items.length<limit)page.nextAfter=null;
      sendOperatorJson(response,200,page);return true;
    }
    const review=/^\/api\/v1\/analysis\/grouping\/faces\/([^/]+)\/membership$/.exec(url.pathname);
    if(url.pathname==='/api/v1/analysis/grouping/groups'&&request.method==='GET') {
      if(!corrections)throw new StudioError(503,'grouping_unavailable');
      const {after,limit}=operatorPage(url),groups=new Map(corrections.groups().map(group=>[group.id,group]));
      const page:FaceGroupPage={items:[],nextAfter:null};
      for(const row of db.connection.prepare('SELECT id,rowid seq FROM face_groups WHERE rowid>? ORDER BY rowid').iterate(after)) {
        const group=groups.get(String(row.id));if(!group)continue;
        if(page.items.length===limit)break;
        page.items.push({...group,seq:Number(row.seq)});page.nextAfter=Number(row.seq);
      }
      if(page.items.length<limit)page.nextAfter=null;
      sendOperatorJson(response,200,page);return true;
    }
    const correction=/^\/api\/v1\/analysis\/grouping\/groups\/([^/]+)\/(merge|split)$/.exec(url.pathname);
    if(correction&&request.method==='POST') {
      if(!corrections)throw new StudioError(503,'grouping_unavailable');
      const key=request.headers['idempotency-key']?.toString()??'';
      if(correction[2]==='merge') {
        const body=await operatorBody(request,signal,['targetGroupId','expectedRevision','targetRevision']);
        sendOperatorJson(response,200,corrections.merge(correction[1],body.targetGroupId as string,body.expectedRevision as number,body.targetRevision as number,key));
      }else {
        const body=await operatorBody(request,signal,['expectedRevision','faces']);
        sendOperatorJson(response,200,corrections.split(correction[1],body.expectedRevision as number,body.faces as Array<{embeddingId:string;expectedRevision:number}>,key));
      }
      matchJobs?.enqueue(pins.sface.sha256);
      return true;
    }
    if(url.pathname==='/api/v1/analysis/grouping/policies'&&request.method==='GET') {
      sendOperatorJson(response,200,{items:policies?.list()??[]});return true;
    }
    if(url.pathname==='/api/v1/analysis/grouping/policies'&&request.method==='POST') {
      if(!policies)throw new StudioError(503,'grouping_unavailable');
      const body=await operatorBody(request,signal,['candidate','cases','referenceIds','limits'],2_097_152);
      const object=(value:unknown):value is Record<string,unknown>=>!!value&&typeof value==='object'&&!Array.isArray(value);
      const fields=['modelDigest','threshold','minimumMargin','minimumFacePixels','minimumSharpness','minimumDetectorScore'];
      if(!object(body.candidate)||Object.keys(body.candidate).length!==fields.length||Object.keys(body.candidate).some(key=>!fields.includes(key))||!object(body.limits)||
        !Array.isArray(body.cases)||!Array.isArray(body.referenceIds)||body.referenceIds.some(id=>typeof id!=='string')||
        body.cases.some(sample=>!object(sample)||Object.keys(sample).sort().join(',')!=='embeddingId,expectedGroupId,stratum'||typeof sample.embeddingId!=='string'||
          sample.expectedGroupId!==null&&typeof sample.expectedGroupId!=='string'||typeof sample.stratum!=='string'||!sample.stratum.trim()||sample.stratum.length>128))
        throw new StudioError(400,'invalid_evaluation_manifest');
      const key=request.headers['idempotency-key']?.toString()??'',operation='grouping_evaluation_record',digest=actionDigest(operation,body);
      const candidate=body.candidate as unknown as CandidateSettings;
      try{validateMatchingPolicy({...candidate,enabled:true,evaluationDigest:'0'.repeat(64)});}
      catch{throw new StudioError(400,'invalid_evaluation_manifest');}
      const result=db.transaction(()=>{
        const old=readAction<ReturnType<typeof policies.record>>(db,key,operation,digest);
        if(old){if(!policies.isCurrent(old.id))throw new StudioError(409,'evaluation_input_stale');return old;}
        const saved=policies.record(candidate,body.cases as EvaluationCase[],body.referenceIds as string[],body.limits as EvaluationLimits);
        recordAnalysisAction(db,key,operation,digest,saved);return saved;
      });sendOperatorJson(response,201,result);return true;
    }
    const policyAction=/^\/api\/v1\/analysis\/grouping\/policies\/([^/]+)\/(approve|disable)$/.exec(url.pathname);
    if(policyAction&&request.method==='POST') {
      if(!policies)throw new StudioError(503,'grouping_unavailable');
      if(policyAction[2]==='approve') {
        const body=await operatorBody(request,signal,['expectedRevision','evidence']);
        sendOperatorJson(response,200,policies.approve(policyAction[1],body.expectedRevision as number,body.evidence as string,
          request.headers['idempotency-key']?.toString()??''));
        matchJobs?.enqueue(pins.sface.sha256);
      }else {await operatorBody(request,signal,[]);policies.disable(policyAction[1]);
        matchJobs?.cancelPolicy(policyAction[1]);sendOperatorJson(response,200,{disabled:true});}
      return true;
    }
    if(url.pathname==='/api/v1/analysis/grouping/automation/jobs') {
      if(request.method==='GET'){sendOperatorJson(response,200,{job:matchJobs?.latest(pins.sface.sha256)??null});return true;}
      if(request.method==='POST') {
        await operatorBody(request,signal,[]);
        if(!matchJobs)throw new StudioError(503,'grouping_unavailable');
        const job=matchJobs.enqueue(pins.sface.sha256,request.headers['idempotency-key']?.toString());
        if(!job)throw new StudioError(409,'grouping_automation_disabled');
        sendOperatorJson(response,202,{job});return true;
      }
    }
    const stop=/^\/api\/v1\/analysis\/grouping\/automation\/jobs\/([^/]+)\/cancel$/.exec(url.pathname);
    if(stop&&request.method==='POST') {
      await operatorBody(request,signal,[]);if(!matchJobs)throw new StudioError(503,'grouping_unavailable');
      matchJobs.cancel(stop[1]);sendOperatorJson(response,200,{cancelled:true});return true;
    }
    if(url.pathname==='/api/v1/analysis/grouping/automation/run'&&request.method==='POST') {
      if(!automation)throw new StudioError(503,'grouping_unavailable');
      const body=await operatorBody(request,signal,['limit','after']);
      sendOperatorJson(response,200,automation.run(pins.sface.sha256,body.limit as number,body.after as number));return true;
    }
    const label=/^\/api\/v1\/analysis\/grouping\/groups\/([^/]+)\/label$/.exec(url.pathname);
    if(label && request.method==='POST') {
      const body=await operatorBody(request,signal,['profileRef','expectedRevision','reviewedFaceId']);
      requireUuid(body.reviewedFaceId as string,'invalid_embedding_id');
      sendOperatorJson(response,200,memberships.label(label[1],body.profileRef as string,body.expectedRevision as number,
        request.headers['idempotency-key']?.toString()??'',body.reviewedFaceId as string));matchJobs?.enqueue(pins.sface.sha256);return true;
    }
    if(review && request.method==='POST') {
      const body=await operatorBody(request,signal,['expectedRevision','proposalId','decision']);
      sendOperatorJson(response,200,memberships.review(review[1],body.expectedRevision as number,body.proposalId as string|null,
        body.decision as 'accept'|'reject'|'detach',request.headers['idempotency-key']?.toString()??''));matchJobs?.enqueue(pins.sface.sha256);return true;
    }
    return false;
  }};
}
