import { formatBytes } from '../format';
import { describeReason } from '../messages';
import { ANALYSIS_STAGES } from '../studioApi';
import type { AnalysisStage, StudioStatus } from '../studioApi';

const STAGE_LABELS: Record<AnalysisStage, string> = { prepare: 'Prepare images', face: 'Face detection', person: 'Person detection', segment: 'Segmentation', render: 'Rendering' };

function Row({ label, ok, detail, reason }: { label: string; ok: boolean; detail?: string; reason?: string | null }): React.JSX.Element {
  const message = ok ? null : describeReason(reason ?? null);
  return <li className={ok ? 'status-row ok' : 'status-row attention'}>
    <span className="status-label">{label}</span>
    <span className="status-value">{ok ? <>✓{detail ? <span className="status-detail"> {detail}</span> : null}</> : <><span>{message!.text}</span>{message!.action && <small>{message!.action}</small>}</>}</span>
  </li>;
}

// Health, upload space, import workers and each analysis stage, in plain words (US-100 §3).
export default function StatusPage({ status, onRefresh }: { status: StudioStatus | null; onRefresh: () => void }): React.JSX.Element {
  return <section className="status-page">
    <h1>Studio status</h1>
    <button onClick={onRefresh}>Check again</button>
    {!status ? <p role="status">Checking the studio…</p> : <>
      <ul className="status-list" aria-label="Studio services">
        <Row label="Server" ok={status.healthy} reason={status.healthy ? null : 'service_not_ready'} />
        <Row label="Upload space" ok={status.intake !== null} detail={status.intake ? `${formatBytes(status.intake.availableBytes)} free of ${formatBytes(status.intake.limitBytes)}` : undefined} reason="intake_storage_unavailable" />
        <Row label="Import" ok={status.imports?.available === true} reason={status.imports?.reasonCode ?? null} />
      </ul>
      <h2>Analysis</h2>
      {status.imageWorkers&&<p>{status.imageWorkers.active} of {status.imageWorkers.limit} image workers</p>}
      <ul className="status-list" aria-label="Analysis stages">
        {ANALYSIS_STAGES.map(stage => <Row key={stage} label={STAGE_LABELS[stage]} ok={status.analysis?.[stage].available === true} reason={status.analysis?.[stage].reasonCode ?? null} />)}
      </ul>
    </>}
  </section>;
}
