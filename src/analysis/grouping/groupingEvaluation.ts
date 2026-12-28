import { createHash } from 'node:crypto';
import { matchFace, validateMatchingPolicy, type FaceEmbedding, type FaceReference, type MatchingPolicy } from './groupingMatcher';

export interface MatchingSample {
  /** Stable appearance identity, shared with reference IDs to detect direct leakage. */
  id: string;
  query: FaceEmbedding;
  expectedGroupId: string | null;
  stratum: string;
}

interface Counts {
  samples: number; known: number; matched: number; correctMatches: number;
  falseAssociations: number; missedMatches: number; review: number; newGroups: number;
}

function counts(): Counts {
  return { samples: 0, known: 0, matched: 0, correctMatches: 0,
    falseAssociations: 0, missedMatches: 0, review: 0, newGroups: 0 };
}

function summarize(value: Counts) {
  return { counts: value, rates: {
    falseAssociation: value.matched ? value.falseAssociations / value.matched : null,
    missedMatch: value.known ? value.missedMatches / value.known : null,
    manualReview: value.samples ? value.review / value.samples : null,
  } };
}

/** Descriptive holdout metrics only: this does not approve a production policy.
 * Dataset construction must also exclude near-duplicate frames/source overlap,
 * establish representative strata, and measure uncertainty independently. */
export function evaluateMatching(samples: readonly MatchingSample[], references: readonly FaceReference[],
  candidate: Pick<MatchingPolicy, 'modelDigest' | 'threshold' | 'minimumMargin'>) {
  if (!samples.length) throw new Error('Empty matching evaluation');
  const seen = new Set<string>(), referenceIds = new Set(references.map(reference => reference.id));
  if (referenceIds.size !== references.length) throw new Error('Duplicate evaluation reference');
  for (const sample of samples) {
    if (!sample.id || !sample.stratum || sample.expectedGroupId !== null && !sample.expectedGroupId)
      throw new Error('Invalid matching sample');
    if (seen.has(sample.id)) throw new Error('Duplicate evaluation sample');
    if (referenceIds.has(sample.id)) throw new Error('Evaluation reference overlap');
    seen.add(sample.id);
  }
  const evaluationDigest = createHash('sha256').update(JSON.stringify({ schema: 1, candidate,
    samples: [...samples].sort((a, b) => a.id.localeCompare(b.id)),
    references: [...references].sort((a, b) => a.id.localeCompare(b.id)),
  })).digest('hex');
  const policy = { ...candidate, evaluationDigest, enabled: true };
  validateMatchingPolicy(policy);
  const total = counts(), strata = new Map<string, Counts>();
  for (const sample of samples) {
    const decision = matchFace(sample.query, references, policy);
    const correct = decision.kind === 'match' && decision.groupId === sample.expectedGroupId;
    const stratum = strata.get(sample.stratum) ?? counts();
    strata.set(sample.stratum, stratum);
    for (const value of [total, stratum]) {
      value.samples++;
      if (sample.expectedGroupId !== null) {
        value.known++;
        if (!correct) value.missedMatches++;
      }
      if (decision.kind === 'match') {
        value.matched++;
        if (correct) value.correctMatches++;
        else value.falseAssociations++;
      } else if (decision.kind === 'review') value.review++;
      else value.newGroups++;
    }
  }
  return { schema: 1 as const, evaluationDigest, modelDigest: candidate.modelDigest,
    threshold: candidate.threshold, minimumMargin: candidate.minimumMargin,
    automationEnabled: false as const, ...summarize(total),
    strata: Object.fromEntries([...strata].map(([name, value]) => [name, summarize(value)])),
  };
}
