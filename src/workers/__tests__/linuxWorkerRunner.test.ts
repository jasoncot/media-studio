import { describe, expect, it } from 'vitest';
import { workspaceFixture } from '../../__tests__/fixtures';
import { createImportJournal } from '../../imports/importJournal';
import { createLinuxWorkerRunner } from '../linuxWorkerRunner';

describe('worker admission', () => {
  it('missing runtime disables processing without launching', async () => {
    const f = await workspaceFixture(); const journal = createImportJournal(f.db,Date.now);
    const runner = createLinuxWorkerRunner({ config: f.config, journal, now: Date.now });
    expect(await runner.capabilities()).toMatchObject({ available: false, reasonCode: 'worker_isolation_unavailable' });
    expect(journal.listWorkers()).toEqual([]);
  });
  it('rejects a forged unit identity before process launch', async () => {
    const f = await workspaceFixture(); const journal = createImportJournal(f.db,Date.now);
    const runner = createLinuxWorkerRunner({ config: f.config,journal,now:Date.now });
    const run = journal.prepareWorker(null,'probe',null);
    await expect(runner.start({ ...run,unitName:'unrelated.service' }, { kind:'probe',inputPath:null,importerId:'test',remainingMs:5000 })).rejects.toMatchObject({ code:'invalid_worker_identity' });
  });
});
