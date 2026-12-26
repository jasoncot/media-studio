import { requestKey } from './requestKey';
// Shared operator request: Bearer credential from memory, Idempotency-Key on every body, bounded error codes.
export class ReviewApiError extends Error { constructor(public readonly status: number, public readonly code: string) { super(code); } }

export type StudioRequest = <T>(path: string, signal?: AbortSignal, method?: string, body?: unknown, key?: string) => Promise<T>;
export function createRequest(getCredential: () => string | null): StudioRequest {
  return async function request<T>(path: string, signal?: AbortSignal, method = 'GET', body?: unknown, key?: string): Promise<T> {
    const credential = getCredential(); if (!credential) throw new ReviewApiError(401, 'authentication_required');
    const response = await fetch(path, { method, signal, headers: { Authorization: `Bearer ${credential}`, ...(body === undefined ? {} : { 'Content-Type': 'application/json', 'Idempotency-Key': key ?? requestKey() }) }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
    if (!response.ok) { let code = 'request_failed'; try { const data = await response.json() as { error?: unknown }; if (typeof data.error === 'string') code = data.error; } catch { /* Keep the bounded generic code. */ } throw new ReviewApiError(response.status, code); }
    // 204 (upload cancellation) has no body.
    if (response.status === 204) return undefined as T;
    return response.json() as Promise<T>;
  };
}
