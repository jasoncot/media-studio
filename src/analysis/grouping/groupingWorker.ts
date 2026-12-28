import pins from '../../../runtime/models.lock.json';
import { StudioError } from '../../errors';
import type { GroupingBasis, createGroupingStore, RecognitionObservation } from './groupingStore';
import { validateRecognitionObservation } from './groupingStore';
import type { AnalysisAttempt, AnalysisJournal, AnalysisRunner } from '../analysisTypes';
import type { DerivedStore } from '../../derived/derivedTypes';
import { runAnalysisStage } from '../analysisStage';

type Store = ReturnType<typeof createGroupingStore>;
export function recognitionPayload(basis:GroupingBasis):Record<string,unknown> {
  const sx=basis.analysisWidth/basis.uprightWidth,sy=basis.analysisHeight/basis.uprightHeight;
  const x=basis.box.x*sx,y=basis.box.y*sy;
  return {width:basis.analysisWidth,height:basis.analysisHeight,recognitionBasis:basis,
    recognitionTarget:{x,y,width:Math.min(basis.analysisWidth-x,basis.box.width*sx),height:Math.min(basis.analysisHeight-y,basis.box.height*sy)}};
}

export function authorizeRecognitionRequest(store:Store,entryId:string,payload:Record<string,unknown>):void {
  const basis=payload.recognitionBasis as GroupingBasis | undefined;
  if (!basis || basis.entryId!==entryId) throw new StudioError(403,'grouping_not_authorized');
  const expected=recognitionPayload(store.assertBasis(basis));
  const target=payload.recognitionTarget as Record<string,unknown> | undefined;
  if (payload.width!==expected.width || payload.height!==expected.height || !target ||
      Object.keys(target).length!==4 || Object.entries(expected.recognitionTarget as Record<string,unknown>).some(([key,value])=>target[key]!==value))
    throw new StudioError(403,'grouping_target_changed');
}

export type RecognitionResult = {status:'embedded';observation:RecognitionObservation} | {status:'review';reason:string};
export function readRecognitionResult(value:unknown,workerFingerprint:string):RecognitionResult {
  if (!value || typeof value!=='object' || Array.isArray(value)) throw new StudioError(422,'invalid_recognition_result');
  const row=value as Record<string,unknown>;
  if (row.schema!==1) throw new StudioError(422,'invalid_recognition_result');
  if (row.status==='review' && ['ambiguous_face','invalid_face','invalid_landmarks','face_not_redetected'].includes(String(row.reason)))
    return {status:'review',reason:String(row.reason)};
  if (row.status!=='embedded' || row.modelDigest!==pins.sface.sha256) throw new StudioError(422,'invalid_recognition_result');
  const observation={modelDigest:row.modelDigest,workerFingerprint,embedding:row.embedding,quality:row.quality} as RecognitionObservation;
  validateRecognitionObservation(observation);
  return {status:'embedded',observation};
}

/** Use with the measured evaluation runner, which releases evaluation workers
 * after observing their terminal result. Production attempts are rejected. */
export async function recognizeAppearance(deps:{store:Store;journal:AnalysisJournal;runner:AnalysisRunner;derived:DerivedStore},
  attempt:AnalysisAttempt,basis:GroupingBasis,rgbArtifactId:string,signal:AbortSignal):Promise<RecognitionResult> {
  if (attempt.entryId!==basis.entryId || deps.journal.get(attempt.jobId)?.kind!=='evaluation')
    throw new StudioError(403,'recognition_evaluation_only');
  const payload=recognitionPayload(deps.store.assertBasis(basis));
  return deps.derived.withInput(rgbArtifactId,{jobId:attempt.jobId,attemptId:attempt.id,entryId:attempt.entryId},'crop_review',async input=>{
    if (input.kind!=='rgb' || input.width!==basis.analysisWidth || input.height!==basis.analysisHeight)
      throw new StudioError(409,'prepared_image_conflict');
    deps.store.assertBasis(basis);
    const output=await runAnalysisStage(deps,attempt,{kind:'vision',inputPinId:input.pinId,
      fingerprint:attempt.fingerprint,remainingMs:60_000,payload},[],new Map(),signal);
    deps.store.assertBasis(basis);
    if (output.regions.length || output.artifacts.size) throw new StudioError(422,'invalid_recognition_result');
    return readRecognitionResult(output.result,attempt.fingerprint);
  });
}
