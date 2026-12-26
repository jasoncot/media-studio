import { MAX_ARCHIVE_ENTRIES } from '../../shared/archiveLimits';
import { parse } from 'csv-parse/sync';
import { StudioError } from '../errors';
import type { ArchivePolicy } from '../imports/archivePolicy';
import type { ImportSettings } from '../imports/importTypes';
import { optionalReference } from './referenceValidation';
import type { ManifestError,ManifestResult,ManifestRow } from './declarationTypes';
function object(value:unknown,allowed:readonly string[]):Record<string,unknown>{if(!value||typeof value!=='object'||Array.isArray(value)||Object.keys(value).some(key=>!allowed.includes(key)))throw new StudioError(400,'invalid_import_settings');return value as Record<string,unknown>;}
export function parseImportSettings(value:unknown,policy:ArchivePolicy):ImportSettings{
  const root=object(value,['manifestPath','defaults','folders']);const defaults=root.defaults===undefined?{}:object(root.defaults,['profileRef','permissionRef']);
  const manifestPath=root.manifestPath===null?null:root.manifestPath===undefined?'manifest.csv':typeof root.manifestPath==='string'?policy.path(root.manifestPath,false).key:(()=>{throw new StudioError(400,'invalid_import_settings');})();
  if(root.folders!==undefined&&(!Array.isArray(root.folders)||root.folders.length>100))throw new StudioError(400,'invalid_import_settings');const seen=new Set<string>();
  const folders=((root.folders??[]) as unknown[]).map(value=>{const folder=object(value,['path','profileRef','permissionRef']);if(typeof folder.path!=='string')throw new StudioError(400,'invalid_import_settings');const path=policy.path(folder.path,true).key;if(seen.has(path))throw new StudioError(400,'duplicate_folder_mapping');seen.add(path);return{path,profileRef:optionalReference(folder.profileRef),permissionRef:optionalReference(folder.permissionRef)};}).sort((a,b)=>a.path<b.path?-1:a.path>b.path?1:0);
  return{manifestPath,defaults:{profileRef:optionalReference(defaults.profileRef),permissionRef:optionalReference(defaults.permissionRef)},folders};
}
export function parseManifest(bytes:Uint8Array,policy:ArchivePolicy):ManifestResult{
  const fail=(code:string,line:number|null=null):ManifestResult=>({rows:[],documentErrors:[{code,line}],rowErrors:[]});if(bytes.byteLength>1_048_576)return fail('manifest_byte_limit');
  let text:string;try{text=new TextDecoder('utf-8',{fatal:true,ignoreBOM:true}).decode(bytes);}catch{return fail('manifest_utf8_invalid');}if(text.startsWith('\ufeff'))text=text.slice(1);
  const data=Buffer.from(text);const records:Array<{line:number;bytes:number}>=[];let quoted=false;let start=0;let line=1;let firstLine=1;
  for(let index=0;index<data.length;index++){
    if(data[index]===34){if(quoted&&data[index+1]===34)index++;else quoted=!quoted;}
    if(data[index]===10){line++;if(!quoted){const size=index-start-(index>start&&data[index-1]===13?1:0);if(size>4096)return fail('manifest_record_limit',firstLine);records.push({line:firstLine,bytes:size});start=index+1;firstLine=line;}}
    if(index-start>4096)return fail('manifest_record_limit',firstLine);
  }
  if(start<data.length){if(data.length-start>4096)return fail('manifest_record_limit',firstLine);records.push({line:firstLine,bytes:data.length-start});}
  if(records.length > MAX_ARCHIVE_ENTRIES + 1)return fail('manifest_row_limit');
  let parsed:unknown;try{parsed=parse(text,{columns:false,bom:false,record_delimiter:['\r\n','\n'],max_record_size:4096,relax_column_count:false});}catch{return fail('manifest_csv_invalid');}
  if(!Array.isArray(parsed)||!parsed.length||parsed.some(row=>!Array.isArray(row)||row.some(value=>typeof value!=='string')))return fail('manifest_schema_invalid');const rows=parsed as string[][];const header=rows[0];
  const allowed=['path','profile_ref','permission_ref','sha256','asset_role','scene_ref'];
  if(new Set(header).size!==header.length||header.some(name=>!allowed.includes(name))||!['path','profile_ref','permission_ref'].every(name=>header.includes(name)))return fail('manifest_schema_invalid');
  const result:ManifestResult={rows:[],documentErrors:[],rowErrors:[]};
  for(let index=1;index<rows.length;index++){
    const row=rows[index];const field=(name:string):string=>header.includes(name)?row[header.indexOf(name)]:'';let key:string|undefined;const provenance=records[index];
    try{
      const path=field('path');key=policy.path(path,false).key;const profileRef=optionalReference(field('profile_ref'));const permissionRef=optionalReference(field('permission_ref'));const sceneRef=optionalReference(field('scene_ref'));
      const rawHash=field('sha256').trim();if(rawHash&&!/^[a-fA-F0-9]{64}$/.test(rawHash))throw new StudioError(422,'manifest_sha256_invalid');
      const role=field('asset_role').trim()||'source';if(role!=='source'&&role!=='scene_baseline')throw new StudioError(422,'manifest_role_invalid');
      const value:ManifestRow={line:provenance.line,rawBytes:provenance.bytes,path,key,profileRef,permissionRef,sceneRef,sha256:rawHash?rawHash.toLowerCase():null,assetRole:role};result.rows.push(value);
    }catch(error){const issue:ManifestError={code:error instanceof StudioError?error.code:'manifest_row_invalid',line:provenance.line,...(key?{key}:{})};result.rowErrors.push(issue);}
  }
  return result;
}
