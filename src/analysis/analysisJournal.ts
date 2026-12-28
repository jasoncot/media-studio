import { MAX_ARCHIVE_ENTRIES } from '../../shared/archiveLimits';
import { randomUUID } from 'node:crypto';
import type { SQLOutputValue } from 'node:sqlite';
import type { AnalysisCounts, AnalysisJob, AnalysisRequest } from '../../shared/analysisDtos';
import { StudioError } from '../errors';
import type { StudioDatabase } from '../storage/storageTypes';
import { requireUuid } from '../submissions/validation';
import { actionDigest, readAction, recordAnalysisAction } from './analysisActions';
import type { AnalysisAttempt, AnalysisJournal, AnalysisSource, AnalysisWorkerRun, Permit, PilotAuthorizations } from './analysisTypes';
import { parseEntrySelection, parsePurposes } from './pilotAuthorizations';
type Row = Record<string, SQLOutputValue>;
export const analysisStageBudgets = { prepare: 25_000, vision: 60_000, raster: 20_000, render: 15_000, probe: 10_000 } as const;
export function emptyAnalysisCounts(): AnalysisCounts { return { entries: 0, prepared: 0, proposed: 0, incomplete: 0, failed: 0, pendingReviews: 0 }; }
export function analysisBudgetKey(db:StudioDatabase,jobId:string,fingerprint:string):string {
  const row=db.connection.prepare('SELECT kind,settings_json FROM analysis_jobs WHERE id=?').get(jobId);
  return row?.kind==='evaluation'&&(JSON.parse(String(row.settings_json)) as {recognitionBackfill?:boolean}).recognitionBackfill
    ?`${fingerprint}:recognition`:fingerprint;
}
export function analysisJobFromRow(row: Row): AnalysisJob {
  return { reasonCode:row.reason_code===null||row.reason_code===undefined?null:String(row.reason_code), id: String(row.id), kind: row.kind as AnalysisJob['kind'], request: JSON.parse(String(row.request_json)) as AnalysisRequest, fingerprint: String(row.fingerprint), parentContinuationId: row.parent_continuation_id === null ? null : String(row.parent_continuation_id), state: row.state as AnalysisJob['state'], activeAttemptId: row.active_attempt_id === null ? null : String(row.active_attempt_id), elapsedMs: Number(row.elapsed_ms), counts: { ...emptyAnalysisCounts(), ...JSON.parse(String(row.counts_json)) as AnalysisCounts }, cleanupPending: row.cleanup_pending === 1, createdAt: Number(row.created_at), updatedAt: Number(row.updated_at) };
}

