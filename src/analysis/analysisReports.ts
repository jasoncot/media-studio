import type { SQLOutputValue } from 'node:sqlite';
import type { AnalysisWorkspaceDTO, ArtifactKind, CropMachineDTO, CropReviewDTO, DerivedReferenceDTO, EntryAnalysisReport, EntryFilter, EntryListItem, EntryPage, ExclusionMachineDTO, ExclusionReviewDTO, RegionProposal, RenderStatusDTO } from '../../shared/analysisDtos';
import { reviewQueue } from './reviewQueue';
import { defaultCrop } from '../../shared/geometry';
import { StudioError } from '../errors';
import type { StudioDatabase } from '../storage/storageTypes';
import { requireUuid } from '../submissions/validation';
import { stableReference } from '../declarations/referenceValidation';
import { analysisJobFromRow } from './analysisJournal';
import { currentReview, reviewBasis, reviewTable } from './reviewScope';
import type { AnalysisReports, ArtifactSpec, Permit, PilotAuthorizations } from './analysisTypes';
import type { CropReviewSnapshot, ExclusionReviewSnapshot } from './renderExecution';
import type {GroupedFaceIdentity} from '../../shared/analysisDtos';
type Row = Record<string, SQLOutputValue>;

export function createAnalysisReports({ db, authorizations, now,groupIdentities }: { now: () => number; db: StudioDatabase; authorizations: PilotAuthorizations;groupIdentities?:()=>Map<string,GroupedFaceIdentity[]> }): AnalysisReports {
  const c = db.connection;
  function refRow(row: Row): DerivedReferenceDTO {
    const spec = JSON.parse(String(row.metadata_json)) as ArtifactSpec;
    return { id: String(row.ref_id), entryId: String(row.entry_id), purpose: row.purpose as Permit['purpose'], generation: Number(row.generation), kind: row.kind as Exclude<ArtifactKind, 'rgb' | 'mask_work'>, bytes: spec.bytes, mime: spec.encoding === 'png' ? 'image/png' : 'image/webp', width: spec.width, height: spec.height, reviewRevision: row.review_revision === null ? null : Number(row.review_revision) };
  }
  function artifactRef(artifactId: string, permit: Permit, preparedId: string): DerivedReferenceDTO | null {
    const row = c.prepare("SELECT r.*,r.id AS ref_id,a.kind,a.metadata_json FROM derived_refs r JOIN derived_artifacts a ON a.id=r.artifact_id WHERE a.id=? AND r.entry_id=? AND r.purpose=? AND r.generation=? AND r.grant_id=? AND r.prepared_id=? AND a.state='published' AND a.committed=1 AND a.kind NOT IN ('rgb','mask_work')").get(artifactId, permit.entryId, permit.purpose, permit.generation, permit.grantId, preparedId);
    return row ? refRow(row) : null;
  }
  const proposal = (p: RegionProposal): RegionProposal => ({ id: p.id, runId: p.runId, ordinal: p.ordinal, box: { x: p.box.x, y: p.box.y, width: p.box.width, height: p.box.height }, score: p.score });
  function workspace(permit: Permit, preparedId: string | null, runId: string | null): AnalysisWorkspaceDTO {
    if (!preparedId) return { prepared: null, media: [], machine: null };
    const { prepared: image, run } = reviewBasis(db, permit, preparedId, runId);
    const prepared = { id: image.id, entryId: image.entryId, encodedWidth: image.encodedWidth, encodedHeight: image.encodedHeight, uprightWidth: image.uprightWidth, uprightHeight: image.uprightHeight, orientation: image.orientation, sourceToUpright: image.sourceToUpright, analysisWidth: image.analysisWidth, analysisHeight: image.analysisHeight, uprightToAnalysis: image.uprightToAnalysis, preprocessingId: image.preprocessingId };
    const media = [image.previewId, image.thumbnailId].flatMap(id => { const ref = artifactRef(id, permit, image.id); return ref ? [ref] : []; });
    let machine: CropMachineDTO | ExclusionMachineDTO | null = null;
    if (run) {
      const common = { id: run.id, preparedId: run.preparedId, fingerprint: run.fingerprint, completeness: run.completeness, reasonCodes: [...run.reasonCodes] };
      if (permit.purpose === 'crop_review') machine = { ...common, faceRegions: run.faceRegions.map(p => ({ ...proposal(p), cropBox: defaultCrop(p.box, { width: image.uprightWidth, height: image.uprightHeight }), profileRef: null })) };
      else machine = { ...common, faceRegions: run.faceRegions.map(proposal), personRegions: run.personRegions.map(proposal), automaticMask: run.maskArtifactId ? artifactRef(run.maskArtifactId, permit, image.id) : null };
    }
    return { prepared, media, machine };
  }
  function renderStatus(permit: Permit, review: Row | undefined): RenderStatusDTO {
    if (!review) return { state: 'none', reviewId: null, revision: null, outputs: [] };
    const desired = c.prepare('SELECT * FROM desired_renders WHERE entry_id=? AND purpose=? AND generation=? AND grant_id=? AND review_id=? AND revision=?').get(permit.entryId, permit.purpose, permit.generation, permit.grantId, review.id, review.revision);
    const generation = c.prepare("SELECT id FROM render_generations WHERE entry_id=? AND purpose=? AND generation=? AND grant_id=? AND review_id=? AND revision=? AND state='ready' ORDER BY created_at DESC,rowid DESC LIMIT 1").get(permit.entryId, permit.purpose, permit.generation, permit.grantId, review.id, review.revision);
    const outputs = generation ? c.prepare('SELECT artifact_id,crop_id FROM render_generation_outputs WHERE generation_id=? ORDER BY rowid').all(generation.id).flatMap(row => {
      const media = artifactRef(String(row.artifact_id), permit, String(review.prepared_id));
      return media && media.reviewRevision === Number(review.revision) ? [{ cropId: row.crop_id === null ? null : String(row.crop_id), media }] : [];
    }) : [];
    return { state: generation ? 'ready' : desired ? desired.state as RenderStatusDTO['state'] : 'pending', reviewId: String(review.id), revision: Number(review.revision), outputs };
  }
  function entry(entryId: string, purpose: Permit['purpose']): EntryAnalysisReport {
    requireUuid(entryId, 'invalid_entry_id'); reviewTable(purpose);
    let permit: Permit;
    try { permit = authorizations.requirePermit(entryId, purpose); }
    catch (error) { if (error instanceof StudioError && [403, 410].includes(error.status)) return { entryId, status: 'denied', reasonCode: error.code }; throw error; }
    const review = currentReview(db, permit);
    const latestPrepared = c.prepare('SELECT p.id FROM prepared_images p JOIN prepared_uses u ON u.prepared_id=p.id WHERE p.entry_id=? AND u.purpose=? AND u.generation=? AND u.grant_id=? ORDER BY p.created_at DESC,p.rowid DESC LIMIT 1').get(entryId, purpose, permit.generation, permit.grantId);
    const latestRun = latestPrepared ? c.prepare('SELECT r.id FROM analysis_machine_runs r JOIN machine_run_uses u ON u.run_id=r.id WHERE r.entry_id=? AND r.prepared_id=? AND u.purpose=? AND u.generation=? AND u.grant_id=? ORDER BY r.created_at DESC,r.rowid DESC LIMIT 1').get(entryId, latestPrepared.id, purpose, permit.generation, permit.grantId) : undefined;
    const preparedId = review ? String(review.prepared_id) : latestPrepared ? String(latestPrepared.id) : null;
    const runId = review ? review.basis_run_id === null ? null : String(review.basis_run_id) : latestRun ? String(latestRun.id) : null;
    const selected = workspace(permit, preparedId, runId), render = renderStatus(permit, review);
    let current: CropReviewDTO | ExclusionReviewDTO | null = null;
    if (review) {
      const common = { id: String(review.id), revision: Number(review.revision), preparedId: String(review.prepared_id), basisRunId: review.basis_run_id === null ? null : String(review.basis_run_id), createdAt: Number(review.created_at) };
      if (purpose === 'crop_review') current = { ...common, crops: (JSON.parse(String(review.data_json)) as CropReviewSnapshot).crops.map(crop => ({ id: crop.id, proposalId: crop.proposalId, box: crop.box, disposition: crop.disposition, profileRef: crop.profileRef })) };
      else { const data = JSON.parse(String(review.data_json)) as ExclusionReviewSnapshot; current = { ...common, operations: data.operations, decision: data.decision, acknowledgeFullImage: data.acknowledgeFullImage, digest: data.digest }; }
    }
    const newest = latestPrepared && (String(latestPrepared.id) !== preparedId || (latestRun ? String(latestRun.id) : null) !== runId) ? workspace(permit, String(latestPrepared.id), latestRun ? String(latestRun.id) : null) : null;
    const history = c.prepare(`SELECT id,revision,prepared_id,basis_run_id,created_at FROM ${reviewTable(purpose)} WHERE entry_id=? AND generation=? AND grant_id=? ORDER BY revision DESC LIMIT 100`).all(entryId, permit.generation, permit.grantId).map(row => ({ id: String(row.id), revision: Number(row.revision), preparedId: String(row.prepared_id), basisRunId: row.basis_run_id === null ? null : String(row.basis_run_id), createdAt: Number(row.created_at) }));
    const reviewedMaskReady = purpose === 'exclusion_review' && current !== null && 'decision' in current && current.decision === 'reviewed' && current.acknowledgeFullImage && render.state === 'ready' && render.outputs.length === 1 && render.outputs[0].media.kind === 'effective_mask';
    const identities=purpose==='crop_review'?(groupIdentities?.().get(entryId)??[]).filter(face=>face.runId===runId&&face.preparedId===preparedId):[];
    const autoConfirmed = purpose === 'crop_review' && current === null && selected.machine?.completeness === 'proposed' && selected.machine.reasonCodes.length === 0 &&
      selected.machine.faceRegions.every(region=>identities.some(identity=>identity.regionId===region.id));
    return { entryId, status: 'available', purpose, ...selected, review: current, newest, render, history, reviewedMaskReady, autoConfirmed,
      ...(groupIdentities?{groupIdentities:identities}:{}) };
  }
  return {
    entry,
    job(id,after=0,limit=100) {
      requireUuid(id,'invalid_analysis_id');if(!Number.isSafeInteger(after)||after<0||!Number.isInteger(limit)||limit<1||limit>100)throw new StudioError(400,'invalid_page');
      const row=c.prepare('SELECT * FROM analysis_jobs WHERE id=?').get(id);if(!row)return null;
      const work=c.prepare("SELECT w.*,r.data_json FROM analysis_work_items w LEFT JOIN analysis_machine_runs r ON r.id=json_extract(w.checkpoint_json,'$.machineRunId') WHERE w.job_id=? AND w.ordinal>? ORDER BY w.ordinal LIMIT ?").all(id,after,limit+1);
      const outcomes=work.slice(0,limit).map(item=>{
        const checkpoint=JSON.parse(String(item.checkpoint_json)) as {preparedId?:string;completeness?:'proposed'|'incomplete'},machine=item.data_json?JSON.parse(String(item.data_json)) as {reasonCodes?:string[]}:null;
        const reasons=[...(item.reason_code?[String(item.reason_code)]:[]),...(machine?.reasonCodes??[])].filter(reason=>/^[a-z_]{1,64}$/.test(reason));
        return {entryId:String(item.entry_id),ordinal:Number(item.ordinal),state:String(item.state),prepared:!!checkpoint.preparedId,completeness:checkpoint.completeness??null,reasonCodes:[...new Set(reasons)].slice(0,16)};
      });
      return {...analysisJobFromRow(row),outcomes,nextOutcomeAfter:work.length>limit?outcomes.at(-1)!.ordinal:null};
    },
    entries(filter: EntryFilter, after, limit): EntryPage {
      if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new StudioError(400, 'invalid_page');
      if (Object.keys(filter).some(key => !['submissionId', 'projectId', 'photographerId', 'profileRef', 'reviewState', 'purpose', 'queue', 'search'].includes(key))) throw new StudioError(400, 'invalid_entry_filter');
      const purpose = filter.purpose ?? 'crop_review'; reviewTable(purpose);
      const grouped=purpose==='crop_review'?groupIdentities?.():undefined;
      if (filter.profileRef && purpose !== 'crop_review' || filter.reviewState !== undefined && !['pending', 'reviewed'].includes(filter.reviewState)) throw new StudioError(400, 'invalid_entry_filter');
      const clauses = ['e.rowid>?', "m.kind='image'"], params: Array<string | number> = [];
      for (const [key, table, column] of [['submissionId', 'submissions', 's.id'], ['projectId', 'projects', 's.project_id'], ['photographerId', 'photographers', 's.photographer_id']] as const) {
        const value = filter[key]; if (value !== undefined) { requireUuid(value, 'invalid_entry_filter'); if (!c.prepare(`SELECT 1 FROM ${table} WHERE id=?`).get(value)) throw new StudioError(400, 'invalid_entry_filter'); clauses.push(`${column}=?`); params.push(value); }
      }
      if (filter.profileRef !== undefined) {
        const ref = stableReference(filter.profileRef); if (!c.prepare("SELECT 1 FROM media_references WHERE kind='profile' AND ref=?").get(ref)) throw new StudioError(400, 'invalid_entry_filter');
        const matching=grouped?[...grouped].filter(([,faces])=>faces.some(face=>face.profileRef===ref)).map(([id])=>id):[];
        clauses.push("(EXISTS(SELECT 1 FROM crop_reviews cr JOIN pilot_purposes pp ON pp.entry_id=cr.entry_id AND pp.purpose='crop_review' AND pp.generation=cr.generation AND pp.grant_id=cr.grant_id, json_each(cr.data_json,'$.crops') x WHERE cr.entry_id=e.id AND pp.state='active' AND cr.revision=(SELECT MAX(v.revision) FROM crop_reviews v WHERE v.entry_id=cr.entry_id AND v.generation=cr.generation AND v.grant_id=cr.grant_id) AND json_extract(x.value,'$.profileRef')=? AND json_extract(x.value,'$.disposition')='accepted') OR e.id IN (SELECT value FROM json_each(?)))"); params.push(ref,JSON.stringify(matching));
      }
      if (filter.queue !== undefined || filter.search !== undefined) {
        const { progress, matches, matching } = reviewQueue(db,filter,purpose,now(),clauses.slice(1),params,after,limit,grouped);
        const items: EntryListItem[] = [];
        for (const row of matches.slice(0,limit)) {
          const report = entry(String(row.id),purpose);
          if (report.status === 'denied') continue;
          items.push({ entryId:report.entryId,status:'available',purpose,seq:Number(row.seq),
            submissionId:String(row.submission_id),projectId:String(row.project_id),photographerId:String(row.photographer_id),
            displayName:String(row.name),thumbnail:report.media.find(ref=>ref.kind==='thumbnail') ?? null,
            reviewState:row.reviewed || row.auto_confirmed?'reviewed':'pending',autoConfirmed:report.autoConfirmed,renderState:report.render.state,hasNewProposals:!!report.newest,
            hasPreview:!!row.prepared,attention:!!row.attention });
        }
        return {items,progress,matching,nextAfter:matches.length>limit?Number(matches[limit-1].seq):null};
      }
      const items: Array<{ cursor: number; item: EntryPage['items'][number] }> = []; let cursor = after, ended = false;
      while (items.length <= limit && !ended) {
        const rows = c.prepare(`SELECT e.rowid AS seq,e.id,e.data_json,j.submission_id,s.project_id,s.photographer_id FROM import_entries e JOIN media_refs m ON m.entry_id=e.id JOIN import_jobs j ON j.id=m.job_id JOIN submissions s ON s.id=j.submission_id WHERE ${clauses.join(' AND ')} ORDER BY e.rowid LIMIT 100`).all(cursor, ...params);
        ended = rows.length < 100;
        for (const row of rows) {
          cursor = Number(row.seq); const report = entry(String(row.id), purpose);
          if (report.status === 'denied') { if (!filter.profileRef && !filter.reviewState) items.push({ cursor, item: report }); }
          else {
            const reviewState = report.autoConfirmed || report.review && (!('decision' in report.review) || report.review.decision === 'reviewed') ? 'reviewed' : 'pending';
            if (filter.reviewState && filter.reviewState !== reviewState) continue;
            const data = JSON.parse(String(row.data_json)) as { displayPath?: string; header?: { name?: string } };
            const item: EntryListItem = { entryId: report.entryId, status: 'available', purpose, seq: cursor, submissionId: String(row.submission_id), projectId: String(row.project_id), photographerId: String(row.photographer_id), displayName: data.displayPath ?? data.header?.name ?? 'Image', thumbnail: report.media.find(ref => ref.kind === 'thumbnail') ?? null, reviewState, autoConfirmed:report.autoConfirmed, renderState: report.render.state, hasNewProposals: report.newest !== null };
            items.push({ cursor, item });
          }
          if (items.length > limit) break;
        }
      }
      return { items: items.slice(0, limit).map(value => value.item), nextAfter: items.length > limit ? items[limit - 1].cursor : null };
    },
  };
}
