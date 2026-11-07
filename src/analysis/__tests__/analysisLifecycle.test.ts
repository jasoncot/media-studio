import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { reviewFixture } from './reviewFixtures';
import { createAnalysisLifecycle } from '../analysisLifecycle';
import { deferred } from './coordinatorFixtures';
import { registerCleanup } from '../../__tests__/fixtures';

describe('purpose lifecycle cleanup', () => {
  it('reconciliation preserves still-running input callbacks and independent readers',async()=>{
    const f=await reviewFixture();f.journal.start(f.request,f.caps.fingerprint,randomUUID());const attempt=f.journal.claimNext()!,owner={jobId:attempt.jobId,attemptId:attempt.id,entryId:attempt.entryId};
    const entered=deferred(),release=deferred(),source=f.store.withRetainedInput(f.entryId,{kind:'analysis',id:attempt.id},async()=>{entered.resolve();await release.promise;});await entered.promise;
    const enteredDerived=deferred(),releaseDerived=deferred(),input=String(f.db.connection.prepare("SELECT id FROM derived_artifacts WHERE kind='preview' LIMIT 1").get()!.id);
    const derived=f.derived.withInput(input,owner,'crop_review',async()=>{enteredDerived.resolve();await releaseDerived.promise;});await enteredDerived.promise;
    f.db.connection.prepare("UPDATE analysis_jobs SET state='interrupted',active_attempt_id=NULL WHERE id=?").run(attempt.jobId);
    try{await f.store.reconcileAnalysisPins(attempt.jobId);await f.derived.cleanupOwner(attempt.jobId);expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM source_pins').get()?.n).toBe(1);expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM derived_job_pins').get()?.n).toBe(1);}
    finally{release.resolve();releaseDerived.resolve();await source;await derived;}
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM source_pins').get()?.n).toBe(0);expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM derived_job_pins').get()?.n).toBe(0);
  });

  it('reconciles abandoned native input pins on a later sweep without restart', async () => {
    const f=await reviewFixture(),permit=f.authorizations.requirePermit(f.entryId,'crop_review');
    f.journal.start(f.request,f.caps.fingerprint,randomUUID());const attempt=f.journal.claimNext()!;
    const owner={jobId:attempt.jobId,attemptId:attempt.id,entryId:attempt.entryId};
    await f.derived.reserve(owner,67_108_864);
    const run=f.journal.prepareWorker(attempt.id,'vision');f.journal.updateWorker(run.id,{state:'running'});f.setBlocked(true);
    await expect(f.store.withRetainedInput(f.entryId,{kind:'analysis',id:attempt.id},()=>Promise.reject(new Error('stop failed')))).rejects.toThrow('media_in_use');
    const input=String(f.db.connection.prepare("SELECT id FROM derived_artifacts WHERE kind='preview' LIMIT 1").get()!.id);
    await expect(f.derived.withInput(input,owner,'crop_review',()=>Promise.reject(new Error('stop failed')))).rejects.toThrow('stop failed');
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM source_pins').get()?.n).toBe(1);
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM derived_job_pins').get()?.n).toBe(1);
    const lifecycle=createAnalysisLifecycle({...f,streams:{abortEntry:()=>Promise.resolve(),close:()=>Promise.resolve()}});registerCleanup(()=>lifecycle.close());
    await lifecycle.revoke(permit.grantId,{expectedRevision:1,purposes:['crop_review'],entryIds:null},randomUUID());await lifecycle.sweep();
    expect(f.db.connection.prepare('SELECT state FROM analysis_invalidations').get()?.state).toBe('pending');
    f.setBlocked(false);await lifecycle.sweep();
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM source_pins').get()?.n).toBe(0);
    expect(f.db.connection.prepare('SELECT COUNT(*) AS n FROM derived_job_pins').get()?.n).toBe(0);
    expect(f.derived.capacity().chargedBytes).toBe(0);
    expect(f.db.connection.prepare('SELECT state FROM analysis_invalidations').get()?.state).toBe('complete');
  });

  it('denies grants expired while offline before recovery and cleans their derivatives on recovery', async () => {
    const f=await reviewFixture(),permit=f.authorizations.requirePermit(f.entryId,'crop_review');
    f.db.connection.prepare('UPDATE pilot_grants SET expires_at=? WHERE id=?').run(f.now()+1000,permit.grantId);f.advance(2000);
    expect(()=>f.authorizations.requirePermit(f.entryId,'crop_review')).toThrow('purpose_not_authorized');
    const originalBytes=f.store.capacity().chargedBytes;
    const lifecycle=createAnalysisLifecycle({...f,streams:{abortEntry:()=>Promise.resolve(),close:()=>Promise.resolve()}});registerCleanup(()=>lifecycle.close());
    await lifecycle.recover();expect(f.derived.capacity().chargedBytes).toBe(0);expect(f.store.capacity().chargedBytes).toBe(originalBytes);expect(f.db.connection.prepare("SELECT COUNT(*) AS n FROM analysis_invalidations WHERE state='pending'").get()?.n).toBe(0);
  });
  it('retains file charges and durable cleanup ownership after deletion failure', async () => {
    const f=await reviewFixture(),permit=f.authorizations.requirePermit(f.entryId,'crop_review'),cleanup=f.derived.cleanupOwner.bind(f.derived);
    const lifecycle=createAnalysisLifecycle({...f,streams:{abortEntry:()=>Promise.resolve(),close:()=>Promise.resolve()}});registerCleanup(()=>lifecycle.close());
    f.derived.cleanupOwner=()=>Promise.reject(new Error('simulated fsync failure'));
    try { await lifecycle.revoke(permit.grantId,{expectedRevision:1,purposes:['crop_review'],entryIds:null},randomUUID());await lifecycle.sweep();expect(f.derived.capacity().chargedBytes).toBeGreaterThan(0);expect(f.db.connection.prepare('SELECT state FROM analysis_invalidations').get()?.state).toBe('pending'); }
    finally { f.derived.cleanupOwner=cleanup; }
    await lifecycle.sweep();expect(f.derived.capacity().chargedBytes).toBe(0);expect(f.db.connection.prepare('SELECT state FROM analysis_invalidations').get()?.state).toBe('complete');
  });
  it('deletes only a superseded unreviewed run and replays its original receipt', async () => {
    const f=await reviewFixture(),next=await f.analysis.start(f.request,randomUUID());await f.waitForJob(next.id);
    const lifecycle=createAnalysisLifecycle({...f,streams:{abortEntry:()=>Promise.resolve(),close:()=>Promise.resolve()}});registerCleanup(()=>lifecycle.close());
    const key=randomUUID(),receipt=await lifecycle.deleteRun(f.entryId,f.basisRunId,'crop_review',key);
    expect(f.db.connection.prepare('SELECT 1 FROM derived_refs WHERE prepared_id=?').get(f.preparedId)).toBeUndefined();
    expect(f.report().prepared?.id).not.toBe(f.preparedId);
    expect(await lifecycle.deleteRun(f.entryId,f.basisRunId,'crop_review',key)).toEqual({...receipt,replayed:true});
    await expect(lifecycle.deleteRun(f.entryId,f.report().machine!.id,'crop_review',randomUUID())).rejects.toThrow('analysis_run_current');
  });
  it('removes exclusion-only machine payloads while preserving crop-authorized face geometry', async () => {
    const f=await reviewFixture(['crop_review','exclusion_review']),permit=f.authorizations.requirePermit(f.entryId,'exclusion_review');
    const row=f.db.connection.prepare('SELECT data_json FROM analysis_machine_runs WHERE id=?').get(f.basisRunId)!;
    const machine=JSON.parse(String(row.data_json)) as {personRegions:unknown[];maskArtifactId:string|null;faceRegions:unknown[]};machine.personRegions=[{privatePersonGeometry:true}];
    f.db.connection.prepare('UPDATE analysis_machine_runs SET data_json=? WHERE id=?').run(JSON.stringify(machine),f.basisRunId);
    const lifecycle=createAnalysisLifecycle({...f,streams:{abortEntry:()=>Promise.resolve(),close:()=>Promise.resolve()}});registerCleanup(()=>lifecycle.close());
    await lifecycle.revoke(permit.grantId,{expectedRevision:1,purposes:['exclusion_review'],entryIds:null},randomUUID());await lifecycle.sweep();
    const after=JSON.parse(String(f.db.connection.prepare('SELECT data_json FROM analysis_machine_runs WHERE id=?').get(f.basisRunId)!.data_json)) as typeof machine;
    expect(after.faceRegions).toEqual(machine.faceRegions);expect(after.personRegions).toEqual([]);expect(after.maskArtifactId).toBeNull();
  });
  it('stalePythonWorkerBlocksDeletion and retains reservations until confirmed stopped', async () => {
    const f=await reviewFixture(), permit=f.authorizations.requirePermit(f.entryId,'crop_review');
    f.journal.start(f.request,f.caps.fingerprint,randomUUID()); const attempt=f.journal.claimNext()!;
    await f.derived.reserve({jobId:attempt.jobId,attemptId:attempt.id,entryId:attempt.entryId},67_108_864);
    const run=f.journal.prepareWorker(attempt.id,'vision');f.journal.updateWorker(run.id,{state:'running'});f.setBlocked(true);
    const lifecycle=createAnalysisLifecycle({...f,streams:{abortEntry:()=>Promise.resolve(),close:()=>Promise.resolve()}});registerCleanup(()=>lifecycle.close());
    try { await lifecycle.revoke(permit.grantId,{expectedRevision:1,purposes:['crop_review'],entryIds:null},randomUUID());await lifecycle.sweep();
      expect(f.derived.capacity().reservedBytes).toBe(67_108_864);expect(f.db.connection.prepare('SELECT state FROM analysis_invalidations').get()?.state).toBe('pending');
    } finally { f.setBlocked(false); }
    await lifecycle.sweep();expect(f.derived.capacity().reservedBytes).toBe(0);expect(f.db.connection.prepare('SELECT state FROM analysis_invalidations').get()?.state).toBe('complete');
  });
  it('partialPurposeRevocationPreservesTheOtherReview', async () => {
    const f=await reviewFixture(['crop_review','exclusion_review']);
    const crop=f.authorizations.requirePermit(f.entryId,'crop_review'), exclusion=f.authorizations.requirePermit(f.entryId,'exclusion_review');
    f.reviews.saveCrops(f.entryId,{expectedRevision:0,preparedId:f.preparedId,basisRunId:f.basisRunId,changes:[]},randomUUID());
    const lifecycle=createAnalysisLifecycle({...f,streams:{abortEntry:()=>Promise.resolve(),close:()=>Promise.resolve()}}); registerCleanup(()=>lifecycle.close());
    await lifecycle.revoke(crop.grantId,{expectedRevision:1,purposes:['crop_review'],entryIds:null},randomUUID());
    expect(()=>f.authorizations.assertCurrent(crop)).toThrow('purpose_not_authorized'); await lifecycle.sweep();
    expect(()=>f.authorizations.assertCurrent(exclusion)).not.toThrow();
    expect(f.db.connection.prepare("SELECT COUNT(*) AS n FROM derived_refs WHERE purpose='crop_review'").get()?.n).toBe(0);
    expect(Number(f.db.connection.prepare("SELECT COUNT(*) AS n FROM derived_refs WHERE purpose='exclusion_review'").get()?.n)).toBeGreaterThan(0);
    expect(f.db.connection.prepare("SELECT state FROM analysis_invalidations").get()?.state).toBe('complete');
  });
  it('regrantDuringCleanupKeepsNewGeneration', async () => {
    const f=await reviewFixture(),gate=deferred(),permit=f.authorizations.requirePermit(f.entryId,'crop_review');
    const lifecycle=createAnalysisLifecycle({...f,streams:{abortEntry:()=>gate.promise,close:()=>Promise.resolve()}}); registerCleanup(()=>lifecycle.close());
    await lifecycle.revoke(permit.grantId,{expectedRevision:1,purposes:['crop_review'],entryIds:null},randomUUID());
    const granted=f.authorizations.grant({submissionId:f.original.job.submissionId,entryIds:null,purposes:['crop_review'],evidenceRef:'new',materialKind:'synthetic',expiresAt:null},randomUUID());
    const current=f.authorizations.requirePermit(f.entryId,'crop_review'); expect(current.grantId).toBe(granted.grantId);
    gate.resolve();await lifecycle.sweep();expect(()=>f.authorizations.assertCurrent(current)).not.toThrow();
    expect(f.db.connection.prepare('SELECT generation,state FROM pilot_purposes WHERE entry_id=? AND purpose=?').get(f.entryId,'crop_review')).toEqual({generation:3,state:'active'});
  });
});
