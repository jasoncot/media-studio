import type { IncomingMessage, ServerResponse } from 'node:http';
import { StudioError } from '../errors';
import { PATCH_BYTES } from '../intake/intakeTypes';
import type { StudioIntake } from '../intake/intakeTypes';
import { requireUuid } from '../submissions/validation';
import { readStudioJson } from './body';
import { createTusAdapter } from './tusAdapter';

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' });
  response.end(JSON.stringify(value));
}

function singleHeader(request: IncomingMessage, name: string): string | undefined {
  let count = 0;
  for (let i = 0; i < request.rawHeaders.length; i += 2) if (request.rawHeaders[i].toLowerCase() === name) count++;
  if (count > 1) throw new StudioError(400, 'ambiguous_upload_header');
  const value = request.headers[name];
  return Array.isArray(value) ? undefined : value;
}

export function createUploadRoutes(intake: StudioIntake): { handle(request: IncomingMessage, response: ServerResponse, signal: AbortSignal): Promise<boolean> } {
  const tus = createTusAdapter(intake);
  return {
    async handle(request, response, signal): Promise<boolean> {
      const path = new URL(request.url ?? '/', 'http://studio.invalid').pathname;
      const method = request.method ?? 'GET';
      if (path === '/api/v1/intake/capacity' && method === 'GET') { json(response, 200, intake.getCapacity()); return true; }
      const application = /^\/api\/v1\/submissions\/([^/]+)\/upload$/.exec(path);
      if (application) {
        const id = requireUuid(application[1], 'invalid_submission_id');
        if (method === 'GET') json(response, 200, { upload: intake.getUpload(id) });
        else if (method === 'PUT') {
          const body = await readStudioJson(request, signal);
          if (!body || typeof body !== 'object' || Array.isArray(body) || Object.keys(body).length) throw new StudioError(400, 'invalid_upload_body');
          if (signal.aborted) throw new StudioError(503, 'service_closing');
          const result = await intake.ensureUpload(id); json(response, result.replayed ? 200 : 201, result);
        } else if (method === 'DELETE') {
          if (request.headers['transfer-encoding'] || Number(request.headers['content-length'] ?? 0) !== 0) throw new StudioError(400, 'upload_body_not_allowed');
          await intake.cancel(id); response.writeHead(204, { 'Cache-Control': 'no-store' }); response.end();
        } else throw new StudioError(405, 'method_not_allowed');
        return true;
      }
      const resource = /^\/api\/v1\/uploads\/([^/]+)$/.exec(path);
      if (path !== '/api/v1/uploads' && !resource) return false;
      if (method === 'GET') throw new StudioError(404, 'not_found');
      if (method !== 'OPTIONS' && (!resource || !['HEAD', 'PATCH'].includes(method))) throw new StudioError(405, 'method_not_allowed');
      if (resource) requireUuid(resource[1], 'invalid_upload_id');
      if (method !== 'OPTIONS') {
        response.setHeader('Tus-Resumable', '1.0.0');
        if (singleHeader(request, 'tus-resumable') !== '1.0.0') { response.setHeader('Tus-Version', '1.0.0'); throw new StudioError(412, 'unsupported_tus_version'); }
      }
      if (method === 'PATCH') {
        const offset = singleHeader(request, 'upload-offset');
        if (!offset || !/^(0|[1-9]\d*)$/.test(offset) || !Number.isSafeInteger(Number(offset))) throw new StudioError(400, 'invalid_upload_offset');
        if (singleHeader(request, 'content-type') !== 'application/offset+octet-stream') throw new StudioError(415, 'upload_content_type_required');
        const encoding = singleHeader(request, 'content-encoding');
        if (encoding !== undefined && encoding !== 'identity') throw new StudioError(415, 'unsupported_upload_encoding');
        if (request.headers['upload-length'] || request.headers['upload-defer-length'] || request.headers['upload-concat'] || request.headers['upload-checksum']) throw new StudioError(400, 'unsupported_upload_extension');
        const length = singleHeader(request, 'content-length');
        if (length !== undefined && (!/^(0|[1-9]\d*)$/.test(length) || !Number.isSafeInteger(Number(length)))) throw new StudioError(400, 'invalid_upload_length');
        if (Number(length ?? 0) > PATCH_BYTES) throw new StudioError(413, 'upload_chunk_too_large');
      }
      const stop = (): void => { request.destroy(new Error('service_closing')); };
      signal.addEventListener('abort', stop, { once: true });
      if (signal.aborted) stop();
      try { await tus.handle(request, response); }
      finally { signal.removeEventListener('abort', stop); }
      return true;
    },
  };
}
