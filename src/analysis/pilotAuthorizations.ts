import { randomUUID } from 'node:crypto';
import type { GrantReceipt, GrantSummary, InvalidationReceipt, PilotGrantInput, Purpose, RevocationInput } from '../../shared/analysisDtos';
import { StudioError } from '../errors';
import type { StudioDatabase } from '../storage/storageTypes';
import { requireUuid } from '../submissions/validation';
import { actionDigest, readAction, recordAnalysisAction } from './analysisActions';
import type { Permit, PilotAuthorizations } from './analysisTypes';

export function parsePurposes(value: unknown): Purpose[] {
  if (!Array.isArray(value) || value.length < 1 || value.length > 2 || new Set(value).size !== value.length || value.some(p => p !== 'crop_review' && p !== 'exclusion_review')) throw new StudioError(400, 'invalid_purposes');
  return (value as Purpose[]).slice().sort();
}
export function parseEntrySelection(value: unknown): string[] | null {
  if (value === null) return null;
  if (!Array.isArray(value) || value.length < 1 || value.length > 100 || new Set(value).size !== value.length) throw new StudioError(400, 'invalid_entry_selection');
  return value.map(id => requireUuid(id, 'invalid_entry_id')).sort();
}
export function createPilotAuthorizations({ db, now }: { db: StudioDatabase; now: () => number }): PilotAuthorizations {
  const c = db.connection;
  function eligible(entryId: string, submissionId?: string): boolean {
    return !!c.prepare(`SELECT r.id FROM media_refs r JOIN import_jobs j ON j.id=r.job_id JOIN media_blobs b ON b.sha256=r.sha256
      WHERE r.entry_id=? AND r.kind='image' AND b.physical_state='live' AND j.state IN ('completed','completed_with_issues')
      AND (? IS NULL OR j.submission_id=?) AND NOT EXISTS(SELECT 1 FROM media_withdrawals w WHERE w.submission_id=j.submission_id)`)
      .get(entryId, submissionId ?? null, submissionId ?? null);
  }
  function requirePermit(entryId: string, purpose: Purpose): Permit {
    requireUuid(entryId, 'invalid_entry_id');
    if (purpose !== 'crop_review' && purpose !== 'exclusion_review') throw new StudioError(400, 'invalid_purpose');
    const row = c.prepare(`SELECT p.generation,p.grant_id FROM pilot_purposes p JOIN pilot_grants g ON g.id=p.grant_id
      WHERE p.entry_id=? AND p.purpose=? AND p.state='active' AND (g.expires_at IS NULL OR g.expires_at>?)`).get(entryId, purpose, now());
    if (!row || !eligible(entryId)) throw new StudioError(403, 'purpose_not_authorized');
    return { entryId, purpose, generation: Number(row.generation), grantId: String(row.grant_id) };
  }
  // Called only within the caller's transaction. Old generation remains the cleanup target.
  function end(grantId: string, rows: Array<{ entry_id: string; purpose: Purpose; generation: number }>, reason: string): InvalidationReceipt {
    const id = randomUUID();
    c.prepare('INSERT INTO analysis_invalidation_groups(id,grant_id,created_at) VALUES(?,?,?)').run(id, grantId, now());
    for (const row of rows) {
      c.prepare("UPDATE pilot_purposes SET state='ended',generation=generation+1 WHERE entry_id=? AND purpose=? AND grant_id=? AND generation=? AND state='active'")
        .run(row.entry_id, row.purpose, grantId, row.generation);
      c.prepare("INSERT INTO analysis_invalidations(id,group_id,entry_id,purpose,generation,reason,state,created_at) VALUES(?,?,?,?,?,?,'pending',?)")
        .run(randomUUID(), id, row.entry_id, row.purpose, row.generation, reason, now());
    }
    c.prepare('UPDATE pilot_grants SET revision=revision+1 WHERE id=?').run(grantId);
    const revision = Number(c.prepare('SELECT revision FROM pilot_grants WHERE id=?').get(grantId)!.revision);
    c.prepare('INSERT INTO pilot_grant_revisions VALUES(?,?,?,?,?)').run(grantId, revision, reason, JSON.stringify(rows), now());
    return { id, grantId, cleanupPending: rows.length > 0, replayed: false };
  }
  function activeRows(grantId: string): Array<{ entry_id: string; purpose: Purpose; generation: number }> {
    return c.prepare("SELECT entry_id,purpose,generation FROM pilot_purposes WHERE grant_id=? AND state='active' ORDER BY entry_id,purpose").all(grantId)
      .map(row => ({ entry_id: String(row.entry_id), purpose: row.purpose as Purpose, generation: Number(row.generation) }));
  }
  return {
    list(submissionId,after=0,limit=100) {
      requireUuid(submissionId,'invalid_submission_id');
      if(!Number.isSafeInteger(after)||after<0||!Number.isSafeInteger(limit)||limit<1||limit>100)throw new StudioError(400,'invalid_page');
      const rows=c.prepare('SELECT rowid AS seq,* FROM pilot_grants WHERE studio_id=? AND submission_id=? AND rowid>? ORDER BY rowid LIMIT ?').all(db.studioId,submissionId,after,limit+1);
      const items:GrantSummary[]=rows.slice(0,limit).map(row=>{
        const scope=c.prepare("SELECT purpose,COUNT(*) AS n FROM pilot_purposes WHERE grant_id=? AND state='active' GROUP BY purpose ORDER BY purpose").all(row.id).map(value=>({purpose:value.purpose as Purpose,entryCount:Number(value.n)}));
        const expiresAt=row.expires_at===null?null:Number(row.expires_at);
        return {grantId:String(row.id),seq:Number(row.seq),submissionId,revision:Number(row.revision),evidenceRef:String(row.evidence_ref),materialKind:row.material_kind as GrantSummary['materialKind'],expiresAt,createdAt:Number(row.created_at),status:!scope.length?'ended':expiresAt!==null&&expiresAt<=now()?'expired':'active',totalEntryCount:Number(c.prepare("SELECT COUNT(DISTINCT entry_id) AS n FROM pilot_purposes WHERE grant_id=? AND state='active'").get(row.id)?.n),scope};
      });
      return {items,nextAfter:rows.length>limit?items.at(-1)!.seq:null};
    },
    requirePermit,
    assertCurrent(permit: Permit): void {
      const current = requirePermit(permit.entryId, permit.purpose);
      if (current.generation !== permit.generation || current.grantId !== permit.grantId) throw new StudioError(403, 'purpose_not_authorized');
    },
    grant(input: PilotGrantInput, key: string): GrantReceipt {
      requireUuid(key, 'invalid_idempotency_key'); requireUuid(input.submissionId, 'invalid_submission_id');
      const purposes = parsePurposes(input.purposes), entryIds = parseEntrySelection(input.entryIds);
      if (typeof input.evidenceRef !== 'string' || !input.evidenceRef.trim() || input.evidenceRef.length > 512 || [...input.evidenceRef].some(char => char.charCodeAt(0) < 32 || char.charCodeAt(0) === 127)) throw new StudioError(400, 'invalid_pilot_evidence');
      if (input.materialKind !== 'synthetic' && input.materialKind !== 'authorized_pilot') throw new StudioError(400, 'invalid_material_kind');
      if (input.expiresAt !== null && (!Number.isSafeInteger(input.expiresAt) || input.expiresAt <= now())) throw new StudioError(400, 'invalid_grant_expiry');
      const normalized = { ...input, purposes, entryIds, evidenceRef: input.evidenceRef.trim() };
      const digest = actionDigest('pilot_grant', normalized);
      return db.transaction(() => {
        const replay = readAction<GrantReceipt>(db, key, 'pilot_grant', digest);
        if (replay) return { ...replay, replayed: true };
        const job = c.prepare('SELECT id,state FROM import_jobs WHERE submission_id=?').get(input.submissionId);
        if (!job || !['completed', 'completed_with_issues'].includes(String(job.state)) || c.prepare('SELECT 1 FROM media_withdrawals WHERE submission_id=?').get(input.submissionId)) throw new StudioError(409, 'submission_not_eligible');
        const selected = entryIds ?? c.prepare("SELECT entry_id FROM media_refs WHERE job_id=? AND kind='image' ORDER BY entry_id").all(String(job.id)).map(row => String(row.entry_id));
        if (!selected.length) throw new StudioError(409, 'submission_not_eligible');
        for (const entryId of selected) if (!eligible(entryId, input.submissionId)) throw new StudioError(409, 'entry_not_eligible');
        // Finish expired grants before replacing their slots, durably retaining cleanup ownership.
        const expired = new Set<string>();
        for (const entryId of selected) for (const purpose of purposes) {
          const old = c.prepare(`SELECT p.state,g.id,g.expires_at FROM pilot_purposes p JOIN pilot_grants g ON g.id=p.grant_id WHERE p.entry_id=? AND p.purpose=?`).get(entryId, purpose);
          if (old?.state !== 'active') continue;
          if (old.expires_at === null || Number(old.expires_at) > now()) throw new StudioError(409, 'purpose_grant_overlap');
          expired.add(String(old.id));
        }
        for (const id of expired) end(id, activeRows(id), 'expired');
        const grantId = randomUUID();
        c.prepare('INSERT INTO pilot_grants VALUES(?,?,?,?,?,?,?,?)').run(grantId, input.submissionId, normalized.evidenceRef, input.materialKind, input.expiresAt, 1, now(), db.studioId);
        for (const entryId of selected) for (const purpose of purposes) {
          c.prepare(`INSERT INTO pilot_purposes(entry_id,purpose,grant_id,generation,state) VALUES(?,?,?,1,'active')
            ON CONFLICT(entry_id,purpose) DO UPDATE SET grant_id=excluded.grant_id,generation=pilot_purposes.generation+1,state='active'`).run(entryId, purpose, grantId);
        }
        c.prepare('INSERT INTO pilot_grant_revisions VALUES(?,?,?,?,?)').run(grantId, 1, 'granted', JSON.stringify({ entryIds: selected, purposes }), now());
        const receipt: GrantReceipt = { grantId, revision: 1, replayed: false };
        recordAnalysisAction(db, key, 'pilot_grant', digest, receipt);
        return receipt;
      });
    },
    revoke(grantId: string, input: RevocationInput, key: string): InvalidationReceipt {
      requireUuid(grantId, 'invalid_grant_id'); requireUuid(key, 'invalid_idempotency_key');
      const purposes = parsePurposes(input.purposes), entryIds = parseEntrySelection(input.entryIds);
      if (!Number.isSafeInteger(input.expectedRevision) || input.expectedRevision < 1) throw new StudioError(400, 'invalid_revision');
      const digest = actionDigest('pilot_revoke', { grantId, ...input, purposes, entryIds });
      return db.transaction(() => {
        const replay = readAction<InvalidationReceipt>(db, key, 'pilot_revoke', digest);
        if (replay) return { ...replay, replayed: true };
        const grant = c.prepare('SELECT revision FROM pilot_grants WHERE id=?').get(grantId);
        if (!grant) throw new StudioError(404, 'grant_not_found');
        if (grant.revision !== input.expectedRevision) throw new StudioError(409, 'grant_revision_conflict');
        const rows = activeRows(grantId).filter(row => purposes.includes(row.purpose) && (entryIds === null || entryIds.includes(row.entry_id)));
        if (!rows.length || (entryIds !== null && entryIds.some(id => !rows.some(row => row.entry_id === id)))) throw new StudioError(409, 'grant_scope_conflict');
        const receipt = end(grantId, rows, 'revoked');
        recordAnalysisAction(db, key, 'pilot_revoke', digest, receipt);
        return receipt;
      });
    },
    expire(): InvalidationReceipt[] {
      return db.transaction(() => c.prepare(`SELECT DISTINCT g.id FROM pilot_grants g JOIN pilot_purposes p ON p.grant_id=g.id
        WHERE p.state='active' AND g.expires_at IS NOT NULL AND g.expires_at<=? ORDER BY g.id`).all(now())
        .map(row => end(String(row.id), activeRows(String(row.id)), 'expired')));
    },
  };
}
