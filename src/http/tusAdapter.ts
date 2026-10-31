import { AsyncLocalStorage } from 'node:async_hooks';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { Readable } from 'node:stream';
import { DataStore, Server, Upload } from '@tus/server';
import type { Locker } from '@tus/server';
import { StudioError } from '../errors';
import type { StudioIntake } from '../intake/intakeTypes';

function failFastLocker(): Locker {
  const held = new Set<string>();
  return { newLock(id) {
    let owned = false;
    return {
      lock(signal): Promise<void> {
        signal.throwIfAborted();
        if (held.has(id)) throw new StudioError(409, 'upload_busy');
        held.add(id); owned = true; return Promise.resolve();
      },
      unlock(): Promise<void> { if (owned) { held.delete(id); owned = false; } return Promise.resolve(); },
    };
  } };
}

export function createTusAdapter(intake: StudioIntake): { handle(request: IncomingMessage, response: ServerResponse): Promise<void> } {
  const requests = new AsyncLocalStorage<AbortSignal>();
  class StudioDataStore extends DataStore {
    override getUpload(id: string): Promise<Upload> {
      const row = intake.getResumableUpload(id);
      return Promise.resolve(new Upload({ id: row.id, offset: row.committedBytes, size: row.declaredBytes, creation_date: new Date(row.createdAt).toISOString() }));
    }
    override write(source: Readable, id: string, offset: number): Promise<number> {
      const signal = requests.getStore();
      if (!signal) throw new Error('missing_upload_request_context');
      return intake.append(id, offset, source, signal);
    }
  }
  const server = new Server({
    path: '/api/v1/uploads', datastore: new StudioDataStore(), maxSize: 1_000_000_000,
    allowedOrigins: [], allowedCredentials: false, respectForwardedHeaders: false,
    locker: failFastLocker(),
    onResponseError: (_request, error) => {
      if (error instanceof StudioError) return { status_code: error.status, body: error.code };
      if (error instanceof Error) {
        if ('status_code' in error && error.status_code === 413) return { status_code: 413, body: 'upload_chunk_too_large' };
        return { status_code: 500, body: 'internal_error' };
      }
      return { status_code: error.status_code, body: error.body };
    },
  });
  return {
    async handle(request, response): Promise<void> {
      const controller = new AbortController(); const socket = request.socket;
      const abort = (): void => { controller.abort(); };
      const prematureClose = (): void => { if (!response.writableFinished) abort(); };
      const timeout = (): void => { controller.abort(); request.destroy(new Error('upload_timeout')); };
      let idle: NodeJS.Timeout | undefined;
      const resetIdle = (): void => { clearTimeout(idle); idle = setTimeout(timeout, 30_000); idle.unref(); };
      const total = request.method === 'PATCH' ? setTimeout(timeout, 120_000) : undefined;
      total?.unref();
      request.on('aborted', abort); request.on('error', abort); response.on('close', prematureClose);
      if (request.method === 'PATCH') { socket.on('data', resetIdle); resetIdle(); }
      response.setHeader('Cache-Control', 'no-store'); response.setHeader('X-Content-Type-Options', 'nosniff');
      try { await requests.run(controller.signal, () => server.handle(request, response)); }
      finally {
        clearTimeout(total); clearTimeout(idle); socket.off('data', resetIdle);
        request.off('aborted', abort); request.off('error', abort); response.off('close', prematureClose);
      }
    },
  };
}