export function createAnalysisJournal({ db, authorizations, now,concurrency=1 }: { db: StudioDatabase; authorizations: PilotAuthorizations; now: () => number;concurrency?:number }): AnalysisJournal {
  if(!Number.isInteger(concurrency)||concurrency<1||concurrency>8)throw new StudioError(400,'invalid_analysis_concurrency');
  const c = db.connection;
  const stoppedListeners=new Set<()=>void>();
  const job = analysisJobFromRow;
  const get = (id: string): AnalysisJob | null => { const row = c.prepare('SELECT * FROM analysis_jobs WHERE id=?').get(id); return row ? job(row) : null; };
  function attempt(id: string): AnalysisAttempt {
    const row = c.prepare('SELECT * FROM analysis_attempts WHERE id=?').get(id);
    const current=row?c.prepare('SELECT id,kind,state,active_attempt_id,elapsed_ms FROM analysis_jobs WHERE id=?').get(String(row.job_id)):null;
    if (!row || !current || !isActiveAttempt(id)) throw new StudioError(409, 'analysis_attempt_conflict');
    const permits = JSON.parse(String(row.permits_json)) as Permit[];
    if (!permits.length) throw new StudioError(409, 'analysis_attempt_conflict');
    for (const permit of permits) authorizations.assertCurrent(permit);
    const checkpoint = c.prepare('SELECT elapsed_ms FROM analysis_entry_checkpoints WHERE entry_id=? AND fingerprint=?').get(String(row.entry_id), analysisBudgetKey(db,String(current.id),String(row.fingerprint)));
    return { id, jobId: String(current.id), workItemId: String(row.work_item_id), entryId: String(row.entry_id), number: Number(row.number), fingerprint: String(row.fingerprint), permits, remainingImageMs: current.kind === 'render' ? 120_000 : Math.max(0, 120_000 - Number(checkpoint?.elapsed_ms ?? 0)), remainingJobMs: Math.max(0, 3_600_000 - Number(current.elapsed_ms)) };
  }
  function isActiveAttempt(id:string):boolean {
    return !!c.prepare(`SELECT 1 FROM analysis_active_attempts l JOIN analysis_attempts a ON a.id=l.attempt_id
      JOIN analysis_jobs j ON j.id=a.job_id WHERE a.id=? AND l.job_id=a.job_id AND l.work_item_id=a.work_item_id
      AND l.entry_id=a.entry_id AND a.fingerprint=j.fingerprint AND j.state IN ('processing','publishing')`).get(id);
  }
  function outstanding(jobId:string):number {
    return Number(c.prepare(`SELECT COALESCE(SUM(COALESCE(allocated_ms,CASE kind
      WHEN 'prepare' THEN 25000 WHEN 'vision' THEN 60000 WHEN 'raster' THEN 20000 WHEN 'render' THEN 15000 ELSE 10000 END)),0) n
      FROM analysis_worker_runs WHERE job_id=? AND state!='stopped'`).get(jobId)?.n??0);
  }
  function worker(row: Row): AnalysisWorkerRun {
    const kind = row.kind as AnalysisWorkerRun['kind'];
    let budgetMs: number = analysisStageBudgets[kind];
    if (row.attempt_id !== null) {
      const a = c.prepare('SELECT entry_id,fingerprint FROM analysis_attempts WHERE id=?').get(String(row.attempt_id));
      const j = c.prepare('SELECT kind,elapsed_ms FROM analysis_jobs WHERE id=?').get(String(row.job_id));
      if (!a || !j) throw new Error('analysis_worker_integrity_failure');
      const used = c.prepare('SELECT elapsed_ms FROM analysis_entry_checkpoints WHERE entry_id=? AND fingerprint=?').get(a.entry_id, analysisBudgetKey(db,String(row.job_id),String(a.fingerprint)));
      budgetMs = row.allocated_ms!==null&&row.allocated_ms!==undefined?Number(row.allocated_ms):
        Math.min(budgetMs, 3_600_000 - Number(j.elapsed_ms), j.kind === 'render' ? 120_000 : 120_000 - Number(used?.elapsed_ms ?? 0));
    }
    return { id: String(row.id), studioId: String(row.studio_id), jobId: row.job_id === null ? null : String(row.job_id), attemptId: row.attempt_id === null ? null : String(row.attempt_id), entryId: row.entry_id === null ? null : String(row.entry_id), kind, unitName: String(row.unit_name), cgroupPath: row.cgroup_path === null ? null : String(row.cgroup_path), state: row.state as AnalysisWorkerRun['state'], budgetMs: Math.max(0, budgetMs) };
  }
  function workers(jobId?:string,activeOnly=false):AnalysisWorkerRun[] {
    const conditions:string[]=[],values:string[]=[];
    if(jobId){conditions.push('job_id=?');values.push(jobId);}
    if(activeOnly)conditions.push("state!='stopped'");
    return c.prepare(`SELECT * FROM analysis_worker_runs${conditions.length?' WHERE '+conditions.join(' AND '):''} ORDER BY id`).all(...values).map(worker);
  }
  function getWorker(id:string):AnalysisWorkerRun|null {
    const row=c.prepare('SELECT * FROM analysis_worker_runs WHERE id=?').get(id);return row?worker(row):null;
  }
  return {
    get, attempt, workers,getWorker,isActiveAttempt,
    start(input, fingerprint, key, recognition=false) {
      requireUuid(input.submissionId, 'invalid_submission_id'); requireUuid(key, 'invalid_idempotency_key');
      if (!/^[a-f0-9]{64}$/.test(fingerprint)) throw new StudioError(400, 'invalid_analysis_fingerprint');
      if (input.mode !== 'automatic' && input.mode !== 'manual') throw new StudioError(400, 'invalid_analysis_mode');
      const request: AnalysisRequest = { submissionId: input.submissionId, entryIds: parseEntrySelection(input.entryIds), purposes: parsePurposes(input.purposes), mode: input.mode };
      if(recognition&&(request.mode!=='manual'||request.purposes.length!==1||request.purposes[0]!=='crop_review'))throw new StudioError(400,'invalid_recognition_request');
      const operation=recognition?'recognition_start':'analysis_start';
      const digest = actionDigest(operation, { request, fingerprint });
      return db.transaction(() => {
        const entries = request.entryIds ?? c.prepare("SELECT r.entry_id FROM media_refs r JOIN import_jobs j ON j.id=r.job_id WHERE j.submission_id=? AND r.kind='image' ORDER BY r.entry_id").all(request.submissionId).map(row => String(row.entry_id));
        if (!entries.length || entries.length > MAX_ARCHIVE_ENTRIES) throw new StudioError(409, 'submission_not_eligible');
        const permits = entries.map(entryId => {
          if (!c.prepare('SELECT 1 FROM media_refs r JOIN import_jobs j ON j.id=r.job_id WHERE r.entry_id=? AND j.submission_id=?').get(entryId, request.submissionId)) throw new StudioError(409, 'entry_not_eligible');
          return request.purposes.map(purpose => authorizations.requirePermit(entryId, purpose));
        });
        const previous = readAction<{ id: string }>(db, key, operation, digest);
        if (previous) {
          for (const row of c.prepare('SELECT permits_json FROM analysis_work_items WHERE job_id=?').all(previous.id)) for (const permit of JSON.parse(String(row.permits_json)) as Permit[]) authorizations.assertCurrent(permit);
          const result = get(previous.id); if (!result) throw new Error('analysis_action_integrity_failure'); return { ...result, replayed: true };
        }
        if (Number(c.prepare("SELECT COUNT(*) AS n FROM analysis_jobs WHERE state IN ('queued','waiting_capacity')").get()?.n) >= 4) throw new StudioError(409, 'analysis_queue_full');
        const id = randomUUID(), stamp = now(), counts = { ...emptyAnalysisCounts(), entries: entries.length, pendingReviews: recognition?0:entries.length };
        c.prepare(`INSERT INTO analysis_jobs(id,kind,submission_id,request_json,selection_json,settings_json,fingerprint,state,counts_json,created_at,updated_at) VALUES(?,?,?,?,?,?,?,'queued',?,?,?)`).run(id,recognition?'evaluation':'analysis', request.submissionId, JSON.stringify(request), JSON.stringify(entries), JSON.stringify({ policy: 1,...(recognition?{recognitionBackfill:true}:{}) }), fingerprint, JSON.stringify(counts), stamp, stamp);
        for (const [index, entryId] of entries.entries()) {
          c.prepare("INSERT INTO analysis_work_items(id,job_id,entry_id,ordinal,permits_json,state) VALUES(?,?,?,?,?,'queued')").run(randomUUID(), id, entryId, index + 1, JSON.stringify(permits[index]));
          c.prepare('INSERT OR IGNORE INTO analysis_entry_checkpoints(entry_id,fingerprint) VALUES(?,?)').run(entryId,recognition?`${fingerprint}:recognition`: fingerprint);
        }
        recordAnalysisAction(db, key, operation, digest, { id }, { jobId: id });
        return { ...get(id)!, replayed: false };
      });
    },
    claimNext(jobId) {
      return db.transaction(() => {
        if(Number(c.prepare('SELECT COUNT(*) n FROM analysis_active_attempts').get()?.n)>=concurrency)return null;
        if(c.prepare(`SELECT 1 FROM analysis_worker_runs w WHERE w.state!='stopped' AND
          (w.attempt_id IS NULL OR NOT EXISTS(SELECT 1 FROM analysis_active_attempts l WHERE l.attempt_id=w.attempt_id))`).get())return null;
        const candidates=jobId?c.prepare("SELECT * FROM analysis_jobs WHERE id=? AND state IN ('queued','processing','publishing','waiting_capacity')").all(jobId):
          c.prepare(`SELECT * FROM analysis_jobs WHERE state IN ('queued','processing','publishing','waiting_capacity')
            ORDER BY CASE kind WHEN 'render' THEN 0 WHEN 'evaluation' THEN 1 ELSE 2 END,
            CASE state WHEN 'processing' THEN 0 WHEN 'publishing' THEN 0 WHEN 'queued' THEN 1 ELSE 2 END,created_at,id`).all();
        let next:Row|undefined,work:Row|undefined;
        for(const candidate of candidates){
          const pending=c.prepare(`SELECT w.* FROM analysis_work_items w WHERE w.job_id=? AND w.state NOT IN ('complete','failed','skipped')
            AND NOT EXISTS(SELECT 1 FROM analysis_active_attempts l WHERE l.entry_id=w.entry_id OR l.work_item_id=w.id)
            ORDER BY w.ordinal LIMIT 1`).get(candidate.id);
          if(pending){next=candidate;work=pending;break;}
        }
        if(!next||!work)return null;
        for (const permit of JSON.parse(String(work.permits_json)) as Permit[]) authorizations.assertCurrent(permit);
        const budgetKey=analysisBudgetKey(db,String(next.id),String(next.fingerprint));
        c.prepare('INSERT OR IGNORE INTO analysis_entry_checkpoints(entry_id,fingerprint) VALUES(?,?)').run(work.entry_id,budgetKey);
        const used = Number(c.prepare('SELECT elapsed_ms FROM analysis_entry_checkpoints WHERE entry_id=? AND fingerprint=?').get(work.entry_id,budgetKey)?.elapsed_ms ?? 0);
        if (next.kind !== 'render' && used >= 120_000 || Number(next.elapsed_ms) >= 3_600_000) throw new StudioError(409, 'analysis_budget_exhausted');
        if(Number(next.elapsed_ms)+outstanding(String(next.id))>=3600000)return null;
        const id = randomUUID(), number = Number(c.prepare('SELECT COALESCE(MAX(number),0)+1 AS n FROM analysis_attempts WHERE work_item_id=?').get(work.id)?.n);
        c.prepare('INSERT INTO analysis_attempts VALUES(?,?,?,?,?,?,?,?,?,?)').run(id, next.id, work.id, work.entry_id, number, next.fingerprint, work.permits_json, next.kind === 'render' ? 120_000 : 120_000 - used, 3_600_000 - Number(next.elapsed_ms), now());
        c.prepare("UPDATE analysis_jobs SET state='processing',updated_at=? WHERE id=?").run(now(), next.id);
        c.prepare("UPDATE analysis_work_items SET state='processing' WHERE id=?").run(work.id);
        c.prepare('INSERT INTO analysis_active_attempts VALUES(?,?,?,?,?)').run(id,next.id,work.id,work.entry_id,now());
        return attempt(id);
      });
    },
    checkpoint(id, change) {
      db.transaction(() => {
        const a = attempt(id);
        if (change.workState) c.prepare('UPDATE analysis_work_items SET state=? WHERE id=?').run(change.workState, a.workItemId);
        if (change.checkpoint) c.prepare('UPDATE analysis_work_items SET checkpoint_json=? WHERE id=?').run(JSON.stringify(change.checkpoint), a.workItemId);
        if (change.reasonCode !== undefined) c.prepare('UPDATE analysis_work_items SET reason_code=? WHERE id=?').run(change.reasonCode, a.workItemId);
        if (change.counts) c.prepare('UPDATE analysis_jobs SET counts_json=? WHERE id=?').run(JSON.stringify(change.counts), a.jobId);
        if (change.cleanupPending !== undefined) c.prepare('UPDATE analysis_jobs SET cleanup_pending=? WHERE id=?').run(Number(change.cleanupPending), a.jobId);
        if(change.workState&&['queued','complete','failed','skipped'].includes(change.workState))c.prepare('DELETE FROM analysis_active_attempts WHERE attempt_id=?').run(id);
        if (change.jobState) {
          const sibling=c.prepare('SELECT 1 FROM analysis_active_attempts WHERE job_id=? AND attempt_id!=?').get(a.jobId,id);
          const state=sibling&&['queued','waiting_capacity'].includes(change.jobState)?'processing':change.jobState;
          c.prepare('UPDATE analysis_jobs SET state=? WHERE id=?').run(state,a.jobId);
        }
        c.prepare('UPDATE analysis_jobs SET updated_at=? WHERE id=?').run(now(), a.jobId);
      });
    },
    waitForWorkerStop(signal){
      signal.throwIfAborted();
      return new Promise<void>((resolve,reject)=>{
        const clear=():void=>{stoppedListeners.delete(stopped);signal.removeEventListener('abort',abort);};
        const stopped=():void=>{clear();resolve();};
        const abort=():void=>{clear();reject(signal.reason instanceof Error?signal.reason:new Error('analysis_cancelled'));};
        stoppedListeners.add(stopped);signal.addEventListener('abort',abort,{once:true});
      });
    },
    prepareWorker(attemptId, kind) {
      return db.transaction(() => {
        if (!(kind in analysisStageBudgets) || (attemptId === null) !== (kind === 'probe')) throw new StudioError(409, 'analysis_attempt_conflict');
        const a = attemptId === null ? null : attempt(attemptId);
        if (a && Math.min(a.remainingImageMs, a.remainingJobMs) <= 0) throw new StudioError(409, 'analysis_budget_exhausted');
        const running=c.prepare("SELECT attempt_id FROM analysis_worker_runs WHERE state!='stopped'").all();
        if(attemptId===null?running.length>0:running.length>=concurrency||running.some(row=>row.attempt_id===attemptId||row.attempt_id===null))throw new StudioError(409,'analysis_worker_active');
        let allocation:number=analysisStageBudgets[kind];
        if(a){
          const job=c.prepare('SELECT elapsed_ms FROM analysis_jobs WHERE id=?').get(a.jobId)!;
          const remaining=3600000-Number(job.elapsed_ms)-outstanding(a.jobId);
          if(remaining<=0)throw new StudioError(409,Number(job.elapsed_ms)>=3600000?'analysis_budget_exhausted':'analysis_budget_waiting');
          allocation=Math.min(allocation,a.remainingImageMs,remaining);
        }
        const id = randomUUID();
        c.prepare("INSERT INTO analysis_worker_runs(id,job_id,attempt_id,entry_id,studio_id,kind,unit_name,state,allocated_ms) VALUES(?,?,?,?,?,?,?,'prepared',?)").run(id, a?.jobId ?? null, attemptId, a?.entryId ?? null, db.studioId, kind, `studio-analysis-${db.studioId}-${id}.service`,allocation);
        return worker(c.prepare('SELECT * FROM analysis_worker_runs WHERE id=?').get(id)!);
      });
    },
    updateWorker(id, change) {
      db.transaction(() => {
        const row = c.prepare('SELECT * FROM analysis_worker_runs WHERE id=?').get(id);
        if (!row) throw new StudioError(409, 'invalid_worker_identity');
        if (row.state === 'stopped') { if (change.state && change.state !== 'stopped') throw new StudioError(409, 'worker_state_conflict'); return; }
        if (change.cgroupPath !== undefined) c.prepare('UPDATE analysis_worker_runs SET cgroup_path=? WHERE id=?').run(change.cgroupPath, id);
        if (change.state === 'running') c.prepare("UPDATE analysis_worker_runs SET state='running',started_at=COALESCE(started_at,?) WHERE id=?").run(now(), id);
        if (change.state === 'stopped') {
          const value = worker(row), elapsed = row.started_at === null ? 0 : Math.min(value.budgetMs, Math.max(0, now() - Number(row.started_at)));
          c.prepare("UPDATE analysis_worker_runs SET state='stopped',stopped_at=?,charged_ms=? WHERE id=?").run(now(), elapsed, id);
          if (value.jobId && value.attemptId) {
            c.prepare('UPDATE analysis_jobs SET elapsed_ms=MIN(3600000,elapsed_ms+?),updated_at=? WHERE id=?').run(elapsed, now(), value.jobId);
            if (get(value.jobId)?.kind !== 'render') {
              const fingerprint=String(c.prepare('SELECT fingerprint FROM analysis_attempts WHERE id=?').get(value.attemptId)!.fingerprint);
              c.prepare('UPDATE analysis_entry_checkpoints SET elapsed_ms=MIN(120000,elapsed_ms+?) WHERE entry_id=? AND fingerprint=?').run(elapsed,value.entryId,analysisBudgetKey(db,value.jobId,fingerprint));
            }
          }
        }
      });
      if(change.state==='stopped')for(const listener of [...stoppedListeners])listener();
    },
    validateInput(run, input): AnalysisSource | null {
      const stored = getWorker(run.id);
      if (!stored || stored.state === 'stopped' || stored.studioId !== run.studioId || stored.jobId !== run.jobId || stored.attemptId !== run.attemptId || stored.entryId !== run.entryId || stored.kind !== run.kind || stored.unitName !== run.unitName || input.kind !== run.kind) throw new StudioError(409, 'invalid_worker_identity');
      if (!Number.isSafeInteger(input.remainingMs) || input.remainingMs <= 0 || input.remainingMs > stored.budgetMs) throw new StudioError(409, 'invalid_worker_input');
      if (input.kind === 'probe') { if (input.runtime !== 'node' && input.runtime !== 'python' || input.probeInput !== undefined && input.probeInput !== 'none' && input.probeInput !== 'model') throw new StudioError(409, 'invalid_worker_input'); return null; }
      const a = attempt(run.attemptId!);
      if (a.fingerprint !== input.fingerprint) throw new StudioError(409, 'analysis_version_mismatch');
      if (input.kind === 'prepare' || input.kind === 'render') {
        if (typeof input.sourcePinId !== 'string' || !/^[a-f0-9-]{36}$/.test(input.sourcePinId)) throw new StudioError(409, 'invalid_worker_input');
        const pin = c.prepare(`SELECT p.*,b.bytes FROM source_pins p JOIN media_blobs b ON b.sha256=p.sha256 WHERE p.id=? AND p.entry_id=? AND p.kind='analysis' AND p.owner_id=?`).get(input.sourcePinId, run.entryId, run.attemptId);
        if (!pin) throw new StudioError(409, 'invalid_worker_input');
        const sha256 = String(pin.sha256); return { relativePath: `media/objects/${sha256.slice(0, 2)}/${sha256}.bin`, bytes: Number(pin.bytes), sha256, artifactKind: 'source' };
      }
      if (input.kind === 'raster' && input.inputPinId === null) return null;
      if (typeof input.inputPinId !== 'string' || !/^[a-f0-9-]{36}$/.test(input.inputPinId)) throw new StudioError(409, 'invalid_worker_input');
      const pin = c.prepare(`SELECT a.* FROM derived_job_pins p JOIN derived_artifacts a ON a.id=p.artifact_id WHERE p.id=? AND p.entry_id=? AND p.attempt_id=? AND p.job_id=? AND a.entry_id=p.entry_id AND a.state IN ('staged','published')`).get(input.inputPinId, run.entryId, run.attemptId, run.jobId);
      if (!pin || input.kind === 'vision' && pin.kind !== 'rgb' || input.kind === 'raster' && !['mask_work', 'auto_mask', 'effective_mask'].includes(String(pin.kind))) throw new StudioError(409, 'invalid_worker_input');
      const metadata = JSON.parse(String(pin.metadata_json)) as { bytes: number; sha256: string };
      return { relativePath: pin.committed === 1 ? `derived/objects/${String(pin.id)}.bin` : `derived/jobs/${String(pin.job_id)}/${String(pin.id)}.part`, ...metadata, artifactKind: pin.kind as AnalysisSource['artifactKind'] };
    },
    invalidate(entryId, purpose, generation) {
      db.transaction(() => {
        for (const row of c.prepare("SELECT * FROM analysis_work_items WHERE entry_id=? AND state NOT IN ('complete','failed','skipped')").all(entryId)) {
          const permits = JSON.parse(String(row.permits_json)) as Permit[];
          if (!permits.some(p => p.purpose === purpose && p.generation === generation)) continue;
          c.prepare("UPDATE analysis_jobs SET state='interrupted',active_attempt_id=NULL,reason_code='purpose_ended',updated_at=? WHERE id=? AND state NOT IN ('completed','completed_with_issues','cancelled','withdrawn')").run(now(), row.job_id);
        }
      });
    },
    recoverable: () => c.prepare("SELECT * FROM analysis_jobs WHERE state NOT IN ('completed','completed_with_issues','cancelled','withdrawn') ORDER BY created_at,id").all().map(job),
  };
}
