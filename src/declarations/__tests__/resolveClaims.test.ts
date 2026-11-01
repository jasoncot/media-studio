import { fileURLToPath } from 'node:url';
import { beforeAll,describe,expect,it } from 'vitest';
import { createArchivePolicy } from '../../imports/archivePolicy';
import type { ArchivePolicy } from '../../imports/archivePolicy';
import { loadCaseFold17 } from '../../imports/unicodeCaseFold';
import { parseImportSettings,parseManifest } from '../manifestParser';
import { resolveEntryClaims } from '../resolveClaims';
import type { ClaimResolutionInput,MediaReference } from '../declarationTypes';
let policy:ArchivePolicy;beforeAll(async()=>{policy=createArchivePolicy(await loadCaseFold17(fileURLToPath(new URL('../../../resources/unicode-17.0.0/CaseFolding.txt',import.meta.url))));});
function input(path:string):ClaimResolutionInput{return{policy,pathKey:path,sha256:'a'.repeat(64),settings:parseImportSettings({defaults:{profileRef:'performer',permissionRef:'declared'}},policy),rows:[],errors:[],references:[{id:'p',seq:1,kind:'profile',ref:'performer',name:null,createdAt:1},{id:'q',seq:2,kind:'permission',ref:'declared',name:null,createdAt:1}] as MediaReference[]};}
describe('declarations remain proposed claims',()=>{
  it('blankBaselineDoesNotInheritDefaultProfile',()=>{
    const value=input('room.png');value.rows=parseManifest(Buffer.from('path,profile_ref,permission_ref,asset_role\nroom.png,,,scene_baseline\n'),policy).rows;
    const claims=resolveEntryClaims(value);expect(claims.effectiveProfileRefs).toEqual([]);expect(claims.permissionRef).toBeNull();expect(claims.assetRole).toBe('scene_baseline');expect(claims).not.toHaveProperty('approvedPurpose');
  });
  it('folderPrefixesRespectSegmentBoundaries',()=>{
    const value=input('settings/x.jpg');value.settings.folders=[{path:'set',profileRef:null,permissionRef:null}];expect(resolveEntryClaims(value).effectiveProfileRefs).toEqual(['performer']);
    value.pathKey='set/deeper/x.jpg';value.settings.folders.push({path:'set/deeper',profileRef:'performer',permissionRef:null});expect(resolveEntryClaims(value).permissionRef).toBeNull();
  });
  it('conflictingClaimsRemainUnresolved',()=>{
    const value=input('set/x.jpg');value.settings.folders=[{path:'set',profileRef:'performer',permissionRef:'declared'}];value.rows=parseManifest(Buffer.from('path,profile_ref,permission_ref\nset/x.jpg,,\n'),policy).rows;
    expect(resolveEntryClaims(value)).toMatchObject({effectiveProfileRefs:[],permissionRef:null,requiresReview:true});expect(resolveEntryClaims(value).conflicts).toContain('manifest_folder_conflict');
    value.rows.push(value.rows[0]);expect(resolveEntryClaims(value).conflicts).toContain('duplicate_manifest_target');
  });
});
