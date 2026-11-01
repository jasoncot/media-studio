import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';
import sharp from 'sharp';
import { describe,expect,it } from 'vitest';
import { storeFixture } from '../../originals/__tests__/fixtures';
import { createLinuxWorkerRunner } from '../linuxWorkerRunner';
import { createImageValidator } from '../../imports/imageValidator';
import { registerCleanup } from '../../__tests__/fixtures';

async function validate(bytes:Buffer,name:string){
  const f=await storeFixture();f.config.workerRuntimeDirectory=fileURLToPath(new URL('../../../dist/workers',import.meta.url));const j=f.job(bytes);
  j.entry.header!.name=name;j.entry.displayPath=name;j.entry.pathKey=name;f.imports.checkpointEntry(j.job.id,j.attempt.id,1,{header:j.entry.header,displayPath:name,pathKey:name});
  await f.store.reserve(j.job.id,bytes.length);const candidate=await f.store.stage(j.job.id,j.attempt.id,j.entry,(async function*(){yield await Promise.resolve(bytes);})(),new AbortController().signal);
  const runner=createLinuxWorkerRunner({config:f.config,journal:f.imports,now:f.now});registerCleanup(async()=>{expect((await runner.recover(f.imports.listWorkers())).blockedRunIds).toEqual([]);});
  const result=await createImageValidator({runner,journal:f.imports}).validate(j.attempt,j.entry,candidate,new AbortController().signal);
  expect((await f.store.getCandidate(j.entry.id))?.sha256).toBe(createHash('sha256').update(bytes).digest('hex'));return result;
}
function pngChunk(type:string,data:Buffer):Buffer{const result=Buffer.alloc(12+data.length);result.writeUInt32BE(data.length);result.write(type,4);data.copy(result,8);result.writeUInt32BE(crc32(result.subarray(4,8+data.length)),8+data.length);return result;}
describe('contained full image decoder',()=>{
  it.each(['jpeg','png','webp'] as const)('fully decodes %s without changing original bytes',async format=>{
    const bytes=await sharp({create:{width:2,height:3,channels:3,background:'#336699'}}).toFormat(format).toBuffer();
    expect(await validate(bytes,'image.'+format)).toMatchObject({ok:true,metadata:{format,width:2,height:3}});
  });
  it('fullDecodeRejectsCorruptPixels',async()=>{
    const valid=await sharp({create:{width:10,height:10,channels:3,background:'#123456'}}).png().toBuffer();
    let offset=8;while(valid.toString('ascii',offset+4,offset+8)!=='IDAT')offset+=12+valid.readUInt32BE(offset);
    const length=valid.readUInt32BE(offset);const invalid=pngChunk('IDAT',Buffer.alloc(length,255));
    const bytes=Buffer.concat([valid.subarray(0,offset),invalid,valid.subarray(offset+12+length)]);
    await expect(sharp(bytes).metadata()).resolves.toMatchObject({width:10,height:10});
    expect(await validate(bytes,'corrupt.png')).toMatchObject({ok:false});
  });
  it.each(['jpeg','webp'] as const)('rejects corrupt %s pixels with readable metadata',async format=>{
    const valid=await sharp({create:{width:100,height:100,channels:3,background:'#123456'}}).toFormat(format).toBuffer();
    let bytes:Buffer;
    if(format==='jpeg')bytes=valid.subarray(0,valid.length-2);
    else{bytes=Buffer.from(valid);bytes.fill(255,30);}
    await expect(sharp(bytes).metadata()).resolves.toMatchObject({width:100,height:100});expect(await validate(bytes,'corrupt.'+format)).toMatchObject({ok:false});
  });
  it('animationCannotPassAsItsFirstFrame',async()=>{
    const png=await sharp({create:{width:1,height:1,channels:3,background:'red'}}).png().toBuffer();const animation=Buffer.alloc(8);animation.writeUInt32BE(2);
    expect(await validate(Buffer.concat([png.subarray(0,33),pngChunk('acTL',animation),png.subarray(33)]),'animated.png')).toMatchObject({ok:false,reasonCode:'image_animation_unsupported'});
    const webp=await sharp({create:{width:1,height:1,channels:3,background:'red'}}).webp().toBuffer();const extended=Buffer.alloc(18);extended.write('VP8X');extended.writeUInt32LE(10,4);extended[8]=2;
    const animated=Buffer.concat([webp.subarray(0,12),extended,webp.subarray(12)]);animated.writeUInt32LE(animated.length-8,4);
    expect(await validate(animated,'animated.webp')).toMatchObject({ok:false,reasonCode:'image_animation_unsupported'});
  });
  it('accepts an original at exactly the 64 MiB file boundary',async()=>{
    const jpeg=await sharp({create:{width:1,height:1,channels:3,background:'red'}}).jpeg().toBuffer();
    const bytes=Buffer.alloc(67_108_864);jpeg.copy(bytes,0,0,2);let position=2;let remaining=bytes.length-jpeg.length;
    while(remaining){let size=Math.min(65_537,remaining);if(remaining-size>0&&remaining-size<4)size-=4-(remaining-size);bytes.writeUInt16BE(0xffef,position);bytes.writeUInt16BE(size-2,position+2);position+=size;remaining-=size;}
    jpeg.copy(bytes,position,2);expect(await validate(bytes,'maximum.jpg')).toMatchObject({ok:true,metadata:{width:1,height:1}});
  });
  it('accepts a fully decoded 64-million-pixel image',async()=>{
    const bytes=await sharp({create:{width:8000,height:8000,channels:3,background:'#336699'}}).png().toBuffer();
    expect(await validate(bytes,'maximum.png')).toMatchObject({ok:true,metadata:{width:8000,height:8000}});
  });
});
