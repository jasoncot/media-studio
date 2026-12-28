import type { IncomingMessage } from 'node:http';
import { StudioError } from '../errors';

export async function readStudioJson(request: IncomingMessage, signal: AbortSignal,maxBytes=16_384): Promise<unknown> {
  if (request.headers['content-type']?.split(';')[0].trim().toLowerCase() !== 'application/json') throw new StudioError(415, 'json_content_type_required');
  if (Number(request.headers['content-length'] ?? 0) > maxBytes) throw new StudioError(413, 'body_too_large');
  if (signal.aborted) throw new StudioError(503, 'service_closing');
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []; let size = 0; let settled = false;
    const cleanup = (): void => {
      clearTimeout(timer);
      request.off('data', data); request.off('end', end); request.off('aborted', aborted); request.off('error', failure);
      signal.removeEventListener('abort', stopping);
    };
    const fail = (error: Error): void => {
      if (settled) return;
      settled = true; cleanup(); request.pause(); reject(error);
    };
    const failure = (): void => fail(new StudioError(400, 'request_aborted'));
    const aborted = (): void => failure();
    const stopping = (): void => fail(new StudioError(503, 'service_closing'));
    const data = (chunk: unknown): void => {
      if (!(chunk instanceof Uint8Array)) { fail(new StudioError(400, 'invalid_body')); return; }
      size += chunk.byteLength;
      if (size > maxBytes) { fail(new StudioError(413, 'body_too_large')); return; }
      chunks.push(Buffer.from(chunk));
    };
    const end = (): void => {
      if (settled) return;
      settled = true; cleanup();
      try { const value: unknown = JSON.parse(Buffer.concat(chunks).toString('utf8')); resolve(value); }
      catch { reject(new StudioError(400, 'invalid_json')); }
    };
    const timer = setTimeout(() => fail(new StudioError(408, 'body_timeout')), 5000);
    timer.unref();
    signal.addEventListener('abort', stopping, { once: true });
    request.on('data', data); request.once('end', end); request.once('aborted', aborted); request.once('error', failure);
  });
}
