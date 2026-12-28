import { RecordChoice } from './RecordSelect';
import { useEditorLifetime } from './useEditorLifetime';
import { requestKey } from './requestKey';
import { useEffect, useMemo, useRef, useState } from 'react';
import type {
  CropChange,
  CropMachineDTO,
  CropReviewDTO,
  CropReviewInput,
  EntryAnalysisReport
} from '../../shared/analysisDtos';
import type { Rect } from '../../shared/geometryTypes';
import type { CropReviewMode, CropWorkspaceSelection, ReviewApi } from './types';
import { ReviewApiError } from './api';
import { useModelProfiles } from './useModelProfiles';

interface DraftCrop {
  regionId: string | null;
  proposalId: string | null;
  box: Rect | null;
  disposition: 'accepted' | 'excluded';
  profileRef: string;
}
interface PendingSave {
  chunks: CropChange[][];
  next: number;
  revision: number;
  request: { input: CropReviewInput; key: string } | null;
}
interface Props {
  api: ReviewApi;
  entryId: string;
  report: Exclude<EntryAnalysisReport, { status: 'denied' }>;
  expectedRevision?: number;
  mode?: CropReviewMode;
  pickedFace?: { id: string } | null;
  onSkip?: () => void;
  previewUrl?: string | null;
  hasNext?: boolean;
  onActiveRegionChange?: (selection: CropWorkspaceSelection | null) => void;
  onDismissedFacesChange?: (ids: ReadonlySet<string>) => void;
  onDirtyChange?: (dirty: boolean) => void;
  onSavedNext?: () => void;
  onSaved: (revision: number) => void;
}
function cropData(report: Props['report']): CropMachineDTO | null {
  return report.machine && 'faceRegions' in report.machine && report.purpose === 'crop_review'
    ? (report.machine as CropMachineDTO)
    : null;
}
function reviewData(report: Props['report']): CropReviewDTO | null {
  return report.review && 'crops' in report.review ? report.review : null;
}
function initialDrafts(report: Props['report'], mode?: CropReviewMode): DraftCrop[] {
  const saved = reviewData(report)?.crops ?? [],
    machine = cropData(report),
    byProposal = new Map(saved.filter((crop) => crop.proposalId).map((crop) => [crop.proposalId!, crop]));
  const proposals =
    machine?.faceRegions.map((proposal) => {
      const crop = byProposal.get(proposal.id);
      const grouped=report.groupIdentities?.find(identity=>identity.regionId===proposal.id);
      return {
        regionId: crop?.id ?? null,
        proposalId: proposal.id,
        box: crop ? crop.box : proposal.cropBox,
        disposition: crop?.disposition ?? (mode === 'confirm'||mode==='assign'&&grouped ? 'accepted' : 'excluded'),
        profileRef: crop?.profileRef ?? (mode==='assign'?grouped?.profileRef??'':'')
      } satisfies DraftCrop;
    }) ?? [];
  const existing = saved
    .filter((crop) => !crop.proposalId)
    .map(
      (crop) =>
        ({
          regionId: crop.id,
          proposalId: null,
          box: crop.box,
          disposition: crop.disposition,
          profileRef: crop.profileRef ?? ''
        }) satisfies DraftCrop
    );
  return [...existing, ...proposals];
}
export default function CropEditor({
  api,
  entryId,
  report,
  expectedRevision,
  mode,
  pickedFace,
  onSkip,
  previewUrl,
  hasNext,
  onActiveRegionChange,
  onDismissedFacesChange,
  onDirtyChange,
  onSavedNext,
  onSaved
}: Props): React.JSX.Element {
  const live = useEditorLifetime();
  const [activeIndex, setActiveIndex] = useState(0);
  const assigning = mode === 'assign';
  const confirming = mode === 'confirm';
  const [modelSearch, setModelSearch] = useState('');
  const [newModel, setNewModel] = useState('');
  const [modelError, setModelError] = useState('');
  const [creatingModel, setCreatingModel] = useState(false);
  const models = useModelProfiles(api, true);
  const modelQuery = modelSearch.trim().toLowerCase();
  const dismissedDrafts = useRef(new Map<number, DraftCrop>());
  const rowRefs = useRef(new Map<string, HTMLFieldSetElement>());
  const [pendingSave, setPendingSave] = useState<PendingSave | null>(null);
  const [savedRevision, setSavedRevision] = useState(0);
  const revision = expectedRevision ?? reviewData(report)?.revision ?? 0;
  const [changed, setChanged] = useState<Set<number>>(() => new Set());
  const [basis, setBasis] = useState({
    revision,
    preparedId: report.prepared?.id ?? '',
    runId: report.review?.basisRunId ?? report.machine?.id ?? null
  });
  const [crops, setCrops] = useState<DraftCrop[]>(() => initialDrafts(report, mode));
  const [saving, setSaving] = useState(false);
  const [message, setMessage] = useState('');
  const [dirty, setDirty] = useState(false);
  // Keep the acknowledged edits visible until their review snapshot arrives.
  const awaitingReview = revision < savedRevision;
  useEffect(() => {
    if (dirty || awaitingReview) return;
    dismissedDrafts.current.clear();
    setCrops(initialDrafts(report, mode));
    setChanged(new Set());
    setBasis({
      revision,
      preparedId: report.prepared?.id ?? '',
      runId: report.review?.basisRunId ?? report.machine?.id ?? null
    });
  }, [report.prepared?.id, report.machine?.id, report.review?.id, revision, dirty, awaitingReview, mode]);
  useEffect(() => {
    onDirtyChange?.(dirty);
  }, [dirty, onDirtyChange]);
  const ready = Boolean(report.prepared && report.purpose === 'crop_review');
  const editsLocked = Boolean(pendingSave) || awaitingReview;
  useEffect(() => {
    if (!pickedFace || editsLocked) return;
    const index = crops.findIndex((crop) => crop.proposalId === pickedFace.id);
    if (index >= 0) {
      setActiveIndex(index);
      rowRefs.current.get(pickedFace.id)?.scrollIntoView?.({ block: 'nearest' });
    }
  }, [pickedFace, editsLocked]);
  useEffect(() => {
    const crop = crops[activeIndex];
    onActiveRegionChange?.(
      crop?.box && !editsLocked && !assigning
        ? { box: crop.box, updateBox: (box) => update(activeIndex, { box }) }
        : null
    );
    return () => onActiveRegionChange?.(null);
  }, [activeIndex, crops, editsLocked, assigning, onActiveRegionChange]);
  useEffect(() => {
    if (!onDismissedFacesChange) return;
    const dismissed = new Set<string>();
    for (const crop of crops) {
      if (
        crop.proposalId &&
        (assigning
          ? crop.disposition !== 'accepted'
          : crop.disposition === 'excluded' && crop.box === null)
      )
        dismissed.add(crop.proposalId);
    }
    onDismissedFacesChange(dismissed);
  }, [crops, assigning, onDismissedFacesChange]);
  const accepted = useMemo(() => crops.filter((crop) => crop.disposition === 'accepted').length, [crops]);
  function update(index: number, patch: Partial<DraftCrop>): void {
    if (editsLocked) {
      setMessage('Retry this save or discard local edits before changing its draft.');
      return;
    }
    setCrops((values) => values.map((crop, position) => (position === index ? { ...crop, ...patch } : crop)));
    setChanged((values) => new Set([...values, index]));
    setDirty(true);
    setMessage('Unsaved crop edits.');
  }
  function addManual(): void {
    if (!report.prepared) return;
    const index = crops.length;
    setCrops((values) => [
      ...values,
      {
        regionId: null,
        proposalId: null,
        box: {
          x: 0,
          y: 0,
          width: Math.min(100, report.prepared!.uprightWidth),
          height: Math.min(100, report.prepared!.uprightHeight)
        },
        disposition: 'accepted',
        profileRef: ''
      }
    ]);
    setActiveIndex(index);
    setChanged((values) => new Set([...values, index]));
    setDirty(true);
  }
  async function createModel(): Promise<void> {
    const name = newModel.trim();
    if (!name || creatingModel) return;
    setCreatingModel(true);
    setModelError('');
    try {
      await api.reference('profile', name, name);
      if (!live.current) return;
      setNewModel('');
      setModelSearch(name);
      models.reload();
    } catch {
      if (live.current) setModelError('Could not add this model. Check whether the name is already registered.');
    } finally {
      if (live.current) setCreatingModel(false);
    }
  }

  async function save(advance = false, confirm = false): Promise<void> {
    if (!report.prepared || saving || awaitingReview) return;
    setSaving(true);
    setDirty(true);
    setMessage('Saving review…');
    try {
      const changes: CropChange[] = crops
        .filter(
          (crop, index) => changed.has(index) || (confirm && crop.regionId === null && crop.disposition === 'accepted')
        )
        .map((crop) => ({
          regionId: crop.regionId,
          proposalId: crop.proposalId,
          box: crop.box,
          disposition: crop.disposition,
          profileRef: crop.profileRef.trim() || null
        }));
      const plan = pendingSave ?? {
        // A zero-face confirmation still creates a reviewed snapshot.
        chunks: Array.from({ length: Math.max(1, Math.ceil(changes.length / 32)) }, (_, index) =>
          changes.slice(index * 32, index * 32 + 32)
        ),
        next: 0,
        revision: basis.revision,
        request: null
      };
      setPendingSave(plan);
      while (plan.next < plan.chunks.length) {
        plan.request ??= {
          input: {
            expectedRevision: plan.revision,
            preparedId: basis.preparedId,
            basisRunId: basis.runId,
            changes: plan.chunks[plan.next]
          },
          key: requestKey()
        };
        const receipt = await api.saveCrops(entryId, plan.request.input, undefined, plan.request.key);
        plan.revision = receipt.revision;
        plan.next++;
        plan.request = null;
      }
      setPendingSave(null);
      if (!live.current) return;
      setSavedRevision(plan.revision);
      setDirty(false);
      setMessage(assigning ? 'Model assignments saved.' : 'Crop review saved. Rendering is pending.');
      if (advance && onSavedNext) onSavedNext();
      else onSaved(plan.revision);
    } catch (error) {
      setMessage(
        error instanceof ReviewApiError && error.status === 409
          ? 'This review changed elsewhere. Your unsaved edits are preserved; refresh before saving.'
          : 'Could not save crop review. Unsaved edits are preserved.'
      );
    } finally {
      setSaving(false);
    }
  }
  return (
    <section className="crop-editor" aria-label="Crop review editor">
      <h2>{assigning ? 'Assign models' : confirming ? 'Confirm faces' : 'Crop regions'}</h2>
      {!assigning && (
        <p>
          {confirming
            ? `${accepted} ${accepted === 1 ? 'face' : 'faces'} to keep`
            : `${accepted} crops accepted · ${report.render.state} render`}
        </p>
      )}
      {confirming && <p>Detector confidence estimates whether a face is present; it does not measure how closely the original box fits.</p>}
      {confirming && report.autoConfirmed && !dirty && (
        <p role="status">{cropData(report)?.faceRegions.length
          ?'All detected faces have current group confirmations. You can continue to the next image or correct a face here.'
          :'No faces detected. This image was auto-confirmed and remains available for later scene analysis. Add a manual crop if a face was missed.'}</p>
      )}
      {!!report.groupIdentities?.length&&<section aria-label="Matched face identities"><h3>Face identities</h3>
        {report.groupIdentities.map(identity=><p key={identity.regionId}>Face {(cropData(report)?.faceRegions.findIndex(face=>face.id===identity.regionId)??-1)+1}: {identity.profileRef?models.models.find(model=>model.ref===identity.profileRef)?.name??'Assigned model':'Anonymous group'} · {identity.source==='automatic'?'automatic match':'reviewed group'}</p>)}
      </section>}
      {assigning && (
        <>
          <label>
            Search models
            <input type="search" value={modelSearch} onChange={(event) => setModelSearch(event.target.value)} />
          </label>
          {models.status === 'loading' && <p role="status">Loading models…</p>}
          {models.status === 'error' && (
            <p role="alert">
              Could not load models. <button onClick={models.reload}>Retry</button>
            </p>
          )}
          <details>
            <summary>Add a model</summary>
            <label>
              Model name
              <input maxLength={128} value={newModel} onChange={(event) => setNewModel(event.target.value)} />
            </label>
            <button disabled={!newModel.trim() || creatingModel} onClick={() => void createModel()}>
              Add model
            </button>
            {modelError && <p role="alert">{modelError}</p>}
          </details>
        </>
      )}
      {!ready && <p role="status">Crop proposals are unavailable for this purpose.</p>}
      {!assigning && (
        <button disabled={!ready || accepted >= 64 || editsLocked} onClick={addManual}>
          Add manual crop
        </button>
      )}
      {crops.map((crop, index) => {
        const number = index + 1;
        const proposal = crop.proposalId ? cropData(report)?.faceRegions.find((face) => face.id === crop.proposalId) : null;
        const box = proposal?.box;
        const touchesEdge = !!box && !!report.prepared && (box.x <= 0.5 || box.y <= 0.5 || box.x + box.width >= report.prepared.uprightWidth - 0.5 || box.y + box.height >= report.prepared.uprightHeight - 0.5);
        if (assigning) {
          const { box, regionId, profileRef } = crop;
          if (crop.disposition !== 'accepted' || !box) return null;
          const options = models.models.filter(
            (model) => model.ref === profileRef || `${model.name ?? ''} ${model.ref}`.toLowerCase().includes(modelQuery)
          );
          return (
            <fieldset disabled={editsLocked} key={regionId??crop.proposalId??index}>
              <legend>Face {number}</legend>
              {previewUrl && report.prepared && (
                <svg
                  className="assignment-crop"
                  viewBox={`${box.x} ${box.y} ${box.width} ${box.height}`}
                  role="img"
                  aria-label={`Confirmed face ${number}`}
                >
                  <image
                    href={previewUrl}
                    width={report.prepared.uprightWidth}
                    height={report.prepared.uprightHeight}
                  />
                </svg>
              )}
              <label>
                Model for face {number}
                <select value={profileRef} onChange={(event) => update(index, { profileRef: event.target.value })}>
                  <option value="">Unassigned</option>
                  {profileRef && !options.some((model) => model.ref === profileRef) && (
                    <option value={profileRef}>{profileRef}</option>
                  )}
                  {options.map((model) => (
                    <option key={model.ref} value={model.ref}>
                      {model.name || model.ref}
                    </option>
                  ))}
                </select>
              </label>
            </fieldset>
          );
        }
        const dismissed = crop.proposalId !== null && crop.box === null;
        return (
          <fieldset
            disabled={editsLocked}
            key={crop.proposalId ?? crop.regionId ?? index}
            ref={(node) => {
              if (!crop.proposalId) return;
              if (node) rowRefs.current.set(crop.proposalId, node);
              else rowRefs.current.delete(crop.proposalId);
            }}
          >
            <legend>
              {crop.proposalId ? `Face proposal ${number}` : `Manual crop ${number}`}
              {crop.regionId ? ' · saved correction' : ' · new proposal'}
            </legend>
            {proposal && <p>Detector confidence: {Math.round(proposal.score * 100)}%{touchesEdge ? ' · Original box touches image edge' : ''}</p>}
            {crop.proposalId &&
              (dismissed ? (
                <button
                  onClick={() => {
                    const previous = dismissedDrafts.current.get(index);
                    if (previous) {
                      dismissedDrafts.current.delete(index);
                      update(index, previous);
                      return;
                    }
                    const proposal = cropData(report)?.faceRegions.find((face) => face.id === crop.proposalId);
                    if (proposal)
                      update(index, { box: proposal.cropBox, disposition: confirming ? 'accepted' : 'excluded' });
                  }}
                >
                  Restore face {number}
                </button>
              ) : (
                <button
                  onClick={() => {
                    dismissedDrafts.current.set(index, crop);
                    update(index, { box: null, disposition: 'excluded', profileRef: '' });
                  }}
                >
                  Dismiss face {number}
                </button>
              ))}
            {dismissed ? (
              <p>Dismissed as a false positive.</p>
            ) : (
              <>
                <button aria-pressed={activeIndex === index} onClick={() => setActiveIndex(index)}>
                  Edit crop {number} on image
                </button>
                <details open={!confirming || undefined}>
                  <summary>Advanced crop settings</summary>
                  <div className="geometry-fields">
                    {(['x', 'y', 'width', 'height'] as const).map((key) => (
                      <label key={key}>
                        {key}
                        <input
                          aria-label={`${key} for crop ${number}`}
                          type="number"
                          step="0.1"
                          value={crop.box?.[key] ?? ''}
                          onChange={(event) =>
                            update(index, {
                              box: {
                                ...(crop.box ?? { x: 0, y: 0, width: 1, height: 1 }),
                                [key]: Number(event.target.value)
                              }
                            })
                          }
                        />
                      </label>
                    ))}
                  </div>
                  <label>
                    Disposition
                    <select
                      value={crop.disposition}
                      onChange={(event) =>
                        update(index, {
                          disposition: event.target.value as DraftCrop['disposition'],
                          ...(event.target.value === 'excluded' ? { profileRef: '' } : {})
                        })
                      }
                    >
                      <option value="accepted">Accept crop</option>
                      <option value="excluded">Exclude crop</option>
                    </select>
                  </label>
                  <RecordChoice label={`Model for crop ${number}`} value={crop.profileRef} empty="Unassigned"
                    options={models.models.map(model => ({id:model.ref,label:model.name || model.ref}))}
                    disabled={crop.disposition === 'excluded' || models.status !== 'ready'}
                    onChange={value => update(index, {profileRef:value})}/>
                  {models.status === 'loading' && <p role="status">Loading models…</p>}
                  {models.status === 'error' && <p role="alert">Could not load models. <button type="button" onClick={models.reload}>Retry models</button></p>}
                </details>
              </>
            )}
          </fieldset>
        );
      })}
      {awaitingReview && <p role="status">Loading saved crop review…</p>}
      {dirty && <p role="status">Unsaved edits</p>}
      {message && <p role="status">{message}</p>}
      <button
        disabled={!dirty || saving}
        onClick={() => {
          setPendingSave(null);
          setDirty(false);
          setMessage('Latest saved review loaded; local edits discarded.');
        }}
      >
        Discard local edits
      </button>
      <div className="save-actions">
        <button
          disabled={!ready || !report.prepared || saving || !dirty || accepted > 64}
          onClick={() => void save(false, confirming)}
        >
          {saving ? 'Saving…' : assigning ? 'Save assignments' : 'Save crop review'}
        </button>
        {confirming && report.autoConfirmed && !dirty ? (
          onSkip && <button className="primary" onClick={onSkip}>{hasNext ? 'Next image' : 'Finish browsing'}</button>
        ) : confirming ? (
          <>
            <button
              className="primary"
              disabled={!ready || !previewUrl || saving || awaitingReview || accepted > 64}
              onClick={() => void save(true, true)}
            >
              {pendingSave
                ? 'Retry confirmation'
                : accepted
                  ? hasNext
                    ? 'Confirm & next'
                    : 'Confirm & finish'
                  : hasNext
                    ? 'No faces & next'
                    : 'No faces & finish'}
            </button>
            {onSkip && (
              <button disabled={saving} onClick={onSkip}>
                Skip for now
              </button>
            )}
          </>
        ) : (
          !assigning && (
            <button
              className="primary"
              disabled={!onSavedNext || !ready || !report.prepared || saving || !dirty || accepted > 64}
              onClick={() => void save(true)}
            >
              Save and next
            </button>
          )
        )}
      </div>
    </section>
  );
}
