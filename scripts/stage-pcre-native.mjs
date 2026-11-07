import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lstat, mkdir, open, readFile, readdir, readlink, realpath, rename, rm } from 'node:fs/promises';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const base=fileURLToPath(new URL('..',import.meta.url)), args=process.argv.slice(2);
if(args.length&&(args.length!==2||args[0]!=='--directory'))throw new Error('invalid_native_stage_option');
const directory=args.length?resolve(args[1]):join(base,'.analysis-runtime'),lockBytes=await readFile(join(base,'runtime/pcre-native.lock.json')),pin=JSON.parse(lockBytes),version=createHash('sha256').update(lockBytes).digest('hex');
const {readAnalysisRuntime}=await import('../dist/analysis-runtime.mjs');
const manifest=JSON.parse(await readFile(join(directory,'runtime.json'),'utf8'));
if(manifest.pcreNativePackage?.sha256===version){if(!(await readAnalysisRuntime(directory)).runtime.available)throw new Error('runtime_integrity_failed');console.log('Verified existing private PCRE package.');process.exit(0);}
if(!/^ID=ubuntu$/m.test(await readFile('/etc/os-release','utf8'))||process.arch!=='x64')throw new Error('unsupported_private_native_host');
const old=manifest.sharedLibraries.find(file=>file.path===pin.replaces.path);
if(!old||old.sha256!==pin.replaces.sha256)throw new Error('unexpected_host_library_generation');
const hash=bytes=>createHash('sha256').update(bytes).digest('hex');
// Audit every existing file and link, allowing only this explicitly pinned host-library transition.
const seen=new Set(),links=new Map(manifest.symlinks.map(link=>[link.path,link.target]));
function localPath(path){if(typeof path!=='string'||isAbsolute(path)||path.includes('\\')||path.split('/').some(part=>!part||part==='.'||part==='..'))throw new Error('invalid_native_inventory');return join(directory,path);}
for(const file of manifest.files){if(seen.has(file.path))throw new Error('invalid_native_inventory');const path=localPath(file.path),stat=await lstat(path);if(!stat.isFile()||stat.isSymbolicLink()||stat.size!==file.bytes||hash(await readFile(path))!==file.sha256)throw new Error('runtime_integrity_failed');seen.add(file.path);}
for(const file of manifest.sharedLibraries){if(file.path===pin.replaces.path)continue;const stat=await lstat(file.path);if(!isAbsolute(file.path)||stat.isSymbolicLink()||!stat.isFile()||stat.size!==file.bytes||hash(await readFile(file.path))!==file.sha256)throw new Error('runtime_integrity_failed');}
for(const [path,target]of links){const full=localPath(path);if(!(await lstat(full)).isSymbolicLink()||await readlink(full)!==target||!(await realpath(full)).startsWith(directory+'/'))throw new Error('runtime_integrity_failed');}
async function audit(path){for(const name of await readdir(join(directory,path))){const local=join(path,name),stat=await lstat(join(directory,local));if(stat.isDirectory())await audit(local);else if(stat.isSymbolicLink()){if(!links.has(local))throw new Error('untracked_runtime_link');}else if(!stat.isFile()||!seen.has(local))throw new Error('untracked_runtime_file');}}
for(const name of ['python','native','notices','workers'])await audit(name);
if(manifest.nativeLibraryPaths.length>=4)throw new Error('native_library_path_limit');
const stage=join(directory,'.pcre-stage-'+randomUUID()),root=join(stage,'root'),destination=join(directory,'native/extensions',version);
await mkdir(root,{recursive:true,mode:0o700});
try{
  const response=await fetch(pin.url,{signal:AbortSignal.timeout(30000)});if(!response.ok)throw new Error('native_library_download_failed');let bytes=0;const chunks=[];
  for await(const chunk of response.body){bytes+=chunk.length;if(bytes>pin.bytes)throw new Error('native_library_download_limit');chunks.push(chunk);}
  const archive=Buffer.concat(chunks);if(archive.length!==pin.bytes||hash(archive)!==pin.sha256)throw new Error('native_library_archive_mismatch');
  const archivePath=join(stage,'package.deb'),handle=await open(archivePath,'wx',0o600);try{await handle.writeFile(archive);await handle.sync();}finally{await handle.close();}
  await new Promise((accept,reject)=>execFile('/usr/bin/dpkg-deb',['-x',archivePath,root],{timeout:30000,maxBuffer:16384},error=>error?reject(error):accept()));
  const files=[],symlinks=[];
  async function inventory(path){for(const name of(await readdir(path)).sort()){const full=join(path,name),stat=await lstat(full),local=relative(root,full),target=join(destination,local);if(stat.isDirectory())await inventory(full);else if(stat.isSymbolicLink()){if(!(await realpath(full)).startsWith(root+'/'))throw new Error('external_native_link');symlinks.push({path:relative(directory,target),target:await readlink(full)});}else if(stat.isFile())files.push({path:relative(directory,target),bytes:stat.size,sha256:hash(await readFile(full)),role:'runtime'});else throw new Error('native_special_file');}}
  await inventory(root);await rename(root,destination);
  manifest.files.push(...files);manifest.symlinks.push(...symlinks);manifest.sharedLibraries=manifest.sharedLibraries.filter(file=>file.path!==pin.replaces.path);manifest.nativeLibraryPaths.push(join(destination,'usr/lib/x86_64-linux-gnu'));manifest.pcreNativePackage={sha256:version,pin};
  const pending=join(directory,'runtime.json.part'),file=await open(pending,'wx',0o600);try{await file.writeFile(JSON.stringify(manifest));await file.sync();}finally{await file.close();}await rename(pending,join(directory,'runtime.json'));
  for(const path of[dirname(destination),directory]){const handle=await open(path,'r');try{await handle.sync();}finally{await handle.close();}}
  if(!(await readAnalysisRuntime(directory)).runtime.available)throw new Error('private_native_verification_failed');
  console.log(JSON.stringify({event:'private_pcre_staged',package:pin.package,version:pin.version,archiveSha256:pin.sha256,files:files.length}));
}finally{await rm(stage,{recursive:true,force:true});}
