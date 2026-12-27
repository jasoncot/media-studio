import { useEffect, useState } from 'react';
import type { ReviewApi } from './types';

export function useModelProfiles(api: ReviewApi, enabled: boolean) {
  const [models, setModels] = useState<Array<{ ref: string; name: string | null }>>([]);
  const [status, setStatus] = useState<'loading' | 'ready' | 'error'>('loading');
  const [revision, setRevision] = useState(0);
  useEffect(() => {
    if (!enabled) return;
    const controller = new AbortController();
    setStatus('loading');
    async function load() {
      let cursor: number | null = 0;
      const results: typeof models = [];
      while (cursor !== null) {
        const page = await api.models(controller.signal, cursor);
        if (controller.signal.aborted) return;
        results.push(...page.items);
        cursor = page.nextAfter;
      }
      setModels(results);
      setStatus('ready');
    }
    void load().catch(() => {
      if (!controller.signal.aborted) setStatus('error');
    });
    return () => controller.abort();
  }, [api, enabled, revision]);
  return { models, status, reload: () => setRevision((value) => value + 1) };
}
