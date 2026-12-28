import {randomUUID} from 'node:crypto';
import type {RecognitionBackfillDTO} from '../../../shared/analysisDtos';
import type {StudioDatabase} from '../../storage/storageTypes';
import type {AnalysisJournal,AnalysisRunner,AnalysisCoordinator,AnalysisReports} from '../analysisTypes';
import type {createGroupingStore} from './groupingStore';
import {StudioError} from '../../errors';
import {requireUuid} from '../../submissions/validation';
import {actionDigest,readAction,recordAnalysisAction} from '../analysisActions';
import pins from '../../../runtime/models.lock.json';

/** Persistent bounded planner; the normal coordinator owns all isolated work. */
export function createRecognitionQueue({db,journal,runner,coordinator,reports,store,pollMs=1000}: {
  db:StudioDatabase;journal:AnalysisJournal;runner:AnalysisRunner;coordinator:AnalysisCoordinator;
  reports:Pick<AnalysisReports,'entry'>;store:ReturnType<typeof createGroupingStore>;pollMs?:number;
}) {
  const c=db.connection;
  let closed=false,started=false,running:Promise<void>|undefined,timer:ReturnType<typeof setInterval>|undefined;
  const row=()=>c.prepare('SELECT * FROM grouping_recognition_queue WHERE id=1').get()!;
  async function capability() {
    const caps=await runner.capabilities();
    const unavailable=[caps.stages.prepare,caps.stages.face,caps.recognition??{available:false,reasonCode:'recognition_model_unavailable'}].find(stage=>!stage.available);
    return {caps,runtime:unavailable??{available:true,reasonCode:null}};
  }
  async function step() {
    const current=row();if(!current.enabled||current.state==='paused')return;
    if(current.job_id) {
      const job=journal.get(String(current.job_id));
      if(job&&['queued','processing','publishing','waiting_capacity','cancel_requested'].includes(job.state)) {
        c.prepare('UPDATE grouping_recognition_queue SET state=? WHERE id=1').run(job.state==='queued'?'queued':'running');return;
      }
      if(job?.state==='interrupted') {
        if(['service_interrupted','process_interrupted'].includes(job.reasonCode??'')) {
          const {caps}=await capability();if(closed||!row().enabled)return;
          if(caps.fingerprint===job.fingerprint){await coordinator.retry(job.id,randomUUID());return;}
        }
        if(job.elapsedMs>=3600000){await coordinator.cancel(job.id);c.prepare('UPDATE grouping_recognition_queue SET job_id=NULL WHERE id=1').run();return;}
        c.prepare("UPDATE grouping_recognition_queue SET state='paused',reason_code=? WHERE id=1").run(job.reasonCode??'recognition_interrupted');return;
      }
      if(job?.cleanupPending)throw new StudioError(503,'worker_stop_unconfirmed');
      if(job?.state==='completed_with_issues'&&job.counts.failed) {
        const failed=c.prepare("SELECT reason_code FROM analysis_work_items WHERE job_id=? AND state='failed' ORDER BY ordinal LIMIT 1").get(job.id);
        c.prepare("UPDATE grouping_recognition_queue SET state='paused',reason_code=? WHERE id=1").run(failed?.reason_code??'recognition_failed');return;
      }
      if(!job||job.state==='cancelled'||job.state==='withdrawn')c.prepare('UPDATE grouping_recognition_queue SET job_id=NULL WHERE id=1').run();
      else c.prepare('UPDATE grouping_recognition_queue SET cursor=pending_cursor,checked=checked+pending_checked,job_id=NULL WHERE id=1').run();
    }
    if(closed||!row().enabled)return;
    const {caps,runtime}=await capability();if(closed||!row().enabled)return;
    if(!runtime.available)throw new StudioError(503,runtime.reasonCode??'recognition_model_unavailable');
    const orphan=c.prepare("SELECT id FROM analysis_jobs WHERE kind='evaluation' AND json_extract(settings_json,'$.recognitionBackfill')=1 AND state IN ('queued','processing','publishing','waiting_capacity','interrupted','cancel_requested') ORDER BY created_at LIMIT 1").get();
    if(orphan){c.prepare("UPDATE grouping_recognition_queue SET job_id=?,state='queued',pending_cursor=cursor,pending_checked=0 WHERE id=1").run(orphan.id);coordinator.wake();return;}
    const state=row(),rows=c.prepare(`SELECT e.rowid seq,e.id,j.submission_id FROM import_entries e
      JOIN media_refs m ON m.entry_id=e.id JOIN import_jobs j ON j.id=m.job_id
      WHERE e.rowid>? AND m.kind='image' AND EXISTS(SELECT 1 FROM grouping_grants g WHERE g.entry_id=e.id AND g.state='active')
      AND NOT EXISTS(SELECT 1 FROM media_withdrawals w WHERE w.submission_id=j.submission_id)
      ORDER BY e.rowid LIMIT 200`).all(Number(state.cursor));
    let cursor=Number(state.cursor),checked=0,submissionId='';const entries:string[]=[];
    for(const item of rows) {
      const entryId=String(item.id),report=reports.entry(entryId,'crop_review');let needed=false;
      if(report.status==='available'&&report.machine)needed=report.machine.faceRegions.some(face=>{
        try{return !store.isCompleted(store.basis(entryId,face.id),pins.sface.sha256);}
        catch(error){if(error instanceof StudioError&&['grouping_not_authorized','grouping_face_excluded'].includes(error.code))return false;throw error;}
      });
      const used=c.prepare('SELECT elapsed_ms FROM analysis_entry_checkpoints WHERE entry_id=? AND fingerprint=?').get(entryId,`${caps.fingerprint}:recognition`);
      needed=needed&&Number(used?.elapsed_ms??0)<120000;
      if(needed&&submissionId&&submissionId!==item.submission_id)break;
      cursor=Number(item.seq);checked++;
      if(needed){submissionId=String(item.submission_id);entries.push(entryId);if(entries.length===50)break;}
    }
    if(entries.length) {
      const job=journal.start({submissionId,entryIds:entries,purposes:['crop_review'],mode:'manual'},caps.fingerprint,randomUUID(),true);
      c.prepare("UPDATE grouping_recognition_queue SET job_id=?,pending_cursor=?,pending_checked=?,state='queued',reason_code=NULL WHERE id=1").run(job.id,cursor,checked);
      coordinator.wake();return;
    }
    c.prepare('UPDATE grouping_recognition_queue SET cursor=?,checked=checked+? WHERE id=1').run(cursor,checked);
    if(!rows.length) {
      if(row().rerun)c.prepare("UPDATE grouping_recognition_queue SET cursor=0,checked=0,pass=pass+1,rerun=0,state='queued' WHERE id=1").run();
      else c.prepare("UPDATE grouping_recognition_queue SET state='idle' WHERE id=1").run();
    }
  }
  function tick() {
    if(closed||!started||running||!row().enabled||['idle','paused'].includes(String(row().state)))return;
    running=step().catch(error=>{
      c.prepare("UPDATE grouping_recognition_queue SET state='paused',reason_code=? WHERE id=1").run(error instanceof StudioError?error.code:'recognition_planner_failed');
    }).finally(()=>{running=undefined;});
  }
  function wake() {
    if(closed||!row().enabled)return;
    if(row().state==='idle')c.prepare("UPDATE grouping_recognition_queue SET cursor=0,checked=0,pass=pass+1,state='queued' WHERE id=1").run();
    else c.prepare('UPDATE grouping_recognition_queue SET rerun=1 WHERE id=1').run();
    tick();
  }
  async function cancelJobs(entryId?:string) {
    const jobs=c.prepare(`SELECT DISTINCT j.id FROM analysis_jobs j JOIN analysis_work_items w ON w.job_id=j.id
      WHERE j.kind='evaluation' AND json_extract(j.settings_json,'$.recognitionBackfill')=1
      AND (j.state NOT IN ('completed','completed_with_issues','cancelled','withdrawn') OR j.cleanup_pending=1)
      ${entryId?'AND w.entry_id=?':''}`).all(...(entryId?[entryId]:[]));
    for(const job of jobs)await coordinator.cancel(String(job.id));
  }
  return {
    start(){if(started||closed)return;started=true;timer=setInterval(tick,pollMs);timer.unref();tick();},wake,
    async status():Promise<RecognitionBackfillDTO> {
      const {runtime}=await capability(),state=row();
      store.completed(pins.sface.sha256);
      return {enabled:!!state.enabled,state:state.state as RecognitionBackfillDTO['state'],checked:Number(state.checked),pass:Number(state.pass),
        embedded:Number(c.prepare('SELECT count(*) n FROM grouping_embeddings WHERE model_digest=?').get(pins.sface.sha256)?.n),
        needsReview:Number(c.prepare('SELECT count(*) n FROM grouping_abstentions WHERE model_digest=?').get(pins.sface.sha256)?.n),
        reasonCode:state.reason_code===null?null:String(state.reason_code),runtime,jobId:state.job_id===null?null:String(state.job_id)};
    },
    async request(key:string) {
      requireUuid(key,'invalid_idempotency_key');const operation='recognition_backfill',digest=actionDigest(operation,{});
      if(readAction(db,key,operation,digest))return;
      const {runtime}=await capability();if(!runtime.available)throw new StudioError(503,runtime.reasonCode??'recognition_model_unavailable');
      if(!coordinator.availability().ready)throw new StudioError(503,coordinator.availability().reasonCode??'analysis_unavailable');
      if(row().state==='paused')await cancelJobs();
      db.transaction(()=>{
        if(readAction(db,key,operation,digest))return;
        c.prepare("UPDATE grouping_recognition_queue SET enabled=1,state=CASE WHEN job_id IS NULL OR state='paused' THEN 'queued' ELSE state END,cursor=0,checked=0,rerun=1,job_id=CASE WHEN state='paused' THEN NULL ELSE job_id END,reason_code=NULL,pass=pass+1 WHERE id=1").run();
        recordAnalysisAction(db,key,operation,digest,{started:true});
      });tick();
    },
    async stop(){c.prepare("UPDATE grouping_recognition_queue SET enabled=0,state='stopped' WHERE id=1").run();await running;await cancelJobs();
      c.prepare('UPDATE grouping_recognition_queue SET job_id=NULL,cursor=0,pending_cursor=0,pending_checked=0 WHERE id=1').run();},
    async invalidate(entryId:string){await running;await cancelJobs(entryId);wake();},
    async close(){closed=true;if(timer)clearInterval(timer);await running;},
  };
}
