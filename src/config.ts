import { isIP } from 'node:net';
import { isAbsolute } from 'node:path';
import { fileURLToPath } from 'node:url';
import { ORIGINAL_QUOTA_BYTES } from './imports/importTypes';
import { INTAKE_QUOTA_BYTES } from './intake/intakeTypes';

export interface StudioConfig {
  studioId: string;
  dataDirectory: string;
  adminSecret: string;
  host: string;
  containerMode: boolean;
  port: number;
  intakeQuotaBytes: number;
  originalQuotaBytes: number;
  workerRuntimeDirectory: string;
  derivedQuotaBytes: number;
  analysisRuntimeDirectory: string;
  analysisConcurrency: number;
  reviewUiDirectory: string;
  allowedHosts: string[];
}

const MAX_ALLOWED_HOSTS = 16;
const HOST_NAME = /^(?=.{1,253}$)[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?(?:\.[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?)*$/;

// Extra host names, besides loopback, that the Host/Origin check accepts (LAN access, US-100).
function parseAllowedHosts(value: string | undefined): string[] {
  if (value === undefined || value.trim() === '') return [];
  const entries = value.split(',').map(entry => entry.trim());
  if (entries.length > MAX_ALLOWED_HOSTS) throw new Error('invalid_allowed_hosts');
  return entries.map(entry => {
    const host = entry.toLowerCase().replace(/^\[(.*)\]$/, '$1').replace(/\.$/, '');
    if (!host || (isIP(host) === 0 && !HOST_NAME.test(host))) throw new Error('invalid_allowed_hosts');
    return host;
  });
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
  const containerModeValue = env.STUDIO_MEDIA_CONTAINER_MODE;
  if (containerModeValue !== undefined && containerModeValue !== '0' && containerModeValue !== '1') throw new Error('invalid_container_mode');
  const containerMode = containerModeValue === '1';
  if (host !== '127.0.0.1' && host !== '::1' && !(containerMode && host === '0.0.0.0')) throw new Error('loopback_bind_required');
  const portValue = env.STUDIO_MEDIA_PORT ?? '8792';
  const port = Number(portValue);
  if (!/^\d+$/.test(portValue) || !Number.isInteger(port) || port < 0 || port > 65535) throw new Error('invalid_port');
  const quotaValue = env.STUDIO_MEDIA_INTAKE_QUOTA_BYTES ?? String(INTAKE_QUOTA_BYTES);
  const intakeQuotaBytes = Number(quotaValue);
  if (!/^\d+$/.test(quotaValue) || !Number.isSafeInteger(intakeQuotaBytes) || intakeQuotaBytes < 1_000_000_000) throw new Error('invalid_intake_quota');
  const originalValue = env.STUDIO_MEDIA_ORIGINAL_QUOTA_BYTES ?? String(ORIGINAL_QUOTA_BYTES);
  const originalQuotaBytes = Number(originalValue);
  if (!/^\d+$/.test(originalValue) || !Number.isSafeInteger(originalQuotaBytes) || originalQuotaBytes < 67_108_864) throw new Error('invalid_original_quota');
  const workerRuntimeDirectory = env.STUDIO_MEDIA_WORKER_RUNTIME_DIRECTORY ?? fileURLToPath(new URL('../dist/workers', import.meta.url));
  if (!isAbsolute(workerRuntimeDirectory)) throw new Error('absolute_worker_runtime_required');
  const derivedValue = env.STUDIO_MEDIA_DERIVED_QUOTA_BYTES ?? '21474836480';
  const derivedQuotaBytes = Number(derivedValue);
  if (!/^\d+$/.test(derivedValue) || !Number.isSafeInteger(derivedQuotaBytes) || derivedQuotaBytes < 67_108_864) throw new Error('invalid_derived_quota');
  const analysisRuntimeDirectory = env.STUDIO_MEDIA_ANALYSIS_RUNTIME_DIRECTORY ?? fileURLToPath(new URL('../.analysis-runtime', import.meta.url));
  if (!isAbsolute(analysisRuntimeDirectory)) throw new Error('absolute_analysis_runtime_required');
  const concurrencyValue=env.STUDIO_MEDIA_ANALYSIS_CONCURRENCY??'1';
  const analysisConcurrency=Number(concurrencyValue);
  if(!/^[1-8]$/.test(concurrencyValue))throw new Error('invalid_analysis_concurrency');
  const reviewUiDirectory = env.STUDIO_MEDIA_REVIEW_UI_DIRECTORY ?? fileURLToPath(new URL('../dist/ui', import.meta.url));
  if (!isAbsolute(reviewUiDirectory)) throw new Error('absolute_review_ui_required');
  const allowedHosts = parseAllowedHosts(env.STUDIO_MEDIA_ALLOWED_HOSTS);
  return { studioId, dataDirectory, adminSecret, host, containerMode, port, intakeQuotaBytes, originalQuotaBytes, workerRuntimeDirectory, derivedQuotaBytes, analysisRuntimeDirectory, analysisConcurrency, reviewUiDirectory, allowedHosts };
}
