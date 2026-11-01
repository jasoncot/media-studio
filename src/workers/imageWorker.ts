import sharp from 'sharp';
import type { OutputInfo } from 'sharp';
import { Writable } from 'node:stream';
import { pipeline } from 'node:stream/promises';
import { stat } from 'node:fs/promises';
import { checkImageBounds,scanImageContainer } from '../imports/imageEnvelope';
import type { TechnicalMetadata } from '../imports/importTypes';
import { openWorkerRuntime } from './workerRuntime';

sharp.cache(false);sharp.concurrency(1);
sharp.block({operation:['VipsForeignLoad']});
sharp.unblock({operation:['VipsForeignLoadJpegFile','VipsForeignLoadPngFile','VipsForeignLoadWebpFile']});
async function main():Promise<void>{
  const runtime=await openWorkerRuntime({nativeVersions:sharp.versions});
  for await(const command of runtime.commands){
    if(command.type==='finish')break;
    if(command.type!=='init')throw new Error('invalid_decode_command');
    const input=command.payload as Record<string,unknown>;if(input.inputPath!=='/input')throw new Error('invalid_decode_input');
    try {
      const envelope=await scanImageContainer('/input',new AbortController().signal);
      if(!envelope.ok){await runtime.send('decode_result',envelope);break;}
      const decoder=sharp('/input',{limitInputPixels:64_000_000,failOn:'warning',sequentialRead:true});const info=await decoder.metadata();
      const bounds=checkImageBounds((await stat('/input')).size,info.width,info.height);
      if(bounds){await runtime.send('decode_result',{ok:false,reasonCode:bounds});break;}
      if(info.pages&&info.pages>1){await runtime.send('decode_result',{ok:false,reasonCode:'image_animation_unsupported'});break;}
      if(info.format!==envelope.format)throw new Error('decoder_format_mismatch');
      let pixels=0;let outputChannels=0;
      decoder.on('info',(output:OutputInfo)=>{outputChannels=output.channels;});
      const sink=new Writable({highWaterMark:65_536,write(chunk:Buffer,_encoding,callback){pixels+=chunk.length;if(pixels>64_000_000*4)callback(new Error('decoded_byte_limit'));else callback();}});
      await pipeline(decoder.raw({depth:'uchar'}),sink);
      if(outputChannels<1||outputChannels>4||pixels!==info.width*info.height*outputChannels)throw new Error('decoded_size_mismatch');
      const depths:Record<string,number>={uchar:8,char:8,ushort:16,short:16,uint:32,int:32,float:32,double:64,complex:64,dpcomplex:128};
      const metadata:TechnicalMetadata={format:envelope.format,width:info.width,height:info.height,orientation:info.orientation&&Number.isInteger(info.orientation)&&info.orientation>=1&&info.orientation<=8?info.orientation:null,channels:info.channels,bitsPerSample:info.bitsPerSample??depths[info.depth]??8,colourSpace:info.space,hasAlpha:info.hasAlpha,hasIccProfile:Boolean(info.icc?.length)};
      await runtime.send('decode_result',{ok:true,metadata});
    }catch(error){if(error instanceof Error&&'code'in error&&['EIO','ENOENT','EACCES'].includes(String(error.code)))await runtime.send('failure',{reasonCode:'image_storage_unavailable'});else await runtime.send('decode_result',{ok:false,reasonCode:'image_decode_failed'});}
    break;
  }
  process.stdin.destroy();
}
void main().catch(()=>{process.exitCode=1;process.stdin.destroy();});
