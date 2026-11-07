import { createHash } from 'node:crypto';
import { Readable } from 'node:stream';
import { describe, expect, it, vi } from 'vitest';
import { encodeAnalysisControl, encodeAnalysisData, readAnalysisCommands, readAnalysisFrames } from '../analysisProtocol';
import type { AnalysisControl, AnalysisIdentity } from '../analysisTypes';
import golden from '../../../python/tests/analysis-golden.json';
const identity: AnalysisIdentity = { protocol: 2, domain: 'analysis', studioId: '10000000-0000-4000-8000-000000000001', jobId: null, attemptId: null, entryId: null, runId: '20000000-0000-4000-8000-000000000002' };
const control = (type: AnalysisControl['type'], payload: unknown = {}): Buffer => encodeAnalysisControl({ ...identity, type, payload });
async function collect(source: Readable): Promise<unknown[]> { const result = []; for await (const frame of readAnalysisFrames(source, identity)) result.push(frame); return result; }
describe('bounded cross-language analysis framing', () => {
  it('rejects empty or padded region batches before retaining them', async () => {
    for (const payload of [{role:'face',regions:[]},{role:'face',regions:[{}],padding:'x'.repeat(10_000)}]) {
      await expect(collect(Readable.from([control('hello'),control('regions',payload),control('result')]))).rejects.toThrow('analysis_protocol_error');
    }
  });
  it('bounds cumulative control bytes even when region counts fit', async () => {
    const frames=Array.from({length:100},()=>control('regions',{role:'face',regions:[{padding:'x'.repeat(14_000)}]}));
    await expect(collect(Readable.from([control('hello'),...frames,control('result')]))).rejects.toThrow('analysis_protocol_error');
  });

  it('permitsOneEvaluationReleaseAndRejectsOrdinaryOrRepeatedRelease',async()=>{
    const read=async(wire:Buffer):Promise<AnalysisControl[]>=>{const messages=[];for await(const message of readAnalysisCommands(Readable.from([wire]),identity))messages.push(message);return messages;};
    const release=control('execute',{operation:'evaluation_release'}),evaluation=control('init',{evaluation:true}),execute=control('execute',{operation:'vision'});
    expect(await read(Buffer.concat([evaluation,execute,release]))).toHaveLength(3);
    for(const wire of [Buffer.concat([control('init'),execute,release]),Buffer.concat([evaluation,execute,release,release]),Buffer.concat([evaluation,execute,control('execute',{operation:'vision'})])])await expect(read(wire)).rejects.toThrow('analysis_protocol_error');
  });
  it('rejectsProducerPrefetchAndWrongCommandOrder', async () => {
    await expect(collect(Readable.from([Buffer.alloc(131_073)]))).rejects.toThrow('analysis_protocol_error');
    for (const wire of [control('execute'), Buffer.concat([control('init'), control('init')]), Buffer.concat([control('init'), control('execute'), control('execute')])]) {
      await expect((async () => { for await (const message of readAnalysisCommands(Readable.from([wire]), identity)) void message; })()).rejects.toThrow('analysis_protocol_error');
    }
    const foreignEntry = encodeAnalysisControl({ ...identity, jobId: '30000000-0000-4000-8000-000000000003', attemptId: '30000000-0000-4000-8000-000000000003', entryId: '30000000-0000-4000-8000-000000000003', type: 'hello', payload: {} });
    await expect(collect(Readable.from([foreignEntry]))).rejects.toThrow('analysis_protocol_error');
  });
  it('matchesTheSharedPythonUtf8GoldenFrame', () => {
    const body = Buffer.from(golden.body), header = Buffer.alloc(5); header.writeUInt32BE(body.length, 1);
    expect(encodeAnalysisControl(golden.control as AnalysisControl)).toEqual(Buffer.concat([header, body]));
  });
  it('oversizedMaskFrameNeverAllocates', async () => {
    const header = Buffer.from([1, 0, 1, 0, 1]), hello = control('hello');
    const sizes: number[] = [], original = Buffer.allocUnsafe.bind(Buffer);
    const spy = vi.spyOn(Buffer, 'allocUnsafe').mockImplementation(size => { sizes.push(size); return original(size); });
    try { await expect(collect(Readable.from([hello, header]))).rejects.toThrow('analysis_protocol_error'); }
    finally { spy.mockRestore(); }
    expect(sizes.every(size => size <= 65_536)).toBe(true);
  });
  it('rejectsCrossDomainCrossEntryAndMalformedUtf8Frames', async () => {
    expect(() => encodeAnalysisControl({ ...identity, type: 'hello' } as AnalysisControl)).toThrow('analysis_protocol_error');
    expect(() => encodeAnalysisControl({ ...identity, protocol: 1, type: 'hello', payload: {} } as unknown as AnalysisControl)).toThrow();
    const foreign = encodeAnalysisControl({ ...identity, runId: '30000000-0000-4000-8000-000000000003', type: 'hello', payload: {} });
    await expect(collect(Readable.from([foreign]))).rejects.toThrow('analysis_protocol_error');
    await expect(collect(Readable.from([Buffer.from([0, 0, 0, 0, 1, 0xff])]))).rejects.toThrow('analysis_protocol_error');
  });
  it('acceptsSplitHeadersAndChecksArtifactBytesBeforeResult', async () => {
    const bytes = Buffer.from([7, 8, 9]), sha256 = createHash('sha256').update(bytes).digest('hex');
    const id = '40000000-0000-4000-8000-000000000004';
    const wire = Buffer.concat([control('hello'), control('artifact_begin', { id, bytes: 3, sha256 }), encodeAnalysisData(bytes), control('artifact_end', { id, bytes: 3, sha256 }), control('result', { ok: true })]);
    const chunks = Array.from({ length: wire.length }, (_, index) => wire.subarray(index, index + 1));
    const result = await collect(Readable.from(chunks)); expect(result).toHaveLength(5);
    await expect(collect(Readable.from([wire, encodeAnalysisData(Buffer.from([0]))]))).rejects.toThrow('analysis_protocol_error');
  });
  it('rejectsInterleavingWrongChecksumsAndTruncatedArtifacts', async () => {
    const id = '40000000-0000-4000-8000-000000000004', begin = control('artifact_begin', { id, bytes: 1, sha256: 'a'.repeat(64) });
    for (const tail of [control('regions', { role: 'face', regions: [] }), Buffer.alloc(0), Buffer.concat([encodeAnalysisData(Buffer.from([0])), control('artifact_end', { id, bytes: 1, sha256: 'a'.repeat(64) })])]) await expect(collect(Readable.from([control('hello'), begin, tail]))).rejects.toThrow('analysis_protocol_error');
    expect(() => encodeAnalysisData(Buffer.alloc(65_537))).toThrow('analysis_protocol_error');
    expect(() => control('hello', { value: 'x'.repeat(16_384) })).toThrow('analysis_protocol_error');
  });
});
