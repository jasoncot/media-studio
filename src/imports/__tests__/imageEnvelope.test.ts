import { describe,expect,it } from 'vitest';
import { inspectImageEnvelope,checkImageBounds } from '../imageEnvelope';
describe('image envelope',()=>{
  it('requires format bytes to agree with an allowed extension',()=>{
    expect(inspectImageEnvelope(Buffer.from('ffd8ff','hex'),'.jpg')).toEqual({ok:true,format:'jpeg'});
    expect(inspectImageEnvelope(Buffer.from('89504e470d0a1a0a','hex'),'.png')).toEqual({ok:true,format:'png'});
    expect(inspectImageEnvelope(Buffer.from('RIFF0000WEBP'),'.webp')).toEqual({ok:true,format:'webp'});
    expect(inspectImageEnvelope(Buffer.from('<svg/>'),'.jpg')).toEqual({ok:false,reasonCode:'image_unsupported_format'});
    expect(inspectImageEnvelope(Buffer.from('ffd8ff','hex'),'.png')).toEqual({ok:false,reasonCode:'image_extension_mismatch'});
  });
  it('imageLimitsAreInclusive',()=>{
    expect(checkImageBounds(67_108_864,8000,8000)).toBeNull();
    expect(checkImageBounds(67_108_865,1,1)).toBe('image_byte_limit');
    expect(checkImageBounds(1,64_000_001,1)).toBe('image_pixel_limit');
    expect(checkImageBounds(1,0,1)).toBe('image_dimensions_invalid');
  });
});
