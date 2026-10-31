import { StudioError } from '../errors';
import type { IntakeFiles, UploadJournal, UploadVerifier, WithUploadGuard } from './intakeTypes';

export function createUploadVerifier(deps: { journal: UploadJournal; files: IntakeFiles; withUploadGuard: WithUploadGuard }): UploadVerifier {
  const { journal, files, withUploadGuard } = deps;
  const controller = new AbortController(); let current: Promise<void> | undefined;
  let stopped = false; let rerun = false;
  const run = async (): Promise<void> => {
    do {
      rerun = false;
      for (const candidate of journal.list().filter(row => row.state === 'verifying')) {
        if (stopped) return;
        try {
          await withUploadGuard(candidate.id, async () => {
            const row = journal.get(candidate.id);
            if (!row || row.state !== 'verifying' || stopped) return;
            try {
              if (await files.size(row.id) !== row.declaredBytes) throw new Error('stored_length_mismatch');
              const actualSha256 = await files.sha256(row.id, controller.signal);
              if (await files.size(row.id) !== row.declaredBytes) throw new Error('stored_length_mismatch');
              controller.signal.throwIfAborted();
              const mismatch = row.declaredSha256 !== null && row.declaredSha256 !== actualSha256;
              journal.transition(row.id, ['verifying'], { state: mismatch ? 'rejected' : 'bytes_verified', actualSha256, failureCode: mismatch ? 'sha256_mismatch' : null });
            } catch {
              if (!controller.signal.aborted) journal.transition(row.id, ['verifying'], { state: 'failed', failureCode: 'storage_verification_failed' });
            }
          });
        } catch (error) {
          if (!(error instanceof StudioError) || !['upload_busy', 'service_closing'].includes(error.code)) throw error;
        }
      }
    } while (rerun && !stopped);
  };
  const wake = (): void => {
    if (stopped) return;
    rerun = true;
    if (current) return;
    current = run().catch(() => { /* Durable verifying rows are retried by the next wake or restart. */ }).finally(() => {
      current = undefined;
      if (rerun && !stopped) wake();
    });
  };
  return { wake, async close(): Promise<void> { stopped = true; controller.abort(); await current; } };
}
