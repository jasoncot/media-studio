import { useEditorLifetime } from './useEditorLifetime';
import { requestKey } from './requestKey';
import { useEffect, useMemo, useState } from 'react';
import type { CropChange, CropMachineDTO, CropReviewDTO, CropReviewInput, EntryAnalysisReport } from '../../shared/analysisDtos';
import type { Rect } from '../../shared/geometryTypes';
import type { CropWorkspaceSelection, ReviewApi } from './types';
import { ReviewApiError } from './api';

interface DraftCrop { regionId: string | null; proposalId: string | null; box: Rect | null; disposition: 'accepted' | 'excluded'; profileRef: string }
interface PendingSave { chunks: CropChange[][]; next: number; revision: number; request: { input: CropReviewInput; key: string } | null }
interface Props { api: ReviewApi; entryId: string; report: Exclude<EntryAnalysisReport, { status: 'denied' }>; expectedRevision?: number; onActiveRegionChange?: (selection: CropWorkspaceSelection | null) => void; onDirtyChange?: (dirty:boolean)=>void; onSavedNext?: () => void; onSaved: () => void }
function cropData(report: Props['report']): CropMachineDTO | null { return report.machine && 'faceRegions' in report.machine && report.purpose === 'crop_review' ? report.machine as CropMachineDTO : null; }
function reviewData(report: Props['report']): CropReviewDTO | null { return report.review && 'crops' in report.review ? report.review : null; }
function initialDrafts(report: Props['report']): DraftCrop[] {
  const saved = reviewData(report)?.crops ?? [], machine = cropData(report), byProposal = new Map(saved.filter(crop => crop.proposalId).map(crop => [crop.proposalId!, crop]));
  const proposals = machine?.faceRegions.map(proposal => {
    const crop = byProposal.get(proposal.id);
    return { regionId: crop?.id ?? null, proposalId: proposal.id, box: crop?.box ?? proposal.cropBox, disposition: crop?.disposition ?? 'excluded', profileRef: crop?.profileRef ?? '' } satisfies DraftCrop;
  }) ?? [];
  const existing = saved.filter(crop => !crop.proposalId).map(crop => ({ regionId: crop.id, proposalId: null, box: crop.box, disposition: crop.disposition, profileRef: crop.profileRef ?? '' } satisfies DraftCrop));
  return [...existing, ...proposals];
}
export default function CropEditor({ api, entryId, report, expectedRevision, onActiveRegionChange, onDirtyChange, onSavedNext, onSaved }: Props): React.JSX.Element {
  const live = useEditorLifetime();
  const [activeIndex,setActiveIndex] = useState(0);
  const [pendingSave,setPendingSave] = useState<PendingSave|null>(null);
  const revision = expectedRevision ?? reviewData(report)?.revision ?? 0;
  const [changed, setChanged] = useState<Set<number>>(() => new Set());
  const [basis, setBasis] = useState({ revision, preparedId: report.prepared?.id ?? '', runId: report.review?.basisRunId ?? report.machine?.id ?? null });
  const [crops, setCrops] = useState<DraftCrop[]>(() => initialDrafts(report)); const [saving, setSaving] = useState(false); const [message, setMessage] = useState(''); const [dirty, setDirty] = useState(false);
  useEffect(() => { if (dirty) return; setCrops(initialDrafts(report)); setChanged(new Set()); setBasis({ revision, preparedId: report.prepared?.id ?? '', runId: report.review?.basisRunId ?? report.machine?.id ?? null }); }, [report.prepared?.id, report.machine?.id, report.review?.id, revision, dirty]);
  useEffect(()=>{onDirtyChange?.(dirty);},[dirty,onDirtyChange]);
  const ready = Boolean(report.prepared && report.purpose === 'crop_review');
  useEffect(() => { const crop=crops[activeIndex];onActiveRegionChange?.(crop?.box?{box:crop.box,updateBox:box=>update(activeIndex,{box})}:null);return()=>onActiveRegionChange?.(null); }, [activeIndex,crops,onActiveRegionChange]);
  const accepted = useMemo(() => crops.filter(crop => crop.disposition === 'accepted').length, [crops]);
  function update(index: number, patch: Partial<DraftCrop>): void { if (pendingSave) { setMessage('Retry this save or discard local edits before changing its draft.'); return; } setCrops(values => values.map((crop, position) => position === index ? { ...crop, ...patch } : crop)); setChanged(values => new Set([...values,index])); setDirty(true); setMessage('Unsaved crop edits.'); }
  function addManual(): void { if (!report.prepared) return; const index = crops.length; setCrops(values => [...values,{regionId:null,proposalId:null,box:{x:0,y:0,width:Math.min(100,report.prepared!.uprightWidth),height:Math.min(100,report.prepared!.uprightHeight)},disposition:'accepted',profileRef:''}]); setActiveIndex(index);setChanged(values => new Set([...values,index])); setDirty(true); }
  async function save(advance=false): Promise<void> {
    if (!report.prepared || saving) return; setSaving(true); setMessage('Saving review…');
    try {
      const changes: CropChange[] = crops.filter((_,index) => changed.has(index)).map(crop => ({ regionId: crop.regionId, proposalId: crop.proposalId, box: crop.box, disposition: crop.disposition, profileRef: crop.profileRef.trim() || null }));
      const plan = pendingSave ?? { chunks: Array.from({length:Math.ceil(changes.length/32)},(_,index)=>changes.slice(index*32,index*32+32)), next:0, revision:basis.revision, request:null } as PendingSave;
      setPendingSave(plan);
      while (plan.next < plan.chunks.length) {
        plan.request ??= { input:{expectedRevision:plan.revision,preparedId:basis.preparedId,basisRunId:basis.runId,changes:plan.chunks[plan.next]},key:requestKey() };
        const receipt = await api.saveCrops(entryId, plan.request.input, undefined, plan.request.key);
        plan.revision = receipt.revision; plan.next++; plan.request = null;
      }
      setPendingSave(null);
      if (!live.current) return;
      setDirty(false); setMessage('Crop review saved. Rendering is pending.'); if(advance && onSavedNext)onSavedNext();else onSaved();
    } catch (error) { setMessage(error instanceof ReviewApiError && error.status === 409 ? 'This review changed elsewhere. Your unsaved edits are preserved; refresh before saving.' : 'Could not save crop review. Unsaved edits are preserved.'); }
    finally { setSaving(false); }
  }
  return <section className="crop-editor" aria-label="Crop review editor"><h2>Crop regions</h2><p>{accepted} crops accepted · {report.render.state} render</p>
    {!ready && <p role="status">Crop proposals are unavailable for this purpose.</p>}
    <button disabled={!ready || accepted >= 64 || Boolean(pendingSave)} onClick={addManual}>Add manual crop</button>
    {crops.map((crop, index) => <fieldset disabled={Boolean(pendingSave)} key={crop.regionId ?? crop.proposalId ?? index}><legend>{crop.proposalId ? `Face proposal ${index + 1}` : `Manual crop ${index + 1}`}{crop.regionId ? ' · saved correction' : ' · new proposal'}</legend>
      <button aria-pressed={activeIndex===index} onClick={()=>setActiveIndex(index)}>Edit crop {index+1} on image</button>
      <div className="geometry-fields">{(['x', 'y', 'width', 'height'] as const).map(key => <label key={key}>{key}<input aria-label={`${key} for crop ${index + 1}`} type="number" step="0.1" value={crop.box?.[key] ?? ''} onChange={event => update(index, { box: { ...(crop.box ?? { x: 0, y: 0, width: 1, height: 1 }), [key]: Number(event.target.value) } })} /></label>)}</div>
      <label>Disposition<select value={crop.disposition} onChange={event => update(index, { disposition: event.target.value as DraftCrop['disposition'], ...(event.target.value === 'excluded' ? {profileRef:''} : {}) })}><option value="accepted">Accept crop</option><option value="excluded">Exclude crop</option></select></label>
      <label>Profile reference (assign explicitly)<input value={crop.profileRef} disabled={crop.disposition === 'excluded'} onChange={event => update(index, { profileRef: event.target.value })} placeholder="Leave blank for unassigned" /></label>
    </fieldset>)}
    {dirty && <p role="status">Unsaved edits</p>}{message && <p role="status">{message}</p>}
    <button disabled={!dirty||saving} onClick={()=>{setPendingSave(null);setDirty(false);setMessage('Latest saved review loaded; local edits discarded.');}}>Discard local edits</button>
    <div className="save-actions"><button disabled={!ready || !report.prepared || saving || !dirty || accepted > 64} onClick={() => void save()}>{saving ? 'Saving…' : 'Save crop review'}</button>
      <button className="primary" disabled={!onSavedNext || !ready || !report.prepared || saving || !dirty || accepted > 64} onClick={()=>void save(true)}>Save and next</button>
    </div>
  </section>;
}
