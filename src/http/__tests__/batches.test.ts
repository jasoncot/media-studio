import { afterEach, describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { createStudioApplication } from '../app';
import type { StudioApplication } from '../app';
import { createStudioRegistry } from '../../submissions/registry';
import { registerCleanup, testSecret, workspaceFixture } from '../../__tests__/fixtures';
import { openStudioIntake } from '../../intake/intakeService';
import { createUploadGuard } from '../../intake/uploadGuard';
import { openMediaSubsystem } from '../../mediaSubsystem';
import { createBatchSummaries } from '../../batches/batchSummaries';
import { createBatchRoutes } from '../batchRoutes';
import type { BatchPage, BatchSummary } from '../../../shared/batchDtos';

const applications: StudioApplication[] = [];
afterEach(async () => { for (const app of applications.splice(0).reverse()) await app.close(); });

async function batchFixture() {
  const f = await workspaceFixture();
  const registry = createStudioRegistry(f.db, () => 1790000000000);
  const uploadGuard = createUploadGuard();
  const intake = await openStudioIntake({ config: f.config, db: f.db, now: Date.now, uploadGuard });
  registerCleanup(() => intake.close());
  const imports = await openMediaSubsystem({ config: f.config, db: f.db, now: Date.now, intake, uploadGuard });
  registerCleanup(() => imports.close());
  const operatorRoutes = [...imports.operatorRoutes, createBatchRoutes(createBatchSummaries(f.db))];
  const app = createStudioApplication({ config: f.config, registry, intake, publicRoutes: imports.publicRoutes, operatorRoutes });
  applications.push(app);
  const address = await app.listen();
  const project = registry.createProject('Rooftop');
  const photographer = registry.createPhotographer('Jane');
  const c = f.db.connection;
  const submission = (name: string): string => registry.createSubmission({ projectId: project.id, photographerId: photographer.id, name, declaredBytes: 100 }, randomUUID()).submission.id;
  const upload = (submissionId: string, state: string, committed: number): string => {
    const id = randomUUID();
    c.prepare('INSERT INTO studio_uploads(id,submission_id,state,declared_bytes,committed_bytes,created_at,expires_at) VALUES(?,?,?,100,?,1,2)').run(id, submissionId, state, committed);
    return id;
  };
  const importJob = (submissionId: string, uploadId: string, state: string, counts: Record<string, number>, acknowledgedAt: number | null = null): string => {
    const id = randomUUID();
    c.prepare(`INSERT INTO import_jobs(id,upload_id,submission_id,settings_json,settings_hash,importer_id,state,created_at,updated_at,counts_json,report_revision,acknowledged_at)
      VALUES(?,?,?,?,'hash','importer',?,1,1,?,3,?)`).run(id, uploadId, submissionId, JSON.stringify({ manifestPath: 'private-manifest.csv', defaults: { profileRef: null, permissionRef: null }, folders: [] }), state, JSON.stringify(counts), acknowledgedAt);
    c.prepare('INSERT INTO import_entries(id,job_id,ordinal,data_json) VALUES(?,?,1,?)').run(randomUUID(), id, JSON.stringify({ path: 'private/holiday-0001.jpg' }));
    return id;
  };
  const grant = (submissionId: string, jobId: string, purposes: string[]): void => {
    const grantId = randomUUID(), entryId = String(c.prepare('SELECT id FROM import_entries WHERE job_id=?').get(jobId)!.id);
    c.prepare("INSERT INTO pilot_grants(id,submission_id,evidence_ref,material_kind,expires_at,revision,created_at,studio_id) VALUES(?,?,'Release forms','authorized_pilot',NULL,1,1,?)").run(grantId, submissionId, f.config.studioId);
    for (const purpose of purposes) c.prepare("INSERT INTO pilot_purposes(entry_id,purpose,grant_id,generation,state) VALUES(?,?,?,1,'active')").run(entryId, purpose, grantId);
  };
  const analysisJob = (submissionId: string, state: string, reasonCode: string | null, parent: string | null = null, counts: Record<string, number> = { entries: 4, prepared: 2, proposed: 1, incomplete: 0, failed: 0, pendingReviews: 1 }): string => {
    const id = randomUUID();
    c.prepare(`INSERT INTO analysis_jobs(id,kind,submission_id,request_json,selection_json,settings_json,fingerprint,parent_continuation_id,state,counts_json,created_at,updated_at,reason_code)
      VALUES(?,'analysis',?,'{}','{}','{}','fingerprint',?,?,?,1,1,?)`).run(id, submissionId, parent, state, JSON.stringify(counts), reasonCode);
    return id;
  };
  const call = (path: string, authorized = true): Promise<Response> => fetch(new URL(path, address), { headers: authorized ? { Authorization: `Bearer ${testSecret}` } : {} });
  const batch = async (id: string): Promise<BatchSummary> => ((await (await call(`/api/v1/batches/${id}`)).json()) as { batch: BatchSummary }).batch;
  return { submission, upload, importJob, grant, analysisJob, call, batch, project, photographer, c };
}

describe('batch summaries', () => {
  it('counts checked entries during import and retains validated progress on interruption', async () => {
    const f = await batchFixture();
    const id = f.submission('Large batch');
    const job = f.importJob(id, f.upload(id, 'bytes_verified', 100), 'inventory', {});
    expect((await f.batch(id)).import?.progress).toMatchObject({ total:null, discovered:1, checked:0 });
    const add = f.c.prepare('INSERT INTO import_entries(id,job_id,ordinal,data_json) VALUES(?,?,?,?)');
    add.run(randomUUID(), job, 2, JSON.stringify({ outcome:'not_processed', validation:'valid' }));
    add.run(randomUUID(), job, 3, JSON.stringify({ outcome:'rejected', validation:'rejected' }));
    add.run(randomUUID(), job, 4, JSON.stringify({ outcome:'ignored' }));
    f.c.prepare("UPDATE import_jobs SET inventory_complete=1,state='interrupted',reason_code='import_time_limit' WHERE id=?").run(job);
    expect((await f.batch(id)).import?.progress).toEqual({ total:4, discovered:4, checked:3, validated:1, rejected:1, ignored:1 });
  });
  it('summarizes a batch at each stage', async () => {
    const f = await batchFixture();
    const fresh = f.submission('Fresh');
    expect(await f.batch(fresh)).toMatchObject({
      submissionId: fresh, name: 'Fresh', declaredBytes: 100,
      photographer: { id: f.photographer.id, name: 'Jane' }, project: { id: f.project.id, name: 'Rooftop' },
      upload: null, import: null, purposes: [], analysis: null, withdrawn: false,
    });
    const uploading = f.submission('Uploading'), uploadId = f.upload(uploading, 'uploading', 40);
    expect((await f.batch(uploading)).upload).toEqual({ uploadPath: `/api/v1/uploads/${uploadId}`, state: 'uploading', committedBytes: 40, failureCode: null, actualSha256: null });
    const imported = f.submission('Imported'), importedUpload = f.upload(imported, 'bytes_verified', 100);
    const importId = f.importJob(imported, importedUpload, 'completed_with_issues', { importedImages: 212, rejected: 2, ignored: 1 });
    f.grant(imported, importId, ['exclusion_review', 'crop_review']);
    const older = f.analysisJob(imported, 'interrupted', 'analysis_budget_exhausted');
    const newer = f.analysisJob(imported, 'queued', null, older);
    const summary = await f.batch(imported);
    expect(summary.import).toEqual({ id: importId, state: 'completed_with_issues', reasonCode: null, importedImages: 212, rejected: 2, ignored: 1, reportRevision: 3, acknowledgementPending: true });
    expect(summary.purposes).toEqual(['crop_review', 'exclusion_review']);
    expect(summary.analysis).toEqual({ jobId: newer, state: 'queued', reasonCode: null, counts: { entries: 4, prepared: 2, proposed: 1, incomplete: 0, failed: 0, pendingReviews: 1 }, totals: { entries: 4, proposed: 2, incomplete: 0, failed: 0 }, parentContinuationId: older });
    f.c.prepare('UPDATE import_jobs SET acknowledged_at=5 WHERE id=?').run(importId);
    expect((await f.batch(imported)).import?.acknowledgementPending).toBe(false);
  });

  it('totals every run of a continued analysis', async () => {
    // A continuation carries only unfinished images, so each image finishes in exactly one run of the chain.
    const f = await batchFixture();
    const id = f.submission('Backlog'), uploadId = f.upload(id, 'bytes_verified', 100);
    f.importJob(id, uploadId, 'completed', { importedImages: 212, rejected: 0, ignored: 0 });
    const first = f.analysisJob(id, 'interrupted', 'analysis_budget_exhausted', null, { entries: 212, prepared: 130, proposed: 100, incomplete: 10, failed: 10, pendingReviews: 100 });
    const second = f.analysisJob(id, 'interrupted', 'analysis_budget_exhausted', first, { entries: 92, prepared: 70, proposed: 60, incomplete: 2, failed: 3, pendingReviews: 60 });
    const third = f.analysisJob(id, 'processing', null, second, { entries: 27, prepared: 9, proposed: 5, incomplete: 0, failed: 0, pendingReviews: 5 });
    const analysis = (await f.batch(id)).analysis!;
    expect(analysis.jobId).toBe(third);
    expect(analysis.counts.entries).toBe(27);
    expect(analysis.totals).toEqual({ entries: 212, proposed: 165, incomplete: 12, failed: 13 });
  });
  it('pages newest first', async () => {
    const f = await batchFixture();
    for (const name of ['One', 'Two', 'Three']) f.submission(name);
    const first = await (await f.call('/api/v1/batches?limit=2')).json() as BatchPage;
    expect(first.items.map(item => [item.seq, item.name])).toEqual([[3, 'Three'], [2, 'Two']]);
    expect(first.nextAfter).toBe(2);
    const second = await (await f.call(`/api/v1/batches?limit=2&after=${first.nextAfter}`)).json() as BatchPage;
    expect(second.items.map(item => item.seq)).toEqual([1]);
    expect(second.nextAfter).toBeNull();
    for (const limit of ['0', '101']) expect((await f.call(`/api/v1/batches?limit=${limit}`)).status).toBe(400);
  });

  it('gets one batch and refuses unknown ids', async () => {
    const f = await batchFixture();
    const id = f.submission('Only');
    expect((await f.batch(id)).submissionId).toBe(id);
    const missing = await f.call(`/api/v1/batches/${randomUUID()}`);
    expect(missing.status).toBe(404);
    expect(await missing.json()).toEqual({ error: 'submission_not_found' });
    const invalid = await f.call('/api/v1/batches/abc');
    expect(invalid.status).toBe(400);
    expect(await invalid.json()).toEqual({ error: 'invalid_submission_id' });
  });

  it('reveals nothing extra after withdrawal', async () => {
    const f = await batchFixture();
    const id = f.submission('Withdrawn'), uploadId = f.upload(id, 'retired', 100);
    const importId = f.importJob(id, uploadId, 'withdrawn', { importedImages: 3, rejected: 0, ignored: 0 });
    f.c.prepare("INSERT INTO media_withdrawals(submission_id,job_id,state,created_at,updated_at) VALUES(?,?,'complete',1,1)").run(id, importId);
    const text = await (await f.call(`/api/v1/batches/${id}`)).text();
    expect(text).not.toContain('settings');
    expect(text).not.toContain('private-manifest.csv');
    expect(text).not.toContain('holiday-0001');
    expect((JSON.parse(text) as { batch: BatchSummary }).batch).toMatchObject({ withdrawn: true, import: { state: 'withdrawn' } });
  });

  it('requires the operator', async () => {
    const f = await batchFixture();
    const id = f.submission('Private');
    expect((await f.call('/api/v1/batches', false)).status).toBe(401);
    expect((await f.call(`/api/v1/batches/${id}`, false)).status).toBe(401);
  });
});
