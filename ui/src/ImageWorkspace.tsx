import type {
  AvailableEntryAnalysis,
  DerivedReferenceDTO,
  EntryAnalysisReport,
  EntryListItem,
  Purpose
} from '../../shared/analysisDtos';
import type { CropWorkspaceSelection, Session, ReviewApi } from './types';
import type { Point } from '../../shared/geometryTypes';
import { screenToUpright } from './geometry';
import type { PointerEvent as ReactPointerEvent } from 'react';
import { usePrivateMedia } from './usePrivateMedia';
import CropEditor from './CropEditor';
import ExclusionEditor from './ExclusionEditor';
import { useCallback, useEffect, useState } from 'react';

function CropPreview({ reference, session }: { reference: DerivedReferenceDTO; session: Session }): React.JSX.Element {
  const media = usePrivateMedia(reference, 'crop_review', session);
  return (
    <figure>
      {media.url && <img className="crop-preview" src={media.url} alt="Rendered accepted crop" />}
      <figcaption>Rendered revision {reference.reviewRevision}</figcaption>
    </figure>
  );
}
function SavedMask({ reference, session }: { reference: DerivedReferenceDTO; session: Session }): React.JSX.Element {
  const media = usePrivateMedia(reference, 'exclusion_review', session);
  return (
    <figure>
      {media.url && <img className="saved-mask" src={media.url} alt="Saved effective exclusion mask" />}
      <figcaption>Saved mask revision {reference.reviewRevision}; draft changes appear in the editor.</figcaption>
    </figure>
  );
}

