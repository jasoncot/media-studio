import { isIP } from 'node:net';
import type { IncomingMessage } from 'node:http';
import { StudioError } from '../errors';

function allowed(hostname: string, allowedHosts: readonly string[]): boolean {
  const host = hostname.toLowerCase().replace(/^\[|\]$/g, '').replace(/\.$/, '');
  if (host === 'localhost' || allowedHosts.includes(host)) return true;
  const version = isIP(host);
  return version === 4 ? host.startsWith('127.') : version === 6 && (host === '::1' || host.toLowerCase().startsWith('::ffff:127.'));
}

export function requireAllowedOrigin(request: IncomingMessage, boundOrigin: URL, mutation: boolean, allowedHosts: readonly string[]): void {
  const rawHosts = request.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === 'host');
  if (rawHosts.length !== 1 || !request.headers.host) throw new StudioError(403, 'invalid_origin');
  let host: URL;
  try { host = new URL(`http://${request.headers.host}`); } catch { throw new StudioError(403, 'invalid_origin'); }
  const effectivePort = (url: URL): string => url.port || (url.protocol === 'https:' ? '443' : '80');
  if (host.username || host.password || host.pathname !== '/' || host.search || host.hash || !allowed(host.hostname, allowedHosts) || effectivePort(host) !== effectivePort(boundOrigin)) throw new StudioError(403, 'invalid_origin');
  const origins = request.rawHeaders.filter((value, index) => index % 2 === 0 && value.toLowerCase() === 'origin');
  if (origins.length > 1 || (mutation && request.headers['sec-fetch-site'] === 'cross-site' && origins.length !== 1)) throw new StudioError(403, 'invalid_origin');
  if (origins.length === 1) {
    let origin: URL;
    try { origin = new URL(request.headers.origin ?? ''); } catch { throw new StudioError(403, 'invalid_origin'); }
    if (origin.protocol !== 'http:' || origin.username || origin.password || origin.pathname !== '/' || origin.search || origin.hash || !allowed(origin.hostname, allowedHosts) || effectivePort(origin) !== effectivePort(host) || origin.hostname.toLowerCase() !== host.hostname.toLowerCase()) throw new StudioError(403, 'invalid_origin');
  }
}
