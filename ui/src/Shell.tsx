import { useCallback, useEffect, useMemo, useState } from 'react';
import App from './App';
import BatchesPage from './batches/BatchesPage';
import BatchPage from './batches/BatchPage';
import StatusPage from './status/StatusPage';
import { useStatus } from './status/useStatus';
import { createStudioApi } from './studioApi';
import type { StudioApi } from './studioApi';
import { parseRoute, routeHash } from './route';
import type { Route } from './route';
import { useSession } from './useSession';

type NavPage = 'batches' | 'review' | 'status';
const LINKS: Array<{ page: NavPage; href: string; label: string }> = [
  { page: 'batches', href: '#/batches', label: 'Batches' },
  { page: 'review', href: '#/review', label: 'Review' },
  { page: 'status', href: '#/status', label: 'Status' },
];

// `navigation` counts real moves to another hash, so a page remounts when the operator navigates. A
// hashchange for the hash already shown is ignored, and replace() rewrites the hash (history.replaceState,
// which fires no event) without remounting, as the new-batch flow does once its batch has an id.
function useRoute(): { route: Route; navigation: number; replace: (route: Route) => void } {
  const [state, setState] = useState(() => ({ route: parseRoute(window.location.hash), hash: window.location.hash, navigation: 0 }));
  useEffect(() => {
    const update = (): void => setState(previous => window.location.hash === previous.hash ? previous : { route: parseRoute(window.location.hash), hash: window.location.hash, navigation: previous.navigation + 1 });
    window.addEventListener('hashchange', update);
    return () => window.removeEventListener('hashchange', update);
  }, []);
  const replace = useCallback((route: Route): void => {
    const hash = routeHash(route); window.history.replaceState(null, '', hash);
    setState(previous => ({ route, hash: window.location.hash, navigation: previous.navigation }));
  }, []);
  return { route: state.route, navigation: state.navigation, replace };
}

// The studio app (US-100): login first, then Batches, Review and Status pages under one top bar.
// The credential stays in SessionProvider memory; nothing here writes it to storage or the URL.
export default function Shell(): React.JSX.Element {
  const session = useSession(); const { route, navigation, replace } = useRoute();
  const api = useMemo(() => createStudioApi(() => session.credential), [session.credential]);
  if (!session.credential) return <App />;
  return <SignedIn api={api} route={route} navigation={navigation} replace={replace} onLogout={() => session.logout()} onRefused={() => session.refuse()} />;
}

function SignedIn({ api, route, navigation, replace, onLogout, onRefused }: { api: StudioApi; route: Route; navigation: number; replace: (route: Route) => void; onLogout: () => void; onRefused: () => void }): React.JSX.Element {
  const health = useStatus(api);
  const current: NavPage = route.page === 'batch' ? 'batches' : route.page;
  return <div className="app-shell">
    <header className="topbar">
      <a href="#/batches" className="brand">Studio</a>
      <nav className="studio-nav" aria-label="Studio pages">{LINKS.map(link => <a key={link.page} href={link.href} aria-current={current === link.page ? 'page' : undefined}>{link.label}</a>)}</nav>
      <a href="#/status" className={health.problem ? 'status-badge attention' : 'status-badge'}>Status ● {health.status === null ? 'checking' : health.problem ? 'needs attention' : 'ready'}</a>
      <button onClick={onLogout}>Log out</button>
    </header>
    {route.page === 'review'
      ? <App key={route.submissionId ?? ''} chrome={false} initialSubmissionId={route.submissionId ?? ''} />
      : <main className="studio-page">{route.page === 'status' ? <StatusPage status={health.status} onRefresh={health.refresh} /> : route.page === 'batch' ? <BatchPage key={navigation} api={api} submissionId={route.submissionId} onReplaceRoute={replace} onUnauthorized={onRefused} /> : <BatchesPage api={api} onUnauthorized={onRefused} />}</main>}
  </div>;
}
