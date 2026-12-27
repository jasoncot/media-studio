import { useCallback, useEffect, useRef, useState } from 'react';
import type { EntryFilter, EntryListItem, EntryPage, Purpose } from '../../shared/analysisDtos';
import type { CropReviewMode, ReviewApi } from './types';
import { useSession } from './useSession';
import { usePrivateMedia } from './usePrivateMedia';

export function useCollection(
  api: ReviewApi,
  initialSubmissionId: string,
  purpose: Purpose,
  selected: EntryListItem | null,
  select: (item: EntryListItem | null) => boolean
) {
  const session = useSession();
  const [filter, setFilter] = useState<EntryFilter>({
    queue: 'ready',
    ...(initialSubmissionId ? { submissionId: initialSubmissionId } : {})
  });
  const [items, setItems] = useState<EntryListItem[]>([]);
  const [projects, setProjects] = useState<Array<{id:string;name:string}>>([]);
  const [photographers, setPhotographers] = useState<Array<{id:string;name:string}>>([]);
  const [progress, setProgress] = useState<EntryPage['progress']>();
  const [matching, setMatching] = useState<number>();
  const [cursor, setCursor] = useState<number | null>(null);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [revision, reload] = useState(0);
  const request = useRef<AbortController>();
  const background = useRef<AbortController>();
  const pages = useRef(1);
  const currentSelection = useRef(selected);
  currentSelection.current = selected;
  const index = items.findIndex((item) => item.entryId === selected?.entryId);
  const existingSubmissions = [...new Map(items.map(item => [item.submissionId, `${item.displayName} · ${item.submissionId}`])).entries()];
  useEffect(() => {
    if (!session.credential || !api.projects || !api.photographers) return;
    const controller = new AbortController();
    async function allRecords(load: (signal: AbortSignal, after?: number) => Promise<{items:Array<{id:string;name:string}>;nextAfter:number|null}>) {
      const result: Array<{id:string;name:string}> = []; let after: number | undefined;
      do { const page = await load(controller.signal, after); result.push(...page.items); after = page.nextAfter ?? undefined; } while (after !== undefined && !controller.signal.aborted);
      return result;
    }
    void Promise.all([allRecords((signal, after) => api.projects(signal, after)), allRecords((signal, after) => api.photographers(signal, after))]).then(([projectItems, photographerItems]) => {
      if (!controller.signal.aborted) { setProjects(projectItems); setPhotographers(photographerItems); }
    }).catch(() => undefined);
    return () => controller.abort();
  }, [api, session.credential]);

  async function load(after: number, advance = false) {
    background.current?.abort();
    request.current?.abort();
    const controller = new AbortController();
    request.current = controller;
    setBusy(true);
    setError('');
    try {
      const page = await api.entries({ ...filter, purpose }, controller.signal, after);
      if (controller.signal.aborted) return;
      const incoming = page.items.filter((item): item is EntryListItem => item.status === 'available');
      pages.current = after ? pages.current + 1 : 1;
      setItems((previous) => (after ? [...previous, ...incoming] : incoming));
      setCursor(page.nextAfter);
      setProgress(page.progress);
      setMatching(page.matching);
      const openFirst =
        after === 0 &&
        !currentSelection.current &&
        purpose === 'crop_review' &&
        (filter.queue === 'ready' || filter.queue === 'unassigned' || filter.queue === 'confirmed');
      if (incoming.length && (openFirst || (advance && currentSelection.current === selected))) select(incoming[0]);
    } catch {
      if (!controller.signal.aborted) setError('Could not load this collection. Check the filters and try again.');
    } finally {
      if (!controller.signal.aborted) setBusy(false);
    }
  }
  useEffect(() => {
    setItems([]);
    setProgress(undefined);
    setMatching(undefined);
    setCursor(null);
    setError('');
    if (!session.credential) return;
    setBusy(true);
    const timer = window.setTimeout(() => void load(0), filter.search ? 250 : 0);
    return () => {
      window.clearTimeout(timer);
      background.current?.abort();
      request.current?.abort();
    };
  }, [filter, purpose, api, revision, session.credential]);

  function update(change: EntryFilter) {
    if (!select(null)) return;
    setFilter((previous) => ({ ...previous, ...change }));
    return true;
  }
  // A normal save removes a reviewed row from Ready, but leaves its viewer open.
  const before = index < 0 ? items.filter((row) => row.seq < (selected?.seq ?? 0)).at(-1) : items[index - 1];
  const after = index < 0 ? items.find((row) => row.seq > (selected?.seq ?? 0)) : items[index + 1];
  const previous = before ? () => select(before) : undefined;
  const next = !selected
    ? undefined
    : after
      ? () => select(after)
      : cursor !== null && !busy
        ? () => void load(cursor, true)
        : undefined;
  function saved(advance: boolean, reviewed: boolean) {
    if (!selected || currentSelection.current !== selected) return;
    background.current?.abort();
    if (advance && next) next();
    else if (advance) select(null);
    const remove = (filter.queue === 'ready' && reviewed) || (filter.queue === 'reviewed' && !reviewed);
    if (remove && index >= 0) setMatching((count) => (count === undefined ? undefined : Math.max(0, count - 1)));
    setItems((rows) =>
      remove
        ? rows.filter((row) => row.entryId !== selected.entryId)
        : rows.map((row) =>
            row.entryId === selected.entryId ? { ...row, reviewState: reviewed ? 'reviewed' : 'pending' } : row
          )
    );
  }
  const invalidate = useCallback(() => reload((value) => value + 1), []);
  // Rebuild the loaded window using fresh cursors. Inserting a newly prepared
  // row can shift every page, so an old tail cannot be spliced onto a new head.
  const sync = useCallback(async () => {
    if (busy || (background.current && !background.current.signal.aborted)) return;
    const controller = new AbortController();
    background.current = controller;
    try {
      const incoming: EntryListItem[] = [];
      let after: number | null = 0;
      let count = 0;
      let latest: EntryPage['progress'];
      let latestMatching: EntryPage['matching'];
      do {
        const page: EntryPage = await api.entries({ ...filter, purpose }, controller.signal, after);
        if (controller.signal.aborted) return;
        incoming.push(...page.items.filter((item): item is EntryListItem => item.status === 'available'));
        latest = page.progress;
        latestMatching = page.matching;
        after = page.nextAfter;
        count++;
      } while (after !== null && count < pages.current);
      pages.current = count;
      setItems(incoming);
      setCursor(after);
      setProgress(latest);
      setMatching(latestMatching);
      setError('');
    } catch {
      if (!controller.signal.aborted) setError('Progress could not refresh. Try refreshing the collection.');
    } finally {
      if (background.current === controller) background.current = undefined;
    }
  }, [api, filter, purpose, busy]);
  return {
    invalidate,
    sync,
    filter,
    items,
    progress,
    matching,
    busy,
    error,
    selected,
    select,
    update,
    previous,
    next,
    saved,
    refresh: () => {
      if (select(null)) reload((value) => value + 1);
    },
    more: cursor === null ? undefined : () => void load(cursor),
    existingSubmissions,
    projects,
    photographers
  };
}

