import { createHash, timingSafeEqual } from 'node:crypto';
import type { IncomingMessage } from 'node:http';
import { StudioError } from '../errors';

export function requireStudioOperator(request: IncomingMessage, secret: string): void {
  if (request.rawHeaders.filter((value,index) => index % 2 === 0 && value.toLowerCase() === 'authorization').length !== 1) throw new StudioError(401, 'authentication_required');
  const header = request.headers.authorization;
  if (!header?.startsWith('Bearer ')) throw new StudioError(401, 'authentication_required');
  const supplied = createHash('sha256').update(header.slice(7)).digest();
  const expected = createHash('sha256').update(secret).digest();
  if (!timingSafeEqual(supplied, expected)) throw new StudioError(401, 'authentication_required');
}
