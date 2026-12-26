import type { BatchSummary } from '../../../shared/batchDtos';
import { formatBytes } from '../format';
import { describeReason } from '../messages';
import { importPhases } from './importPhases';

// Where a batch is, and the one next action the spec's stage table gives for it (US-100 §3).
export type Stage = 'register' | 'upload' | 'verifying' | 'upload_failed' | 'import' | 'importing' | 'import_issues' | 'authorize' | 'analysing' | 'continue' | 'retry' | 'ready' | 'withdrawn';

const IMPORT_RUNNING = new Set(['queued', 'hashing', 'inventory', 'waiting_capacity', 'streaming', 'validating', 'publishing', 'cancel_requested', 'interrupted']);
const ANALYSIS_RUNNING = new Set(['queued', 'processing', 'publishing', 'waiting_capacity', 'cancel_requested']);

export function stageOf(batch: BatchSummary): Stage {
  if (batch.withdrawn || batch.import?.state === 'withdrawn' || batch.analysis?.state === 'withdrawn') return 'withdrawn';
  const upload = batch.upload;
  if (!upload || upload.state === 'allocating' || upload.state === 'uploading') return 'upload';
  if (upload.state === 'verifying') return 'verifying';
  // bytes_verified, or retired after an acknowledged import; anything else ended the upload.
  if (upload.state !== 'bytes_verified' && upload.state !== 'retired') return 'upload_failed';
  const job = batch.import;
  if (!job) return upload.state === 'retired' ? 'upload_failed' : 'import';
  if (IMPORT_RUNNING.has(job.state)) return 'importing';
  // An import that was rejected or cancelled can't be redone for this upload: start again with the ZIP.
  if (job.state !== 'completed' && job.state !== 'completed_with_issues') return 'upload_failed';
  if (job.acknowledgementPending) return 'import_issues';
  const analysis = batch.analysis;
  if (!analysis || analysis.state === 'cancelled') return 'authorize';
  if (ANALYSIS_RUNNING.has(analysis.state)) return 'analysing';
  if (analysis.state === 'interrupted') return analysis.reasonCode === 'analysis_budget_exhausted' ? 'continue' : 'retry';
  return 'ready';
}

export function actionLabel(stage: Stage, batch: BatchSummary): string | null {
  switch (stage) {
    case 'register': return 'Upload ZIP';
    case 'upload': return !batch.upload || batch.upload.committedBytes === 0 ? 'Upload ZIP' : 'Resume upload';
    case 'verifying': return null;
    case 'upload_failed': return 'Start a new batch with this ZIP';
    case 'import': return 'Import';
    case 'importing': return 'View progress';
    case 'import_issues': return 'Review issues';
    case 'authorize': return 'Authorize & analyse';
    case 'analysing': return 'View progress';
    case 'continue': return 'Continue analysis';
    case 'retry': return 'Retry';
    case 'ready': return 'Open in review';
    case 'withdrawn': return null;
  }
}

const skipped = (batch: BatchSummary): number => (batch.import ? batch.import.rejected + batch.import.ignored : 0);
const imported = (batch: BatchSummary): string => `Imported ${batch.import?.importedImages ?? 0} images${skipped(batch) ? `, ${skipped(batch)} skipped` : ''}`;
// Whole-batch progress: a continuation run counts only the images it carried over.
const analysed = (batch: BatchSummary): number => (batch.analysis ? batch.analysis.totals.proposed + batch.analysis.totals.incomplete + batch.analysis.totals.failed : 0);

// One short line for the Batches list, for example "Uploaded 640 MB of 1 GB".
export function stageLine(batch: BatchSummary, stage: Stage = stageOf(batch)): string {
  switch (stage) {
    case 'register': return 'Not uploaded yet';
    case 'upload': return batch.upload && batch.upload.committedBytes > 0 ? `Uploaded ${formatBytes(batch.upload.committedBytes)} of ${formatBytes(batch.declaredBytes)}` : 'Not uploaded yet';
    case 'verifying': return 'Verifying upload';
    case 'upload_failed': return describeReason(batch.import?.reasonCode ?? batch.upload?.failureCode ?? (batch.upload?.state === 'expired' || batch.upload?.state === 'cancelled' ? 'upload_gone' : null)).text;
    case 'import': return `Uploaded ${formatBytes(batch.declaredBytes)} · ready to import`;
    case 'importing': {
      const job = batch.import;
      if (job?.state === 'interrupted') return `Import stopped: ${describeReason(job.reasonCode).text}`;
      const progress = job?.progress;
      const title = job && importPhases[job.state]?.title || 'Importing';
      return progress?.total != null
        ? `${title} · ${progress.checked.toLocaleString('en-US')} of ${progress.total.toLocaleString('en-US')} checked`
        : title;
    }
    case 'import_issues': return `${imported(batch)} · needs acknowledgement`;
    case 'authorize': return imported(batch);
    case 'analysing': return `Analysing ${analysed(batch)} of ${batch.analysis?.totals.entries ?? 0}`;
    case 'continue': return `Analysis paused after its hour · ${analysed(batch)} of ${batch.analysis?.totals.entries ?? 0} done`;
    case 'retry': return `Analysis stopped: ${describeReason(batch.analysis?.reasonCode ?? null).text}`;
    case 'ready': return `Ready · ${batch.import?.importedImages ?? 0} images`;
    case 'withdrawn': return 'Withdrawn';
  }
}
