import { randomUUID } from 'node:crypto';
import { workspaceFixture, registerCleanup } from '../../__tests__/fixtures';
import { createStudioRegistry } from '../../submissions/registry';
import { createUploadJournal } from '../uploadJournal';
import { openStudioIntake } from '../intakeService';

export async function intakeFixture(bytes = 3, declaredSha256?: string) {
  const f = await workspaceFixture(); let clock = Date.now();
  const now = (): number => clock;
  const registry = createStudioRegistry(f.db, now);
  const input = { projectId: registry.createProject('Set').id, photographerId: registry.createPhotographer('Credit').id, name: '../../escape.zip', declaredBytes: bytes, ...(declaredSha256 ? { declaredSha256 } : {}) };
  const submission = registry.createSubmission(input, randomUUID()).submission;
  const journal = createUploadJournal(f.db, now);
  const open = async () => {
    const service = await openStudioIntake({ config: f.config, db: f.db, now });
    registerCleanup(() => service.close()); return service;
  };
  return { ...f, registry, input, submission, journal, now, advance: (ms: number): void => { clock += ms; }, open };
}
