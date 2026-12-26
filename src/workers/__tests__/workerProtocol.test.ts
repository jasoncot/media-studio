import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import { describe, expect, it } from 'vitest';
import { encodeControl, encodeData, readWorkerFrames } from '../workerProtocol';
import type { WorkerControl, WorkerIdentity } from '../workerTypes';

const identity: WorkerIdentity = { protocol: 1, jobId: randomUUID(), attemptId: randomUUID(), runId: randomUUID() };
const control = (type: WorkerControl['type'], payload?: unknown): Buffer => encodeControl({ ...identity, type, ...(payload === undefined ? {} : { payload }) });
async function collect(parts: Buffer[]) { const out = []; for await (const message of readWorkerFrames(Readable.from(parts), identity)) out.push(message); return out; }
describe('worker framing', () => {
  it('allows high entry ordinals for both reads and errors up to the ZIP limit', async () => {
    const last = { ordinal: 100_000 };
    await expect(collect([control('hello'), control('entry_begin', last), control('entry_end', last),
      control('entry_error', last)])).resolves.toHaveLength(4);
    for (const kind of ['entry_begin', 'entry_error'] as const) {
      await expect(collect([control('hello'), control(kind, { ordinal: 100_001 })])).rejects.toThrow('worker_protocol_error');
    }
  });
  it('accepts split headers and payloads', async () => {
    const bytes = Buffer.concat([control('hello'), control('entry_begin', { ordinal: 1 }), encodeData(Buffer.from('abc')), control('entry_end', { ordinal: 1 })]);
    const messages = await collect([...bytes].map(value => Buffer.from([value])));
    expect(messages.map(message => message.type)).toEqual(['hello', 'entry_begin', 'data', 'entry_end']);
    expect(messages[2]).toMatchObject({ type: 'data', data: Buffer.from('abc') });
  });
  it('rejectsOversizedOrMismatchedFrames', async () => {
    const header = (kind: number, size: number) => { const out = Buffer.alloc(5); out[0] = kind; out.writeUInt32BE(size,1); return out; };
    for (const parts of [[header(0,16_385)], [header(1,65_537)], [header(2,0)], [header(0,2),Buffer.from([0xff,0xff])], [header(0,1),Buffer.from('{')], [Buffer.from([0,0])], [control('entry_end',{ ordinal: 1 })], [control('hello'),encodeData(Buffer.from('bad'))], [encodeControl({ ...identity, runId: randomUUID(), type: 'hello' })]]) {
      await expect(collect(parts)).rejects.toMatchObject({ code: 'worker_protocol_error' });
    }
  });
  it('backpressureBoundsPayloadConsumption', async () => {
    let payloadBytes = 0;
    function* source() {
      yield control('hello'); yield control('entry_begin',{ ordinal: 1 });
      for (let i = 0; i < 10; i++) { payloadBytes += 65_536; yield encodeData(Buffer.alloc(65_536)); }
      yield control('entry_end',{ ordinal: 1 });
    }
    const iterator = readWorkerFrames(Readable.from(source(), { highWaterMark: 1, objectMode: false }),identity)[Symbol.asyncIterator]();
    await iterator.next(); await iterator.next(); await iterator.next();
    expect(payloadBytes).toBeLessThanOrEqual(131_072); // One delivered frame plus the stream's one-frame prefetch.
    await iterator.return?.();
  });
  it('entry failure closes its payload and allows the next entry', async () => {
    const messages=await collect([control('hello'),control('entry_begin',{ordinal:1}),control('entry_error',{ordinal:1,reasonCode:'entry_decompression_failed'}),control('entry_begin',{ordinal:2}),control('entry_end',{ordinal:2})]);
    expect(messages.map(message => message.type)).toEqual(['hello','entry_begin','entry_error','entry_begin','entry_end']);
  });
  it('rejects unclosed payloads and duplicate hello', async () => {
    await expect(collect([control('hello'),control('entry_begin',{ ordinal: 1 })])).rejects.toMatchObject({ code: 'worker_protocol_error' });
    await expect(collect([control('hello'),control('hello')])).rejects.toMatchObject({ code: 'worker_protocol_error' });
  });
});
