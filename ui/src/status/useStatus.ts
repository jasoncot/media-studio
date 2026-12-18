import { useCallback, useEffect, useRef, useState } from 'react';
import { ReviewApiError } from '../request';
import type { StudioApi, StudioStatus } from '../studioApi';
import { useSession } from '../useSession';

const POLL_MS = 15_000;
export function hasProblem(status: StudioStatus | null): boolean {
  if (!status) return false;
  return !status.healthy || !status.intake || !status.imports?.available || !status.analysis || Object.values(status.analysis).some(stage => !stage.available);
}

// Polls the studio's health and capacity every 15 s while the page is visible; a refused credential logs out.
export function useStatus(api: StudioApi): { status: StudioStatus | null; problem: boolean; refresh: () => void } {
  const session = useSession(); const [status, setStatus] = useState<StudioStatus | null>(null); const [tick, setTick] = useState(0);
  const logout = useRef(() => session.logout()); logout.current = () => session.logout();
  useEffect(() => {
    let closed = false, timer: number | undefined, controller: AbortController | undefined, first = true;
    const poll = async (): Promise<void> => {
      if (closed) return;
      if (first || document.visibilityState === 'visible') {
        first = false; controller = new AbortController();
        try { const value = await api.status(controller.signal); if (!closed) setStatus(value); }
        catch (error) {
          if (closed || controller.signal.aborted) return;
          if (error instanceof ReviewApiError && (error.status === 401 || error.status === 403)) { logout.current(); return; }
          setStatus({ healthy: false, intake: null, imports: null, analysis: null });
        }
      }
      if (!closed) timer = window.setTimeout(() => { void poll(); }, POLL_MS);
    };
    void poll();
    return () => { closed = true; controller?.abort(); if (timer !== undefined) window.clearTimeout(timer); };
  }, [api, tick]);
  const refresh = useCallback(() => setTick(value => value + 1), []);
  return { status, problem: hasProblem(status), refresh };
}
