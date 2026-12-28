import { expect, it } from 'vitest';
import { evaluateMatching } from '../grouping/groupingEvaluation';

const embedding = { modelDigest: 'a'.repeat(64), embedding: [1, 0], qualityAccepted: true };
const reference = { ...embedding, id: 'ref', groupId: 'a', profileRef: null, trusted: true, eligible: true };
const policy = { modelDigest: embedding.modelDigest, threshold: 0.95, minimumMargin: 0.1 };

it('reports false associations, missed matches and review load separately', () => {
  const report = evaluateMatching([
    { id: 'correct', query: embedding, expectedGroupId: 'a', stratum: 'ordinary' },
    { id: 'wrong', query: embedding, expectedGroupId: null, stratum: 'ordinary' },
    { id: 'missed', query: { ...embedding, embedding: [0, 1] }, expectedGroupId: 'a', stratum: 'partial' },
    { id: 'review', query: { ...embedding, qualityAccepted: false }, expectedGroupId: 'a', stratum: 'partial' },
  ], [reference], policy);
  expect(report.counts).toEqual({ samples: 4, known: 3, matched: 2, correctMatches: 1,
    falseAssociations: 1, missedMatches: 2, review: 1, newGroups: 1 });
  expect(report.rates).toEqual({ falseAssociation: 0.5, missedMatch: 2 / 3, manualReview: 0.25 });
  expect(report.strata.partial.counts.missedMatches).toBe(2);
  expect(report.automationEnabled).toBe(false);
});

it('does not report absent evidence as zero error and rejects evaluation leakage', () => {
  const report = evaluateMatching([{ id: 'q', query: embedding, expectedGroupId: null, stratum: 'ordinary' }], [], policy);
  expect(report.rates.falseAssociation).toBeNull();
  expect(report.rates.missedMatch).toBeNull();
  expect(() => evaluateMatching([], [], policy)).toThrow('Empty matching evaluation');
  expect(() => evaluateMatching([{ id: reference.id, query: embedding, expectedGroupId: 'a', stratum: 'ordinary' }], [reference], policy)).toThrow('Evaluation reference overlap');
  const sample = { id: 'q', query: embedding, expectedGroupId: 'a', stratum: 'ordinary' };
  expect(() => evaluateMatching([sample, sample], [reference], policy)).toThrow('Duplicate evaluation sample');
});

it('binds its digest to labels, embeddings, gallery and tested policy', () => {
  const samples = [{ id: 'q', query: embedding, expectedGroupId: 'a', stratum: 'ordinary' }];
  const first = evaluateMatching(samples, [reference], policy);
  expect(first.evaluationDigest).toMatch(/^[a-f0-9]{64}$/);
  expect(evaluateMatching(samples, [reference], policy)).toEqual(first);
  expect(evaluateMatching([{ ...samples[0], expectedGroupId: null }], [reference], policy).evaluationDigest).not.toBe(first.evaluationDigest);
  expect(evaluateMatching(samples, [reference], { ...policy, threshold: 0.96 }).evaluationDigest).not.toBe(first.evaluationDigest);
});
