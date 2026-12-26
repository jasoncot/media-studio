import type { SQLOutputValue } from 'node:sqlite';
import { StudioError } from '../errors';
import type { StudioDatabase } from '../storage/storageTypes';
import type { AnalysisCounts, AnalysisState, Purpose } from '../../shared/analysisDtos';
import type { AnalysisTotals, BatchImportState, BatchPage, BatchSummary, BatchUploadState, ImportProgress } from '../../shared/batchDtos';

// One read model per submission for the setup wizard (US-100). It reports states and counts only:
// never import settings, entry paths or claims, so a withdrawn batch reveals nothing extra.
export interface BatchSummaries { list(after: number, limit: number): BatchPage; get(submissionId: string): BatchSummary | null }

type Row = Record<string, SQLOutputValue>;
const numberField = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) ? value : 0);
const optionalText = (value: SQLOutputValue | undefined): string | null => (value === null || value === undefined ? null : String(value));

export function createBatchSummaries(db: StudioDatabase): BatchSummaries {
  const c = db.connection;
  const base = `SELECT s.seq,s.id,s.name,s.created_at,s.declared_bytes,p.id AS photographer_id,p.name AS photographer_name,pr.id AS project_id,pr.name AS project_name
    FROM submissions s JOIN photographers p ON p.id=s.photographer_id JOIN projects pr ON pr.id=s.project_id`;
  const uploadOf = c.prepare('SELECT id,state,committed_bytes,failure_code,actual_sha256 FROM studio_uploads WHERE submission_id=?');
  // import_jobs.upload_id and studio_uploads.submission_id are both unique, so a submission has at most one import.
  const importOf = c.prepare('SELECT id,state,inventory_complete,reason_code,counts_json,report_revision,acknowledged_at FROM import_jobs WHERE submission_id=?');
  const outcomes = c.prepare('SELECT progress_outcome,COUNT(*) AS n FROM import_entries WHERE job_id=? GROUP BY progress_outcome');
  function progress(jobId: string, complete: boolean): ImportProgress {
    const counts = { validated: 0, ignored: 0, rejected: 0 };
    let discovered = 0;
    for (const { progress_outcome: outcome, n } of outcomes.all(jobId)) {
      discovered += Number(n);
      if (outcome === 'validated' || outcome === 'ignored' || outcome === 'rejected') counts[outcome] = Number(n);
    }
    return { discovered, total: complete ? discovered : null, checked: counts.validated + counts.ignored + counts.rejected, ...counts };
  }
  const purposesOf = c.prepare("SELECT DISTINCT p.purpose FROM pilot_purposes p JOIN pilot_grants g ON g.id=p.grant_id WHERE g.submission_id=? AND p.state='active' ORDER BY p.purpose");
  const analysisOf = c.prepare("SELECT id,state,reason_code,counts_json,parent_continuation_id FROM analysis_jobs WHERE submission_id=? AND kind='analysis' ORDER BY rowid DESC LIMIT 1");
  const withdrawnOf = c.prepare('SELECT 1 AS found FROM media_withdrawals WHERE submission_id=?');
  // A continuation carries only unfinished images, so every image finishes in exactly one run of the chain.
  const chainOf = c.prepare('WITH RECURSIVE chain(id,parent,counts) AS (SELECT id,parent_continuation_id,counts_json FROM analysis_jobs WHERE id=? UNION ALL SELECT j.id,j.parent_continuation_id,j.counts_json FROM analysis_jobs j JOIN chain ON j.id=chain.parent) SELECT parent,counts FROM chain');
  function totalsOf(jobId: string): AnalysisTotals {
    const totals: AnalysisTotals = { entries: 0, proposed: 0, incomplete: 0, failed: 0 };
    for (const row of chainOf.all(jobId)) {
      const counts = JSON.parse(String(row.counts)) as Record<string, unknown>;
      if (row.parent === null) totals.entries = numberField(counts.entries);
      totals.proposed += numberField(counts.proposed); totals.incomplete += numberField(counts.incomplete); totals.failed += numberField(counts.failed);
    }
    return totals;
  }

  function summarize(row: Row): BatchSummary {
    const id = String(row.id);
    const upload = uploadOf.get(id), job = importOf.get(id), analysis = analysisOf.get(id);
    const importCounts = job ? JSON.parse(String(job.counts_json)) as Record<string, unknown> : {};
    const analysisCounts = analysis ? JSON.parse(String(analysis.counts_json)) as Record<string, unknown> : {};
    return {
      submissionId: id, seq: Number(row.seq), name: String(row.name), createdAt: Number(row.created_at), declaredBytes: Number(row.declared_bytes),
      photographer: { id: String(row.photographer_id), name: String(row.photographer_name) },
      project: { id: String(row.project_id), name: String(row.project_name) },
      upload: upload ? {
        uploadPath: '/api/v1/uploads/' + String(upload.id), state: String(upload.state) as BatchUploadState,
        committedBytes: Number(upload.committed_bytes), failureCode: optionalText(upload.failure_code), actualSha256: optionalText(upload.actual_sha256),
      } : null,
      import: job ? {
        id: String(job.id), state: String(job.state) as BatchImportState, reasonCode: optionalText(job.reason_code),
        ...(!withdrawnOf.get(id) && ['queued','hashing','inventory','streaming','validating','interrupted','waiting_capacity','publishing'].includes(String(job.state))
          ? { progress: progress(String(job.id), Boolean(job.inventory_complete)) } : {}),
        importedImages: numberField(importCounts.importedImages), rejected: numberField(importCounts.rejected), ignored: numberField(importCounts.ignored),
        reportRevision: Number(job.report_revision), acknowledgementPending: job.state === 'completed_with_issues' && job.acknowledged_at === null,
      } : null,
      purposes: purposesOf.all(id).map(item => String(item.purpose) as Purpose),
      analysis: analysis ? {
        jobId: String(analysis.id), state: String(analysis.state) as AnalysisState, reasonCode: optionalText(analysis.reason_code),
        counts: {
          entries: numberField(analysisCounts.entries), prepared: numberField(analysisCounts.prepared), proposed: numberField(analysisCounts.proposed),
          incomplete: numberField(analysisCounts.incomplete), failed: numberField(analysisCounts.failed), pendingReviews: numberField(analysisCounts.pendingReviews),
        } satisfies AnalysisCounts,
        totals: totalsOf(String(analysis.id)),
        parentContinuationId: optionalText(analysis.parent_continuation_id),
      } : null,
      withdrawn: withdrawnOf.get(id) !== undefined,
    };
  }

  return {
    list(after, limit) {
      if (!Number.isSafeInteger(after) || after < 0 || !Number.isInteger(limit) || limit < 1 || limit > 100) throw new StudioError(400, 'invalid_page');
      const rows = c.prepare(`${base} WHERE (?=0 OR s.seq<?) ORDER BY s.seq DESC LIMIT ?`).all(after, after, limit);
      return { items: rows.map(summarize), nextAfter: rows.length === limit ? Number(rows[rows.length - 1].seq) : null };
    },
    get(submissionId) {
      const row = c.prepare(`${base} WHERE s.id=?`).get(submissionId);
      return row ? summarize(row) : null;
    },
  };
}
