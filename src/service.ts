import { parseStudioConfig } from './config';
import type { StudioConfig } from './config';
import { createStudioApplication } from './http/app';
import type { StudioApplication } from './http/app';
import { openStudioDatabase } from './storage/database';
import { createStudioRegistry } from './submissions/registry';
import { createUploadGuard } from './intake/uploadGuard';
import { openStudioIntake } from './intake/intakeService';
import type { StudioIntake } from './intake/intakeTypes';
import { openMediaSubsystem } from './mediaSubsystem';
import type { MediaSubsystem } from './mediaSubsystem';
import { createBatchSummaries } from './batches/batchSummaries';
import { createBatchRoutes } from './http/batchRoutes';

export interface StudioService { address: URL; close(): Promise<void> }

export async function startStudioService(input: StudioConfig): Promise<StudioService> {
  const config = parseStudioConfig({
    STUDIO_MEDIA_STUDIO_ID: input.studioId, STUDIO_MEDIA_DATA_DIRECTORY: input.dataDirectory,
    STUDIO_MEDIA_ADMIN_SECRET: input.adminSecret, STUDIO_MEDIA_BIND_HOST: input.host,
    ...(input.containerMode ? { STUDIO_MEDIA_CONTAINER_MODE: '1' } : {}),
    STUDIO_MEDIA_PORT: String(input.port),
    STUDIO_MEDIA_INTAKE_QUOTA_BYTES: String(input.intakeQuotaBytes),
    STUDIO_MEDIA_ORIGINAL_QUOTA_BYTES: String(input.originalQuotaBytes),
    STUDIO_MEDIA_WORKER_RUNTIME_DIRECTORY: input.workerRuntimeDirectory,
    STUDIO_MEDIA_DERIVED_QUOTA_BYTES: String(input.derivedQuotaBytes),
    STUDIO_MEDIA_ANALYSIS_RUNTIME_DIRECTORY: input.analysisRuntimeDirectory,
    STUDIO_MEDIA_ANALYSIS_CONCURRENCY: String(input.analysisConcurrency),
    STUDIO_MEDIA_REVIEW_UI_DIRECTORY: input.reviewUiDirectory,
    STUDIO_MEDIA_ALLOWED_HOSTS: input.allowedHosts.join(','),
  });
  const database = await openStudioDatabase(config);
  let application: StudioApplication | undefined;
  let intake: StudioIntake | undefined;
  let imports: MediaSubsystem | undefined;
  const cleanup = async (): Promise<void> => { try { await application?.close(); } finally { try { await imports?.close(); } finally { try { await intake?.close(); } finally { await database.close(); } } } };
  try {
    const registry = createStudioRegistry(database, Date.now);
    const uploadGuard = createUploadGuard();
    intake = await openStudioIntake({ config, db: database, now: Date.now, uploadGuard });
    imports = await openMediaSubsystem({ config, db: database, now: Date.now, intake, uploadGuard });
    application = createStudioApplication({ config, registry, intake, publicRoutes: imports.publicRoutes, operatorRoutes: [...imports.operatorRoutes, createBatchRoutes(createBatchSummaries(database))] });
    const app = application;
    const boundAddress = await app.listen();
    const address = config.containerMode ? new URL(`http://127.0.0.1:${boundAddress.port}`) : boundAddress;
    let closing: Promise<void> | undefined;
    return {
      address,
      close(): Promise<void> {
        closing ??= cleanup();
        return closing;
      },
    };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
