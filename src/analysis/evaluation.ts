import type { Rect } from '../../shared/geometryTypes';
import { StudioError } from '../errors';
import { requireUuid } from '../submissions/validation';
import type { PilotAuthorizations, Permit } from './analysisTypes';
import type { DetectionMetrics, EvaluationManifest, EvaluationPermit, EvaluationSample, MaskMetrics, ScoredDetection } from './evaluationTypes';

function rectangle(value: unknown): Rect {
  const row = exact(value,['x','y','width','height']); const box = row as unknown as Rect;
  if (![box.x,box.y,box.width,box.height].every(value => typeof value === 'number' && Number.isFinite(value)) || box.x < 0 || box.y < 0 || box.width <= 0 || box.height <= 0 || box.width*box.height>64_000_000 || box.x+box.width>64_000_000 || box.y+box.height>64_000_000) throw new Error('invalid_evaluation_geometry');
  return {x:box.x,y:box.y,width:box.width,height:box.height};
}
function exact(value: unknown,keys: string[]): Record<string,unknown> { if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== keys.length || Object.keys(value).some(key => !keys.includes(key))) throw new Error('invalid_evaluation_manifest');return value as Record<string,unknown>; }
function overlap(a: Rect,b: Rect): number { const intersection = Math.max(0,Math.min(a.x+a.width,b.x+b.width)-Math.max(a.x,b.x))*Math.max(0,Math.min(a.y+a.height,b.y+b.height)-Math.max(a.y,b.y));return intersection/(a.width*a.height+b.width*b.height-intersection); }
export function evaluateDetections(predicted: ScoredDetection[],truth: Rect[],iouThreshold: number): DetectionMetrics {
  if (!Array.isArray(predicted) || !Array.isArray(truth) || predicted.length>256 || truth.length>256 || !Number.isFinite(iouThreshold) || iouThreshold<=0 || iouThreshold>1) throw new Error('invalid_evaluation_input');
  const ids=new Set<string>(); const ordered=predicted.map(item=>{rectangle(item.box);if(typeof item.id!=='string'||!item.id||ids.has(item.id)||!Number.isFinite(item.score)||item.score<0||item.score>1)throw new Error('invalid_evaluation_input');ids.add(item.id);return item;}).sort((a,b)=>b.score-a.score||(a.id<b.id?-1:a.id>b.id?1:0));
  truth.forEach(rectangle); const used=new Set<number>(),matches:DetectionMetrics['matches']=[];
  for(const item of ordered) { let best=-1,bestOverlap=0;for(const [index,box] of truth.entries()) { if(used.has(index))continue;const iou=overlap(item.box,box);if(iou>=iouThreshold&&(best<0||iou>bestOverlap)){best=index;bestOverlap=iou;} } if(best>=0){used.add(best);matches.push({predictionId:item.id,truthIndex:best,iou:bestOverlap});} }
  return {truePositives:matches.length,falsePositives:predicted.length-matches.length,falseNegatives:truth.length-matches.length,precision:predicted.length?matches.length/predicted.length:null,recall:truth.length?matches.length/truth.length:null,matches};
}
export function evaluateMask(predicted: Uint8Array,truth: Uint8Array,width: number,height: number): MaskMetrics {
  if(!Number.isInteger(width)||!Number.isInteger(height)||width<1||height<1||width>1280||height>1280||!(predicted instanceof Uint8Array)||!(truth instanceof Uint8Array)||predicted.length!==width*height||truth.length!==width*height)throw new Error('invalid_evaluation_mask');
  let tp=0,fp=0,fn=0,tn=0;for(let index=0;index<truth.length;index++){const a=predicted[index],b=truth[index];if((a!==0&&a!==255)||(b!==0&&b!==255))throw new Error('invalid_evaluation_mask');if(a&&b)tp++;else if(a)fp++;else if(b)fn++;else tn++;}
  return {truePositivePixels:tp,falsePositivePixels:fp,falseNegativePixels:fn,trueNegativePixels:tn,iou:tp+fp+fn?tp/(tp+fp+fn):null,recall:tp+fn?tp/(tp+fn):null,precision:tp+fp?tp/(tp+fp):null};
}
const strataValues:Record<string,string[]>={pose:['frontal','profile','mixed','unknown'],size:['small','medium','large','mixed','unknown'],occlusion:['none','partial','heavy','mixed','unknown'],costume:['present','absent','mixed','unknown'],group:['solo','group','mixed','unknown'],quality:['high','low','mixed','unknown']};
export function readEvaluationManifest(value: unknown): EvaluationManifest {
  try {
    const root=exact(value,['schema','datasetId','studioId','split','samples']);if(root.schema!==1||(root.split!=='technical_smoke'&&root.split!=='pilot_validation')||!Array.isArray(root.samples)||root.samples.length<1||root.samples.length>10_000)throw new Error();
    const datasetId=requireUuid(root.datasetId,'invalid_evaluation_manifest'),studioId=requireUuid(root.studioId,'invalid_evaluation_manifest'),seen=new Set<string>();
    const samples:EvaluationSample[]=root.samples.map((item:unknown)=>{
      const row=exact(item,['entryId','submissionId','permits','faces','people','mask','strata']),entryId=requireUuid(row.entryId,'invalid_evaluation_manifest'),submissionId=requireUuid(row.submissionId,'invalid_evaluation_manifest');if(seen.has(entryId))throw new Error();seen.add(entryId);
      if(!Array.isArray(row.permits)||row.permits.length<1||row.permits.length>2)throw new Error();const purposes=new Set<string>();
      const permits:EvaluationPermit[]=row.permits.map((item:unknown)=>{const permit=exact(item,['purpose','generation','grantId']);if((permit.purpose!=='crop_review'&&permit.purpose!=='exclusion_review')||!Number.isSafeInteger(permit.generation)||Number(permit.generation)<1||purposes.has(permit.purpose))throw new Error();purposes.add(permit.purpose);return {purpose:permit.purpose,generation:Number(permit.generation),grantId:requireUuid(permit.grantId,'invalid_evaluation_manifest')};});
      const boxes=(value:unknown):Rect[]|null=>{if(value===null)return null;if(!Array.isArray(value)||value.length>256)throw new Error();return (value as unknown[]).map(rectangle);};
      let mask:EvaluationSample['mask']=null;
      if(row.mask!==null){const data=exact(row.mask,['file','sha256','width','height']);if(typeof data.file!=='string'||!data.file||data.file.startsWith('/')||data.file.includes('\\')||data.file.split('/').some(part=>part==='..'||part==='.'||!part)||typeof data.sha256!=='string'||!/^[a-f0-9]{64}$/.test(data.sha256)||!Number.isInteger(data.width)||!Number.isInteger(data.height)||Number(data.width)<1||Number(data.width)>1280||Number(data.height)<1||Number(data.height)>1280)throw new Error();mask={file:data.file,sha256:data.sha256,width:Number(data.width),height:Number(data.height)};}
      if((row.people!==null||mask!==null)&&!purposes.has('exclusion_review'))throw new Error();
      if(!row.strata||typeof row.strata!=='object'||Array.isArray(row.strata))throw new Error();const strata:EvaluationSample['strata']={};for(const [key,value]of Object.entries(row.strata)){if(typeof value!=='string'||!strataValues[key]?.includes(value))throw new Error();strata[key as keyof typeof strata]=value;}
      return {entryId,submissionId,permits,faces:boxes(row.faces),people:boxes(row.people),mask,strata};
    });return {schema:1,datasetId,studioId,split:root.split,samples};
  } catch { throw new StudioError(400,'invalid_evaluation_manifest'); }
}
export function authorizeEvaluationSample(authorizations: PilotAuthorizations,sample: Pick<EvaluationSample,'entryId'|'permits'>): Permit[] {
  if(!Array.isArray(sample.permits)||sample.permits.length<1||sample.permits.length>2||new Set(sample.permits.map(permit=>permit.purpose)).size!==sample.permits.length)throw new StudioError(400,'invalid_evaluation_scope');
  return sample.permits.map(expected=>{const permit=authorizations.requirePermit(sample.entryId,expected.purpose);if(permit.generation!==expected.generation||permit.grantId!==expected.grantId)throw new StudioError(403,'evaluation_scope_changed');authorizations.assertCurrent(permit);return permit;});
}