function ImageRow({ item, active, select }: { item: EntryListItem; active: boolean; select: () => void }) {
  const button = useRef<HTMLButtonElement>(null);
  const [visible, setVisible] = useState(typeof IntersectionObserver === 'undefined');
  useEffect(() => {
    const el = button.current;
    if (!el || typeof IntersectionObserver === 'undefined') return;
    const observer = new IntersectionObserver(([entry]) => setVisible(entry.isIntersecting), { rootMargin: '120px' });
    observer.observe(el);
    return () => observer.disconnect();
  }, []);
  useEffect(() => {
    if (active) button.current?.scrollIntoView?.({ block: 'nearest' });
  }, [active]);
  const media = usePrivateMedia(visible ? item.thumbnail : null, item.purpose, useSession());
  const status = item.autoConfirmed
    ? 'Auto-confirmed · no faces detected'
    : item.reviewState === 'reviewed' ? 'Reviewed' : item.hasPreview || item.thumbnail ? 'Ready' : 'Awaiting analysis';
  return (
    <li>
      <button
        ref={button}
        className={active ? 'selected' : ''}
        aria-current={active}
        onClick={select}
        title={item.displayName}
        aria-label={[
          item.displayName,
          status,
          item.attention && 'Needs attention',
          item.hasNewProposals && 'New proposals available'
        ]
          .filter(Boolean)
          .join(' · ')}
      >
        <span className="thumb">{media.url ? <img src={media.url} alt="" /> : null}</span>
        <span className="row-copy">
          <span className="filename">{item.displayName.split('/').at(-1) || item.displayName}</span>
          <small>
            {status}
            {item.attention ? ' · Needs attention' : ''}
          </small>
          {item.hasNewProposals && <small>New proposals available</small>}
        </span>
      </button>
    </li>
  );
}

