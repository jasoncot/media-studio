import type { OperatorRoutes } from './operatorRoutes';
import { operatorBody, operatorPage, sendOperatorJson } from './operatorRoutes';
import type { StudioDatabase } from '../storage/storageTypes';
import type { createGroupingStore } from '../analysis/grouping/groupingStore';
import type { createGroupingProposals } from '../analysis/grouping/groupingProposals';
import type { createGroupingMemberships } from '../analysis/grouping/groupingMemberships';
import type { AnalysisReports } from '../analysis/analysisTypes';
import type { GroupingFacePage } from '../../shared/analysisDtos';
import pins from '../../runtime/models.lock.json';

export function createGroupingRoutes({db,store,proposals,memberships,reports}: {
  db:StudioDatabase;store:ReturnType<typeof createGroupingStore>;proposals:ReturnType<typeof createGroupingProposals>;
  memberships:ReturnType<typeof createGroupingMemberships>;reports:Pick<AnalysisReports,'entry'>;
}):OperatorRoutes {
  return {async handle(request,response,signal) {
    const url=new URL(request.url??'/','http://studio.invalid');
    if(url.pathname==='/api/v1/analysis/grouping/faces' && request.method==='GET') {
      const {after,limit}=operatorPage(url),references=store.references(pins.sface.sha256);
      const page:GroupingFacePage={items:[],nextAfter:null,automationEnabled:false};
      const rows=db.connection.prepare('SELECT id,rowid seq FROM grouping_embeddings WHERE model_digest=? AND rowid>? ORDER BY rowid').iterate(pins.sface.sha256,after);
      for(const row of rows) {
        const face=references.find(item=>item.id===row.id);
        if(!face)continue;
        if(page.items.length===limit)break;
        const report=reports.entry(face.basis.entryId,'crop_review');
        if(report.status!=='available')continue;
        const proposal=proposals.current(face.id,references),match=proposal?.decision.kind==='match'?proposal.decision:null;
        const reference=match?references.find(item=>item.id===match.referenceId):null;
        const referenceReport=reference?reports.entry(reference.basis.entryId,'crop_review'):null;
        page.items.push({embeddingId:face.id,entryId:face.basis.entryId,groupId:face.groupId,profileRef:face.profileRef,
          reviewed:face.trusted,membershipRevision:face.membershipRevision,groupRevision:face.groupRevision,box:face.basis.box,
          uprightWidth:face.basis.uprightWidth,uprightHeight:face.basis.uprightHeight,
          preview:report.media.find(media=>media.kind==='preview')??null,
          suggestion:proposal&&match&&reference&&referenceReport?.status==='available'&&match.groupId!==face.groupId?{id:proposal.id,groupId:match.groupId,
            profileRef:match.profileRef,score:match.score,reference:{box:reference.basis.box,uprightWidth:reference.basis.uprightWidth,
              uprightHeight:reference.basis.uprightHeight,preview:referenceReport.media.find(media=>media.kind==='preview')??null}}:null});
        page.nextAfter=Number(row.seq);
      }
      if(page.items.length<limit)page.nextAfter=null;
      sendOperatorJson(response,200,page);return true;
    }
    const review=/^\/api\/v1\/analysis\/grouping\/faces\/([^/]+)\/membership$/.exec(url.pathname);
    const label=/^\/api\/v1\/analysis\/grouping\/groups\/([^/]+)\/label$/.exec(url.pathname);
    if(label && request.method==='POST') {
      const body=await operatorBody(request,signal,['profileRef','expectedRevision']);
      sendOperatorJson(response,200,memberships.label(label[1],body.profileRef as string,body.expectedRevision as number,
        request.headers['idempotency-key']?.toString()??''));return true;
    }
    if(review && request.method==='POST') {
      const body=await operatorBody(request,signal,['expectedRevision','proposalId','decision']);
      sendOperatorJson(response,200,memberships.review(review[1],body.expectedRevision as number,body.proposalId as string|null,
        body.decision as 'accept'|'reject'|'detach',request.headers['idempotency-key']?.toString()??''));return true;
    }
    return false;
  }};
}
