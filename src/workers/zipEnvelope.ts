import { open } from 'node:fs/promises';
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
    if (centralOffset+centralSize>boundary || centralOffset<0) return invalid();
    if (count>10_000) throw new Error('archive_entry_limit');
    return {centralOffset,entryCount:count};
  } finally { await file.close(); }
}
