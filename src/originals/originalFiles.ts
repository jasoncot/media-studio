import { constants } from 'node:fs';
import { open,lstat,mkdir,readdir,realpath,rename,unlink,rmdir,statfs } from 'node:fs/promises';
import { dirname,join,resolve,relative } from 'node:path';
import { createHash } from 'node:crypto';
import { crc32 } from 'node:zlib';
import { StudioError } from '../errors';
import { requireUuid } from '../submissions/validation';
import type { OriginalFiles } from './originalTypes';
const missing=(error:unknown):boolean => error instanceof Error && 'code' in error && error.code==='ENOENT';
async function sync(path:string):Promise<void> {const fd=await open(path,constants.O_RDONLY|constants.O_DIRECTORY|constants.O_NOFOLLOW);try{await fd.sync();}finally{await fd.close();}}
async function directory(path:string,create=false):Promise<void> {
  if(create) {try{await mkdir(path,{mode:0o700});await sync(dirname(path));}catch(error){if(!(error instanceof Error)||!('code' in error)||error.code!=='EEXIST')throw error;}}
  const info=await lstat(path);if(!info.isDirectory()||info.isSymbolicLink()||info.mode&0o077||await realpath(path)!==resolve(path))throw new Error('unsafe_media_path');
}
export async function openOriginalFiles(dataDirectory:string):Promise<OriginalFiles> {
  const root=join(dataDirectory,'media');await directory(root,true);
  for(const name of await readdir(root))if(!['jobs','objects'].includes(name))throw new Error('unexpected_media_entry');
  const jobs=join(root,'jobs');const objects=join(root,'objects');await directory(jobs,true);await directory(objects,true);
  if((await lstat(jobs)).dev!==(await lstat(objects)).dev)throw new Error('media_cross_device');
  const candidatePath=(jobId:string,entryId:string):string=>join(jobs,requireUuid(jobId,'invalid_import_id'),requireUuid(entryId,'invalid_entry_id')+'.part');
  const objectPath=(hash:string):string=>{if(!/^[a-f0-9]{64}$/.test(hash))throw new Error('invalid_media_hash');return join(objects,hash.slice(0,2),hash+'.bin');};
  async function checked(path:string):Promise<boolean> {
    const rel=relative(root,path);if(!/^(?:jobs\/[a-f0-9-]{36}\/[a-f0-9-]{36}\.part|objects\/[a-f0-9]{2}\/[a-f0-9]{64}\.bin)$/.test(rel))throw new Error('unsafe_media_path');
    try{await directory(dirname(path));const info=await lstat(path);if(!info.isFile()||info.isSymbolicLink()||info.mode&0o077)throw new Error('unsafe_media_path');return true;}catch(error){if(missing(error))return false;throw error;}
  }
  async function remove(path:string):Promise<void>{if(await checked(path))await unlink(path);try{await sync(dirname(path));}catch(error){if(!missing(error))throw error;}}
  async function* read(path:string,signal:AbortSignal):AsyncIterable<Uint8Array>{signal.throwIfAborted();if(!await checked(path))throw new Error('media_file_missing');const fd=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);try{for await(const chunk of fd.createReadStream({autoClose:false,highWaterMark:65_536,signal}))yield chunk as Buffer;}finally{await fd.close();}}
  return {
    candidatePath,objectPath,read,exists:checked,
    async hash(path){const digest=createHash('sha256');let bytes=0;for await(const chunk of read(path,new AbortController().signal)){bytes+=chunk.byteLength;digest.update(chunk);}return{bytes,sha256:digest.digest('hex')};},
    async write(jobId,entryId,source,maxBytes,signal){
      const path=candidatePath(jobId,entryId);await directory(dirname(path),true);const fd=await open(path,constants.O_CREAT|constants.O_EXCL|constants.O_WRONLY|constants.O_NOFOLLOW,0o600);
      let bytes=0;let crc=0;const digest=createHash('sha256');
      try{for await(const chunk of source){signal.throwIfAborted();if(!(chunk instanceof Uint8Array)||chunk.byteLength>maxBytes-bytes)throw new StudioError(422,'entry_size_mismatch');let cursor=0;while(cursor<chunk.byteLength){signal.throwIfAborted();const result=await fd.write(chunk,cursor,chunk.byteLength-cursor,bytes+cursor);if(result.bytesWritten<=0)throw new Error('media_write_stalled');cursor+=result.bytesWritten;}bytes+=chunk.byteLength;crc=crc32(chunk,crc);digest.update(chunk);}signal.throwIfAborted();await fd.sync();}finally{await fd.close();}
      await sync(dirname(path));return{bytes,crc32:crc,sha256:digest.digest('hex')};
    },
    async promote(jobId,entryId,hash){const from=candidatePath(jobId,entryId);const to=objectPath(hash);await directory(dirname(to),true);if(await checked(to))throw new Error('media_object_exists');if(!await checked(from))throw new Error('media_file_missing');await rename(from,to);await sync(dirname(to));await sync(dirname(from));},
    removeCandidate:(jobId,entryId)=>remove(candidatePath(jobId,entryId)),removeObject:hash=>remove(objectPath(hash)),
    async removeJob(jobId){const path=join(jobs,requireUuid(jobId,'invalid_import_id'));try{await directory(path);await rmdir(path);await sync(jobs);}catch(error){if(!missing(error))throw error;}},
    async freeBytes(){const info=await statfs(root,{bigint:true});return info.bavail*info.bsize;},
    async scan(){
      const candidates:Array<{jobId:string;entryId:string}>=[];const hashes:string[]=[];
      for(const jobId of await readdir(jobs)){requireUuid(jobId,'unexpected_media_entry');await directory(join(jobs,jobId));for(const name of await readdir(join(jobs,jobId))){if(!/^[a-f0-9-]{36}\.part$/.test(name))throw new Error('unexpected_media_entry');const entryId=name.slice(0,-5);await checked(candidatePath(jobId,entryId));candidates.push({jobId,entryId});}}
      for(const prefix of await readdir(objects)){if(!/^[a-f0-9]{2}$/.test(prefix))throw new Error('unexpected_media_entry');await directory(join(objects,prefix));for(const name of await readdir(join(objects,prefix))){const hash=name.slice(0,-4);if(!name.endsWith('.bin')||!hash.startsWith(prefix))throw new Error('unexpected_media_entry');await checked(objectPath(hash));hashes.push(hash);}}
      return{candidates,objects:hashes};
    },
  };
}
