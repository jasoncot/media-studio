import { expect, it } from 'vitest';
import { cosineSimilarity, matchFace } from '../grouping/groupingMatcher';
const query = { modelDigest:'a'.repeat(64), embedding:[1,0], qualityAccepted:true };
const policy = { modelDigest:query.modelDigest, evaluationDigest:'b'.repeat(64), threshold:0.95, minimumMargin:0.1, enabled:true };
const reference = { id:'reference',groupId:'group-a',profileRef:'model-a',trusted:true,eligible:true,...query };
it('uses reviewed references for a unique strong match', () => {
  expect(matchFace(query,[reference],policy)).toMatchObject({kind:'match',groupId:'group-a',profileRef:'model-a'});
});
it('never promotes provisional references into trusted identity matches', () => {
  expect(matchFace(query,[{...reference,trusted:false}],policy)).toEqual({kind:'new_group'});
});
it('abstains on a close second group even if both scores exceed threshold', () => {
  expect(matchFace(query,[reference,{...reference,id:'other',groupId:'group-b',profileRef:'model-b',embedding:[0.99,0.01]}],policy)).toMatchObject({kind:'review',reason:'ambiguous_match'});
});
it('requires valid enabled policy, matching model and accepted quality', () => {
  expect(matchFace(query,[reference],{...policy,enabled:false})).toMatchObject({kind:'review',reason:'policy_disabled'});
  expect(matchFace({...query,qualityAccepted:false},[reference],policy)).toMatchObject({kind:'review',reason:'crop_quality'});
  expect(() => matchFace(query,[reference],{...policy,evaluationDigest:''})).toThrow();
  expect(matchFace(query,[{...reference,eligible:false}],policy)).toEqual({kind:'new_group'});
  expect(() => matchFace({...query,embedding:[NaN,0]},[reference],policy)).toThrow();
});
it('does not treat several references from the same group as competing identities', () => {
  expect(matchFace(query,[reference,{...reference,id:'second'}],policy)).toMatchObject({kind:'match',groupId:'group-a'});
});
it('rejects conflicting identity labels within a group and incompatible vectors', () => {
  expect(matchFace(query,[reference,{...reference,id:'second',profileRef:'model-b'}],policy)).toMatchObject({kind:'review',reason:'conflicting_labels'});
  expect(() => matchFace(query,[{...reference,embedding:[1,0,0]}],policy)).toThrow();
});
it('creates a provisional group only when no trusted group passes the threshold', () => {
  expect(matchFace(query, [], policy)).toEqual({kind:'new_group'});
  expect(matchFace(query, [{...reference, embedding:[0,1]}], policy)).toEqual({kind:'new_group'});
});
it('uses the group label even when its strongest reference is anonymous', () => {
  expect(matchFace(query, [reference,{...reference,id:'anonymous',profileRef:null}], policy))
    .toMatchObject({kind:'match',profileRef:'model-a'});
});
it('compares the runner-up even if it is below the match threshold', () => {
  expect(matchFace(query, [reference,{...reference,id:'other',groupId:'group-b',embedding:[0.94,Math.sqrt(1-0.94**2)]}], policy))
    .toMatchObject({kind:'review',reason:'ambiguous_match'});
});
it('ignores low-quality references and refuses to mix model versions', () => {
  expect(matchFace(query,[{...reference,qualityAccepted:false}],policy)).toEqual({kind:'new_group'});
  expect(() => matchFace({...query,modelDigest:'c'.repeat(64)},[reference],policy)).toThrow('Incompatible recognition model');
  expect(() => matchFace(query,[{...reference,modelDigest:'c'.repeat(64)}],policy)).toThrow('Incompatible recognition model');
});
it('rejects zero vectors and invalid thresholds or ambiguity margins', () => {
  for (const embedding of [[],[0,0],[Infinity,1]])
    expect(() => matchFace({...query,embedding},[reference],policy)).toThrow();
  for (const override of [{threshold:NaN},{threshold:1.01},{minimumMargin:0},{minimumMargin:-1}])
    expect(() => matchFace(query,[reference],{...policy,...override})).toThrow('Invalid matching policy');
});
it('normalizes finite large and tiny vectors without overflow or underflow', () => {
  expect(cosineSimilarity([1e300,1e300],[1e-300,1e-300])).toBeCloseTo(1);
  expect(cosineSimilarity([1,0],[-1,0])).toBe(-1);
});
