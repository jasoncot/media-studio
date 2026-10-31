import { StudioError } from '../errors';
import type { WithUploadGuard } from './intakeTypes';

export function createUploadGuard(): WithUploadGuard {
  const busy = new Set<string>();
  return async (id, work) => {
    if (busy.has(id)) throw new StudioError(409, 'upload_busy');
    busy.add(id);
    try { return await work(); } finally { busy.delete(id); }
  };
}
