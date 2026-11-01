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
import { createImportRoutes } from '../http/importRoutes';
import { createMediaReferenceRoutes } from '../http/mediaReferenceRoutes';
import type { OperatorRoutes } from '../http/operatorRoutes';
import { parseCaseFold17 } from './unicodeCaseFold';
import { createArchivePolicy } from './archivePolicy';
import { createImportJournal } from './importJournal';
import { createArchiveClient } from './archiveClient';
import { createImageValidator } from './imageValidator';
import { createImportCoordinator } from './importCoordinator';
import { createImportService } from './importService';
import { createImportLifecycle } from './importLifecycle';

export interface ImportSubsystem { importRoutes: OperatorRoutes; mediaReferenceRoutes: OperatorRoutes; close(): Promise<void> }
export async function openImportSubsystem(deps: { config: StudioConfig; db: StudioDatabase; intake: StudioIntake; uploadGuard: WithUploadGuard; now: () => number }): Promise<ImportSubsystem> {
  const { config, db, now } = deps;
  const policy = createArchivePolicy(parseCaseFold17(Buffer.from(caseFoldText)));
  const originals = await openOriginalStore({ config, db, now });
  const journal = createImportJournal(db, now); const references = createReferenceRegistry(db, now);
  const runner = createLinuxWorkerRunner({ config, journal, now });
  const declarations = createDeclarationResolver({ db, references, policy, originals });
  const coordinator = createImportCoordinator({ config, db, now, policy, originals, journal, runner, declarations, archives: createArchiveClient({ runner, journal }), images: createImageValidator({ runner, journal }) });
  const reports = createImportReports(db); const reviews = createReviewService({ db, references, now });
  const imports = createImportService({ ...deps, journal, runner, coordinator, originals });
  const lifecycle = createImportLifecycle({ ...deps, coordinator, originals, reports });
  let closing: Promise<void> | undefined;
  const close = (): Promise<void> => { closing ??= (async () => { try { await lifecycle.close(); } finally { try { await coordinator.close(); } finally { await originals.close(); } } })(); return closing; };
  try {
    await coordinator.recover(); await lifecycle.recover();
    return { importRoutes: createImportRoutes({ imports, lifecycle, reports, reviews, policy }), mediaReferenceRoutes: createMediaReferenceRoutes(references), close };
  } catch (error) { await close(); throw error; }
}
