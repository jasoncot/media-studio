import { createHash } from 'node:crypto';
import type { ArtifactKind } from '../../shared/analysisDtos';
import type { AnalysisAttempt, AnalysisControl, AnalysisIdentity, AnalysisJournal, AnalysisRunner, AnalysisWorkerExit, AnalysisWorkerInput, AnalysisWorkerRun, Artifact, ArtifactSpec } from './analysisTypes';
import type { DerivedStore } from '../derived/derivedTypes';
import { validateArtifactSpec } from '../derived/derivedValidation';
import { StudioError } from '../errors';
import { deadline } from '../workers/linuxContainment';
import { analysisOutputBudget } from './analysisProtocol';

export interface ExpectedOutput { id: string; kind: ArtifactKind; width: number; height: number; required?: boolean }
export interface StageOutput { artifacts: Map<string, Artifact>; result: unknown; regions: AnalysisControl[] }
export async function runAnalysisStage(deps: { journal: AnalysisJournal; runner: AnalysisRunner; derived: DerivedStore }, attempt: AnalysisAttempt, input: Exclude<AnalysisWorkerInput, { kind: 'probe' }>, batches: unknown[], expected: Map<string, ExpectedOutput>, signal: AbortSignal): Promise<StageOutput> {
  signal.throwIfAborted(); deps.journal.attempt(attempt.id);
  let run:AnalysisWorkerRun;
  for(;;){
    signal.throwIfAborted();
    try{run=deps.journal.prepareWorker(attempt.id,input.kind);break;}
    catch(error){if(!(error instanceof StudioError&&error.code==='analysis_budget_waiting'))throw error;await deps.journal.waitForWorkerStop(signal);}
  }
  const owner = { jobId: attempt.jobId, attemptId: attempt.id, entryId: attempt.entryId };
  const budget = Math.min(run.budgetMs, input.remainingMs);
  let session: Awaited<ReturnType<AnalysisRunner['start']>> | undefined;
  let operation: Promise<StageOutput> | undefined;
  let output: StageOutput | undefined, failure: unknown, failed = false, confirmedStopped = false;
  let nativeExit: AnalysisWorkerExit | undefined;
  const began = Date.now();
  const abort = (): void => { if (session) void session.stop().catch(() => undefined); };
  signal.addEventListener('abort', abort, { once: true });
  try {
    session = await deps.runner.start(run, { ...input, remainingMs: budget }); signal.throwIfAborted();
    const identity: AnalysisIdentity = { protocol: 2, domain: 'analysis', studioId: run.studioId, jobId: attempt.jobId, attemptId: attempt.id, entryId: attempt.entryId, runId: run.id };
    const active = session;
    operation = (async (): Promise<StageOutput> => {
      let batch: unknown[] = [], pointCount = 0, bytes = 0;
      for (const item of batches) {
        const row = item && typeof item === 'object' ? item as Record<string, unknown> : {};
        const points = Array.isArray(row.points) ? row.points.length : row.kind === 'rectangle' ? 2 : 0;
        const length = Buffer.byteLength(JSON.stringify(item));
        if (length > 14_000 || points > 128) throw new StudioError(422, 'analysis_protocol_error');
        if (batch.length === 32 || pointCount + points > 128 || bytes + length > 14_000) { await active.send({ ...identity, type: 'batch', payload: { items: batch } }); batch = []; pointCount = 0; bytes = 0; }
        batch.push(item); pointCount += points; bytes += length;
      }
      if (batch.length) await active.send({ ...identity, type: 'batch', payload: { items: batch } });
      await active.send({ ...identity, type: 'batch_end', payload: { count: batches.length, digest: createHash('sha256').update(JSON.stringify(batches)).digest('hex') } });
      await active.send({ ...identity, type: 'execute', payload: { operation: input.kind } });
      const artifacts = new Map<string, Artifact>(), regions: AnalysisControl[] = [], budget = analysisOutputBudget();
      const iterator = active.messages[Symbol.asyncIterator](); let result: unknown, complete = false;
      for (;;) {
        const next = await iterator.next(); if (next.done) break;
        const frame = next.value; signal.throwIfAborted(); deps.journal.attempt(attempt.id);
        if (frame.type !== 'data') budget(frame);
        if (frame.type === 'hello') continue;
        if (frame.type === 'failure') {
          const payload = frame.payload as { reasonCode?: unknown } | null;
          const reasonCode = typeof payload?.reasonCode === 'string' && /^[a-z_]{1,64}$/.test(payload.reasonCode) ? payload.reasonCode : 'analysis_stage_failed';
          throw new StudioError(422, reasonCode);
        }
        if (frame.type === 'artifact_begin') {
          const value = frame.payload as ArtifactSpec & { id: string; role: string; kind: ArtifactKind };
          const target = expected.get(value.role);
          if (!target || artifacts.has(value.role) || value.id !== target.id || value.kind !== target.kind || value.width !== target.width || value.height !== target.height) throw new StudioError(422, 'unexpected_analysis_output');
          const spec: ArtifactSpec = { bytes: value.bytes, sha256: value.sha256, encoding: value.encoding, width: value.width, height: value.height, pixelsSha256: value.pixelsSha256 };
          validateArtifactSpec(value.kind, spec);
          async function* bytes(): AsyncIterable<Uint8Array> {
            for (;;) {
              const data = await iterator.next(); signal.throwIfAborted(); deps.journal.attempt(attempt.id);
              if (data.done) throw new StudioError(422, 'analysis_protocol_error');
              if (data.value.type === 'artifact_end') return;
              if (data.value.type !== 'data') throw new StudioError(422, 'analysis_protocol_error');
              if (target!.kind === 'mask_work' && data.value.data.some(pixel => pixel !== 0 && pixel !== 255)) throw new StudioError(422, 'invalid_mask_pixels');
              yield data.value.data;
            }
          }
          artifacts.set(value.role, await deps.derived.stage(owner, target.kind, bytes(), spec)); continue;
        }
        if (frame.type === 'regions') { regions.push(frame); continue; }
        if (frame.type === 'result') { result = frame.payload; complete = true; continue; }
        throw new StudioError(422, 'analysis_protocol_error');
      }
      if (!complete || [...expected].some(([role, target]) => target.required !== false && !artifacts.has(role))) throw new StudioError(422, 'unexpected_analysis_output');
      return { artifacts, result, regions };
    })();
    output = await deadline(operation, Math.max(1, budget - (Date.now() - began)));
  } catch (error) {
    failure = error; failed = true;
  } finally {
    signal.removeEventListener('abort', abort);
    const stopped = session ? await session.stop() : await deps.runner.stop(run);
    confirmedStopped = stopped.confirmedStopped;
    if (confirmedStopped) {
      await operation?.catch(() => undefined);
      if (session) nativeExit = await deadline(session.exited, 5000).catch(() => undefined);
    }
  }
  if (!confirmedStopped) throw new StudioError(503, 'worker_stop_unconfirmed');
  if (failed && failure instanceof StudioError && failure.code === 'analysis_protocol_error' && nativeExit?.code !== undefined && nativeExit.code !== 0) throw new StudioError(503, 'analysis_worker_exit');
  if (failed) throw failure;
  return output!;
}
