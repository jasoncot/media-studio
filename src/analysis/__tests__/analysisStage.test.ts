import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { analysisFixture } from './analysisFixtures';
import { runAnalysisStage } from '../analysisStage';
import type { AnalysisControl, AnalysisRunner, AnalysisWorkerSession } from '../analysisTypes';
import { openDerivedStore } from '../../derived/derivedStore';
import { registerCleanup } from '../../__tests__/fixtures';
import { StudioError } from '../../errors';

describe('parent stage ownership and bounded streaming', () => {
  it.each(['result', 'failure', 'foreign_output', 'worker_exit', 'empty_regions'] as const)('confirmsStopBeforeReturningFrom%s', async mode => {
    const f = await analysisFixture();
    f.journal.start(f.request, 'a'.repeat(64), randomUUID()); const attempt = f.journal.claimNext()!;
    const derived = await openDerivedStore({ config: f.config, db: f.db, authorizations: f.authorizations, now: f.now }); registerCleanup(() => derived.close());
    const sent: AnalysisControl[] = [], exit = { code: mode === 'worker_exit' ? 1 : 0, signal: null, reasonCode: mode === 'worker_exit' ? 'analysis_worker_exit' : null, confirmedStopped: true } as const;
    let stopped = false;
    const runner: AnalysisRunner = {
      capabilities: () => Promise.reject(new Error('unused')), recover: () => Promise.reject(new Error('unused')),
      stop(run) { f.journal.updateWorker(run.id, { state: 'stopped' }); stopped = true; return Promise.resolve(exit); },
      start(run) {
        f.journal.updateWorker(run.id, { state: 'running' });
        const identity = { protocol: 2, domain: 'analysis', studioId: run.studioId, jobId: run.jobId, attemptId: run.attemptId, entryId: run.entryId, runId: run.id } as const;
        const session: AnalysisWorkerSession = {
          clientPid: 1, exited: Promise.resolve(exit),
          messages: (async function* () { yield await Promise.resolve({ ...identity, type: 'hello', payload: {} } as const); if (mode === 'empty_regions') { for (let index=0;index<10_000;index++) yield {...identity,type:'regions',payload:{role:'face',regions:[],padding:'x'.repeat(14_000)}} as const; yield {...identity,type:'result',payload:{}} as const; return; } if (mode === 'worker_exit') throw new StudioError(422, 'analysis_protocol_error'); yield { ...identity, type: mode === 'foreign_output' ? 'artifact_begin' : mode, payload: mode === 'failure' ? { reasonCode: 'image_decode_failed' } : mode === 'foreign_output' ? { role: 'unknown' } : {} }; })(),
          send(message) { sent.push(message); return Promise.resolve(); },
          stop() { return runner.stop(run); },
        };
        return Promise.resolve(session);
      },
    };
    const items = Array.from({ length: 5 }, () => ({ kind: 'polygon', mode: 'exclude', points: Array.from({ length: 128 }, (_, x) => ({ x, y: 1 })) }));
    const expected = mode === 'result' ? new Map([['mask', { id: randomUUID(), kind: 'mask_work' as const, width: 1, height: 1, required: false }]]) : new Map();
    const work = runAnalysisStage({ runner, journal: f.journal, derived }, attempt, { kind: 'raster', inputPinId: null, fingerprint: attempt.fingerprint, remainingMs: 20_000, payload: {} }, items, expected, new AbortController().signal);
    if (mode === 'result') await work;
    else await expect(work).rejects.toThrow(mode === 'failure' ? 'image_decode_failed' : mode === 'worker_exit' ? 'analysis_worker_exit' : mode === 'empty_regions' ? 'analysis_protocol_error' : 'unexpected_analysis_output');
    expect(stopped).toBe(true); expect(f.journal.workers().every(run => run.state === 'stopped')).toBe(true);
    expect(sent.filter(frame => frame.type === 'batch')).toHaveLength(5);
    expect(sent.every(frame => Buffer.byteLength(JSON.stringify(frame)) <= 16_384)).toBe(true);
  });
});
