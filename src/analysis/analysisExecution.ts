import { createHash, randomUUID } from 'node:crypto';
import type { MachineRun } from '../../shared/analysisDtos';
import type { StudioConfig } from '../config';
import type { StudioDatabase } from '../storage/storageTypes';
import type { OriginalStore } from '../originals/originalTypes';
import type { DerivedStore } from '../derived/derivedTypes';
import { StudioError } from '../errors';
import type { AnalysisAttempt, AnalysisJournal, AnalysisRunner, AnalysisWorkers, PilotAuthorizations, StagedGeneration } from './analysisTypes';

export interface AnalysisExecutionDeps { config: StudioConfig & {analysisConcurrency?:number}; db: StudioDatabase; journal: AnalysisJournal; authorizations: PilotAuthorizations; originals: OriginalStore; derived: DerivedStore; workers: AnalysisWorkers; runner: AnalysisRunner; now: () => number;
  recognition?:(attempt:AnalysisAttempt,signal:AbortSignal)=>Promise<void>;onAnalysisCompleted?:(entryId:string)=>void }
export interface EntryCheckpoint { preparedId?: string; rgbArtifactId?: string; machineRunId?: string; completed?: boolean; completeness?: 'proposed' | 'incomplete'; manual?: boolean }
export function readEntryCheckpoint(deps: AnalysisExecutionDeps, attempt: AnalysisAttempt): EntryCheckpoint {
  return JSON.parse(String(deps.db.connection.prepare('SELECT checkpoint_json FROM analysis_work_items WHERE id=?').get(attempt.workItemId)?.checkpoint_json ?? '{}')) as EntryCheckpoint;
}
export async function executeAnalysisEntry(deps: AnalysisExecutionDeps, attempt: AnalysisAttempt, signal: AbortSignal): Promise<void> {
  const { db, journal, workers, derived, now } = deps, c = db.connection;
  if (readEntryCheckpoint(deps, attempt).completed) return;
  const owner = { jobId: attempt.jobId, attemptId: attempt.id, entryId: attempt.entryId };
  const manual = journal.get(attempt.jobId)!.request.mode === 'manual';
  const preparation = await deps.originals.withRetainedInput(attempt.entryId, { kind: 'analysis', id: attempt.id }, source => workers.prepare(attempt, source, signal));
  signal.throwIfAborted(); journal.attempt(attempt.id);
  const checkpoint: EntryCheckpoint = { preparedId: preparation.prepared.id, rgbArtifactId: preparation.rgbArtifactId, manual, ...(manual ? { completed: true } : {}) };
  await derived.publish(owner, preparation.generation.uses, () => {
    journal.attempt(attempt.id);
    c.prepare('INSERT INTO prepared_images VALUES(?,?,?,?)').run(preparation.prepared.id, attempt.entryId, JSON.stringify(preparation.prepared), now());
    for (const permit of attempt.permits) c.prepare('INSERT INTO prepared_uses VALUES(?,?,?,?,?,?)').run(preparation.prepared.id, attempt.entryId, permit.purpose, permit.generation, permit.grantId, now());
    c.prepare('UPDATE analysis_work_items SET checkpoint_json=?,state=? WHERE id=?').run(JSON.stringify(checkpoint), 'prepared', attempt.workItemId);
    return undefined;
  });
  if (manual) return;
  const vision = await workers.infer(journal.attempt(attempt.id), preparation.prepared, preparation.rgbArtifactId, signal);
  signal.throwIfAborted(); journal.attempt(attempt.id);
  let generation: StagedGeneration | null = null;
  if (vision.maskWorkArtifactId) {
    const mask = await derived.withInput(vision.maskWorkArtifactId, owner, 'exclusion_review', input => Promise.resolve(input));
    generation = await workers.raster(journal.attempt(attempt.id), preparation.prepared, mask, { draftId: randomUUID(), entryId: attempt.entryId, preparedId: preparation.prepared.id, basisRunId: null, baseReviewRevision: 0, operations: [], digest: createHash('sha256').update('[]').digest('hex') }, signal);
    if (generation.artifacts.length !== 1 || generation.artifacts[0].kind !== 'auto_mask') throw new StudioError(422, 'unexpected_analysis_output');
  }
  const machine: MachineRun = { id: vision.faceRegions[0]?.runId ?? vision.personRegions[0]?.runId ?? randomUUID(), entryId: attempt.entryId, preparedId: preparation.prepared.id, fingerprint: attempt.fingerprint, faceRegions: vision.faceRegions, personRegions: vision.personRegions, maskArtifactId: generation?.artifacts[0].id ?? null, completeness: vision.completeness, reasonCodes: vision.reasonCodes };
  function commit(): undefined {
    signal.throwIfAborted(); journal.attempt(attempt.id);
    if (journal.workers(attempt.jobId,true).some(run=>run.attemptId===attempt.id)) throw new StudioError(503, 'worker_stop_unconfirmed');
    c.prepare('INSERT INTO analysis_machine_runs VALUES(?,?,?,?,?,?)').run(machine.id, attempt.entryId, machine.preparedId, attempt.fingerprint, JSON.stringify(machine), now());
    for (const permit of attempt.permits) c.prepare('INSERT INTO machine_run_uses VALUES(?,?,?,?)').run(machine.id, permit.purpose, permit.generation, permit.grantId);
    c.prepare('UPDATE analysis_work_items SET checkpoint_json=? WHERE id=?').run(JSON.stringify({ ...checkpoint, machineRunId: machine.id, completed: true, completeness: machine.completeness }), attempt.workItemId);
    return undefined;
  }
  if (generation) await derived.publish(owner, generation.uses, commit);
  else db.transaction(commit);
}
