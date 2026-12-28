import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import type { EntryAnalysisReport, EntryListItem, Purpose } from '../../shared/analysisDtos';
import { createReviewApi, ReviewApiError } from './api';
import { useSession } from './useSession';
import CollectionList, { useCollection } from './CollectionList';
import ImageWorkspace from './ImageWorkspace';
import PairReview from './PairReview';
import GroupReview from './GroupReview';
import ReviewProgress from './ReviewProgress';
import type { CropReviewMode } from './types';

// chrome=false drops the review top bar when the studio Shell (US-100) already shows one.
export default function App({
  chrome = true,
  initialSubmissionId = ''
}: { chrome?: boolean; initialSubmissionId?: string } = {}): React.JSX.Element {
  const session = useSession();
  const api = useMemo(() => createReviewApi(() => session.credential), [session.credential]);
  const [refreshError, setRefreshError] = useState('');
  const activeRequest = useRef<AbortController | null>(null);
  const [credentialInput, setCredentialInput] = useState('');
  const [purpose, setPurpose] = useState<Purpose>('crop_review');
  const [cropMode, setCropMode] = useState<CropReviewMode>('confirm');
  const [comparing, setComparing] = useState(false);
  const [grouping,setGrouping]=useState(false);
  const [comparisonSubmissionId, setComparisonSubmissionId] = useState('');
  const [selected, setSelected] = useState<EntryListItem | null>(null);
  const [report, setReport] = useState<EntryAnalysisReport | null>(null);
  const dirty = useRef(false);
  const onDraft = useCallback((value: boolean) => {
    dirty.current = value;
  }, []);
  function select(item: EntryListItem | null) {
    if (item && item.entryId === selected?.entryId) return true;
    if (dirty.current && !window.confirm('Discard unsaved edits and leave this image?')) return false;
    dirty.current = false;
    activeRequest.current?.abort();
    setReport(null);
    setRefreshError('');
    setSelected(item);
    setGrouping(false);
    if (item) setComparing(false);
    return true;
  }
  const collection = useCollection(api, initialSubmissionId, purpose, selected, select);
  const invalidate = collection.invalidate;
  useEffect(() => {
    if (report?.status === 'denied') invalidate();
  }, [report?.status, invalidate]);
  const refresh = useCallback(() => {
    if (!selected || !session.credential) {
      setReport(null);
      return;
    }
    activeRequest.current?.abort();
    const controller = new AbortController();
    activeRequest.current = controller;
    void api
      .entry(selected.entryId, purpose, controller.signal)
      .then((value) => {
        if (!controller.signal.aborted) {
          setReport(value);
          setRefreshError('');
        }
      })
      .catch((error) => {
        if (!controller.signal.aborted) {
          if (error instanceof ReviewApiError && (error.status === 401 || error.status === 403)) {
            logout(true);
          } else setRefreshError('Could not refresh the image. Your local edits remain available.');
        }
      });
    return () => controller.abort();
  }, [api, purpose, selected, session.credential]);
  useEffect(() => refresh(), [refresh]);
  useEffect(() => {
    if (!selected || !session.credential) return;
    let timer: number | undefined;
    let stop: (() => void) | undefined;
    const poll = (): void => {
      if (document.visibilityState === 'visible') {
        stop?.();
        stop = refresh();
      }
      timer = window.setTimeout(poll, 3000);
    };
    timer = window.setTimeout(poll, 3000);
    return () => {
      stop?.();
      if (timer !== undefined) window.clearTimeout(timer);
    };
  }, [refresh, selected, session.credential]);
  function logout(refused = false): void {
    if (refused) session.refuse();
    else session.logout();
    setSelected(null);
    setReport(null);
    setRefreshError('');
    setCredentialInput('');
  }
  if (!session.credential)
    return (
      <main className="login-screen">
        <h1>Private studio review</h1>
        <p>Use the studio operator credential for this private deployment.</p>
        {session.refused && <p role="alert">The studio didn&apos;t accept that credential. Check it and try again.</p>}
        <form
          onSubmit={(event) => {
            event.preventDefault();
            session.login(credentialInput);
          }}
        >
          <label>
            Operator credential
            <input
              autoComplete="off"
              type="password"
              value={credentialInput}
              onChange={(event) => setCredentialInput(event.target.value)}
            />
          </label>
          <button disabled={!credentialInput.trim()}>Open review workspace</button>
        </form>
      </main>
    );
  return (
    <div className="app-shell">
      {chrome && (
        <header className="topbar">
          <a href="/review/" className="brand">
            Studio review
          </a>
          <span className="session-label">Private session</span>
          <button onClick={() => logout()}>Log out</button>
        </header>
      )}
      <ReviewProgress key={collection.filter.submissionId} collection={collection} />
      <button onClick={()=>{if(select(null))setGrouping(true);}}>Face groups</button>
      <div className="app-layout">
        <div className="left-rail">
          <CollectionList
            collection={collection}
            purpose={purpose}
            mode={cropMode}
            onScopeChange={() => {setComparing(false);setGrouping(false);}}
            onCompare={() => { const submissionId = selected?.submissionId || collection.filter.submissionId || initialSubmissionId; if (select(null)) { setComparisonSubmissionId(submissionId); setComparing(true); } }}
            onMode={(mode) => {
              setGrouping(false);
              setComparing(false);
              if (mode !== cropMode && collection.update({ queue: mode === 'assign' ? 'unassigned' : 'ready' }))
                setCropMode(mode);
            }}
            onPurpose={(value) => {
              setGrouping(false);
              setComparing(false);
              const assign = value === 'crop_review' && cropMode === 'assign';
              if (collection.update({ queue: assign ? 'unassigned' : 'ready' })) setPurpose(value);
            }}
          />
        </div>
        <div className="viewer">
          {grouping ? <GroupReview api={api} session={session} onClose={()=>setGrouping(false)}/> : <>
          {refreshError && <p role="alert">{refreshError}</p>}
          {comparing ? <PairReview key={comparisonSubmissionId} api={api} session={session} submissionId={comparisonSubmissionId} onSubmissionChange={setComparisonSubmissionId} onClose={() => setComparing(false)}/> :
          <ImageWorkspace
            key={selected?.entryId}
            onDraft={onDraft}
            onSaved={(advance, reviewed) => {
              collection.saved(advance, reviewed);
              if (!advance) refresh();
              if (purpose === 'crop_review' && cropMode === 'assign') void collection.sync();
            }}
            cropMode={purpose === 'crop_review' ? cropMode : undefined}
            onSkip={
              collection.next ??
              (() => {
                select(null);
              })
            }
            onPrevious={collection.previous}
            onNext={collection.next}
            api={api}
            session={session}
            selected={selected}
            purpose={purpose}
            report={report}
            onRefresh={() => {
              refresh();
            }}
          />
          }</>}
        </div>
      </div>
    </div>
  );
}
