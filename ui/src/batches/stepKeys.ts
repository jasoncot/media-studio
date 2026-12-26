import { requestKey } from '../requestKey';
import { useCallback, useRef } from 'react';

// One Idempotency-Key per wizard step. A retry or double click reuses it, so the server replays the
// first result instead of creating a duplicate; renew() only after the step succeeded.
export function useStepKey(step: string): { key: string; renew: () => void } {
  const keys = useRef<Record<string, string>>({});
  keys.current[step] ??= requestKey();
  const renew = useCallback(() => { keys.current[step] = requestKey(); }, [step]);
  return { key: keys.current[step], renew };
}
