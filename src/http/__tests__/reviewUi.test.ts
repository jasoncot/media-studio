import { createServer } from 'node:http';
import { writeFile, mkdir } from 'node:fs/promises';
import { join } from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';
import { createUiRoutes } from '../uiRoutes';
import { temporaryDirectory } from '../../__tests__/fixtures';
import type { Server } from 'node:http';

const servers: Server[] = [];
afterEach(async () => { for (const server of servers.splice(0)) await new Promise<void>(resolve => server.close(() => resolve())); });

describe('private review UI shell', () => {
  it('serves the blank same-origin shell with strict policy and no inline state', async () => {
    const directory = await temporaryDirectory(); await mkdir(join(directory, 'assets'));
    await writeFile(join(directory, 'index.html'), '<!doctype html><html><head><script src="/review/assets/app.js" defer></script></head><body><div id="root"></div></body></html>');
    await writeFile(join(directory, 'assets', 'app.js'), 'document.querySelector("#root").textContent="Review";');
    const router = createUiRoutes({ directory }); const server = createServer((request, response) => { void router.handle(request, response, new AbortController().signal).then(handled => { if (!handled) response.writeHead(404).end(); }).catch(() => response.writeHead(500).end()); });
    servers.push(server); await new Promise<void>(resolve => server.listen(0, '127.0.0.1', () => resolve())); const address = server.address();
    if (!address || typeof address === 'string') throw new Error('missing test address');
    const response = await fetch(`http://127.0.0.1:${address.port}/review/`); const html = await response.text();
    expect(response.status).toBe(200); expect(html).toContain('<div id="root"></div>'); expect(html).not.toContain('Bearer'); expect(html).not.toContain('style=');
    expect(response.headers.get('content-security-policy')).toContain("script-src 'self'; style-src 'self'");
    expect(response.headers.get('referrer-policy')).toBe('no-referrer');
    expect(response.headers.get('access-control-allow-origin')).toBeNull();
    expect((await fetch(`http://127.0.0.1:${address.port}/review/assets/app.js`)).status).toBe(200);
  });
});
