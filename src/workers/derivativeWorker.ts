import sharp from 'sharp';
import type { Sharp } from 'sharp';
import { readFile, stat } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { crc32, deflateSync } from 'node:zlib';
import type { ArtifactKind, MaskOperation } from '../../shared/analysisDtos';
import { orientationTransform, rasterCrop, validateRect } from '../../shared/geometry';
import { scanImageContainer, checkImageBounds } from '../imports/imageEnvelope';
import { validateArtifactSpec } from '../derived/derivedValidation';
import { openAnalysisRuntime } from './analysisWorkerRuntime';
import { rasterMask } from './maskRasterizer';

sharp.cache(false); sharp.concurrency(1);
sharp.block({ operation: ['VipsForeignLoad'] });
sharp.unblock({ operation: ['VipsForeignLoadJpegFile', 'VipsForeignLoadPngFile', 'VipsForeignLoadWebpFile'] });
function object(value: unknown): Record<string, unknown> { if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_derivative_request'); return value as Record<string, unknown>; }
function integer(value: unknown, max = 64_000_000): number { if (typeof value !== 'number' || !Number.isSafeInteger(value) || value < 1 || value > max) throw new Error('invalid_derivative_request'); return value; }
function id(value: unknown): string { if (typeof value !== 'string' || !/^[a-f0-9-]{36}$/.test(value)) throw new Error('invalid_derivative_request'); return value; }
function size(width: number, height: number, edge: number): { width: number; height: number } { const scale = Math.min(1, edge / Math.max(width, height)); return { width: Math.max(1, Math.round(width * scale)), height: Math.max(1, Math.round(height * scale)) }; }
function png(pixels: Buffer, width: number, height: number): Buffer {
  function chunk(type: string, bytes: Buffer): Buffer { const body = Buffer.concat([Buffer.from(type), bytes]), result = Buffer.alloc(bytes.length + 12); result.writeUInt32BE(bytes.length); body.copy(result, 4); result.writeUInt32BE(crc32(body), result.length - 4); return result; }
  const header = Buffer.alloc(13); header.writeUInt32BE(width); header.writeUInt32BE(height, 4); header[8] = 8;
  const filtered = Buffer.alloc((width + 1) * height);
  for (let y = 0; y < height; y++) pixels.copy(filtered, y * (width + 1) + 1, y * width, (y + 1) * width);
  return Buffer.concat([Buffer.from('89504e470d0a1a0a', 'hex'), chunk('IHDR', header), chunk('IDAT', deflateSync(filtered, { level: 9 })), chunk('IEND', Buffer.alloc(0))]);
}
async function main(): Promise<void> {
  const runtime = await openAnalysisRuntime({ nativeVersions: sharp.versions });
  let init: Record<string, unknown> = {}, executed = false;
  const batches: unknown[] = [];
  let ended: Record<string, unknown> | null = null;
  for await (const message of runtime.commands) {
    if (executed && init.evaluation === true && message.type === 'execute' && object(message.payload).operation === 'evaluation_release') break;
    if (message.type === 'init') { init = object(message.payload); continue; }
    if (message.type === 'batch') {
      if (ended) throw new Error('invalid_derivative_request');
      const batch = object(message.payload); if (!Array.isArray(batch.items) || batch.items.length > 32) throw new Error('invalid_derivative_request');
      batches.push(...batch.items as unknown[]); if (batches.length > 1024) throw new Error('invalid_derivative_request'); continue;
    }
    if (message.type === 'batch_end') { if (ended) throw new Error('invalid_derivative_request'); ended = object(message.payload); continue; }
    if (message.type !== 'execute' || executed || object(message.payload).operation !== init.kind) throw new Error('invalid_derivative_request');
    executed = true;
    try {
      if (!ended || ended.count !== batches.length || ended.digest !== createHash('sha256').update(JSON.stringify(batches)).digest('hex')) throw new Error('invalid_derivative_request');
      const outputs = object(init.outputs);
      async function emit(role: string, kind: ArtifactKind, bytes: Buffer, width: number, height: number, pixelsSha256: string | null = null): Promise<void> {
        const encoding = kind === 'rgb' ? 'rgb8' : kind === 'auto_mask' || kind === 'effective_mask' ? 'png' : 'webp';
        const spec = { bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), width, height, encoding, pixelsSha256 } as const;
        validateArtifactSpec(kind, spec); await runtime.artifact(id(outputs[role]), bytes, { role, kind, ...spec });
      }
      async function webp(image: Sharp, max: number): Promise<Buffer> {
        let bytes = await image.clone().webp({ lossless: true, effort: 3 }).toBuffer();
        for (const quality of [80, 60, 40]) { if (bytes.length <= max) return bytes; bytes = await image.clone().webp({ quality, effort: 3 }).toBuffer(); }
        if (bytes.length > max) throw new Error('derivative_output_limit'); return bytes;
      }
      if (init.kind === 'prepare' || init.kind === 'render') {
        if (init.inputPath !== '/input') throw new Error('invalid_derivative_request');
        const envelope = await scanImageContainer('/input', new AbortController().signal);
        if (!envelope.ok) throw new Error('image_decode_failed');
        const input = sharp('/input', { limitInputPixels: 64_000_000, failOn: 'warning', sequentialRead: true });
        const info = await input.metadata();
        if (info.format !== envelope.format || info.pages && info.pages > 1 || checkImageBounds((await stat('/input')).size, info.width, info.height)) throw new Error('image_decode_failed');
        const width = integer(info.width), height = integer(info.height), orientation = info.orientation ?? 1;
        const upright = orientationTransform(width, height, orientation);
        const normalized = (): Sharp => sharp('/input', { limitInputPixels: 64_000_000, failOn: 'warning', sequentialRead: true }).autoOrient().flatten({ background: '#ffffff' }).removeAlpha().toColourspace('srgb');
        if (init.kind === 'prepare') {
          if (batches.length) throw new Error('invalid_derivative_request');
          const analysis = size(upright.width, upright.height, 1280), preview = size(upright.width, upright.height, 1600), thumbnail = size(upright.width, upright.height, 320);
          const rgb = await normalized().resize(analysis.width, analysis.height, { fit: 'fill', withoutEnlargement: true }).raw({ depth: 'uchar' }).toBuffer();
          await emit('rgb', 'rgb', rgb, analysis.width, analysis.height);
          await emit('preview', 'preview', await webp(normalized().resize(preview.width, preview.height, { fit: 'fill', withoutEnlargement: true }), 2_097_152), preview.width, preview.height);
          await emit('thumbnail', 'thumbnail', await webp(normalized().resize(thumbnail.width, thumbnail.height, { fit: 'fill', withoutEnlargement: true }), 131_072), thumbnail.width, thumbnail.height);
          await runtime.send('result', { encodedWidth: width, encodedHeight: height, orientation, uprightWidth: upright.width, uprightHeight: upright.height, sourceToUpright: upright.matrix, analysisWidth: analysis.width, analysisHeight: analysis.height });
        } else {
          if (batches.length > 64 || init.uprightWidth !== upright.width || init.uprightHeight !== upright.height || init.orientation !== orientation) throw new Error('invalid_derivative_request');
          for (const value of batches) {
            const target = object(value), role = id(target.id), box = rasterCrop(validateRect(target.box, upright), upright), dimensions = size(box.width, box.height, 512);
            const image = normalized().extract({ left: box.x, top: box.y, width: box.width, height: box.height }).resize(dimensions.width, dimensions.height, { fit: 'fill', withoutEnlargement: true });
            await emit(role, 'crop_preview', await webp(image, 524_288), dimensions.width, dimensions.height);
          }
          await runtime.send('result', { rendered: batches.length });
        }
      } else if (init.kind === 'raster') {
        const grid = { width: integer(init.width, 1280), height: integer(init.height, 1280) }, upright = { width: integer(init.uprightWidth), height: integer(init.uprightHeight) };
        let base = Buffer.alloc(grid.width * grid.height);
        if (init.inputPath === '/input') {
          if (init.inputEncoding === 'mask8') base = await readFile('/input');
          else if (init.inputEncoding === 'png') {
            const image = sharp('/input', { limitInputPixels: 1_638_400, failOn: 'warning' }), info = await image.metadata();
            if (info.format !== 'png' || info.width !== grid.width || info.height !== grid.height) throw new Error('invalid_mask_grid');
            base = await image.toColourspace('b-w').raw().toBuffer();
          } else throw new Error('invalid_derivative_request');
        } else if (init.inputPath !== null || init.inputEncoding !== null) throw new Error('invalid_derivative_request');
        const pixels = rasterMask(base, grid, upright, batches as MaskOperation[]), digest = createHash('sha256').update(pixels).digest('hex');
        if (init.maskKind !== 'auto_mask' && init.maskKind !== 'effective_mask') throw new Error('invalid_derivative_request');
        await emit('mask', init.maskKind, png(pixels, grid.width, grid.height), grid.width, grid.height, digest);
        await runtime.send('result', { pixelsSha256: digest });
      } else throw new Error('invalid_derivative_request');
    } catch (error) {
      const reasonCode = error instanceof Error && ['mask_edit_too_complex', 'invalid_mask_pixels', 'invalid_mask_grid', 'derivative_output_limit', 'invalid_derivative_request'].includes(error.message) ? error.message : 'image_decode_failed';
      await runtime.send('failure', { reasonCode });
    }
    if (init.evaluation === true) continue;
    break;
  }
  process.stdin.destroy();
}
void main().catch(() => { process.exitCode = 1; process.stdin.destroy(); });
