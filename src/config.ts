import { isAbsolute } from 'node:path';

export interface StudioConfig {
  studioId: string;
  dataDirectory: string;
  adminSecret: string;
  host: string;
  port: number;
}

export function parseStudioConfig(env: NodeJS.ProcessEnv): StudioConfig {
  const studioId = env.STUDIO_MEDIA_STUDIO_ID;
  if (!studioId) throw new Error('studio_id_required');
  if (!/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(studioId)) throw new Error('invalid_studio_id');
  const dataDirectory = env.STUDIO_MEDIA_DATA_DIRECTORY ?? '';
  if (!isAbsolute(dataDirectory)) throw new Error('absolute_data_directory_required');
  const adminSecret = env.STUDIO_MEDIA_ADMIN_SECRET ?? '';
  if (Buffer.byteLength(adminSecret) < 32) throw new Error('administrator_secret_required');
  if (!/^[\x21-\x7e]+$/.test(adminSecret)) throw new Error('invalid_administrator_secret');
  const host = env.STUDIO_MEDIA_BIND_HOST ?? '127.0.0.1';
  if (host !== '127.0.0.1' && host !== '::1') throw new Error('loopback_bind_required');
  const portValue = env.STUDIO_MEDIA_PORT ?? '8792';
  const port = Number(portValue);
  if (!/^\d+$/.test(portValue) || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error('invalid_port');
  return { studioId, dataDirectory, adminSecret, host, port };
}
