import { crc32, deflateRawSync } from 'node:zlib';
export interface ZipFixtureEntry { name:string|Buffer; bytes:Buffer; flags?:number; method?:number; attributes?:number; extra?:Buffer; crc?:number; size?:number }
export function makeZip(entries: ZipFixtureEntry[], options: { zip64?:boolean; split?:boolean }={}): Buffer {
  const locals: Buffer[]=[]; const central: Buffer[]=[]; let offset=0;
  for (const e of entries) {
    const name=typeof e.name==='string' ? Buffer.from(e.name) : e.name;
    const flags=e.flags ?? (typeof e.name==='string' ? 0x800 : 0); const extra=e.extra ?? Buffer.alloc(0);
    const data=e.method===8 ? deflateRawSync(e.bytes) : e.bytes; const crc=e.crc ?? crc32(e.bytes);
    const local=Buffer.alloc(30); local.writeUInt32LE(0x04034b50);local.writeUInt16LE(20,4);local.writeUInt16LE(flags,6);local.writeUInt16LE(e.method ?? 0,8);local.writeUInt32LE(crc,14);local.writeUInt32LE(data.length,18);local.writeUInt32LE(e.size ?? e.bytes.length,22);local.writeUInt16LE(name.length,26);local.writeUInt16LE(extra.length,28);
    const cd=Buffer.alloc(46);cd.writeUInt32LE(0x02014b50);cd.writeUInt16LE(e.attributes ? 0x314 : 20,4);cd.writeUInt16LE(20,6);cd.writeUInt16LE(flags,8);cd.writeUInt16LE(e.method ?? 0,10);cd.writeUInt32LE(crc,16);cd.writeUInt32LE(data.length,20);cd.writeUInt32LE(e.size ?? e.bytes.length,24);cd.writeUInt16LE(name.length,28);cd.writeUInt16LE(extra.length,30);cd.writeUInt32LE(e.attributes ?? 0,38);cd.writeUInt32LE(offset,42);
    locals.push(local,name,extra,data);central.push(cd,name,extra);offset+=local.length+name.length+extra.length+data.length;
  }
  const directory=Buffer.concat(central); const end=Buffer.alloc(22);end.writeUInt32LE(0x06054b50);end.writeUInt16LE(options.split ? 1 : 0,4);end.writeUInt16LE(options.zip64 ? 0xffff : entries.length,8);end.writeUInt16LE(options.zip64 ? 0xffff : entries.length,10);end.writeUInt32LE(directory.length,12);end.writeUInt32LE(offset,16);
  const tail: Buffer[]=[];
  if (options.zip64) {
    const record=Buffer.alloc(56);record.writeUInt32LE(0x06064b50);record.writeBigUInt64LE(44n,4);record.writeUInt16LE(45,12);record.writeUInt16LE(45,14);record.writeBigUInt64LE(BigInt(entries.length),24);record.writeBigUInt64LE(BigInt(entries.length),32);record.writeBigUInt64LE(BigInt(directory.length),40);record.writeBigUInt64LE(BigInt(offset),48);
    const locator=Buffer.alloc(20);locator.writeUInt32LE(0x07064b50);locator.writeBigUInt64LE(BigInt(offset+directory.length),8);locator.writeUInt32LE(1,16);tail.push(record,locator);
    end.writeUInt16LE(0xffff,8);end.writeUInt16LE(0xffff,10);end.writeUInt32LE(0xffffffff,12);end.writeUInt32LE(0xffffffff,16);
  }
  return Buffer.concat([...locals,directory,...tail,end]);
}
