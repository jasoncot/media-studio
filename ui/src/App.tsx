import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { EntryAnalysisReport, EntryListItem, Purpose } from '../../shared/analysisDtos';
import { createReviewApi } from './api';
import { useSession } from './useSession';
import CollectionList from './CollectionList';
import ImageWorkspace from './ImageWorkspace';
import RunPanel from './RunPanel';

export default function App(): React.JSX.Element {
  const session = useSession(); const api = useMemo(() => createReviewApi(() => session.credential), [session.credential]);
  const activeRequest = useRef<AbortController | null>(null);
  const [credentialInput, setCredentialInput] = useState(''); const [purpose, setPurpose] = useState<Purpose>('crop_review'); const [selected, setSelected] = useState<EntryListItem | null>(null); const [report, setReport] = useState<EntryAnalysisReport | null>(null); const [jobId, setJobId] = useState(''); const [jobStatus, setJobStatus] = useState('');
  const refresh = useCallback(() => {
    if (!selected || !session.credential) { setReport(null); return; }
    activeRequest.current?.abort(); const controller = new AbortController(); activeRequest.current = controller; void api.entry(selected.entryId, purpose, controller.signal).then(value => { if (!controller.signal.aborted) setReport(value); }).catch(() => { if (!controller.signal.aborted) setReport(null); }); return () => controller.abort();
  }, [api, purpose, selected, session.credential]);
  useEffect(() => refresh(), [refresh]);
  useEffect(() => {
    if (!selected || !session.credential) return;
    let timer: number | undefined;
    let stop: (() => void) | undefined;
    const poll = (): void => { if (document.visibilityState === 'visible') { stop?.(); stop = refresh(); } timer = window.setTimeout(poll, 3000); };
    timer = window.setTimeout(poll, 3000); return () => { stop?.(); if (timer !== undefined) window.clearTimeout(timer); };
  }, [refresh, selected, session.credential]);
  useEffect(() => {
    if (!jobId || !session.credential) return;
    const controller = new AbortController(); void api.job(jobId, controller.signal).then(job => setJobStatus(`${job.state} · ${job.counts.entries} entries`)).catch(() => setJobStatus('Job status unavailable'));
    return () => controller.abort();
  }, [api, jobId, session.credential]);
  function logout(): void { session.logout(); setSelected(null); setReport(null); setJobId(''); setJobStatus(''); setCredentialInput(''); }
  if (!session.credential) return <main className="login-screen"><h1>Private studio review</h1><p>Use the studio operator credential for this private deployment.</p><form onSubmit={event => { event.preventDefault(); session.login(credentialInput); }}><label>Operator credential<input autoComplete="off" type="password" value={credentialInput} onChange={event => setCredentialInput(event.target.value)} /></label><button disabled={!credentialInput.trim()}>Open review workspace</button></form></main>;
  return <div className="app-shell"><header className="topbar"><a href="/review/" className="brand">Studio review</a><span className="session-label">Private session</span><button onClick={logout}>Log out</button></header>
    <div className="app-layout"><div className="left-rail"><CollectionList api={api} purpose={purpose} onPurpose={value => { setReport(null); setSelected(null); setPurpose(value); }} onSelect={value => { setReport(null); setSelected(value); }} activeId={selected?.entryId ?? null} /><RunPanel api={api} selected={selected} purposes={[purpose]} onRevoked={() => { setReport(null); setSelected(null); }} onStarted={id => { setJobId(id); setJobStatus('queued'); }} />{jobStatus && <p role="status">Job {jobId.slice(0, 8)}: {jobStatus}</p>}</div>
      <ImageWorkspace api={api} session={session} selected={selected} purpose={purpose} report={report} onRefresh={() => { refresh(); }} />
    </div>
  </div>;
}
