import { expect, it } from 'vitest';
import { reviewFixture } from './reviewFixtures';
import { admitRecognitionEvaluation } from '../grouping/groupingBackfill';

it('settles an evaluation job whose image budget is exhausted so later runs are not blocked',async()=>{
  const f=await reviewFixture();
  const report=f.report();
  if(!report.machine)throw Error('missing run');
  f.db.connection.prepare('INSERT INTO analysis_entry_checkpoints(entry_id,fingerprint,elapsed_ms) VALUES(?,?,120000)')
    .run(f.entryId,`${report.machine.fingerprint}:recognition`);
  expect(()=>admitRecognitionEvaluation(f.db,f.journal,f.original.job.submissionId,f.entryId,report.machine!.fingerprint))
    .toThrow('analysis_budget_exhausted');
  expect(f.db.connection.prepare("SELECT COUNT(*) n FROM analysis_jobs WHERE state='queued'").get()?.n).toBe(0);
  expect(f.db.connection.prepare("SELECT state FROM analysis_jobs WHERE kind='evaluation'").get()?.state).toBe('completed_with_issues');
});
