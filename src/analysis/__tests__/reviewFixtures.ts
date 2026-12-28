import { randomUUID } from 'node:crypto';
import { coordinatorFixture } from './coordinatorFixtures';
import { createReferenceRegistry } from '../../declarations/referenceRegistry';
import { createMaskDrafts } from '../maskDrafts';
import { createRegionReview } from '../regionReview';
import { createAnalysisReports } from '../analysisReports';
import type { Purpose } from '../../../shared/analysisDtos';

export async function reviewFixture(purposes: Purpose[] = ['crop_review'], count = 1, faceCount = 2,
  recognition?:NonNullable<Parameters<typeof coordinatorFixture>[0]>['recognition']) {
  const f = await coordinatorFixture({ count,recognition }), references = createReferenceRegistry(f.db, f.now);
  references.register('profile', { ref: 'model-a', name: 'Explicit model A' }, randomUUID());
  references.register('profile', { ref: 'model-b', name: 'Explicit model B' }, randomUUID());
  const infer = f.workers.infer.bind(f.workers);
  f.workers.infer = async (...args) => {
    const result = await infer(...args), runId = randomUUID();
    return { ...result, faceRegions: Array.from({ length: faceCount }, (_, ordinal) => ({ id: randomUUID(), runId, ordinal,
      box: { x: ordinal / faceCount, y: 0.1, width: faceCount === 2 ? 0.4 : 0.3, height: 0.8 }, score: 0.9 })) };
  };
  const job = await f.analysis.start({ ...f.request, purposes }, randomUUID()); await f.waitForJob(job.id);
  const drafts = createMaskDrafts({ db: f.db, authorizations: f.authorizations, now: f.now });
  const reviews = createRegionReview({ db: f.db, authorizations: f.authorizations, drafts, references, analysis: f.analysis, now: f.now });
  const reports = createAnalysisReports({ now:f.now, db: f.db, authorizations: f.authorizations });
  const entryId = f.original.entry.id;
  const report = (purpose: Purpose = 'crop_review') => { const value = reports.entry(entryId, purpose); if (value.status !== 'available') throw new Error('unexpected denied fixture'); return value; };
  const initial = report(purposes[0]);
  if (!initial.prepared || !initial.machine) throw new Error('missing fixture basis');
  return { ...f, references, drafts, reviews, reports, report, entryId, preparedId: initial.prepared.id, basisRunId: initial.machine.id, proposals: initial.machine.faceRegions };
}
