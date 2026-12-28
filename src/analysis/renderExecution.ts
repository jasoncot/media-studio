import type { CropChange, MachineRun, MaskOperation, PreparedImage, Purpose } from '../../shared/analysisDtos';
import { StudioError } from '../errors';
import type { AnalysisAttempt, ArtifactUse, RenderTarget, StagedGeneration } from './analysisTypes';
import type { AnalysisExecutionDeps } from './analysisExecution';

export interface SavedCrop extends Omit<CropChange, 'regionId'> { id: string }
export interface CropReviewSnapshot { crops: SavedCrop[] }
export interface ExclusionReviewSnapshot { operations: MaskOperation[]; draftId: string; digest: string; decision: 'draft' | 'needs_review' | 'reviewed'; acknowledgeFullImage: boolean }
interface RenderSettings { reviewId: string; revision: number; purpose: Purpose; generationId: string }
export async function executeRenderEntry(deps: AnalysisExecutionDeps, attempt: AnalysisAttempt, signal: AbortSignal): Promise<void> {
  const { db, journal, derived, workers } = deps, c = db.connection;
  const settings = JSON.parse(String(c.prepare('SELECT settings_json FROM analysis_jobs WHERE id=?').get(attempt.jobId)!.settings_json)) as RenderSettings;
  const permit = attempt.permits.find(p => p.purpose === settings.purpose);
  if (!permit || attempt.permits.length !== 1) throw new StudioError(409, 'render_stale_review');
  const table = settings.purpose === 'crop_review' ? 'crop_reviews' : 'exclusion_reviews';
  const row = c.prepare(`SELECT * FROM ${table} WHERE id=? AND entry_id=? AND revision=? AND generation=? AND grant_id=?`).get(settings.reviewId, attempt.entryId, settings.revision, permit.generation, permit.grantId);
  if (!row || !c.prepare('SELECT 1 FROM prepared_uses WHERE prepared_id=? AND entry_id=? AND purpose=? AND generation=? AND grant_id=?').get(row.prepared_id, attempt.entryId, permit.purpose, permit.generation, permit.grantId)) throw new StudioError(409, 'render_stale_review');
  const preparedRow = c.prepare('SELECT data_json FROM prepared_images WHERE id=? AND entry_id=?').get(row.prepared_id, attempt.entryId);
  if (!preparedRow) throw new StudioError(409, 'prepared_image_conflict');
  const prepared = JSON.parse(String(preparedRow.data_json)) as PreparedImage;
  const owner = { jobId: attempt.jobId, attemptId: attempt.id, entryId: attempt.entryId };
  let generation: StagedGeneration, bindings: Array<{ artifactId: string; cropId: string | null }>;
  if (settings.purpose === 'crop_review') {
    const snapshot = JSON.parse(String(row.data_json)) as CropReviewSnapshot;
    const targets: RenderTarget[] = snapshot.crops.filter(crop => crop.disposition === 'accepted').map(crop => {
      if (!crop.box) throw new StudioError(422, 'invalid_crop_geometry');
      return { purpose: 'crop_review', generation: permit.generation, reviewId: settings.reviewId, reviewRevision: settings.revision, cropId: crop.id, box: crop.box };
    });
    generation = await workers.render(attempt, prepared, targets, signal);
    if (!generation.cropArtifacts || generation.cropArtifacts.length !== targets.length || generation.artifacts.length !== targets.length || new Set(generation.cropArtifacts.map(item => item.cropId)).size !== targets.length || new Set(generation.cropArtifacts.map(item => item.artifactId)).size !== targets.length) throw new StudioError(422, 'unexpected_analysis_output');
    bindings = generation.cropArtifacts.map(binding => {
      if (!targets.some(target => target.cropId === binding.cropId) || !generation.artifacts.some(artifact => artifact.id === binding.artifactId && artifact.kind === 'crop_preview')) throw new StudioError(422, 'unexpected_analysis_output');
      return binding;
    });
  } else {
    const snapshot = JSON.parse(String(row.data_json)) as ExclusionReviewSnapshot;
    let mask = null;
    if (row.basis_run_id !== null) {
      const machineRow = c.prepare('SELECT r.data_json FROM analysis_machine_runs r JOIN machine_run_uses u ON u.run_id=r.id WHERE r.id=? AND r.entry_id=? AND r.prepared_id=? AND u.purpose=? AND u.generation=? AND u.grant_id=?').get(row.basis_run_id, attempt.entryId, prepared.id, permit.purpose, permit.generation, permit.grantId);
      if (!machineRow) throw new StudioError(409, 'render_stale_review');
      const machine = JSON.parse(String(machineRow.data_json)) as MachineRun;
      if (machine.maskArtifactId) mask = await derived.withInput(machine.maskArtifactId, owner, 'exclusion_review', input => Promise.resolve(input));
    }
    generation = await workers.raster(attempt, prepared, mask, { draftId: snapshot.draftId, entryId: attempt.entryId, preparedId: prepared.id, basisRunId: row.basis_run_id === null ? null : String(row.basis_run_id), baseReviewRevision: settings.revision - 1, operations: snapshot.operations, digest: snapshot.digest }, signal);
    if (generation.artifacts.length !== 1 || generation.artifacts[0].kind !== 'effective_mask') throw new StudioError(422, 'unexpected_analysis_output');
    bindings = [{ artifactId: generation.artifacts[0].id, cropId: null }];
  }
  const uses: ArtifactUse[] = bindings.map(binding => ({ artifactId: binding.artifactId, permit, preparedId: prepared.id, reviewId: settings.reviewId, reviewRevision: settings.revision }));
  function commit(): undefined {
    signal.throwIfAborted(); journal.attempt(attempt.id);
    const desired = c.prepare('SELECT * FROM desired_renders WHERE entry_id=? AND purpose=?').get(attempt.entryId, permit!.purpose);
    if (!desired || desired.job_id !== attempt.jobId || desired.review_id !== settings.reviewId || Number(desired.revision) !== settings.revision || Number(desired.generation) !== permit!.generation || desired.grant_id !== permit!.grantId) throw new StudioError(409, 'render_stale_review');
    if (journal.workers(attempt.jobId,true).some(run=>run.attemptId===attempt.id)) throw new StudioError(503, 'worker_stop_unconfirmed');
    for (const binding of bindings) c.prepare('INSERT INTO render_generation_outputs VALUES(?,?,?)').run(settings.generationId, binding.artifactId, binding.cropId);
    c.prepare("UPDATE render_generations SET state='superseded' WHERE entry_id=? AND purpose=? AND state='ready'").run(attempt.entryId, permit!.purpose);
    c.prepare("UPDATE render_generations SET state='ready' WHERE id=? AND job_id=?").run(settings.generationId, attempt.jobId);
    c.prepare("UPDATE desired_renders SET state='ready' WHERE entry_id=? AND purpose=? AND job_id=?").run(attempt.entryId, permit!.purpose, attempt.jobId);
    c.prepare('UPDATE analysis_work_items SET checkpoint_json=? WHERE id=?').run(JSON.stringify({ preparedId: prepared.id, completed: true, manual: true }), attempt.workItemId);
    return undefined;
  }
  if (uses.length) await derived.publish(owner, uses, commit); else db.transaction(commit);
}
