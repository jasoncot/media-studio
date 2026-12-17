import { createHash, randomUUID } from 'node:crypto';
import type { SQLOutputValue } from 'node:sqlite';
import { StudioError } from '../errors';
import type { StudioDatabase } from '../storage/storageTypes';
import type { Photographer, StudioProject, StudioRegistry, Submission } from './submissionTypes';
import type { NamedRecordPage } from '../../shared/batchDtos';
import { parseCreateSubmission, parseDisplayName, requireUuid } from './validation';

function readSubmission(row: Record<string, SQLOutputValue>): Submission {
  return {
    id: String(row.id), seq: Number(row.seq), projectId: String(row.project_id),
    photographerId: String(row.photographer_id), name: String(row.name),
    declaredBytes: Number(row.declared_bytes),
    declaredSha256: row.declared_sha256 === null ? null : String(row.declared_sha256),
    sourceKind: 'studio_contribution', state: row.upload_state === null ? 'awaiting_upload' : row.upload_state as Submission['state'], createdAt: Number(row.created_at),
  };
}

export function createStudioRegistry(db: StudioDatabase, now: () => number): StudioRegistry {
  const connection = db.connection;
  const select = 'SELECT s.*,u.state AS upload_state FROM submissions s LEFT JOIN studio_uploads u ON u.submission_id=s.id';
  // photographers and projects have no seq column; rowid gives creation order and a stable cursor.
  const listNamed = (table: 'photographers' | 'projects', after: number, limit: number): NamedRecordPage => {
    if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new StudioError(400, 'invalid_page');
    const rows = connection.prepare(`SELECT rowid AS seq,id,name,created_at FROM ${table} WHERE rowid>? ORDER BY rowid LIMIT ?`).all(after, limit);
    return { items: rows.map(row => ({ id: String(row.id), name: String(row.name), createdAt: Number(row.created_at) })), nextAfter: rows.length === limit ? Number(rows[rows.length - 1].seq) : null };
  };
  const getSubmission = (id: string): Submission | null => {
    const row = connection.prepare(`${select} WHERE s.id=?`).get(id);
    return row ? readSubmission(row) : null;
  };
  return {
    createPhotographer(value): Photographer {
      const name = parseDisplayName(value); const id = randomUUID(); const createdAt = now();
      db.transaction(() => connection.prepare('INSERT INTO photographers VALUES(?,?,?)').run(id, name, createdAt));
      return { id, name, createdAt };
    },
    createProject(value): StudioProject {
      const name = parseDisplayName(value); const id = randomUUID(); const createdAt = now();
      db.transaction(() => connection.prepare('INSERT INTO projects VALUES(?,?,?)').run(id, name, createdAt));
      return { id, name, createdAt };
    },
    createSubmission(value, key): { submission: Submission; replayed: boolean } {
      const input = parseCreateSubmission(value);
      requireUuid(key, 'invalid_idempotency_key');
      const digest = createHash('sha256').update(JSON.stringify({ ...input, declaredSha256: input.declaredSha256 ?? null })).digest('hex');
      return db.transaction(() => {
        const previous = connection.prepare('SELECT digest,submission_id FROM submission_idempotency WHERE key=?').get(key);
        if (previous) {
          if (previous.digest !== digest) throw new StudioError(409, 'idempotency_conflict');
          const submission = getSubmission(String(previous.submission_id));
          if (!submission) throw new Error('idempotency_integrity_failure');
          return { submission, replayed: true };
        }
        if (!connection.prepare('SELECT 1 FROM projects WHERE id=?').get(input.projectId)) throw new StudioError(404, 'project_not_found');
        if (!connection.prepare('SELECT 1 FROM photographers WHERE id=?').get(input.photographerId)) throw new StudioError(404, 'photographer_not_found');
        const id = randomUUID();
        connection.prepare(`INSERT INTO submissions(id,project_id,photographer_id,name,declared_bytes,declared_sha256,source_kind,created_at)
          VALUES(?,?,?,?,?,?,'studio_contribution',?)`)
          .run(id, input.projectId, input.photographerId, input.name, input.declaredBytes, input.declaredSha256 ?? null, now());
        connection.prepare('INSERT INTO submission_idempotency VALUES(?,?,?)').run(key, digest, id);
        const submission = getSubmission(id);
        if (!submission) throw new Error('submission_integrity_failure');
        return { submission, replayed: false };
      });
    },
    getSubmission,
    listPhotographers: (after, limit) => listNamed('photographers', after, limit),
    listProjects: (after, limit) => listNamed('projects', after, limit),
    listSubmissions(after, limit): { items: Submission[]; nextAfter: number | null } {
      if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new StudioError(400, 'invalid_pagination');
      const items = connection.prepare(`${select} WHERE s.seq>? ORDER BY s.seq LIMIT ?`).all(after, limit).map(readSubmission);
      return { items, nextAfter: items.length === limit ? items[items.length - 1].seq : null };
    },
  };
}
