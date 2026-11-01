import type { ArchivePolicy } from '../imports/archivePolicy';
import type { ImportSettings } from '../imports/importTypes';
export type ReferenceKind='profile'|'permission'|'scene';
export interface MediaReference{id:string;seq:number;kind:ReferenceKind;ref:string;name:string|null;createdAt:number}
export interface ReferenceResult{reference:MediaReference;replayed:boolean}
export interface ReferencePage{items:MediaReference[];nextAfter:number|null}
export interface ReferenceRegistry{register(kind:ReferenceKind,input:{ref:string;name?:string},key:string):ReferenceResult;get(kind:ReferenceKind,ref:string):MediaReference|null;list(kind:ReferenceKind,after:number,limit:number):ReferencePage}
export interface ManifestError{code:string;line:number|null;key?:string}
export interface ManifestRow{line:number;rawBytes:number;path:string;key:string;profileRef:string|null;permissionRef:string|null;sha256:string|null;assetRole:'source'|'scene_baseline';sceneRef:string|null}
export interface ManifestResult{rows:ManifestRow[];documentErrors:ManifestError[];rowErrors:ManifestError[]}
export interface SourceClaim{source:'default'|'folder'|'manifest';line?:number;path?:string;profileRefs:string[];permissionRef:string|null;assetRole:'source'|'scene_baseline';sceneRef:string|null;applied:boolean}
export interface EntryClaims{effectiveProfileRefs:string[];permissionRef:string|null;assetRole:'source'|'scene_baseline';sceneRef:string|null;sources:SourceClaim[];conflicts:string[];requiresReview:boolean}
export interface ClaimResolutionInput{policy:ArchivePolicy;pathKey:string;sha256:string|null;settings:ImportSettings;rows:ManifestRow[];errors:ManifestError[];references:MediaReference[]}
