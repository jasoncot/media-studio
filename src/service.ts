import { parseStudioConfig } from './config';
import type { StudioConfig } from './config';
import { createStudioApplication } from './http/app';
import type { StudioApplication } from './http/app';
import { openStudioDatabase } from './storage/database';
import { createStudioRegistry } from './submissions/registry';

export interface StudioService { address: URL; close(): Promise<void> }

export async function startStudioService(input: StudioConfig): Promise<StudioService> {
  const config = parseStudioConfig({
    STUDIO_MEDIA_STUDIO_ID: input.studioId, STUDIO_MEDIA_DATA_DIRECTORY: input.dataDirectory,
    STUDIO_MEDIA_ADMIN_SECRET: input.adminSecret, STUDIO_MEDIA_BIND_HOST: input.host,
    STUDIO_MEDIA_PORT: String(input.port),
    STUDIO_MEDIA_INTAKE_QUOTA_BYTES: String(input.intakeQuotaBytes),
  });
  const database = await openStudioDatabase(config);
  let application: StudioApplication | undefined;
  try {
    const registry = createStudioRegistry(database, Date.now);
    application = createStudioApplication({ config, registry });
    const app = application;
    const address = await app.listen();
    let closing: Promise<void> | undefined;
    return {
      address,
      close(): Promise<void> {
        closing ??= (async () => { try { await app.close(); } finally { await database.close(); } })();
        return closing;
      },
    };
  } catch (error) {
    try { await application?.close(); } finally { await database.close(); }
    throw error;
  }
}