interface Props {
  collection: ReturnType<typeof useCollection>;
  purpose: Purpose;
  onPurpose: (purpose: Purpose) => void;
  mode: CropReviewMode;
  onMode: (mode: CropReviewMode) => void;
  onCompare: () => void;
  onScopeChange: () => void;
}
export default function CollectionList({ collection: c, purpose, onPurpose, mode, onMode, onCompare, onScopeChange }: Props) {
  const { filter } = c;
  return (
    <aside className="collection-list" aria-label="Collection filters">
      <div className="collection-controls">
        <div className="collection-title">
          <h2>Collection</h2>
          <button aria-label="Refresh collection" title="Refresh collection" onClick={c.refresh}>
            ↻
          </button>
        </div>
        <label>
          Purpose
          <select value={purpose} onChange={(event) => onPurpose(event.target.value as Purpose)}>
            <option value="crop_review">Crop review</option>
            <option value="exclusion_review">Exclusion review</option>
          </select>
        </label>
        {purpose === 'crop_review' && (
          <div className="review-modes" role="group" aria-label="Crop review pass">
            <button aria-pressed={mode === 'confirm'} onClick={() => onMode('confirm')}>
              Confirm faces
            </button>
            <button aria-pressed={mode === 'assign'} onClick={() => onMode('assign')}>
              Assign models
            </button>
            <button onClick={onCompare}>Compare faces</button>
          </div>
        )}
        <label>
          Image status
          <select
            value={filter.queue}
            onChange={(event) => c.update({ queue: event.target.value as EntryFilter['queue'] })}
          >
            {purpose === 'crop_review' && mode === 'assign' ? (
              <>
                <option value="unassigned">Unassigned</option>
                <option value="confirmed">All confirmed faces</option>
              </>
            ) : (
              <>
                <option value="ready">Ready for review</option>
                <option value="all">All images</option>
                <option value="awaiting">Awaiting analysis</option>
                <option value="reviewed">Reviewed</option>
                <option value="attention">Needs attention</option>
              </>
            )}
          </select>
        </label>
        <input
          type="search"
          aria-label="Search images"
          placeholder="Search filenames"
          maxLength={1024}
          value={filter.search ?? ''}
          onChange={(event) => c.update({ search: event.target.value || undefined })}
        />
        <details>
          <summary>Collection filters</summary>
          {(['submissionId', 'projectId', 'photographerId'] as const).map((key, i) => (
            <label key={key}>
              {['Submission ID', 'Project ID', 'Photographer ID'][i]}
              <select
                value={filter[key] ?? ''}
                onChange={(event) => { onScopeChange(); c.update({ [key]: event.target.value || undefined }); }}
              >
                <option value="">All</option>
                {(key === 'submissionId' ? c.existingSubmissions ?? [] : (key === 'projectId' ? c.projects ?? [] : c.photographers ?? []).map(item => [item.id,item.name] as [string,string])).map(([id,label])=><option key={id} value={id}>{label}</option>)}
              </select>
            </label>
          ))}
        </details>
      </div>
      {c.matching !== undefined && (
        <p className="collection-count">
          {c.matching.toLocaleString()} {c.matching === 1 ? 'photo' : 'photos'}
          {filter.queue === 'ready' ? ' ready' : filter.queue === 'unassigned' ? ' with unassigned faces' : ''}
        </p>
      )}
      <ul aria-label="Images" aria-busy={c.busy}>
        {c.items.map((item) => (
          <ImageRow
            key={item.entryId}
            item={item}
            active={c.selected?.entryId === item.entryId}
            select={() => c.select(item)}
          />
        ))}
        {c.error ? (
          <li role="alert">{c.error}</li>
        ) : c.busy ? (
          <li role="status">Loading images…</li>
        ) : (
          !c.items.length && (
            <li>
              {mode === 'assign' && purpose === 'crop_review' ? (
                <>
                  {filter.queue === 'unassigned'
                    ? 'No photos with unassigned faces. '
                    : 'No matching confirmed photos.'}
                  {filter.queue === 'unassigned' && (
                    <button onClick={() => c.update({ queue: 'confirmed', search: undefined })}>
                      Browse confirmed faces
                    </button>
                  )}
                </>
              ) : (
                <>
                  No matching images.{' '}
                  {filter.queue !== 'all' && (
                    <button onClick={() => c.update({ queue: 'all', search: undefined })}>Show all images</button>
                  )}
                </>
              )}
            </li>
          )
        )}
        {c.more && (
          <li>
            <button disabled={c.busy} onClick={c.more}>
              Load more images
            </button>
          </li>
        )}
      </ul>
    </aside>
  );
}
