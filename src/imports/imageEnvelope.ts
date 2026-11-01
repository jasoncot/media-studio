import { constants } from 'node:fs';
import { open } from 'node:fs/promises';
import { crc32 } from 'node:zlib';
export type ImageFormat='jpeg'|'png'|'webp';
export type ImageEnvelopeDecision={ok:true;format:ImageFormat}|{ok:false;reasonCode:string};
const fail=(reasonCode:string):ImageEnvelopeDecision=>({ok:false,reasonCode});
export function checkImageBounds(bytes:number,width=1,height=1):string|null {
  if(!Number.isSafeInteger(bytes)||bytes<0||bytes>67_108_864)return 'image_byte_limit';
  if(!Number.isSafeInteger(width)||!Number.isSafeInteger(height)||width<1||height<1)return 'image_dimensions_invalid';
  return width*height>64_000_000?'image_pixel_limit':null;
}
export function inspectImageEnvelope(prefix:Uint8Array,extension:string):ImageEnvelopeDecision {
  const b=Buffer.from(prefix);let format:ImageFormat;
  if(b.length>=3&&b[0]===255&&b[1]===216&&b[2]===255)format='jpeg';
  else if(b.length>=8&&b.subarray(0,8).equals(Buffer.from('89504e470d0a1a0a','hex')))format='png';
  else if(b.length>=12&&b.toString('ascii',0,4)==='RIFF'&&b.toString('ascii',8,12)==='WEBP')format='webp';
  else return fail('image_unsupported_format');
  const ext=extension.toLowerCase().replace(/^\./,'');if(!(format==='jpeg'?['jpeg','jpg']: [format]).includes(ext))return fail('image_extension_mismatch');
  return{ok:true,format};
}
export async function scanImageContainer(path:string,signal:AbortSignal):Promise<ImageEnvelopeDecision> {
  const file=await open(path,constants.O_RDONLY|constants.O_NOFOLLOW);
  const invalid=():never=>{throw new Error('image_container_invalid');};
  try {
    const stat=await file.stat();const byteError=checkImageBounds(stat.size);if(byteError)return fail(byteError);
    async function read(offset:number,length:number):Promise<Buffer>{signal.throwIfAborted();if(length>65_536||offset<0||offset+length>stat.size)return invalid();const result=Buffer.alloc(length);if((await file.read(result,0,length,offset)).bytesRead!==length)return invalid();return result;}
    const prefix=await read(0,Math.min(stat.size,512));
    const signature=prefix[0]===255?'.jpg':prefix[0]===137?'.png':'.webp';const envelope=inspectImageEnvelope(prefix,signature);if(!envelope.ok)return envelope;
    if(envelope.format==='png') {
      let offset=8;let first=true;let ended=false;
      while(offset<stat.size){
        const header=await read(offset,8);const length=header.readUInt32BE();const type=header.toString('ascii',4,8);
        if(!/^[a-zA-Z]{4}$/.test(type)||offset+12+length>stat.size||first&&(type!=='IHDR'||length!==13))return fail('image_container_invalid');
        if(type==='acTL'||type==='fcTL'||type==='fdAT')return fail('image_animation_unsupported');
        if(first){const ihdr=await read(offset+8,13);const bounds=checkImageBounds(stat.size,ihdr.readUInt32BE(0),ihdr.readUInt32BE(4));if(bounds)return fail(bounds);first=false;}
        let crc=crc32(header.subarray(4));
        for(let done=0;done<length;){const data=await read(offset+8+done,Math.min(65_536,length-done));crc=crc32(data,crc);done+=data.length;}
        if((await read(offset+8+length,4)).readUInt32BE()!==crc)return fail('image_container_invalid');
        offset+=12+length;if(type==='IEND'){if(length!==0||offset!==stat.size)return fail('image_container_invalid');ended=true;break;}
      }
      if(!ended)return fail('image_container_invalid');
    } else if(envelope.format==='webp') {
      if(prefix.readUInt32LE(4)+8!==stat.size)return fail('image_container_invalid');let offset=12;
      while(offset<stat.size){
        const chunk=await read(offset,8);const length=chunk.readUInt32LE(4);const type=chunk.toString('ascii',0,4);
        if(offset+8+length+(length%2)>stat.size)return fail('image_container_invalid');
        if(type==='ANIM'||type==='ANMF')return fail('image_animation_unsupported');
        if(type==='VP8X'){if(length!==10)return fail('image_container_invalid');const data=await read(offset+8,10);if(data[0]&2)return fail('image_animation_unsupported');const bounds=checkImageBounds(stat.size,data.readUIntLE(4,3)+1,data.readUIntLE(7,3)+1);if(bounds)return fail(bounds);}
        offset+=8+length+(length%2);
      }
    }
    return envelope;
  }catch(error){if(error instanceof Error&&'code'in error&&['EIO','ENOENT','EACCES'].includes(String(error.code)))throw error;return fail(signal.aborted?'image_time_limit':'image_container_invalid');}
  finally{await file.close();}
}
