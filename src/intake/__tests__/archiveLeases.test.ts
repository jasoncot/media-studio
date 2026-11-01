import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { intakeFixture } from './fixtures';
import { createImportJournal } from '../../imports/importJournal';
import { createUploadGuard } from '../uploadGuard';
import { openStudioIntake } from '../intakeService';
import { registerCleanup } from '../../__tests__/fixtures';

async function uploaded() {
  const f = await intakeFixture(); const guard = createUploadGuard();
  const intake = await openStudioIntake({ config: f.config, db: f.db, now: f.now, uploadGuard: guard });
  registerCleanup(() => intake.close());
  const { upload } = await intake.ensureUpload(f.submission.id);
  await intake.append(upload.id, 0, Readable.from([Buffer.from('abc')]), new AbortController().signal);
  for (let count = 0; count < 100 && intake.getUpload(f.submission.id)?.state !== 'bytes_verified'; count++) await new Promise(resolve => setTimeout(resolve, 5));
  return { ...f, guard, intake, upload, imports: createImportJournal(f.db, f.now) };
}
describe('archive source leases', () => {
  it('retirement and admission share the UUID guard', async () => {
    const f = await uploaded();
    await f.guard(f.upload.id, async () => {
      const retiring = f.intake.retire(f.submission.id);
      f.imports.start(f.upload.id, { manifestPath: null, defaults: { profileRef: null, permissionRef: null }, folders: [] }, randomUUID(), 'test-v1');
      await expect(retiring).rejects.toMatchObject({ code: 'upload_busy' });
    });
    await expect(f.intake.retire(f.submission.id)).rejects.toMatchObject({ code: 'archive_in_use' });
    const other = await uploaded(); await other.intake.retire(other.submission.id);
    expect(() => other.imports.start(other.upload.id, { manifestPath: null, defaults: { profileRef: null, permissionRef: null }, folders: [] }, randomUUID(), 'test-v1')).toThrow('archive_not_verified');
    expect(other.db.connection.prepare('SELECT * FROM archive_leases').all()).toHaveLength(0);
  });
  it('leaseWinsAgainstDeleteDuringAdmission', async () => {
    const f = await uploaded();
    await f.guard(f.upload.id, async () => { f.imports.start(f.upload.id, { manifestPath: null, defaults: { profileRef: null, permissionRef: null }, folders: [] }, randomUUID(), 'test-v1');
      await expect(f.intake.cancel(f.submission.id)).rejects.toMatchObject({ status: 409, code: 'upload_busy' });
    });
    await expect(f.intake.cancel(f.submission.id)).rejects.toMatchObject({ status: 409, code: 'archive_in_use' });
    expect(f.intake.getUpload(f.submission.id)?.state).toBe('bytes_verified');
  });
  it('retiredArchiveKeepsItsImportReport', async () => {
    const f = await uploaded();
    const { job } = f.imports.start(f.upload.id, { manifestPath: null, defaults: { profileRef: null, permissionRef: null }, folders: [] }, randomUUID(), 'test-v1');
    const attempt = f.imports.claimNext('test-v1')!;
    f.imports.transition(job.id, attempt.id, ['hashing'], { state: 'completed' });
    f.imports.releaseArchiveLease(job.id);
    await f.intake.retire(f.submission.id);
    expect(f.intake.getUpload(f.submission.id)?.state).toBe('retired');
    expect(f.intake.getCapacity().reservedBytes).toBe(0);
    expect(() => f.intake.getResumableUpload(f.upload.id)).toThrow('upload_gone');
    await expect(f.intake.append(f.upload.id, 3, Readable.from([]), new AbortController().signal)).rejects.toMatchObject({ status: 410, code: 'upload_gone' });
    expect(f.imports.get(job.id)?.state).toBe('completed');
  });
});
