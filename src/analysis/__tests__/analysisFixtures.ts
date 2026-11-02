import { randomUUID } from 'node:crypto';
import { storeFixture } from '../../originals/__tests__/fixtures';
import { createPilotAuthorizations } from '../pilotAuthorizations';
import { createAnalysisJournal } from '../analysisJournal';
import type { AnalysisRequest } from '../../../shared/analysisDtos';
export async function analysisFixture() {
  const f = await storeFixture(), original = f.job(); await f.stage(original); await f.publish(original);
  const authorizations = createPilotAuthorizations({ db: f.db, now: f.now });
  authorizations.grant({ submissionId: original.job.submissionId, entryIds: [original.entry.id], purposes: ['crop_review', 'exclusion_review'], materialKind: 'synthetic', evidenceRef: 'analysis-fixture', expiresAt: null }, randomUUID());
  const journal = createAnalysisJournal({ db: f.db, authorizations, now: f.now });
  const request: AnalysisRequest = { submissionId: original.job.submissionId, entryIds: [original.entry.id], purposes: ['crop_review', 'exclusion_review'], mode: 'automatic' };
  return { ...f, original, authorizations, journal, request };
}
