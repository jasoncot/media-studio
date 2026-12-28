import {randomUUID} from 'node:crypto';
import type {StudioDatabase} from '../../storage/storageTypes';
import {StudioError} from '../../errors';
import {requireUuid} from '../../submissions/validation';
import type {createGroupingAutomation} from './groupingAutomation';
import type {createGroupingPolicies} from './groupingPolicies';
import type {GroupingMatchJobDTO} from '../../../shared/analysisDtos';
import {actionDigest,readAction,recordAnalysisAction} from '../analysisActions';

const empty=()=>({matched:0,review:0,newGroups:0,unchanged:0});
export function createGroupingMatchJobs({db,automation,policies,now,batchSize=25}:{
  db:StudioDatabase;automation:ReturnType<typeof createGroupingAutomation>;policies:ReturnType<typeof createGroupingPolicies>;
  now:()=>number;batchSize?:number;
}) {
  if(!Number.isInteger(batchSize)||batchSize<1||batchSize>1000)throw new StudioError(400,'invalid_grouping_limit');
  const c=db.connection;let started=false,closed=false,pending:NodeJS.Immediate|undefined;
  const dto=(row:Record<string,unknown>):GroupingMatchJobDTO=>({id:String(row.id),modelDigest:String(row.model_digest),
    state:row.state as GroupingMatchJobDTO['state'],pass:Number(row.pass),counts:JSON.parse(String(row.counts_json)) as ReturnType<typeof empty>,
    reasonCode:typeof row.reason_code==='string'?row.reason_code:null});
  function schedule() {if(started&&!closed&&!pending){pending=setImmediate(pump);pending.unref();}}
  function pump() {
    pending=undefined;if(closed||!started)return;
    const job=c.prepare("SELECT * FROM grouping_match_jobs WHERE state='queued' ORDER BY created_at,rowid LIMIT 1").get();
    if(!job)return;
    try {
      const policy=policies.active(String(job.model_digest));
      if(policy?.id!==job.policy_id)throw new StudioError(409,'grouping_policy_changed');
      c.prepare("UPDATE grouping_match_jobs SET state='running',updated_at=? WHERE id=?").run(now(),job.id);
      const page=automation.run(String(job.model_digest),batchSize,Number(job.cursor));
      if(page.newGroups)c.prepare('UPDATE grouping_match_jobs SET rerun=1 WHERE id=?').run(job.id);
      const prior=JSON.parse(String(job.counts_json)) as ReturnType<typeof empty>;
      const counts={matched:prior.matched+page.matched,review:prior.review+page.review,
        newGroups:prior.newGroups+page.newGroups,unchanged:prior.unchanged+page.unchanged};
      if(page.nextAfter!==null)c.prepare("UPDATE grouping_match_jobs SET state='queued',cursor=?,counts_json=?,updated_at=? WHERE id=?")
        .run(page.nextAfter,JSON.stringify(counts),now(),job.id);
      else if(c.prepare('SELECT rerun FROM grouping_match_jobs WHERE id=?').get(job.id)?.rerun)c.prepare("UPDATE grouping_match_jobs SET state='queued',cursor=0,counts_json=?,rerun=0,pass=pass+1,updated_at=? WHERE id=?")
        .run(JSON.stringify(empty()),now(),job.id);
      else c.prepare("UPDATE grouping_match_jobs SET state='complete',counts_json=?,updated_at=? WHERE id=?").run(JSON.stringify(counts),now(),job.id);
    }catch(error){c.prepare("UPDATE grouping_match_jobs SET state='failed',reason_code=?,updated_at=? WHERE id=?")
      .run(error instanceof StudioError?error.code:'grouping_match_failed',now(),job.id);}
    schedule();
  }
  function enqueue(modelDigest:string,key?:string) {
    if(closed)throw new StudioError(503,'service_closing');
    const policy=policies.active(modelDigest);if(!policy)return null;
    const digest=actionDigest('grouping_matching_start',{modelDigest});
    if(key) {
      requireUuid(key,'invalid_idempotency_key');
      const replay=readAction<{id:string}>(db,key,'grouping_matching_start',digest);
      if(replay){const row=c.prepare('SELECT * FROM grouping_match_jobs WHERE id=?').get(replay.id);if(row)return dto(row);}
    }
    const old=c.prepare("SELECT * FROM grouping_match_jobs WHERE model_digest=? AND state IN ('queued','running')").get(modelDigest);
    if(old&&old.policy_id===policy.id) {
      if(Number(old.cursor)>0||old.state==='running')c.prepare('UPDATE grouping_match_jobs SET rerun=1 WHERE id=?').run(old.id);
      if(key)recordAnalysisAction(db,key,'grouping_matching_start',digest,{id:String(old.id)});
      schedule();return dto(c.prepare('SELECT * FROM grouping_match_jobs WHERE id=?').get(old.id)!);
    }
    if(old)c.prepare("UPDATE grouping_match_jobs SET state='cancelled',reason_code='grouping_policy_changed',updated_at=? WHERE id=?").run(now(),old.id);
    const id=randomUUID();
    c.prepare("INSERT INTO grouping_match_jobs(id,model_digest,policy_id,state,counts_json,created_at,updated_at) VALUES(?,?,?,'queued',?,?,?)")
      .run(id,modelDigest,policy.id,JSON.stringify(empty()),now(),now());
    if(key)recordAnalysisAction(db,key,'grouping_matching_start',digest,{id});
    schedule();return dto(c.prepare('SELECT * FROM grouping_match_jobs WHERE id=?').get(id)!);
  }
  return {
    enqueue,
    start() {
      if(closed)return;started=true;
      c.prepare("UPDATE grouping_match_jobs SET state='queued' WHERE state='running'").run();
      for(const policy of policies.list().filter(policy=>policy.active))enqueue(policy.modelDigest);
      schedule();
    },
    latest(modelDigest:string) {
      const row=c.prepare('SELECT * FROM grouping_match_jobs WHERE model_digest=? ORDER BY created_at DESC,rowid DESC LIMIT 1').get(modelDigest);
      return row?dto(row):null;
    },
    cancel(id:string) {
      requireUuid(id,'invalid_job_id');
      c.prepare("UPDATE grouping_match_jobs SET state='cancelled',updated_at=? WHERE id=? AND state IN ('queued','running')").run(now(),id);
    },
    cancelPolicy(id:string) {
      requireUuid(id,'invalid_policy_id');
      c.prepare("UPDATE grouping_match_jobs SET state='cancelled',updated_at=? WHERE policy_id=? AND state IN ('queued','running')").run(now(),id);
    },
    close() {closed=true;if(pending)clearImmediate(pending);pending=undefined;},
  };
}
