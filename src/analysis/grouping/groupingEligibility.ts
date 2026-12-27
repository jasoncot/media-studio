import { randomUUID } from 'node:crypto';
import type { StudioDatabase } from '../../storage/storageTypes';
import { StudioError } from '../../errors';
import { requireUuid } from '../../submissions/validation';
import type { MachineRun } from '../../../shared/analysisDtos';
import { actionDigest, readAction, recordAnalysisAction } from '../analysisActions';

export type GroupingScope = 'selected_faces' | 'all_visible_faces';
export type FaceEligibility = 'eligible' | 'ineligible';

export function createGroupingEligibility({ db, now }: { db: StudioDatabase; now: () => number }) {
  const c = db.connection;
  function evidence(value: string): string {
    if (typeof value !== 'string' || !value.trim() || value.length > 512 || [...value].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127))
      throw new StudioError(400, 'invalid_grouping_evidence');
    return value.trim();
  }
  function liveEntry(entryId: string): boolean {
    return !!c.prepare(`SELECT 1 FROM media_refs m JOIN import_jobs j ON j.id=m.job_id
      JOIN media_blobs b ON b.sha256=m.sha256 WHERE m.entry_id=? AND m.kind='image'
      AND b.physical_state='live' AND j.state IN ('completed','completed_with_issues')
      AND NOT EXISTS(SELECT 1 FROM media_withdrawals w WHERE w.submission_id=j.submission_id)
      LIMIT 1`).get(entryId);
  }
  function currentFace(entryId: string, regionId: string, runId?: string): string {
    const row = c.prepare(`SELECT r.id,r.data_json FROM analysis_machine_runs r
      JOIN machine_run_uses u ON u.run_id=r.id
      JOIN pilot_purposes pp ON pp.entry_id=r.entry_id AND pp.purpose=u.purpose
        AND pp.generation=u.generation AND pp.grant_id=u.grant_id
      JOIN pilot_grants pg ON pg.id=pp.grant_id
      WHERE r.entry_id=? AND u.purpose='crop_review' AND pp.state='active'
        AND (pg.expires_at IS NULL OR pg.expires_at>?)
        AND r.prepared_id=(SELECT p.id FROM prepared_images p JOIN prepared_uses pu ON pu.prepared_id=p.id
          WHERE p.entry_id=r.entry_id AND pu.purpose='crop_review' AND pu.generation=pp.generation
            AND pu.grant_id=pp.grant_id ORDER BY p.created_at DESC,p.rowid DESC LIMIT 1)
      ORDER BY r.created_at DESC,r.rowid DESC LIMIT 1`).get(entryId, now());
    if (!row || runId && row.id !== runId ||
      !(JSON.parse(String(row.data_json)) as MachineRun).faceRegions.some(face => face.id === regionId))
      throw new StudioError(403, 'grouping_not_authorized');
    return String(row.id);
  }
  function activeGrant(entryId: string) {
    const row = c.prepare("SELECT * FROM grouping_grants WHERE entry_id=? AND state='active'").get(entryId);
    if (!row || !liveEntry(entryId)) throw new StudioError(403, 'grouping_not_authorized');
    return row;
  }
  return {
    grant(entryId: string, evidenceRef: string, scope: GroupingScope, key: string = randomUUID()) {
      requireUuid(entryId, 'invalid_entry_id');
      requireUuid(key, 'invalid_idempotency_key');
      if (scope !== 'selected_faces' && scope !== 'all_visible_faces') throw new StudioError(400, 'invalid_grouping_scope');
      const ref = evidence(evidenceRef);
      const digest = actionDigest('grouping_grant', { entryId, evidenceRef: ref, scope });
      return db.transaction(() => {
        const replay = readAction<{ grantId: string; generation: number; replayed: boolean }>(db, key, 'grouping_grant', digest);
        if (replay) return { ...replay, replayed: true };
        if (!liveEntry(entryId)) throw new StudioError(403, 'grouping_not_authorized');
        if (c.prepare("SELECT 1 FROM grouping_grants WHERE entry_id=? AND state='active'").get(entryId))
          throw new StudioError(409, 'grouping_grant_overlap');
        const generation = Number(c.prepare('SELECT COALESCE(MAX(generation),0)+1 AS n FROM grouping_grants WHERE entry_id=?').get(entryId)?.n);
        const id = randomUUID();
        c.prepare("INSERT INTO grouping_grants VALUES(?,?,?,?,?,'active',?)").run(id, entryId, generation, ref, scope, now());
        const result = { grantId: id, generation, replayed: false };
        recordAnalysisAction(db, key, 'grouping_grant', digest, result, { entryId });
        return result;
      });
    },
    mark(entryId: string, runId: string, regionId: string, state: FaceEligibility, evidenceRef: string, key: string = randomUUID()) {
      requireUuid(entryId, 'invalid_entry_id'); requireUuid(runId, 'invalid_run_id'); requireUuid(regionId, 'invalid_region_id');
      requireUuid(key, 'invalid_idempotency_key');
      if (state !== 'eligible' && state !== 'ineligible') throw new StudioError(400, 'invalid_grouping_decision');
      const ref = evidence(evidenceRef);
      const digest = actionDigest('grouping_face_decision', { entryId, runId, regionId, state, evidenceRef: ref });
      return db.transaction(() => {
        const replay = readAction<{ decisionId: string; replayed: boolean }>(db, key, 'grouping_face_decision', digest);
        if (replay) return { ...replay, replayed: true };
        const grant = activeGrant(entryId);
        currentFace(entryId, regionId, runId);
        const id = randomUUID();
        c.prepare('INSERT INTO grouping_face_decisions VALUES(?,?,?,?,?,?,?)').run(id, grant.id, runId, regionId, state, ref, now());
        const result = { decisionId: id, replayed: false };
        recordAnalysisAction(db, key, 'grouping_face_decision', digest, result, { entryId });
        return result;
      });
    },
    require(entryId: string, regionId: string) {
      requireUuid(entryId, 'invalid_entry_id'); requireUuid(regionId, 'invalid_region_id');
      const grant = activeGrant(entryId), runId = currentFace(entryId, regionId);
      const decision = c.prepare('SELECT state,evidence_ref FROM grouping_face_decisions WHERE grant_id=? AND run_id=? AND region_id=? ORDER BY created_at DESC,rowid DESC LIMIT 1').get(grant.id, runId, regionId);
      if (decision ? decision.state !== 'eligible' : grant.scope !== 'all_visible_faces')
        throw new StudioError(403, 'grouping_not_authorized');
      return { entryId, regionId, runId, grantId: String(grant.id), generation: Number(grant.generation), evidenceRef: String(decision?.evidence_ref ?? grant.evidence_ref) };
    },
    revoke(entryId: string, key: string = randomUUID()) {
      requireUuid(entryId, 'invalid_entry_id');
      requireUuid(key, 'invalid_idempotency_key');
      const digest = actionDigest('grouping_revoke', { entryId });
      return db.transaction(() => {
        const replay = readAction<{ ended: boolean; replayed: boolean }>(db, key, 'grouping_revoke', digest);
        if (replay) return { ...replay, replayed: true };
        const ended = c.prepare("UPDATE grouping_grants SET state='ended' WHERE entry_id=? AND state='active'").run(entryId).changes > 0;
        const result = { ended, replayed: false };
        recordAnalysisAction(db, key, 'grouping_revoke', digest, result, { entryId });
        return result;
      });
    }
  };
}
