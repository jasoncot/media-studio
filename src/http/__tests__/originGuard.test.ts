import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { requireAllowedOrigin } from '../originGuard';
import type { StudioError } from '../../errors';

function request(host: string, origin?: string, duplicateHost = false): IncomingMessage {
  const rawHeaders = ['Host', host, ...(duplicateHost ? ['Host', host] : []), ...(origin === undefined ? [] : ['Origin', origin])];
  return { rawHeaders, headers: { host, ...(origin === undefined ? {} : { origin }) } } as unknown as IncomingMessage;
}
describe('loopback request origin guard', () => {
  it('accepts actual IPv4 and IPv6 loopback ports and same-origin mutations', () => {
    expect(() => requireAllowedOrigin(request('127.0.0.1:1234', 'http://127.0.0.1:1234'), new URL('http://127.0.0.1:1234'), true, [])).not.toThrow();
    expect(() => requireAllowedOrigin(request('[::1]:1234', 'http://[::1]:1234'), new URL('http://[::1]:1234'), true, [])).not.toThrow();
  });
  it('allows loopback browser requests when the container listener binds all interfaces', () => {
    expect(() => requireAllowedOrigin(request('127.0.0.1:8792', 'http://127.0.0.1:8792'), new URL('http://0.0.0.0:8792'), true, [])).not.toThrow();
    expect(() => requireAllowedOrigin(request('studio.local:8792', 'http://studio.local:8792'), new URL('http://0.0.0.0:8792'), true, [])).toThrowError(expect.objectContaining<Partial<StudioError>>({ status: 403, code: 'invalid_origin' }));
  });
  it('rejects DNS rebinding hosts, cross-origin mutations, and duplicate Host headers', () => {
    for (const call of [
      () => requireAllowedOrigin(request('rebound.example:1234'), new URL('http://127.0.0.1:1234'), false, []),
      () => requireAllowedOrigin(request('127.0.0.1:1234', 'http://evil.example:1234'), new URL('http://127.0.0.1:1234'), true, []),
      () => requireAllowedOrigin(request('127.0.0.1:1234', undefined, true), new URL('http://127.0.0.1:1234'), false, []),
      () => requireAllowedOrigin(request('attacker.invalid@127.0.0.1:1234'), new URL('http://127.0.0.1:1234'), false, []),
      () => requireAllowedOrigin(request('127.0.0.1:1234/extra'), new URL('http://127.0.0.1:1234'), false, []),
    ]) expect(call).toThrowError(expect.objectContaining<Partial<StudioError>>({ status: 403, code: 'invalid_origin' }));
  });
  it('accepts listed LAN hosts and refuses everything else', () => {
    const bound = new URL('http://0.0.0.0:8792'), allowed = ['bananas.trailoff.net', '192.168.0.20'];
    expect(() => requireAllowedOrigin(request('bananas.trailoff.net:8792', 'http://bananas.trailoff.net:8792'), bound, true, allowed)).not.toThrow();
    expect(() => requireAllowedOrigin(request('BANANAS.trailoff.net.:8792'), bound, false, allowed)).not.toThrow();
    expect(() => requireAllowedOrigin(request('192.168.0.20:8792', 'http://192.168.0.20:8792'), bound, true, allowed)).not.toThrow();
    for (const call of [
      () => requireAllowedOrigin(request('other.trailoff.net:8792'), bound, false, allowed),
      () => requireAllowedOrigin(request('bananas.trailoff.net:9999'), bound, false, allowed),
      () => requireAllowedOrigin(request('bananas.trailoff.net:8792', 'http://evil.example:8792'), bound, true, allowed),
      () => requireAllowedOrigin(request('bananas.trailoff.net:8792', 'http://192.168.0.20:8792'), bound, true, allowed),
      () => requireAllowedOrigin(request('bananas.trailoff.net:8792', undefined, true), bound, false, allowed),
    ]) expect(call).toThrowError(expect.objectContaining<Partial<StudioError>>({ status: 403, code: 'invalid_origin' }));
  });
});
