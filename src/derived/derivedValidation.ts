import { crc32 } from 'node:zlib';
import type { ArtifactKind } from '../../shared/analysisDtos';
import type { ArtifactSpec } from '../analysis/analysisTypes';
import { StudioError } from '../errors';

export function validateArtifactSpec(kind: ArtifactKind, spec: ArtifactSpec): void {
  const encodings = { rgb: 'rgb8', mask_work: 'mask8', preview: 'webp', thumbnail: 'webp', crop_preview: 'webp', auto_mask: 'png', effective_mask: 'png' };
  if (!(kind in encodings) || spec.encoding !== encodings[kind] || !Number.isSafeInteger(spec.bytes) || spec.bytes < 1 || !Number.isSafeInteger(spec.width) || !Number.isSafeInteger(spec.height) || spec.width < 1 || spec.height < 1 || !/^[a-f0-9]{64}$/.test(spec.sha256) || (spec.pixelsSha256 !== null && !/^[a-f0-9]{64}$/.test(spec.pixelsSha256))) throw new StudioError(422, 'invalid_derivative_metadata');
  const maxEdge = kind === 'thumbnail' ? 320 : kind === 'crop_preview' ? 512 : kind === 'preview' ? 1600 : 1280;
  const maxBytes = kind === 'rgb' ? 4_915_200 : kind === 'mask_work' ? 1_638_400 : kind === 'thumbnail' ? 131_072 : kind === 'crop_preview' ? 524_288 : 2_097_152;
  if (Math.max(spec.width, spec.height) > maxEdge || spec.bytes > maxBytes) throw new StudioError(422, 'derivative_output_limit');
  if (kind === 'rgb' && spec.bytes !== spec.width * spec.height * 3 || kind === 'mask_work' && (spec.bytes !== spec.width * spec.height || spec.pixelsSha256 !== spec.sha256) || (kind === 'auto_mask' || kind === 'effective_mask') && spec.pixelsSha256 === null) throw new StudioError(422, 'invalid_derivative_metadata');
}
export function validateDisplayedBytes(bytes: Buffer, spec: ArtifactSpec): void {
  if (spec.encoding === 'rgb8' || spec.encoding === 'mask8') return;
  let width = 0, height = 0;
  if (spec.encoding === 'webp') {
    if (bytes.length < 25 || bytes.toString('ascii', 0, 4) !== 'RIFF' || bytes.toString('ascii', 8, 12) !== 'WEBP' || bytes.readUInt32LE(4) !== bytes.length - 8) throw new StudioError(422, 'invalid_derivative_encoding');
    const kind = bytes.toString('ascii', 12, 16), size = bytes.readUInt32LE(16);
    // A single opaque bitstream: metadata, animation and extended chunks are excluded.
    if (20 + size + (size & 1) !== bytes.length) throw new StudioError(422, 'private_derivative_metadata');
    if (kind === 'VP8 ' && bytes.length >= 30 && bytes[23] === 0x9d && bytes[24] === 1 && bytes[25] === 0x2a) {
      width = bytes.readUInt16LE(26) & 0x3fff; height = bytes.readUInt16LE(28) & 0x3fff;
    } else if (kind === 'VP8L' && bytes[20] === 0x2f && (bytes[24] & 0xf0) === 0) {
      const bits = bytes.readUInt32LE(21); width = (bits & 0x3fff) + 1; height = ((bits >>> 14) & 0x3fff) + 1;
    } else throw new StudioError(422, 'private_derivative_metadata');
  } else {
    if (!bytes.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a', 'hex'))) throw new StudioError(422, 'invalid_derivative_encoding');
    let offset = 8, header = false, data = false, ended = false;
    while (offset < bytes.length) {
      if (offset + 12 > bytes.length || ended) throw new StudioError(422, 'invalid_derivative_encoding');
      const length = bytes.readUInt32BE(offset), type = bytes.toString('ascii', offset + 4, offset + 8), end = offset + 12 + length;
      if (end > bytes.length || crc32(bytes.subarray(offset + 4, end - 4)) !== bytes.readUInt32BE(end - 4)) throw new StudioError(422, 'invalid_derivative_encoding');
      if (type === 'IHDR' && !header && offset === 8 && length === 13) {
        width = bytes.readUInt32BE(offset + 8); height = bytes.readUInt32BE(offset + 12);
        if (!bytes.subarray(offset + 16, offset + 21).equals(Buffer.from([8, 0, 0, 0, 0]))) throw new StudioError(422, 'invalid_derivative_encoding');
        header = true;
      } else if (type === 'IDAT' && header) data = true;
      else if (type === 'IEND' && length === 0 && data) ended = true;
      else throw new StudioError(422, 'private_derivative_metadata');
      offset = end;
    }
    if (!ended) throw new StudioError(422, 'invalid_derivative_encoding');
  }
  if (width !== spec.width || height !== spec.height) throw new StudioError(422, 'derivative_dimensions_mismatch');
}