interface Props {
  onDraft?: (dirty: boolean) => void;
  onSaved?: (advance: boolean, reviewed: boolean) => void;
  onPrevious?: () => void;
  onNext?: () => void;
  api: ReviewApi;
  session: Session;
  selected: EntryListItem | null;
  purpose: Purpose;
  report: EntryAnalysisReport | null;
  onRefresh: () => void;
}
export default function ImageWorkspace({
  api,
  session,
  selected,
  purpose,
  report,
  onRefresh,
  onPrevious,
  onNext,
  onDraft,
  onSaved
}: Props): React.JSX.Element {
  const [adopting, setAdopting] = useState(false);
  const [draftBasis, setDraftBasis] = useState<AvailableEntryAnalysis | null>(null);
  const [activeRegion, setActiveRegion] = useState<CropWorkspaceSelection | null>(null),
    [dragStart, setDragStart] = useState<Point | null>(null);
  useEffect(() => {
    setDraftBasis(null);
    setAdopting(false);
    setZoom('fit');
  }, [selected?.entryId, purpose]);
  const incoming =
    report?.status === 'available' && adopting && report.newest
      ? {
          ...report,
          ...report.newest,
          review: null,
          render: { state: 'none' as const, reviewId: null, revision: null, outputs: [] },
          reviewedMaskReady: false
        }
      : report;
  const visible =
    report?.status === 'available' && draftBasis?.entryId === selected?.entryId && draftBasis?.purpose === purpose
      ? draftBasis
      : incoming;
  const onDirtyChange = useCallback(
    (dirty: boolean): void => {
      setDraftBasis((previous) => (dirty && visible?.status === 'available' ? (previous ?? visible) : null));
    },
    [visible]
  );
  useEffect(() => {
    if (report?.status === 'denied') setDraftBasis(null);
  }, [report?.status]);
  const [zoom, setZoom] = useState('fit');
  const [broken, setBroken] = useState<string | null>(null);
  useEffect(() => {
    onDraft?.(!!draftBasis);
  }, [draftBasis, onDraft]);
  const image =
    visible?.status === 'available'
      ? (visible.media.find((ref) => ref.kind === 'preview') ??
        visible.media.find((ref) => ref.kind === 'thumbnail') ??
        null)
      : null;
  const media = usePrivateMedia(image, purpose, session);
  const maskRef =
    visible?.status === 'available' &&
    purpose === 'exclusion_review' &&
    visible.machine &&
    'automaticMask' in visible.machine
      ? visible.machine.automaticMask
      : null;
  const mask = usePrivateMedia(maskRef, purpose, session);
  if (!selected || !report)
    return (
      <main className="image-workspace">
        <p>Select an authorized image to review its proposals.</p>
      </main>
    );
  if (report.status === 'denied')
    return (
      <main className="image-workspace">
        <p role="status">This image is not available for this review purpose.</p>
      </main>
    );
  const prepared = visible?.status === 'available' ? visible.prepared : null;
  const machine = visible?.status === 'available' ? visible.machine : null;
  const editorReport = visible?.status === 'available' ? visible : report;
  function saved(advance: boolean, reviewed = true) {
    setDraftBasis(null);
    setAdopting(false);
    onDraft?.(false);
    if (onSaved) onSaved(advance, reviewed);
    else onRefresh();
  }
  function pointer(event: ReactPointerEvent<SVGSVGElement>): Point | null {
    const matrix = event.currentTarget.getScreenCTM();
    if (!matrix || !prepared) return null;
    const point = screenToUpright([matrix.a, matrix.c, matrix.e, matrix.b, matrix.d, matrix.f, 0, 0, 1], {
      x: event.clientX,
      y: event.clientY
    });
    return {
      x: Math.max(0, Math.min(prepared.uprightWidth, point.x)),
      y: Math.max(0, Math.min(prepared.uprightHeight, point.y))
    };
  }
  function draw(event: ReactPointerEvent<SVGSVGElement>): void {
    if (!dragStart || !activeRegion) return;
    const point = pointer(event);
    if (!point) return;
    const box = {
      x: Math.min(dragStart.x, point.x),
      y: Math.min(dragStart.y, point.y),
      width: Math.abs(dragStart.x - point.x),
      height: Math.abs(dragStart.y - point.y)
    };
    if (box.width > 0 && box.height > 0) activeRegion.updateBox(box);
  }
  return (
    <main className="image-workspace">
      <header>
        <div>
          <h1 title={selected.displayName}>{selected.displayName}</h1>
          <p>
            {selected.photographerId} · {selected.projectId}
          </p>
        </div>
        <button onClick={onRefresh} disabled={!session.credential}>
          Refresh proposals
        </button>
      </header>
      {draftBasis && (
        <p role="status">Unsaved edits retain their original image and proposal basis until saved or discarded.</p>
      )}
      {report.newest && (
        <p>
          New proposals are available.{' '}
          <button
            onClick={() => {
              setDraftBasis(null);
              setAdopting((value) => !value);
            }}
          >
            {adopting
              ? draftBasis
                ? 'Discard draft and return to saved review'
                : 'Return to saved review'
              : draftBasis
                ? 'Discard draft and review newer proposals'
                : 'Review newer proposals'}
          </button>
          {adopting && ' Saving this view explicitly adopts its basis.'}
        </p>
      )}
      {machine?.completeness === 'incomplete' && (
        <p role="alert">Automatic proposals incomplete. Manual review is required. {machine.reasonCodes.join(', ')}</p>
      )}
      {!machine && prepared && (
        <p role="status">Automatic proposals unavailable. The prepared image remains available for manual review.</p>
      )}
      <div className="workspace-grid">
        <section tabIndex={0} className="image-stage" aria-label="Upright image preview">
          <div className="preview-controls">
            <button disabled={!onPrevious} onClick={onPrevious}>
              Previous
            </button>
            <label>
              Preview zoom
              <select value={zoom} onChange={(event) => setZoom(event.target.value)}>
                <option value="fit">Fit</option>
                <option value="100">100%</option>
                <option value="150">150%</option>
                <option value="200">200%</option>
              </select>
            </label>
            <button disabled={!onNext} onClick={onNext}>
              Next
            </button>
          </div>
          <div className="pan-area" key={zoom} tabIndex={0} aria-label="Pan image">
            {!image && (
              <p role="status">
                {prepared
                  ? 'Preview unavailable. Refresh proposals or check this batch.'
                  : selected.attention
                    ? 'Preparation failed. Check image outcomes in Batches.'
                    : 'Awaiting analysis. A preview will appear once this image is prepared.'}
              </p>
            )}
            {media.url && broken === media.url && <p role="alert">The preview could not be decoded.</p>}
            {media.state === 'loading' && <p role="status">Loading private preview…</p>}
            {media.state === 'denied' && <p role="status">Preview access ended.</p>}
            {media.state === 'error' && <p role="alert">Preview unavailable.</p>}
            <div className={`preview-canvas zoom-${zoom}${prepared && prepared.uprightHeight > prepared.uprightWidth ? " portrait" : ""}`}>
              {media.url && broken !== media.url && (
                <img src={media.url} onError={() => setBroken(media.url)} alt="Normalized image preview" />
              )}
              {prepared && media.url && broken !== media.url && (
                <svg
                  className={`proposal-overlay ${purpose === 'crop_review' ? 'crop-drawing' : ''}`}
                  onPointerDown={(event) => {
                    if (purpose !== 'crop_review' || !activeRegion || media.state !== 'ready' || event.button !== 0)
                      return;
                    event.preventDefault();
                    event.currentTarget.setPointerCapture(event.pointerId);
                    setDragStart(pointer(event));
                  }}
                  onPointerMove={draw}
                  onPointerUp={(event) => {
                    draw(event);
                    setDragStart(null);
                  }}
                  onPointerCancel={() => setDragStart(null)}
                  viewBox={`0 0 ${prepared.uprightWidth} ${prepared.uprightHeight}`}
                  role="img"
                  aria-label="Machine proposed regions"
                >
                  {machine &&
                    'faceRegions' in machine &&
                    machine.faceRegions.map((region) => (
                      <rect
                        key={region.id}
                        x={region.box.x}
                        y={region.box.y}
                        width={region.box.width}
                        height={region.box.height}
                      />
                    ))}
                  {machine &&
                    'personRegions' in machine &&
                    machine.personRegions.map((region) => (
                      <rect
                        key={region.id}
                        x={region.box.x}
                        y={region.box.y}
                        width={region.box.width}
                        height={region.box.height}
                      />
                    ))}
                  {purpose === 'crop_review' && activeRegion && (
                    <rect
                      className="active-crop"
                      x={activeRegion.box.x}
                      y={activeRegion.box.y}
                      width={activeRegion.box.width}
                      height={activeRegion.box.height}
                    />
                  )}
                </svg>
              )}
            </div>
          </div>
        </section>
        <section className="review-column">
          {purpose === 'crop_review' ? (
            <CropEditor
              key={`${selected.entryId}:${purpose}:${adopting}`}
              api={api}
              entryId={selected.entryId}
              report={editorReport}
              expectedRevision={report.review?.revision ?? 0}
              onActiveRegionChange={setActiveRegion}
              onDirtyChange={onDirtyChange}
              onSaved={() => saved(false)}
              onSavedNext={onNext ? () => saved(true) : undefined}
            />
          ) : (
            <ExclusionEditor
              key={`${selected.entryId}:${purpose}:${adopting}`}
              api={api}
              entryId={selected.entryId}
              report={editorReport}
              expectedRevision={report.review?.revision ?? 0}
              previewUrl={media.url}
              maskUrl={mask.url}
              onDirtyChange={onDirtyChange}
              onSaved={(reviewed) => saved(false, reviewed)}
              onSavedNext={onNext ? (reviewed) => saved(true, reviewed) : undefined}
            />
          )}
          {purpose === 'crop_review' &&
            !adopting &&
            report.render.outputs.map((output) => (
              <CropPreview key={output.media.id} reference={output.media} session={session} />
            ))}
          {purpose === 'exclusion_review' &&
            !adopting &&
            report.render.outputs
              .filter((output) => output.media.kind === 'effective_mask')
              .map((output) => <SavedMask key={output.media.id} reference={output.media} session={session} />)}
          <p className="status-label">
            {report.review ? `Saved review revision ${report.review.revision}` : 'No saved review'} ·{' '}
            {report.render.state} render
          </p>
          {report.review && ['pending', 'failed'].includes(report.render.state) && (
            <button
              onClick={() =>
                void api
                  .retryRender(selected.entryId, purpose, report.review!.revision)
                  .then(onRefresh)
                  .catch(onRefresh)
              }
            >
              Render saved review
            </button>
          )}
          <details>
            <summary>Run and provenance</summary>
            <p>Prepared image: {prepared?.id ?? 'not available'}</p>
            <p>Current review basis: {report.review?.basisRunId ?? 'manual review'}</p>
            <p>Newest proposals remain separate until explicitly adopted.</p>
          </details>
        </section>
      </div>
    </main>
  );
}
