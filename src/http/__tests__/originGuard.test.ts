import type { IncomingMessage } from 'node:http';
import { describe, expect, it } from 'vitest';
import { requireLoopbackOrigin } from '../originGuard';
import type { StudioError } from '../../errors';

function request(host: string, origin?: string, duplicateHost = false): IncomingMessage {
  const rawHeaders = ['Host', host, ...(duplicateHost ? ['Host', host] : []), ...(origin === undefined ? [] : ['Origin', origin])];
  return { rawHeaders, headers: { host, ...(origin === undefined ? {} : { origin }) } } as unknown as IncomingMessage;
}
describe('loopback request origin guard', () => {
  it('accepts actual IPv4 and IPv6 loopback ports and same-origin mutations', () => {
    expect(() => requireLoopbackOrigin(request('127.0.0.1:1234', 'http://127.0.0.1:1234'), new URL('http://127.0.0.1:1234'), true)).not.toThrow();
    expect(() => requireLoopbackOrigin(request('[::1]:1234', 'http://[::1]:1234'), new URL('http://[::1]:1234'), true)).not.toThrow();
  });
  it('allows loopback browser requests when the container listener binds all interfaces', () => {
    expect(() => requireLoopbackOrigin(request('127.0.0.1:8792', 'http://127.0.0.1:8792'), new URL('http://0.0.0.0:8792'), true)).not.toThrow();
    expect(() => requireLoopbackOrigin(request('studio.local:8792', 'http://studio.local:8792'), new URL('http://0.0.0.0:8792'), true)).toThrowError(expect.objectContaining<Partial<StudioError>>({ status: 403, code: 'invalid_origin' }));
  });
  it('rejects DNS rebinding hosts, cross-origin mutations, and duplicate Host headers', () => {
    for (const call of [
      () => requireLoopbackOrigin(request('rebound.example:1234'), new URL('http://127.0.0.1:1234'), false),
      () => requireLoopbackOrigin(request('127.0.0.1:1234', 'http://evil.example:1234'), new URL('http://127.0.0.1:1234'), true),
      () => requireLoopbackOrigin(request('127.0.0.1:1234', undefined, true), new URL('http://127.0.0.1:1234'), false),
      () => requireLoopbackOrigin(request('attacker.invalid@127.0.0.1:1234'), new URL('http://127.0.0.1:1234'), false),
      () => requireLoopbackOrigin(request('127.0.0.1:1234/extra'), new URL('http://127.0.0.1:1234'), false),
    ]) expect(call).toThrowError(expect.objectContaining<Partial<StudioError>>({ status: 403, code: 'invalid_origin' }));
  });
});
