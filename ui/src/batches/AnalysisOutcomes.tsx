import { useRef, useState } from 'react';
import type { AnalysisEntryOutcome } from '../../../shared/analysisDtos';
import { describeError, knownReason } from '../messages';
import type { Message } from '../messages';
import Problem from '../Problem';
import { ReviewApiError } from '../request';
import type { StudioApi } from '../studioApi';

interface Row { entryId: string; name: string; label: string; reasons: string[] }
// A reason with a sentence reads as that sentence; any other reads as its words.
const reasonText = (code: string): string => knownReason(code)?.text ?? code.replace(/_/g, ' ');
const plural = (count: number, one: string, many: string): string => `${count} ${count === 1 ? one : many}`;

function rowOf(outcome: AnalysisEntryOutcome, name: string): Row | null {
  const label = outcome.state === 'failed' ? 'Failed' : outcome.state === 'skipped' ? 'Skipped' : outcome.state === 'complete' && outcome.completeness === 'incomplete' ? 'Incomplete' : null;
  if (!label) return null;
  const reasons = outcome.reasonCodes.map(reasonText);
  if (outcome.state === 'failed' && outcome.prepared) reasons.push('a preview is ready for manual review');
  return { entryId: outcome.entryId, name, label, reasons };
}

// The spec's outcome list for the Analyse step: every run of the batch (a continuation holds only the images it
// carried over), by file name, listing the images that didn't finish with proposals. Loaded when asked for.
export default function AnalysisOutcomes({ api, jobId, importId, onUnauthorized }: { api: StudioApi; jobId: string; importId: string | null; onUnauthorized: () => void }): React.JSX.Element {
  const [open, setOpen] = useState(false); const [rows, setRows] = useState<Row[] | null>(null);
  const [proposed, setProposed] = useState(0); const [problem, setProblem] = useState<Message | null>(null);
  const loading = useRef(0);
  async function load(): Promise<void> {
    const attempt = ++loading.current; setRows(null); setProblem(null);
    try {
      const outcomes: AnalysisEntryOutcome[] = [], seen = new Set<string>();
      for (let run: string | null = jobId; run !== null && !seen.has(run);) {
        seen.add(run); let after: number | null = 0, parent: string | null = null;
        while (after !== null) { const page = await api.outcomes(run, after); outcomes.push(...page.outcomes); parent = page.parentContinuationId; after = page.nextAfter; }
        run = parent;
      }
      const names = new Map<string, string>();
      for (let after: number | null = importId ? 0 : null; after !== null && importId;) {
        const page = await api.importEntries(importId, after); for (const item of page.items) if (item.displayPath) names.set(item.id, item.displayPath); after = page.nextAfter;
      }
      if (attempt !== loading.current) return;
      setProposed(outcomes.filter(item => item.state === 'complete' && item.completeness === 'proposed').length);
      setRows(outcomes.map(item => rowOf(item, names.get(item.entryId) ?? `Image ${item.entryId.slice(0, 8)}`)).filter((row): row is Row => row !== null).sort((a, b) => a.name.localeCompare(b.name)));
    } catch (error) {
      if (attempt !== loading.current) return;
      if (error instanceof ReviewApiError && (error.status === 401 || error.status === 403)) onUnauthorized(); else setProblem(describeError(error));
    }
  }
  return <div className="outcomes">
    <button onClick={() => { const next = !open; setOpen(next); if (next) void load(); else loading.current += 1; }}>{open ? 'Hide image outcomes' : 'Show image outcomes'}</button>
    {open && <section aria-label="Image outcomes">
      {problem && <Problem message={problem}><button onClick={() => void load()}>Retry</button></Problem>}
      {!rows && !problem && <p role="status">Loading image outcomes…</p>}
      {rows && <p>{plural(proposed, 'image', 'images')} finished with proposals{rows.length ? ` · ${plural(rows.length, 'needs', 'need')} a look` : ''}</p>}
      {rows && rows.length > 0 && <ul>{rows.map(row => <li key={row.entryId}><strong>{row.name}</strong> {row.label}{row.reasons.length ? ` · ${row.reasons.join(' · ')}` : ''}</li>)}</ul>}
    </section>}
  </div>;
}
