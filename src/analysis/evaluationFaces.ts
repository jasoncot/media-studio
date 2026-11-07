import { randomUUID } from 'node:crypto';
import type { PreparedImage, RegionProposal } from '../../shared/analysisDtos';
import { validateRect } from '../../shared/geometry';
import { StudioError } from '../errors';
import type { DerivedStore } from '../derived/derivedTypes';
import type { AnalysisAttempt, AnalysisJournal, AnalysisRunner, PilotAuthorizations, VisionResult } from './analysisTypes';
import { runAnalysisStage } from './analysisStage';
import { validateVisionResult } from './visionResults';

export async function compareBlazeFace(deps: { journal: AnalysisJournal; runner: AnalysisRunner; derived: DerivedStore; authorizations: PilotAuthorizations },attempt: AnalysisAttempt,prepared: PreparedImage,rgbArtifactId: string,signal: AbortSignal): Promise<VisionResult> {
  if(deps.journal.get(attempt.jobId)?.kind!=='evaluation')throw new StudioError(403,'evaluation_only_detector');
  deps.journal.attempt(attempt.id);for(const permit of attempt.permits)deps.authorizations.assertCurrent(permit);
  return deps.derived.withInput(rgbArtifactId,{jobId:attempt.jobId,attemptId:attempt.id,entryId:attempt.entryId},attempt.permits[0].purpose,async input=>{
    if(input.kind!=='rgb'||input.width!==prepared.analysisWidth||input.height!==prepared.analysisHeight)throw new StudioError(409,'prepared_image_conflict');
    const result=await runAnalysisStage(deps,attempt,{kind:'vision',inputPinId:input.pinId,fingerprint:attempt.fingerprint,remainingMs:60_000,payload:{width:prepared.analysisWidth,height:prepared.analysisHeight,maskOutputId:randomUUID(),evaluationDetector:'blazeface'}},[],new Map(),signal);
    const row=result.result as Record<string,unknown>;
    if(!row||JSON.stringify(row.loadedRoles)!=='["blazeface"]'||row.maskReady!==false)throw new StudioError(422,'invalid_vision_result');
    const faceRegions:RegionProposal[]=[],runId=randomUUID();
    for(const frame of result.regions){const payload=frame.payload as Record<string,unknown>;if(payload.role!=='face'||!Array.isArray(payload.regions))throw new StudioError(422,'invalid_vision_result');for(const item of payload.regions as unknown[]){if(!item||typeof item!=='object')throw new StudioError(422,'invalid_vision_result');const region=item as Record<string,unknown>,box=validateRect(region.box,{width:prepared.analysisWidth,height:prepared.analysisHeight}),sx=prepared.uprightWidth/prepared.analysisWidth,sy=prepared.uprightHeight/prepared.analysisHeight;faceRegions.push({id:randomUUID(),runId,ordinal:faceRegions.length,box:{x:box.x*sx,y:box.y*sy,width:Math.min(box.width*sx,prepared.uprightWidth-box.x*sx),height:Math.min(box.height*sy,prepared.uprightHeight-box.y*sy)},score:region.score as number});}}
    return validateVisionResult({faceRegions,personRegions:[],maskWorkArtifactId:null,completeness:row.completeness,reasonCodes:row.reasonCodes},prepared);
  });
}
