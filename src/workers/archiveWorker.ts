import * as yauzl from 'yauzl';
import { crc32 } from 'node:zlib';
import { createHash } from 'node:crypto';
import type { EntryHeader } from '../imports/importTypes';
import { openWorkerRuntime } from './workerRuntime';
import { validateLocalSpans, zipEnvelope } from './zipEnvelope';

function decodeName(flags:number,raw:Buffer,extra:yauzl.ExtraField[]):string {
  if (raw.length>1024) throw new Error('archive_name_limit');
  const unicode=extra.filter(field=>field.id===0x7075);
  if (unicode.length>1) throw new Error('ambiguous_archive_name');
  let utf8:string|null=null;
  if (flags&0x800) utf8=new TextDecoder('utf-8',{fatal:true}).decode(raw);
  if (unicode.length) {
    const data=unicode[0].data;
    if (data.length<6 || data[0]!==1 || data.readUInt32LE(1)!==crc32(raw)) throw new Error('ambiguous_archive_name');
    const value=new TextDecoder('utf-8',{fatal:true}).decode(data.subarray(5));
    if (utf8!==null && value!==utf8) throw new Error('ambiguous_archive_name');
  }
  const name=yauzl.getFileNameLowLevel(flags,raw,extra,true);
  if (Buffer.byteLength(name)>1024 || yauzl.validateFileName(name)) throw new Error('unsafe_archive_path'); return name;
}
const specialExtra=(fields:yauzl.ExtraField[]):boolean => fields.some(field=>[0x000d,0x5855,0x756e].includes(field.id));
async function main():Promise<void> {
  const runtime=await openWorkerRuntime();let zip:yauzl.ZipFile|undefined;let records:Array<{entry:yauzl.Entry;header:EntryHeader}>=[];let path:string|null=null;let inventoried=false;
  try {
    for await (const command of runtime.commands) {
      const p=(command.payload ?? {}) as Record<string,unknown>;
      if (command.type==='init') { if (p.inputPath!=='/input') throw new Error('invalid_worker_input');path='/input';continue; }
      if (command.type==='finish') break;
      if (command.type==='inventory') {
        if (!path || inventoried || zip) throw new Error('invalid_worker_command');
        const bounds=await zipEnvelope(path);zip=await yauzl.openPromise(path,{lazyEntries:true,autoClose:false,decodeStrings:false,validateEntrySizes:true,strictFileNames:true});
        if (zip.entryCount!==bounds.entryCount) throw new Error('invalid_zip_structure');
        for await (const entry of zip.eachEntry()) {
          const ordinal=records.length+1;
          try {
            const name=decodeName(entry.generalPurposeBitFlag,entry.fileNameRaw,entry.extraFields);
            const local=await zip.readLocalFileHeaderPromise(entry);
            if (!entry.fileNameRaw.equals(local.fileName) || local.generalPurposeBitFlag!==entry.generalPurposeBitFlag || local.compressionMethod!==entry.compressionMethod || local.fileDataStart+entry.compressedSize>bounds.centralOffset) throw new Error('invalid_zip_structure');
            const descriptor=Boolean(entry.generalPurposeBitFlag&8);
            const validSize=(actual:number,expected:number):boolean => actual===expected || actual===0xffffffff || descriptor && actual===0;
            if (!validSize(local.compressedSize,entry.compressedSize) || !validSize(local.uncompressedSize,entry.uncompressedSize) || local.crc32!==entry.crc32 && !(descriptor && local.crc32===0)) throw new Error('invalid_zip_structure');
            const localExtra=yauzl.parseExtraFields(local.extraField);
            if (localExtra.some(field=>field.id===0x7075) && decodeName(local.generalPurposeBitFlag,local.fileName,localExtra)!==name) throw new Error('ambiguous_archive_name');
            const header:EntryHeader={ordinal,name,rawName:entry.fileNameRaw.toString('base64'),flags:entry.generalPurposeBitFlag,method:entry.compressionMethod,crc32:entry.crc32,compressedBytes:entry.compressedSize,uncompressedBytes:entry.uncompressedSize,externalAttributes:entry.externalFileAttributes,versionMadeBy:entry.versionMadeBy,localHeaderOffset:entry.relativeOffsetOfLocalHeader,dataStart:local.fileDataStart,dataEnd:local.fileDataStart+entry.compressedSize,directory:name.endsWith('/'),special:specialExtra(entry.extraFields)||specialExtra(localExtra)};
            if (header.directory) {
              if (header.uncompressedBytes!==0 || header.crc32!==0) throw new Error('invalid_zip_structure');
              const empty=await zip.openReadStreamPromise(entry);
              for await (const bytes of empty) if ((bytes as Buffer).length!==0) throw new Error('invalid_zip_structure');
            }
            records.push({entry,header});await runtime.send('entry',header);
          } catch (error) { await runtime.send('entry_error',{ordinal,reasonCode:'invalid_archive_entry',rawNameSha256:createHash('sha256').update(entry.fileNameRaw).digest('hex')});throw error; }
        }
        await validateLocalSpans(path,records.map(record=>record.header),bounds.centralOffset);
        inventoried=true;await runtime.send('inventory_end',{count:records.length});continue;
      }
      if (!inventoried || !zip || !Number.isInteger(p.ordinal) || Number(p.ordinal)<1 || Number(p.ordinal)>records.length) throw new Error('invalid_worker_command');
      const {entry,header}=records[Number(p.ordinal)-1];
      if (header.directory || ![0,8].includes(header.method) || header.flags&0x41) { await runtime.send('entry_error',{ordinal:header.ordinal,reasonCode:'entry_unreadable'});continue; }
      if (command.type==='peek') {
        let stream:Awaited<ReturnType<yauzl.ZipFile['openReadStreamPromise']>>|undefined;
        try {
          stream=await zip.openReadStreamPromise(entry);const chunks:Buffer[]=[];let total=0;
          for await (const raw of stream) { const bytes=Buffer.from(raw as Uint8Array).subarray(0,512-total);chunks.push(bytes);total+=bytes.length;if(total===512) break; }
          await runtime.send('prefix',{ordinal:header.ordinal,base64:Buffer.concat(chunks).toString('base64')});
        } catch { await runtime.send('entry_error',{ordinal:header.ordinal,reasonCode:'entry_decompression_failed'}); }
        finally { stream?.destroy(); }
      } else if (command.type==='read') {
        const max=Number(p.maxBytes);if(!Number.isInteger(max)||max<0||max>67_108_864) throw new Error('invalid_worker_command');
        await runtime.send('entry_begin',{ordinal:header.ordinal});
        try {
          if (header.uncompressedBytes>max) throw new Error('entry_byte_limit');
          const stream=await zip.openReadStreamPromise(entry);let total=0;
          for await (const raw of stream) {
            const bytes=Buffer.from(raw as Uint8Array);total+=bytes.length;
            if (total>max || total>header.uncompressedBytes) {stream.destroy();throw new Error('entry_byte_limit');}
            for(let offset=0;offset<bytes.length;offset+=65_536) await runtime.data(bytes.subarray(offset,offset+65_536));
          }
          if(total!==header.uncompressedBytes) throw new Error('entry_size_mismatch');await runtime.send('entry_end',{ordinal:header.ordinal});
        } catch { await runtime.send('entry_error',{ordinal:header.ordinal,reasonCode:'entry_decompression_failed'}); }
      } else throw new Error('invalid_worker_command');
    }
  } catch (error) {
    const known=['invalid_zip_structure','archive_multipart','archive_entry_limit','archive_name_limit','ambiguous_archive_name','unsafe_archive_path'];
    await runtime.send('failure',{reasonCode:error instanceof Error && known.includes(error.message) ? error.message : 'invalid_zip_structure',inventoryComplete:false});
  } finally { records=[];zip?.close();process.stdin.destroy(); }
}
void main().catch(()=>{process.exitCode=1;process.stdin.destroy();});
