import { useEffect, useState } from 'react';
import App from './App';
import { parseRoute } from './route';
import type { Route } from './route';
import { useSession } from './useSession';

type NavPage = 'batches' | 'review' | 'status';
const LINKS: Array<{ page: NavPage; href: string; label: string }> = [
  { page: 'batches', href: '#/batches', label: 'Batches' },
  { page: 'review', href: '#/review', label: 'Review' },
  { page: 'status', href: '#/status', label: 'Status' },
];

function useRoute(): Route {
  const [route, setRoute] = useState<Route>(() => parseRoute(window.location.hash));
  useEffect(() => {
    const update = (): void => setRoute(parseRoute(window.location.hash));
    window.addEventListener('hashchange', update); update();
    return () => window.removeEventListener('hashchange', update);
  }, []);
  return route;
}

// The studio app (US-100): login first, then Batches, Review and Status pages under one top bar.
// The credential stays in SessionProvider memory; nothing here writes it to storage or the URL.
export default function Shell(): React.JSX.Element {
  const session = useSession(); const route = useRoute();
  if (!session.credential) return <App />;
  const current: NavPage = route.page === 'batch' ? 'batches' : route.page;
  return <div className="app-shell">
    <header className="topbar">
      <a href="#/batches" className="brand">Studio</a>
      <nav className="studio-nav" aria-label="Studio pages">{LINKS.map(link => <a key={link.page} href={link.href} aria-current={current === link.page ? 'page' : undefined}>{link.label}</a>)}</nav>
      <span className="status-slot" />
      <button onClick={() => session.logout()}>Log out</button>
    </header>
    {route.page === 'review'
      ? <App key={route.submissionId ?? ''} chrome={false} initialSubmissionId={route.submissionId ?? ''} />
      : <main className="studio-page">{route.page === 'status' ? <h1>Studio status</h1> : route.page === 'batch' ? <h1>{route.submissionId ? 'Batch' : 'New batch'}</h1> : <h1>Batches</h1>}</main>}
  </div>;
}
