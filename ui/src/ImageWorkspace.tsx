import type { DerivedReferenceDTO, EntryAnalysisReport, EntryListItem, Purpose } from '../../shared/analysisDtos';
import type { Session, ReviewApi } from './types';
import { usePrivateMedia } from './usePrivateMedia';
import CropEditor from './CropEditor';
import ExclusionEditor from './ExclusionEditor';
import { useEffect, useState } from 'react';

function CropPreview({ reference, session }: { reference: DerivedReferenceDTO; session: Session }): React.JSX.Element {
  const media = usePrivateMedia(reference, 'crop_review', session);
  return <figure>{media.url && <img className="crop-preview" src={media.url} alt="Rendered accepted crop" />}<figcaption>Rendered revision {reference.reviewRevision}</figcaption></figure>;
}

interface Props { api: ReviewApi; session: Session; selected: EntryListItem | null; purpose: Purpose; report: EntryAnalysisReport | null; onRefresh: () => void }
export default function ImageWorkspace({ api, session, selected, purpose, report, onRefresh }: Props): React.JSX.Element {
  const [adopting, setAdopting] = useState(false);
  useEffect(() => { setAdopting(false); setZoom('100'); }, [selected?.entryId, purpose]);
  const visible = report?.status === 'available' && adopting && report.newest ? {...report,...report.newest,review:null,render:{state:'none' as const,reviewId:null,revision:null,outputs:[]},reviewedMaskReady:false} : report;
  const [zoom, setZoom] = useState('100');
  const image = visible?.status === 'available' ? visible.media.find(ref => ref.kind === 'preview') ?? visible.media.find(ref => ref.kind === 'thumbnail') ?? null : null;
  const media = usePrivateMedia(image, purpose, session);
  const maskRef = visible?.status === 'available' && purpose === 'exclusion_review' ? visible.render.outputs.find(output => output.media.kind === 'effective_mask')?.media ?? (visible.machine && 'automaticMask' in visible.machine ? visible.machine.automaticMask : null) : null;
  const mask = usePrivateMedia(maskRef, purpose, session);
  if (!selected || !report) return <main className="image-workspace"><p>Select an authorized image to review its proposals.</p></main>;
  if (report.status === 'denied') return <main className="image-workspace"><p role="status">This image is not available for this review purpose.</p></main>;
  const prepared = visible?.status === 'available' ? visible.prepared : null;
  const machine = visible?.status === 'available' ? visible.machine : null;
  const editorReport = visible?.status === 'available' ? visible : report;
  return <main className="image-workspace">
    <header><div><h1>{selected.displayName}</h1><p>{selected.photographerId} · {selected.projectId}</p></div><button onClick={onRefresh} disabled={!session.credential}>Refresh proposals</button></header>
    {report.newest && <p>New proposals are available. <button onClick={() => setAdopting(value => !value)}>{adopting ? "Return to saved review" : "Review newer proposals"}</button>{adopting && " Saving this view explicitly adopts its basis."}</p>}
    <div className="workspace-grid">
      <section tabIndex={0} className="image-stage" aria-label="Upright image preview">
        <label>Preview zoom<select value={zoom} onChange={event => setZoom(event.target.value)}><option value="100">100%</option><option value="150">150%</option><option value="200">200%</option></select></label>
        {media.state === 'loading' && <p role="status">Loading private preview…</p>}{media.state === 'denied' && <p role="status">Preview access ended.</p>}{media.state === 'error' && <p role="alert">Preview unavailable.</p>}
        <div className={`preview-canvas zoom-${zoom}`}>
        {media.url && <img src={media.url} alt="Normalized image preview" />}
        {prepared && machine && <svg className="proposal-overlay" viewBox={`0 0 ${prepared.uprightWidth} ${prepared.uprightHeight}`} role="img" aria-label="Machine proposed regions">{'faceRegions' in machine && machine.faceRegions.map(region => <rect key={region.id} x={region.box.x} y={region.box.y} width={region.box.width} height={region.box.height} />)}{'personRegions' in machine && machine.personRegions.map(region => <rect key={region.id} x={region.box.x} y={region.box.y} width={region.box.width} height={region.box.height} />)}</svg>}
        </div>
      </section>
      <section className="review-column">
        {purpose === 'crop_review' ? <CropEditor key={`${selected.entryId}:${editorReport.prepared?.id}:${adopting}`} api={api} entryId={selected.entryId} report={editorReport} expectedRevision={report.review?.revision ?? 0} onSaved={() => { setAdopting(false); onRefresh(); }} /> : <ExclusionEditor key={`${selected.entryId}:${editorReport.prepared?.id}:${adopting}`} api={api} entryId={selected.entryId} report={editorReport} expectedRevision={report.review?.revision ?? 0} previewUrl={media.url} maskUrl={mask.url} onSaved={() => { setAdopting(false); onRefresh(); }} />}
        {purpose === 'crop_review' && !adopting && report.render.outputs.map(output => <CropPreview key={output.media.id} reference={output.media} session={session} />)}
        <p className="status-label">{report.review ? `Saved review revision ${report.review.revision}` : 'No saved review'} · {report.render.state} render</p>
        {purpose === 'crop_review' && report.render.state === 'failed' && <button onClick={() => void api.retryRender(selected.entryId, purpose, report.review?.revision ?? 0).then(onRefresh).catch(onRefresh)}>Retry crop rendering</button>}
        <details><summary>Run and provenance</summary><p>Prepared image: {prepared?.id ?? 'not available'}</p><p>Current review basis: {report.review?.basisRunId ?? 'manual review'}</p><p>Newest proposals remain separate until explicitly adopted.</p></details>
      </section>
    </div>
  </main>;
}
