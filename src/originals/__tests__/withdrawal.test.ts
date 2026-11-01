import { describe, expect, it } from 'vitest';
import { storeFixture } from './fixtures';

describe('shared contribution withdrawal', () => {
  it('withdrawalPreservesOtherContributions', async () => {
    const f = await storeFixture(); const a = f.job(); await f.stage(a); await f.publish(a);
    const b = f.job(); await f.stage(b); await f.publish(b);
    await f.store.withdraw(a.job.id);
    const liveOriginalRefs = f.db.connection.prepare('SELECT * FROM media_refs').all();
    expect(liveOriginalRefs).toHaveLength(1); expect(liveOriginalRefs[0].job_id).toBe(b.job.id);
    expect(f.db.connection.prepare('SELECT physical_state FROM media_blobs').get()?.physical_state).toBe('live');
    await f.store.withdraw(b.job.id); expect(f.store.capacity().chargedBytes).toBe(0);
  });
});
