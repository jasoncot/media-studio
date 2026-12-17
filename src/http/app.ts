import { createServer } from 'node:http';
import type { IncomingMessage, ServerResponse } from 'node:http';
import type { StudioConfig } from '../config';
import { StudioError } from '../errors';
import type { StudioRegistry } from '../submissions/submissionTypes';
import { parseCreateSubmission, parseDisplayName } from '../submissions/validation';
import { requireStudioOperator } from './auth';
import { readStudioJson } from './body';
import { createUploadRoutes } from './uploadRoutes';
import type { StudioIntake } from '../intake/intakeTypes';
import type { OperatorRoutes } from './operatorRoutes';
import { operatorPage } from './operatorRoutes';
import { requireAllowedOrigin } from './originGuard';

export interface StudioApplication {
  listen(): Promise<URL>;
  close(): Promise<void>;
}

function json(response: ServerResponse, status: number, value: unknown): void {
  response.writeHead(status, {
    'Content-Type': 'application/json', 'Cache-Control': 'no-store',
    'X-Content-Type-Options': 'nosniff', ...(status >= 400 ? { Connection: 'close' } : {}),
  });
  response.end(JSON.stringify(value));
}

function nameBody(value: unknown): string {
  if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).some(key => key !== 'name') || !('name' in value)) throw new StudioError(400, 'invalid_name_body');
  return parseDisplayName(value.name);
}

export function createStudioApplication(deps: { config: StudioConfig; registry: StudioRegistry; intake: StudioIntake; publicRoutes: OperatorRoutes[]; operatorRoutes: OperatorRoutes[] }): StudioApplication {
  const { config, registry } = deps;
  const uploads = createUploadRoutes(deps.intake);
  const active = new Set<AbortController>();
  const pending = new Set<Promise<void>>();
  let address: URL | null = null; let closed = false; let closing: Promise<void> | undefined;
  const dispatch = async (request: IncomingMessage, response: ServerResponse, signal: AbortSignal): Promise<void> => {
    if (closed) throw new StudioError(503, 'service_closing');
    const url = new URL(request.url ?? '/', 'http://studio.invalid');
    const method = request.method ?? 'GET'; const path = url.pathname;
    if (!address) throw new StudioError(503, 'service_not_ready');
    requireAllowedOrigin(request, address, method !== 'GET' && method !== 'HEAD' && method !== 'OPTIONS', config.allowedHosts);
    for (const route of deps.publicRoutes) if (await route.handle(request, response, signal)) return;
    if (method === 'GET' && (path === '/healthz' || path === '/readyz')) { json(response, 200, { status: 'ok' }); return; }
    requireStudioOperator(request, config.adminSecret);
    for (const route of deps.operatorRoutes) if (await route.handle(request, response, signal)) return;
    if (await uploads.handle(request, response, signal)) return;
    if (method === 'GET' && path === '/api/v1/submissions') {
      const after = Number(url.searchParams.get('after') ?? '0');
      const limit = Number(url.searchParams.get('limit') ?? '100');
      json(response, 200, registry.listSubmissions(after, limit)); return;
    }
    if (method === 'GET' && (path === '/api/v1/photographers' || path === '/api/v1/projects')) {
      const page = operatorPage(url);
      json(response, 200, path === '/api/v1/photographers' ? registry.listPhotographers(page.after, page.limit) : registry.listProjects(page.after, page.limit)); return;
    }
    const submission = /^\/api\/v1\/submissions\/([^/]+)$/.exec(path);
    if (method === 'GET' && submission) {
      const record = registry.getSubmission(submission[1]);
      if (!record) throw new StudioError(404, 'submission_not_found');
      json(response, 200, { submission: record }); return;
    }
    if (method === 'POST' && ['/api/v1/photographers', '/api/v1/projects', '/api/v1/submissions'].includes(path)) {
      const body = await readStudioJson(request, signal);
      if (closed || signal.aborted) throw new StudioError(503, 'service_closing');
      if (path === '/api/v1/photographers') json(response, 201, { photographer: registry.createPhotographer(nameBody(body)) });
      else if (path === '/api/v1/projects') json(response, 201, { project: registry.createProject(nameBody(body)) });
      else json(response, 201, registry.createSubmission(parseCreateSubmission(body), request.headers['idempotency-key']?.toString() ?? ''));
      return;
    }
    throw new StudioError(404, 'not_found');
  };
  const server = createServer((request, response) => {
    const controller = new AbortController(); active.add(controller);
    // Client disconnects can emit an error after the bounded body reader has finished.
    request.on('error', () => controller.abort());
    const operation = dispatch(request, response, controller.signal).catch((error: unknown) => {
      if (response.headersSent || response.destroyed) { response.destroy(); return; }
      if (error instanceof StudioError) json(response, error.status, { error: error.code });
      else json(response, 500, { error: 'internal_error' });
    }).finally(() => { active.delete(controller); pending.delete(operation); });
    pending.add(operation);
  });
  server.headersTimeout = 10000; server.requestTimeout = 120000; server.maxConnections = 64;
  return {
    async listen(): Promise<URL> {
      if (address || closed) throw new Error('application_already_started');
      await new Promise<void>((resolve, reject) => {
        server.once('error', reject);
        server.listen(config.port, config.host, () => { server.off('error', reject); resolve(); });
      });
      const bound = server.address();
      if (!bound || typeof bound === 'string') throw new Error('invalid_listen_address');
      address = new URL(`http://${bound.family === 'IPv6' ? `[${bound.address}]` : bound.address}:${bound.port}`);
      return address;
    },
    close(): Promise<void> {
      if (closing) return closing;
      closed = true;
      for (const controller of active) controller.abort();
      closing = (async () => {
        const timer = setTimeout(() => server.closeAllConnections(), 5000); timer.unref();
        try {
          if (server.listening) {
            const stopped = new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
            server.closeIdleConnections(); await stopped;
          }
          await Promise.all([...pending]);
        } finally { clearTimeout(timer); }
      })();
      return closing;
    },
  };
}
