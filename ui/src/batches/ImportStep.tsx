import { useEffect, useState } from 'react';
import Problem from '../Problem';
import type { BatchSummary } from '../../../shared/batchDtos';
import { describeError, describeReason } from '../messages';
import type { Message } from '../messages';
import type { ImportEntryItem, StudioApi } from '../studioApi';
import { importPhases } from './importPhases';
import type { Stage } from './nextAction';
import { useStepKey } from './stepKeys';

const SKIPPED = new Set(['rejected', 'ignored']);

// Files the import skipped, with plain reasons, a page at a time.
function SkippedEntries({ api, importId, onError }: { api: StudioApi; importId: string; onError: (error: unknown) => void }): React.JSX.Element {
  const [items, setItems] = useState<ImportEntryItem[]>([]); const [nextAfter, setNextAfter] = useState<number | null>(null); const [loading, setLoading] = useState(false);
  const load = async (after: number): Promise<void> => {
    setLoading(true);
    try { const page = await api.importEntries(importId, after); setItems(previous => [...previous, ...page.items.filter(item => SKIPPED.has(item.outcome))]); setNextAfter(page.nextAfter); }
    catch (error) { onError(error); } finally { setLoading(false); }
  };
  useEffect(() => { setItems([]); void load(0); }, [importId]);
  return <div className="skipped-entries">
    <h3>Skipped files</h3>
    <ul>{items.map(item => <li key={item.id}><span className="entry-path">{item.displayPath ?? `Entry ${item.ordinal}`}</span> · {item.outcome === 'ignored' ? 'ignored' : 'rejected'}: {describeReason(item.reasonCode).text}</li>)}</ul>
    {nextAfter !== null && <button disabled={loading} onClick={() => void load(nextAfter)}>Load more files</button>}
  </div>;
}

// Step 3: unpack the ZIP into the studio and report what was imported or skipped (US-100 §3).
export default function ImportStep({ api, batch, stage, onChanged, onError }: { api: StudioApi; batch: BatchSummary; stage: Stage; onChanged: () => void; onError: (error: unknown) => void }): React.JSX.Element {
  const [manifest, setManifest] = useState(false); const [busy, setBusy] = useState(false); const [problem, setProblem] = useState<Message | null>(null);
  const importKey = useStepKey('import'), retryKey = useStepKey('import-retry'), acknowledgeKey = useStepKey('acknowledge');
  async function act(run: () => Promise<unknown>, done: () => void): Promise<void> {
    if (busy) return; setBusy(true); setProblem(null);
    try { await run(); done(); onChanged(); } catch (error) { setProblem(describeError(error)); onError(error); } finally { setBusy(false); }
  }
  const job = batch.import;
  const progress = job?.progress;
  const phase = job && importPhases[job.state];
  const count = (value: number): string => value.toLocaleString('en-US');
  return <div className="step-body">
    {stage === 'import' && <>
      <label className="checkbox"><input type="checkbox" checked={manifest} onChange={event => setManifest(event.target.checked)} />This ZIP includes a manifest.csv</label>
      <button className="primary" disabled={busy} onClick={() => void act(() => api.startImport(batch.submissionId, manifest, importKey.key), importKey.renew)}>Import</button>
    </>}
    {stage === 'importing' && phase && <div className="import-phase" role="status">
      <strong>{phase.title}</strong>
      <span>{phase.explanation}</span>
    </div>}
    {stage === 'importing' && progress && <div className="upload-progress" role="status">
      {progress.total === null
        ? <span>{count(progress.discovered)} entries found</span>
        : <>
          <strong>{count(progress.checked)} of {count(progress.total)} entries checked</strong>
          <progress aria-label="Import progress" max={Math.max(1, progress.total)} value={progress.checked} />
          <span>{count(progress.validated)} validated · {count(progress.ignored)} skipped · {count(progress.rejected)} rejected</span>
        </>}
    </div>}
    {stage === 'importing' && progress && progress.total !== null && <details className="import-counts">
      <summary>What do the counts mean?</summary>
      <p>Studio alternates between reading and validating files. Each file or folder counts as one entry. On retry, Studio rechecks saved work before the counts advance.</p>
      <ul>
        <li><strong>Validated</strong> files passed the technical checks. Studio saves the originals at the end of the import.</li>
        <li><strong>Skipped</strong> entries include folders and unrelated files that Studio can safely ignore.</li>
        <li><strong>Rejected</strong> files failed a check. For example, a file’s extension might disagree with its actual format. You can review the reasons when the import finishes.</li>
      </ul>
    </details>}
    {job?.state === 'interrupted' && stage === 'importing' && (
      job.reasonCode === 'importer_version_mismatch'
        ? <Problem message={describeReason(job.reasonCode)} />
        : <p>Import stopped: {describeReason(job.reasonCode).text}. <button disabled={busy} onClick={() => void act(() => api.retryImport(job.id, retryKey.key), retryKey.renew)}>Retry import</button></p>
    )}
    {job && (job.state === 'completed' || job.state === 'completed_with_issues') && <>
      <p>Imported {job.importedImages} images · {job.rejected} rejected · {job.ignored} ignored</p>
      {job.rejected + job.ignored > 0 && <SkippedEntries api={api} importId={job.id} onError={onError} />}
    </>}
    {job && stage === 'import_issues' && <div className="actions">
      <button className="primary" disabled={busy} onClick={() => void act(() => api.acknowledgeImport(job.id, job.reportRevision, acknowledgeKey.key), acknowledgeKey.renew)}>Acknowledge</button>
      <span className="hint">Acknowledging starts the 48-hour countdown for deleting the uploaded ZIP; your imported photos stay.</span>
    </div>}
    {problem && <Problem message={problem} />}
  </div>;
}
