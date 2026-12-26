import { MAX_ARCHIVE_ENTRIES } from '../../shared/archiveLimits';
import { open } from 'node:fs/promises';
import type { EntryHeader } from '../imports/importTypes';
export async function validateLocalSpans(path:string,headers:readonly EntryHeader[],centralOffset:number):Promise<void>{
  const file=await open(path,'r');let cursor=0;
  const invalid=():never=>{throw new Error('invalid_zip_structure');};
  try{
    const sorted=[...headers].sort((a,b)=>a.localHeaderOffset-b.localHeaderOffset);
    for(let index=0;index<sorted.length;index++){
      const header=sorted[index];if(header.localHeaderOffset!==cursor)return invalid();
      const next=sorted[index+1]?.localHeaderOffset??centralOffset;const gap=next-header.dataEnd;
      if(header.flags&8){
        if(![12,16,20,24].includes(gap))return invalid();
        const descriptor=Buffer.alloc(gap);if((await file.read(descriptor,0,gap,header.dataEnd)).bytesRead!==gap)return invalid();
        const signed=gap===16||gap===24;const offset=signed?4:0;
        if(signed&&descriptor.readUInt32LE()!==0x08074b50||descriptor.readUInt32LE(offset)!==header.crc32)return invalid();
        if(gap===12||gap===16){if(descriptor.readUInt32LE(offset+4)!==header.compressedBytes||descriptor.readUInt32LE(offset+8)!==header.uncompressedBytes)return invalid();}
        else if(descriptor.readBigUInt64LE(offset+4)!==BigInt(header.compressedBytes)||descriptor.readBigUInt64LE(offset+12)!==BigInt(header.uncompressedBytes))return invalid();
      }else if(gap!==0)return invalid();
      cursor=next;
    }
    if(cursor!==centralOffset)return invalid();
  }finally{await file.close();}
}
export async function zipEnvelope(path:string):Promise<{centralOffset:number;entryCount:number}> {
  const file=await open(path,'r');
  const invalid=():never => { throw new Error('invalid_zip_structure'); };
  const safe=(value:bigint):number => value>BigInt(Number.MAX_SAFE_INTEGER) ? invalid() : Number(value);
  const read=async (position:number,length:number):Promise<Buffer> => {
    if (!Number.isSafeInteger(position) || position<0) return invalid();
    const buffer=Buffer.alloc(length);if ((await file.read(buffer,0,length,position)).bytesRead!==length) return invalid();return buffer;
  };
  try {
    const size=(await file.stat()).size;if (size<22 || size>1_000_000_000) return invalid();
    const offset=Math.max(0,size-65_557);const tail=await read(offset,size-offset);
    let end=-1;for (let i=tail.length-22;i>=0;i--) if (tail.readUInt32LE(i)===0x06054b50 && i+22+tail.readUInt16LE(i+20)===tail.length) {end=i;break;}
    if (end<0) return invalid();
    if (tail.readUInt16LE(end+4)!==0 || tail.readUInt16LE(end+6)!==0) throw new Error('archive_multipart');
    let count=tail.readUInt16LE(end+10);if (tail.readUInt16LE(end+8)!==count) throw new Error('archive_multipart');
    let centralSize=tail.readUInt32LE(end+12);let centralOffset=tail.readUInt32LE(end+16);let boundary=offset+end;
    if (count===0xffff || centralSize===0xffffffff || centralOffset===0xffffffff) {
      const locator=await read(boundary-20,20);
      if (locator.readUInt32LE()!==0x07064b50 || locator.readUInt32LE(4)!==0 || locator.readUInt32LE(16)!==1) throw new Error('archive_multipart');
      const position=safe(locator.readBigUInt64LE(8));const record=await read(position,56);
      if (record.readUInt32LE()!==0x06064b50 || record.readBigUInt64LE(4)<44n || position+12+safe(record.readBigUInt64LE(4))!==boundary-20) return invalid();
      if (record.readUInt32LE(16)!==0 || record.readUInt32LE(20)!==0 || record.readBigUInt64LE(24)!==record.readBigUInt64LE(32)) throw new Error('archive_multipart');
      count=safe(record.readBigUInt64LE(32));centralSize=safe(record.readBigUInt64LE(40));centralOffset=safe(record.readBigUInt64LE(48));boundary=position;
    }
    // The declared span must reach the end records. A smaller forged size must
    // not conceal additional central records in an unexplained trailing gap.
    if (centralOffset+centralSize!==boundary || centralOffset<0) return invalid();
    if (count>MAX_ARCHIVE_ENTRIES) throw new Error('archive_entry_limit');
    // yauzl terminates at the declared count. Independently account for every
    // central-directory byte before allowing it to claim a complete inventory.
    let cursor=centralOffset;
    for(let ordinal=0;ordinal<count;ordinal++){
      if(cursor+46>boundary)return invalid();
      const header=await read(cursor,46);if(header.readUInt32LE()!==0x02014b50)return invalid();
      cursor+=46+header.readUInt16LE(28)+header.readUInt16LE(30)+header.readUInt16LE(32);
      if(cursor>boundary)return invalid();
    }
    if(cursor!==boundary)return invalid();
    return {centralOffset,entryCount:count};
  } finally { await file.close(); }
}
