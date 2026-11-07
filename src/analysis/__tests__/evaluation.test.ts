import { describe, expect, it } from 'vitest';
import { evaluateDetections, evaluateMask, readEvaluationManifest, authorizeEvaluationSample } from '../evaluation';
import type { PilotAuthorizations } from '../analysisTypes';

describe('non-identity evaluation metrics', () => {
  it('onePredictionCannotMatchTwoTruthRegions and ties are stable', () => {
    const box={x:0,y:0,width:10,height:10};const result=evaluateDetections([{id:'b',score:.8,box},{id:'a',score:.8,box}],[box,box],.5);
    expect(result.matches.map(match=>[match.predictionId,match.truthIndex])).toEqual([['a',0],['b',1]]);
    expect(evaluateDetections([{id:'one',score:.9,box}],[box,box],.5)).toMatchObject({truePositives:1,falseNegatives:1,falsePositives:0,precision:1,recall:.5});
    expect(evaluateDetections([],[],.5)).toMatchObject({precision:null,recall:null});
  });
  it('missingPeopleAndOverMaskingAreSeparate', () => {
    expect(evaluateMask(new Uint8Array([255,0,255,0]),new Uint8Array([255,255,0,0]),2,2)).toMatchObject({falseNegativePixels:1,falsePositivePixels:1,truePositivePixels:1,iou:1/3});
    expect(evaluateMask(new Uint8Array(1),new Uint8Array(1),1,1).iou).toBeNull();
  });
  it('rejects identity/demographic fields and reports missing annotations as missing', () => {
    const sample={entryId:'10000000-0000-4000-8000-000000000001',submissionId:'20000000-0000-4000-8000-000000000002',permits:[{purpose:'crop_review',generation:1,grantId:'30000000-0000-4000-8000-000000000003'}],faces:null,people:null,mask:null,strata:{}};
    const manifest=readEvaluationManifest({schema:1,datasetId:'40000000-0000-4000-8000-000000000004',studioId:'50000000-0000-4000-8000-000000000005',split:'technical_smoke',samples:[sample]});
    expect(manifest.samples[0].faces).toBeNull();expect(manifest.samples[0].strata).toEqual({});
    expect(()=>readEvaluationManifest({...manifest,samples:[{...sample,personName:'private'}]})).toThrow('invalid_evaluation_manifest');
    expect(()=>readEvaluationManifest({...manifest,samples:[{...sample,strata:{ethnicity:'inferred'}}]})).toThrow('invalid_evaluation_manifest');
  });
  it('unauthorizedEvaluationCannotReadMedia', () => {
    let opened=false;const auth={requirePermit:()=>({entryId:'entry',purpose:'crop_review',generation:3,grantId:'new'}),assertCurrent() {}} as unknown as PilotAuthorizations;
    expect(()=>{authorizeEvaluationSample(auth,{entryId:'entry',permits:[{purpose:'crop_review',generation:1,grantId:'old'}]});opened=true;}).toThrow('evaluation_scope_changed');expect(opened).toBe(false);
    expect(()=>authorizeEvaluationSample(auth,{entryId:'entry',permits:[]})).toThrow('invalid_evaluation_scope');
  });
});
