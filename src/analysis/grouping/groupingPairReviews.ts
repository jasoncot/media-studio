import { randomUUID } from 'node:crypto';
import type { StudioDatabase } from '../../storage/storageTypes';
import { StudioError } from '../../errors';
import { requireUuid } from '../../submissions/validation';
import { actionDigest, readAction, recordAnalysisAction } from '../analysisActions';
import type { createGroupingEligibility } from './groupingEligibility';
import type { AnalysisReports } from '../analysisTypes';
import type { DerivedReferenceDTO } from '../../../shared/analysisDtos';

export interface FaceKey { entryId: string; regionId: string; reviewId: string; cropId: string; grantId: string }
export type PairDecision = 'same' | 'different' | 'unsure';
interface PairFace extends FaceKey { preview: DerivedReferenceDTO }

export function createGroupingPairReviews({ db, eligibility, now }: {
  db: StudioDatabase; eligibility: ReturnType<typeof createGroupingEligibility>; now: () => number
}) {
  const c = db.connection;
  function pair(first: FaceKey, second: FaceKey) {
    for (const face of [first, second]) {
      requireUuid(face.entryId, 'invalid_entry_id');
      requireUuid(face.regionId, 'invalid_region_id');
      requireUuid(face.reviewId, 'invalid_review_id');
      requireUuid(face.cropId, 'invalid_crop_id');
      requireUuid(face.grantId, 'invalid_grant_id');
    }
    const a = `${first.entryId}:${first.regionId}`, b = `${second.entryId}:${second.regionId}`;
    if (a === b) throw new StudioError(400, 'same_face_pair');
    const ordered = a < b ? [first, second] : [second, first];
    return { first: ordered[0], second: ordered[1] };
  }
  function currentFace(face: FaceKey) {
    for (const field of [face.entryId, face.regionId, face.reviewId, face.cropId, face.grantId]) requireUuid(field, 'invalid_face_pair');
    const scoped = eligibility.require(face.entryId, face.regionId);
    if (scoped.grantId !== face.grantId) throw new StudioError(409, 'face_pair_stale');
    const confirmed = c.prepare(`SELECT 1 FROM crop_reviews cr
        JOIN pilot_purposes pp ON pp.entry_id=cr.entry_id AND pp.purpose='crop_review'
          AND pp.generation=cr.generation AND pp.grant_id=cr.grant_id
        WHERE cr.id=? AND cr.entry_id=? AND cr.basis_run_id=? AND pp.state='active'
          AND cr.revision=(SELECT MAX(v.revision) FROM crop_reviews v
            WHERE v.entry_id=cr.entry_id AND v.generation=cr.generation AND v.grant_id=cr.grant_id)
          AND EXISTS(SELECT 1 FROM json_each(cr.data_json,'$.crops') crop
            WHERE json_extract(crop.value,'$.id')=?
              AND json_extract(crop.value,'$.proposalId')=?
              AND json_extract(crop.value,'$.disposition')='accepted')`).get(face.reviewId, face.entryId, scoped.runId, face.cropId, face.regionId);
    if (!confirmed) throw new StudioError(409, 'face_pair_not_confirmed');
    return scoped;
  }
  function current(first: FaceKey, second: FaceKey) {
    const ordered = pair(first, second);
    return { first: currentFace(ordered.first), second: currentFace(ordered.second) };
  }
  return {
    preview(face: FaceKey, reports: Pick<AnalysisReports, 'entry'>): DerivedReferenceDTO {
      currentFace(face);
      const report = reports.entry(face.entryId, 'crop_review');
      if (report.status !== 'available' || !report.review || !('crops' in report.review) || report.review.id !== face.reviewId)
        throw new StudioError(409, 'face_pair_not_confirmed');
      const media = report.render.outputs.find(output => output.cropId === face.cropId)?.media;
      if (!media || media.kind !== 'crop_preview') throw new StudioError(409, 'face_pair_preview_unavailable');
      return media;
    },
    next(reports: Pick<AnalysisReports, 'entry'>): { first: PairFace; second: PairFace } | null {
      const rows = c.prepare(`SELECT DISTINCT g.entry_id FROM grouping_grants g
        JOIN crop_reviews cr ON cr.entry_id=g.entry_id
        JOIN pilot_purposes pp ON pp.entry_id=cr.entry_id AND pp.purpose='crop_review'
          AND pp.generation=cr.generation AND pp.grant_id=cr.grant_id
        WHERE g.state='active' AND pp.state='active'
          AND cr.revision=(SELECT MAX(v.revision) FROM crop_reviews v
            WHERE v.entry_id=cr.entry_id AND v.generation=cr.generation AND v.grant_id=cr.grant_id)
          AND EXISTS(SELECT 1 FROM json_each(cr.data_json,'$.crops') crop
            WHERE json_extract(crop.value,'$.proposalId') IS NOT NULL
              AND json_extract(crop.value,'$.disposition')='accepted')
        ORDER BY RANDOM() LIMIT 64`).all();
      const faces: PairFace[] = [];
      for (const row of rows) {
        if (faces.length >= 12) break;
        const report = reports.entry(String(row.entry_id), 'crop_review');
        if (report.status !== 'available' || !report.prepared || !report.review || !('crops' in report.review)) continue;
        let fromEntry = 0;
        const crops = [...report.review.crops];
        for (let index = crops.length - 1; index > 0; index--) {
          const swap = Math.floor(Math.random() * (index + 1));
          [crops[index], crops[swap]] = [crops[swap], crops[index]];
        }
        for (const crop of crops) {
          if (faces.length >= 12) break;
          if (fromEntry >= 2) break;
          if (crop.disposition !== 'accepted' || !crop.proposalId || !crop.box) continue;
          const preview = report.render.outputs.find(output => output.cropId === crop.id)?.media;
          if (!preview || preview.kind !== 'crop_preview') continue;
          let grantId: string;
          try { grantId = eligibility.require(report.entryId, crop.proposalId).grantId; }
          catch (error) { if (error instanceof StudioError && error.code === 'grouping_not_authorized') continue; throw error; }
          faces.push({ entryId: report.entryId, regionId: crop.proposalId, reviewId: report.review.id, cropId: crop.id, grantId, preview });
          fromEntry++;
        }
      }
      for (const crossEntry of [true, false]) for (let i = 0; i < faces.length; i++) for (let j = i + 1; j < faces.length; j++) {
        if ((faces[i].entryId !== faces[j].entryId) !== crossEntry) continue;
        if (!this.latest(faces[i], faces[j])) return { first: faces[i], second: faces[j] };
      }
      return null;
    },
    record(first: FaceKey, second: FaceKey, decision: PairDecision, key: string) {
      requireUuid(key, 'invalid_idempotency_key');
      if (decision !== 'same' && decision !== 'different' && decision !== 'unsure') throw new StudioError(400, 'invalid_pair_decision');
      const ordered = pair(first, second);
      const digest = actionDigest('grouping_pair_review', { ...ordered, decision });
      return db.transaction(() => {
        const scoped = current(ordered.first, ordered.second);
        const replay = readAction<{ id: string; replayed: boolean }>(db, key, 'grouping_pair_review', digest);
        if (replay) {
          const existing = c.prepare(`SELECT 1 FROM grouping_pair_reviews WHERE id=?
            AND first_grant_id=? AND second_grant_id=? AND first_review_id=? AND second_review_id=?
            AND first_crop_id=? AND second_crop_id=?`).get(replay.id, scoped.first.grantId, scoped.second.grantId,
            ordered.first.reviewId, ordered.second.reviewId, ordered.first.cropId, ordered.second.cropId);
          if (!existing) throw new StudioError(409, 'face_pair_stale');
          return { ...replay, replayed: true };
        }
        const id = randomUUID();
        c.prepare(`INSERT INTO grouping_pair_reviews(id,first_entry_id,first_region_id,first_run_id,first_grant_id,first_review_id,first_crop_id,
          second_entry_id,second_region_id,second_run_id,second_grant_id,second_review_id,second_crop_id,decision,created_at)
          VALUES(?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)`).run(
          id, scoped.first.entryId, scoped.first.regionId, scoped.first.runId, scoped.first.grantId, ordered.first.reviewId, ordered.first.cropId,
          scoped.second.entryId, scoped.second.regionId, scoped.second.runId, scoped.second.grantId, ordered.second.reviewId, ordered.second.cropId, decision, now()
        );
        const result = { id, replayed: false };
        recordAnalysisAction(db, key, 'grouping_pair_review', digest, result);
        return result;
      });
    },
    latest(first: FaceKey, second: FaceKey) {
      const ordered = pair(first, second);
      const scoped = current(first, second);
      const row = c.prepare(`SELECT id,decision,created_at FROM grouping_pair_reviews
        WHERE first_entry_id=? AND first_region_id=? AND first_run_id=? AND first_grant_id=? AND first_review_id=? AND first_crop_id=?
          AND second_entry_id=? AND second_region_id=? AND second_run_id=? AND second_grant_id=? AND second_review_id=? AND second_crop_id=?
        ORDER BY created_at DESC,rowid DESC LIMIT 1`).get(
          scoped.first.entryId, scoped.first.regionId, scoped.first.runId, scoped.first.grantId, ordered.first.reviewId, ordered.first.cropId,
          scoped.second.entryId, scoped.second.regionId, scoped.second.runId, scoped.second.grantId, ordered.second.reviewId, ordered.second.cropId
        );
      return row ? { id: String(row.id), decision: row.decision as PairDecision, createdAt: Number(row.created_at) } : null;
    }
  };
}
