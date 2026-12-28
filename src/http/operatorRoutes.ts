import type { IncomingMessage, ServerResponse } from 'node:http';
import { StudioError } from '../errors';
import { requireUuid } from '../submissions/validation';
import { readStudioJson } from './body';
export interface OperatorRoutes { handle(request: IncomingMessage, response: ServerResponse, signal: AbortSignal): Promise<boolean> }
export function sendOperatorJson(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, { 'Content-Type': 'application/json', 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff' }); response.end(JSON.stringify(value));
}
export async function operatorBody(request: IncomingMessage, signal: AbortSignal, fields: readonly string[],maxBytes?:number): Promise<Record<string, unknown>> {
  requireUuid(request.headers['idempotency-key']?.toString() ?? '', 'invalid_idempotency_key');
  const value = await readStudioJson(request, signal,maxBytes); signal.throwIfAborted();
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== fields.length || Object.keys(value).some(key => !fields.includes(key))) throw new StudioError(400, 'invalid_body');
  return value as Record<string, unknown>;
}
export function operatorPage(url: URL): { after: number; limit: number } {
  const after = Number(url.searchParams.get('after') ?? 0); const limit = Number(url.searchParams.get('limit') ?? 100);
  if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new StudioError(400, 'invalid_page');
  return { after, limit };
}
