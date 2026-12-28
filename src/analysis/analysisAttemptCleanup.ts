import type {AnalysisAttempt} from './analysisTypes';
import type {AnalysisExecutionDeps} from './analysisExecution';

export function createAttemptCleanup(deps:AnalysisExecutionDeps,blocked:()=>void): (attempt:AnalysisAttempt)=>Promise<boolean> {
  const c=deps.db.connection;
  return async attempt=>{
    c.prepare('INSERT OR IGNORE INTO analysis_attempt_cleanup VALUES(?,?,?,?)').run(attempt.id,attempt.jobId,deps.now(),'attempt_cleanup');
    c.prepare('UPDATE analysis_jobs SET cleanup_pending=1 WHERE id=?').run(attempt.jobId);
    try{
      const result=await deps.runner.recover(deps.journal.workers(attempt.jobId,true).filter(run=>run.attemptId===attempt.id));
      if(result.blockedRunIds.length){blocked();return false;}
      await deps.originals.reconcileAnalysisPins(attempt.jobId,attempt.id);
      await deps.derived.finishImage({jobId:attempt.jobId,attemptId:attempt.id,entryId:attempt.entryId});
      if(c.prepare('SELECT 1 FROM derived_reservations WHERE attempt_id=? UNION ALL SELECT 1 FROM derived_artifacts WHERE attempt_id=? AND committed=0 LIMIT 1').get(attempt.id,attempt.id))return false;
      deps.db.transaction(()=>{
        c.prepare('DELETE FROM analysis_attempt_cleanup WHERE attempt_id=?').run(attempt.id);
        c.prepare('UPDATE analysis_jobs SET cleanup_pending=EXISTS(SELECT 1 FROM analysis_attempt_cleanup WHERE job_id=?) WHERE id=?').run(attempt.jobId,attempt.jobId);
      });
      return true;
    }catch{return false;}
  };
}
