import { StudioError } from '../errors';
import type { ReferenceKind } from './declarationTypes';
export function referenceKind(value:unknown):ReferenceKind{if(value!=='profile'&&value!=='permission'&&value!=='scene')throw new StudioError(400,'invalid_reference_kind');return value;}
export function optionalReference(value:unknown):string|null{
  if(value===null||value===undefined)return null;if(typeof value!=='string'||[...value].some(char=>char.charCodeAt(0)<32||char.charCodeAt(0)===127))throw new StudioError(400,'invalid_reference');
  const ref=value.trim().normalize('NFC');if([...ref].length>128)throw new StudioError(400,'invalid_reference');return ref||null;
}
export function stableReference(value:unknown):string{const ref=optionalReference(value);if(!ref)throw new StudioError(400,'invalid_reference');return ref;}
