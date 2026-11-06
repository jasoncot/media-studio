import { createReadStream } from 'node:fs';
import { realpath, stat } from 'node:fs/promises';
import { extname, resolve, sep } from 'node:path';
import type { IncomingMessage, ServerResponse } from 'node:http';
import { StudioError } from '../errors';
import type { OperatorRoutes } from './operatorRoutes';

const mime: Record<string, string> = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.webp': 'image/webp', '.woff2': 'font/woff2' };
const csp = "default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' blob:; connect-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
export function createUiRoutes({ directory }: { directory: string }): OperatorRoutes {
  const root = resolve(directory);
  return { async handle(request: IncomingMessage, response: ServerResponse): Promise<boolean> {
    const url = new URL(request.url ?? '/', 'http://studio.invalid');
    if (!url.pathname.startsWith('/review/')) return false;
    if (request.method !== 'GET' && request.method !== 'HEAD') return false;
    let relative: string;
    try { relative = url.pathname === '/review/' ? 'index.html' : decodeURIComponent(url.pathname.slice('/review/'.length)); }
    catch { throw new StudioError(404, 'not_found'); }
    if (!relative || relative.split('/').some(part => part === '..' || part === '.' || part.includes('\\')) || relative.startsWith('/')) throw new StudioError(404, 'not_found');
    let path: string; let metadata: Awaited<ReturnType<typeof stat>>;
    try { path = await realpath(resolve(root, relative)); metadata = await stat(path); }
    catch { throw new StudioError(404, 'not_found'); }
    if (!(path === root || path.startsWith(`${root}${sep}`)) || !metadata.isFile() || metadata.size > 10_000_000) throw new StudioError(404, 'not_found');
    const type = mime[extname(path).toLowerCase()]; if (!type) throw new StudioError(404, 'not_found');
    response.writeHead(200, { 'Content-Type': type, 'Content-Length': String(metadata.size), 'Cache-Control': 'no-store', 'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer', 'Content-Security-Policy': csp });
    if (request.method === 'HEAD') { response.end(); return true; }
    await new Promise<void>((resolveDone, reject) => { const stream = createReadStream(path); stream.once('error', reject); response.once('error', reject); response.once('close', resolveDone); stream.once('end', resolveDone); stream.pipe(response); });
    return true;
  } };
}
