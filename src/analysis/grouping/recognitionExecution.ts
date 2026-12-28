import type {AnalysisAttempt,AnalysisJournal,AnalysisRunner,DerivativeWorkers} from '../analysisTypes';
import type {OriginalStore} from '../../originals/originalTypes';
import type {StudioDatabase} from '../../storage/storageTypes';
import type {AnalysisReports} from '../analysisTypes';
import {StudioError} from '../../errors';
import type {GroupingBasis,createGroupingStore} from './groupingStore';
import type {RecognitionResult} from './groupingWorker';
import pins from '../../../runtime/models.lock.json';

export interface RecognitionWorkers {
  prepare:DerivativeWorkers['prepare'];
  recognize:(attempt:AnalysisAttempt,basis:GroupingBasis,rgbArtifactId:string,signal:AbortSignal)=>Promise<RecognitionResult>;
}
/** Evaluation workers retain their process after a result until the controller
 * acknowledges it. Online backfill uses this adapter without retaining metrics. */
export function releaseEvaluationResults(runner:AnalysisRunner,journal:AnalysisJournal):AnalysisRunner {
  return {...runner,async start(run,input) {
    const session=await runner.start(run,input);
    return {...session,messages:(async function*(){
      for await(const frame of session.messages) {
        if(frame.type==='result'&&run.jobId&&journal.get(run.jobId)?.kind==='evaluation')
          await session.send({...frame,type:'execute',payload:{operation:'evaluation_release'}});
        yield frame;
      }
    })()};
  }};
}

export function createRecognitionExecution({db,journal,store,reports,originals,workers,onExtracted}: {
  db:StudioDatabase;journal:AnalysisJournal;store:ReturnType<typeof createGroupingStore>;reports:Pick<AnalysisReports,'entry'>;
  originals:OriginalStore;workers:RecognitionWorkers;onExtracted:()=>void;
}) {
  return async(attempt:AnalysisAttempt,signal:AbortSignal):Promise<void>=>{
    const settings=JSON.parse(String(db.connection.prepare('SELECT settings_json FROM analysis_jobs WHERE id=?').get(attempt.jobId)?.settings_json??'{}')) as {recognitionBackfill?:boolean};
    if(journal.get(attempt.jobId)?.kind!=='evaluation'||!settings.recognitionBackfill)throw new StudioError(403,'invalid_recognition_request');
    const report=reports.entry(attempt.entryId,'crop_review');
    if(report.status!=='available'||!report.prepared||!report.machine)throw new StudioError(403,'grouping_not_authorized');
    const bases=report.machine.faceRegions.flatMap(face=>{
      try {const basis=store.basis(attempt.entryId,face.id);return store.isCompleted(basis,pins.sface.sha256)?[]:[basis];}
      catch(error){if(error instanceof StudioError&&['grouping_not_authorized','grouping_face_excluded'].includes(error.code))return [];throw error;}
    });
    let embedded=0,review=0;
    try {
      if(bases.length) {
        const prepared=await originals.withRetainedInput(attempt.entryId,{kind:'analysis',id:attempt.id},source=>workers.prepare(attempt,source,signal));
        const expected=bases[0],actual=prepared.prepared;
        if(actual.uprightWidth!==expected.uprightWidth||actual.uprightHeight!==expected.uprightHeight||
          actual.analysisWidth!==expected.analysisWidth||actual.analysisHeight!==expected.analysisHeight)
          throw new StudioError(409,'grouping_basis_changed');
        for(const basis of bases) {
          signal.throwIfAborted();store.assertBasis(basis);
          const result=await workers.recognize(journal.attempt(attempt.id),basis,prepared.rgbArtifactId,signal);
          signal.throwIfAborted();journal.attempt(attempt.id);
          if(result.status==='embedded'){store.save(basis,result.observation);embedded++;}
          else {store.recordReview(basis,pins.sface.sha256,result.reason);review++;}
        }
      }
      journal.checkpoint(attempt.id,{checkpoint:{preparedId:report.prepared.id,completed:true,manual:true,
        recognitionBackfill:true,embedded,review}});
    }finally{if(embedded||review)onExtracted();}
  };
}
