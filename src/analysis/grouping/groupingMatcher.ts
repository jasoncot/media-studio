/** Pure decision logic. Callers must resolve current permission and review state
 * before supplying references and again before persisting a decision. */
export interface FaceEmbedding {
  modelDigest: string;
  embedding: readonly number[];
  qualityAccepted: boolean;
}

export interface FaceReference extends FaceEmbedding {
  id: string;
  groupId: string;
  profileRef: string | null;
  trusted: boolean;
  eligible: boolean;
}

export interface MatchingPolicy {
  modelDigest: string;
  evaluationDigest: string;
  threshold: number;
  minimumMargin: number;
  enabled: boolean;
}

export type FaceMatch =
  | { kind: 'new_group' }
  | { kind: 'review'; reason: 'policy_disabled' | 'crop_quality' | 'ambiguous_match' | 'conflicting_labels' }
  | { kind: 'match'; groupId: string; profileRef: string | null; referenceId: string; score: number };

export function validateMatchingPolicy(policy: MatchingPolicy): void {
  if (!/^[a-f0-9]{64}$/.test(policy.modelDigest) || !/^[a-f0-9]{64}$/.test(policy.evaluationDigest) ||
      !Number.isFinite(policy.threshold) || policy.threshold < -1 || policy.threshold > 1 ||
      !Number.isFinite(policy.minimumMargin) || policy.minimumMargin <= 0 || policy.minimumMargin > 2 ||
      typeof policy.enabled !== 'boolean') throw new Error('Invalid matching policy');
}

function normalize(vector: readonly number[]): number[] {
  if (!vector.length || vector.length > 4096 || vector.some(value => !Number.isFinite(value)))
    throw new Error('Invalid face embedding');
  // Scale first to avoid overflow/underflow for otherwise finite embeddings.
  const scale = Math.max(...vector.map(Math.abs));
  if (scale === 0) throw new Error('Invalid zero face embedding');
  const scaled = vector.map(value => value / scale);
  const norm = Math.sqrt(scaled.reduce((sum, value) => sum + value * value, 0));
  return scaled.map(value => value / norm);
}

export function cosineSimilarity(first: readonly number[], second: readonly number[]): number {
  if (first.length !== second.length) throw new Error('Incompatible face embedding dimensions');
  const a = normalize(first), b = normalize(second);
  return Math.max(-1, Math.min(1, a.reduce((sum, value, index) => sum + value * b[index], 0)));
}

export function matchFace(query: FaceEmbedding, references: readonly FaceReference[], policy: MatchingPolicy): FaceMatch {
  validateMatchingPolicy(policy);
  normalize(query.embedding);
  if (query.modelDigest !== policy.modelDigest) throw new Error('Incompatible recognition model');
  if (!policy.enabled) return { kind: 'review', reason: 'policy_disabled' };
  if (!query.qualityAccepted) return { kind: 'review', reason: 'crop_quality' };
  const groups = new Map<string, { reference: FaceReference; score: number; labels: Set<string> }>();
  for (const reference of references) {
    if (!reference.eligible || !reference.trusted || !reference.qualityAccepted) continue;
    if (reference.modelDigest !== policy.modelDigest) throw new Error('Incompatible recognition model');
    if (!reference.id || !reference.groupId) throw new Error('Invalid face reference');
    const score = cosineSimilarity(query.embedding, reference.embedding);
    const group = groups.get(reference.groupId);
    if (group) {
      if (reference.profileRef) group.labels.add(reference.profileRef);
      if (score > group.score || score === group.score && reference.id < group.reference.id) {
        group.reference = reference;
        group.score = score;
      }
    } else groups.set(reference.groupId, { reference, score, labels: new Set(reference.profileRef ? [reference.profileRef] : []) });
  }
  const ranked = [...groups.values()].sort((a, b) => b.score - a.score || a.reference.groupId.localeCompare(b.reference.groupId));
  const best = ranked[0];
  if (!best || best.score < policy.threshold) return { kind: 'new_group' };
  if (best.labels.size > 1) return { kind: 'review', reason: 'conflicting_labels' };
  if (ranked[1] && best.score - ranked[1].score < policy.minimumMargin)
    return { kind: 'review', reason: 'ambiguous_match' };
  return { kind: 'match', groupId: best.reference.groupId, profileRef: [...best.labels][0] ?? null,
    referenceId: best.reference.id, score: best.score };
}
