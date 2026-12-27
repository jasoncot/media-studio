import { useEffect, useState } from 'react';
import type { Purpose } from '../../shared/analysisDtos';
import type { MediaRef, PrivateMediaState, Session } from './types';

export function usePrivateMedia(ref: MediaRef | null, purpose: Purpose, session: Session, mediaUrl?: string): PrivateMediaState {
  const identity = `${ref?.id ?? ''}:${purpose}:${session.credential ?? ''}:${mediaUrl ?? ''}`;
  const [loadedIdentity, setLoadedIdentity] = useState('');
  const [state, setState] = useState<PrivateMediaState>({ url: null, state: 'idle', error: null });
  useEffect(() => {
    let live = true; let url: string | null = null; const controller = new AbortController();
    setState({ url: null, state: ref && session.credential ? 'loading' : ref ? 'denied' : 'idle', error: null });
    if (ref && session.credential && ref.purpose === purpose) {
      void fetch(mediaUrl ?? `/api/v1/analysis/entries/${encodeURIComponent(ref.entryId)}/media/${encodeURIComponent(ref.id)}?purpose=${purpose}`, { headers: { Authorization: `Bearer ${session.credential}` }, signal: controller.signal }).then(async response => {
        if (!response.ok) throw new Error([401, 403, 410].includes(response.status) ? 'media_denied' : 'media_unavailable');
        const blob = await response.blob(); if (!live) return;
        url = URL.createObjectURL(blob); setLoadedIdentity(identity); setState({ url, state: 'ready', error: null });
      }).catch(error => { if (!live || controller.signal.aborted) return; setState({ url: null, state: error instanceof Error && error.message === 'media_denied' ? 'denied' : 'error', error: 'media_unavailable' }); });
    }
    return () => { live = false; controller.abort(); if (url) URL.revokeObjectURL(url); };
  }, [ref?.id, ref?.entryId, ref?.purpose, purpose, session.credential, mediaUrl]);
  return state.url && loadedIdentity !== identity ? { url: null, state: 'loading', error: null } : state;
}
