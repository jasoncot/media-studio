import caseFoldText from '../../resources/unicode-17.0.0/CaseFolding.txt?raw';
import type { StudioConfig } from '../config';
import type { StudioDatabase } from '../storage/storageTypes';
import type { StudioIntake, WithUploadGuard } from '../intake/intakeTypes';
import { openOriginalStore } from '../originals/originalStore';
import { createReferenceRegistry } from '../declarations/referenceRegistry';
import { createDeclarationResolver } from '../declarations/resolveClaims';
import { createImportReports } from '../review/importReports';
import { createReviewService } from '../review/reviewService';
import { createLinuxWorkerRunner } from '../workers/linuxWorkerRunner';
import { parseCaseFold17 } from './unicodeCaseFold';
import { createArchivePolicy } from './archivePolicy';
import { createImportJournal } from './importJournal';
import { createArchiveClient } from './archiveClient';
import { createImageValidator } from './imageValidator';
import { createImportCoordinator } from './importCoordinator';
import { createImportService } from './importService';

export interface ImportCore {
  policy: ReturnType<typeof createArchivePolicy>; originals: Awaited<ReturnType<typeof openOriginalStore>>;
  journal: ReturnType<typeof createImportJournal>; references: ReturnType<typeof createReferenceRegistry>;
  runner: ReturnType<typeof createLinuxWorkerRunner>; coordinator: ReturnType<typeof createImportCoordinator>;
  reports: ReturnType<typeof createImportReports>; reviews: ReturnType<typeof createReviewService>; imports: ReturnType<typeof createImportService>;
  close(): Promise<void>;
}
export async function openImportCore(deps: { config: StudioConfig; db: StudioDatabase; intake: StudioIntake; uploadGuard: WithUploadGuard; now: () => number }): Promise<ImportCore> {
  const { config, db, now } = deps;
  const policy = createArchivePolicy(parseCaseFold17(Buffer.from(caseFoldText)));
  const originals = await openOriginalStore({ config, db, now });
  let coordinator: ReturnType<typeof createImportCoordinator> | undefined;
  try {
  const journal = createImportJournal(db, now); const references = createReferenceRegistry(db, now);
  const runner = createLinuxWorkerRunner({ config, journal, now });
  const declarations = createDeclarationResolver({ db, references, policy, originals });
  coordinator = createImportCoordinator({ config, db, now, policy, originals, journal, runner, declarations, archives: createArchiveClient({ runner, journal }), images: createImageValidator({ runner, journal }) });
  const reports = createImportReports(db); const reviews = createReviewService({ db, references, now });
  const imports = createImportService({ ...deps, journal, runner, coordinator, originals });
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => { closing ??= (async () => { try { await coordinator?.close(); } finally { await originals.close(); } })(); return closing; };
  return { policy, originals, journal, references, runner, coordinator, reports, reviews, imports, close };
  } catch (error) { try { await coordinator?.close(); } finally { await originals.close(); } throw error; }
}
