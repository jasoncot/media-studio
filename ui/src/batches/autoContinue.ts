import type { AnalysisJob } from '../../../shared/analysisDtos';

// The page continues a run by itself only when it ran out of its hour and still finished something;
// a run that finished nothing would just loop on images that can never finish (US-100 §3).
export function shouldAutoContinue(job: AnalysisJob, enabled: boolean): boolean {
  return enabled && job.state === 'interrupted' && job.reasonCode === 'analysis_budget_exhausted'
    && job.counts.proposed + job.counts.incomplete + job.counts.failed > 0;
}
