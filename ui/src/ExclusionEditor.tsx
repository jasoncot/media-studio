import { useEditorLifetime } from './useEditorLifetime';
import { requestKey } from './requestKey';
import { useEffect, useId, useState } from 'react';
import type { EntryAnalysisReport, MaskOperation } from '../../shared/analysisDtos';
import type { Point } from '../../shared/geometryTypes';
import type { ReviewApi } from './types';
import { ReviewApiError } from './api';
import { screenToUpright } from './geometry';
import { validateRect } from '../../shared/geometry';

interface Props { api: ReviewApi; entryId: string; report: Exclude<EntryAnalysisReport, { status: 'denied' }>; expectedRevision?: number; previewUrl?: string | null; maskUrl?: string | null; onDirtyChange?: (dirty:boolean)=>void; onSavedNext?: (reviewed:boolean) => void; onSaved: (reviewed:boolean) => void }
type Tool = 'rectangle' | 'polygon' | 'brush';
export default function ExclusionEditor({ api, entryId, report, expectedRevision, previewUrl, maskUrl, onDirtyChange, onSavedNext, onSaved }: Props): React.JSX.Element {
  const live = useEditorLifetime();
  const maskId=useId();
  const saved = report.review && 'operations' in report.review ? report.review : null;
  const revision = expectedRevision ?? saved?.revision ?? 0;
  const [dirty, setDirty] = useState(false);
  const [basis, setBasis] = useState({ revision, preparedId: report.prepared?.id ?? '', runId: saved?.basisRunId ?? report.machine?.id ?? null });
  const [operations, setOperations] = useState<MaskOperation[]>(() => saved?.operations ?? []); const [tool, setTool] = useState<Tool>('rectangle'); const [mode, setMode] = useState<'exclude' | 'restore'>('exclude'); const [decision, setDecision] = useState<'draft' | 'needs_review' | 'reviewed'>(saved?.decision ?? 'draft'); const [ack, setAck] = useState(saved?.acknowledgeFullImage ?? false); const [busy, setBusy] = useState(false); const [message, setMessage] = useState(''); const [anchor, setAnchor] = useState<Point | null>(null); const [current, setCurrent] = useState<Point | null>(null); const [polygon, setPolygon] = useState<Point[]>([]); const [brushPoints, setBrushPoints] = useState<Point[]>([]);
  useEffect(()=>{onDirtyChange?.(dirty);},[dirty,onDirtyChange]);
  const prepared = report.prepared;
  const [numeric, setNumeric] = useState({ x: 0, y: 0, width: 20, height: 20 });
  function addNumeric(): void { if (!prepared) return; try { const box = validateRect(numeric, { width: prepared.uprightWidth, height: prepared.uprightHeight }); setOperations(values => [...values, { kind: 'rectangle', mode, box }]); setDirty(true); setMessage('Unsaved mask edit.'); } catch { setMessage('Rectangle must fit inside the upright image.'); } }
  useEffect(() => { if (dirty) return; setOperations(saved?.operations ?? []); setDecision(saved?.decision ?? 'draft'); setAck(saved?.acknowledgeFullImage ?? false); setBasis({ revision, preparedId: report.prepared?.id ?? '', runId: saved?.basisRunId ?? report.machine?.id ?? null }); setPolygon([]); }, [report.prepared?.id, report.machine?.id, report.review?.id, revision, dirty]);
  function point(event: React.PointerEvent<SVGSVGElement>): Point | null { if (!prepared) return null; const matrix = event.currentTarget.getScreenCTM(); if (!matrix) return null; const value = screenToUpright([matrix.a,matrix.c,matrix.e,matrix.b,matrix.d,matrix.f,0,0,1],{x:event.clientX,y:event.clientY}); setDirty(true); return { x: Math.max(0,Math.min(prepared.uprightWidth,value.x)), y: Math.max(0,Math.min(prepared.uprightHeight,value.y)) }; }
  function down(event: React.PointerEvent<SVGSVGElement>): void { if (operations.length >= 1024) { setMessage('The draft edit limit is reached.'); return; } if (tool === 'polygon' && polygon.length >= 128) { setMessage('Polygon reached the 128-point limit. Finish it and start another polygon.'); return; } const value = point(event); if (!value) return; event.currentTarget.setPointerCapture(event.pointerId); if (tool === 'polygon') setPolygon(values => values.length < 128 ? [...values, value] : values); else if (tool === 'brush') setBrushPoints([value]); else { setAnchor(value); setCurrent(value); } }
  function move(event: React.PointerEvent<SVGSVGElement>): void { if (!anchor && !brushPoints.length) return; if (brushPoints.length >= 128) { setMessage('Brush stroke reached the 128-point limit. Continue with another stroke.'); return; } const value = point(event); if (!value) return; if (anchor && tool === 'rectangle') setCurrent(value); if (brushPoints.length) setBrushPoints(values => values.length < 128 ? [...values, value] : values); }
  function up(): void { if (tool === 'rectangle' && anchor && current) { const x = Math.min(anchor.x, current.x), y = Math.min(anchor.y, current.y), width = Math.abs(anchor.x - current.x), height = Math.abs(anchor.y - current.y); if (width > 0 && height > 0) setOperations(values => [...values, { kind: 'rectangle', mode, box: { x, y, width, height } }]); setAnchor(null); setCurrent(null); }
    if (tool === 'brush' && brushPoints.length) { const points = brushPoints.length > 1 ? brushPoints : [brushPoints[0], brushPoints[0]]; setOperations(values => [...values, { kind: 'brush', mode, points, radius: 12 }]); setBrushPoints([]); }
  }
  function finishPolygon(): void { if (polygon.length >= 3) setOperations(values => [...values, { kind: 'polygon', mode, points: polygon }]); setPolygon([]); }
  async function save(advance=false): Promise<void> {
    if (!prepared || busy) return; setBusy(true); setMessage('Saving exclusion edits…');
    try {
      const draft = await api.createDraft(entryId, { preparedId: basis.preparedId, basisRunId: basis.runId, baseReviewRevision: basis.revision });
      const chunks: MaskOperation[][] = []; let batch: MaskOperation[] = []; let points = 0;
      for (const operation of operations) { const count = operation.kind === 'rectangle' ? 2 : operation.points.length; if (batch.length && (batch.length >= 32 || points + count > 128)) { chunks.push(batch); batch = []; points = 0; } batch.push(operation); points += count; } if (batch.length) chunks.push(batch);
      for (const [chunkIndex, chunk] of chunks.entries()) {
        const key = requestKey();
        try { await api.appendDraft(draft.id, chunkIndex, chunk, key); }
        catch { await api.appendDraft(draft.id, chunkIndex, chunk, key); }
      }
      await api.saveExclusions(entryId, { expectedRevision: basis.revision, preparedId: basis.preparedId, basisRunId: basis.runId, draftId: draft.id, decision, acknowledgeFullImage: ack });
      if (!live.current) return;
      setDirty(false); setMessage('Exclusion review saved. Rendering is pending.'); if(advance && onSavedNext)onSavedNext(decision==='reviewed');else onSaved(decision==='reviewed');
    } catch (error) { setMessage(error instanceof ReviewApiError && error.status === 409 ? 'This review changed elsewhere. Refresh before saving; your local edits remain visible.' : 'Could not save exclusion review. Your local edits remain visible.'); }
    finally { setBusy(false); }
  }
  return <section className="exclusion-editor" aria-label="Person exclusion editor"><h2>Person exclusion mask</h2><p>Review face and person proposals separately. Restored regions remain editable.</p>
    <fieldset className="mask-controls" disabled={busy}>
    <div className="mask-toolbar"><label>Tool<select value={tool} onChange={event => setTool(event.target.value as Tool)}><option value="rectangle">Rectangle</option><option value="polygon">Polygon</option><option value="brush">Round brush</option></select></label><label>Mode<select value={mode} onChange={event => setMode(event.target.value as 'exclude' | 'restore')}><option value="exclude">Exclude</option><option value="restore">Restore</option></select></label><button onClick={finishPolygon} disabled={polygon.length < 3}>Finish polygon</button><button onClick={() => { setOperations(values => values.slice(0, -1)); setDirty(true); setMessage('Last edit undone.'); }} disabled={!operations.length}>Undo last edit</button></div>
    {prepared && <svg className="mask-drawing-surface" viewBox={`0 0 ${prepared.uprightWidth} ${prepared.uprightHeight}`} role="application" aria-label="Draw exclusion or restoration regions" aria-disabled={busy} onPointerDown={busy?undefined:down} onPointerMove={busy?undefined:move} onPointerUp={busy?undefined:up} onPointerCancel={busy?undefined:up}>
      {previewUrl && <image href={previewUrl} width={prepared.uprightWidth} height={prepared.uprightHeight} />}
      <defs><mask id={maskId} className="draft-mask" maskUnits="userSpaceOnUse" x="0" y="0" width={prepared.uprightWidth} height={prepared.uprightHeight}>
        <rect width={prepared.uprightWidth} height={prepared.uprightHeight} fill="black" />
        {maskUrl && <image href={maskUrl} preserveAspectRatio="none" width={prepared.uprightWidth} height={prepared.uprightHeight} />}
        {operations.map((operation,index)=>{const color=operation.mode==='exclude'?'white':'black';return operation.kind==='rectangle'?<rect data-mask-operation="rectangle" key={index} fill={color} x={operation.box.x} y={operation.box.y} width={operation.box.width} height={operation.box.height}/>:operation.kind==='polygon'?<polygon data-mask-operation="polygon" key={index} fill={color} points={operation.points.map(point=>`${point.x},${point.y}`).join(' ')}/>:<polyline data-mask-operation="brush" key={index} fill="none" stroke={color} strokeWidth={operation.radius*2} strokeLinecap="round" strokeLinejoin="round" points={operation.points.map(point=>`${point.x},${point.y}`).join(' ')}/>;})}
      </mask></defs>
      <rect className="draft-exclusion-overlay" width={prepared.uprightWidth} height={prepared.uprightHeight} mask={`url(#${maskId})`} />
      {anchor && current && <rect className="mask-preview" x={Math.min(anchor.x, current.x)} y={Math.min(anchor.y, current.y)} width={Math.abs(anchor.x - current.x)} height={Math.abs(anchor.y - current.y)} />}{polygon.map((item, index) => <circle key={index} cx={item.x} cy={item.y} r="5" />)}
    </svg>}
    <fieldset><legend>Numeric rectangle</legend><div className="geometry-fields">{(['x','y','width','height'] as const).map(key => <label key={key}>{key}<input type="number" value={numeric[key]} onChange={event => setNumeric(value => ({...value,[key]:Number(event.target.value)}))} /></label>)}</div><button disabled={!prepared || operations.length >= 1024} onClick={addNumeric}>Add rectangle</button></fieldset>
    <label>Decision<select value={decision} onChange={event => { setDecision(event.target.value as typeof decision); setDirty(true); }}><option value="draft">Draft</option><option value="needs_review">Needs review</option><option value="reviewed">Reviewed</option></select></label>
    {decision === 'reviewed' && <label><input type="checkbox" checked={ack} onChange={event => { setAck(event.target.checked); setDirty(true); }} />I reviewed the full image, including visible people outside detected regions.</label>}
    </fieldset>
    <p>Edits: {operations.length} · {report.reviewedMaskReady ? 'Effective mask ready' : 'Mask not ready for use'}</p>{message && <p role="status">{message}</p>}
    <button disabled={!dirty||busy} onClick={()=>{setDirty(false);setMessage('Latest saved review loaded; local edits discarded.');}}>Discard local edits</button>
    <div className="save-actions"><button disabled={!prepared || busy || (decision === 'reviewed' && !ack)} onClick={() => void save()}>{busy ? 'Saving…' : 'Save exclusion review'}</button>
      <button className="primary" disabled={!onSavedNext || !prepared || busy || (decision === 'reviewed' && !ack)} onClick={()=>void save(true)}>Save and next</button>
    </div>
  </section>;
}
