import { MAX_ARCHIVE_ENTRIES } from '../../shared/archiveLimits';
import type { Readable, Writable } from 'node:stream';
import { StudioError } from '../errors';
import type { ControlType, WorkerControl, WorkerIdentity, WorkerMessage } from './workerTypes';

const types: readonly ControlType[] = ['hello','init','inventory','peek','read','finish','entry','inventory_end','prefix','entry_begin','entry_end','entry_error','decode_result','failure'];
function invalid(): never { throw new StudioError(422,'worker_protocol_error'); }
function validate(value: unknown, expected?: WorkerIdentity): WorkerControl {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  const r = value as Record<string,unknown>;
  if (Object.keys(r).some(k => !['protocol','jobId','attemptId','runId','type','payload'].includes(k))) return invalid();
  const uuid = (v: unknown): boolean => typeof v === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(v);
  if (r.protocol !== 1 || !uuid(r.runId) || !(r.jobId === null && r.attemptId === null || uuid(r.jobId) && uuid(r.attemptId)) || !types.includes(r.type as ControlType)) return invalid();
  if (expected && (r.runId !== expected.runId || r.jobId !== expected.jobId || r.attemptId !== expected.attemptId)) return invalid();
  return value as WorkerControl;
}
function frame(kind: number, payload: Uint8Array): Buffer {
  if (payload.byteLength > (kind === 0 ? 16_384 : 65_536)) return invalid();
  const result = Buffer.allocUnsafe(5+payload.byteLength); result[0] = kind; result.writeUInt32BE(payload.byteLength,1); result.set(payload,5); return result;
}
export function encodeControl(value: WorkerControl): Buffer { return frame(0,Buffer.from(JSON.stringify(validate(value)))); }
export function encodeData(value: Uint8Array): Buffer { return frame(1,value); }
async function* frames(source: Readable, expected: WorkerIdentity): AsyncGenerator<WorkerMessage> {
  const iterator = source[Symbol.asyncIterator](); let remainder: Buffer = Buffer.alloc(0);
  async function exact(bytes: number, allowEof = false): Promise<Buffer | null> {
    const result = Buffer.allocUnsafe(bytes); let offset = 0;
    while (offset < bytes) {
      if (!remainder.length) {
        const next = await iterator.next();
        if (next.done) { if (allowEof && offset === 0) return null; return invalid(); }
        if (!(next.value instanceof Uint8Array) || next.value.byteLength > 131_072) return invalid();
        remainder = Buffer.from(next.value.buffer,next.value.byteOffset,next.value.byteLength);
      }
      const size = Math.min(bytes-offset,remainder.length); remainder.copy(result,offset,0,size); remainder = remainder.subarray(size); offset += size;
    }
    return result;
  }
  try {
    for (;;) {
      const header = await exact(5,true); if (!header) return;
      const kind = header[0]; const size = header.readUInt32BE(1);
      if (kind > 1 || size > (kind === 0 ? 16_384 : 65_536)) return invalid();
      const body = (await exact(size))!;
      if (kind === 1) { yield { type:'data',data:body }; continue; }
      let value: unknown;
      try { value = JSON.parse(new TextDecoder('utf-8',{ fatal:true }).decode(body)); } catch { return invalid(); }
      yield validate(value,expected);
    }
  } finally { await iterator.return?.(); }
}
export async function* readWorkerFrames(source: Readable, expected: WorkerIdentity): AsyncIterable<WorkerMessage> {
  let hello = false; let current: number | null = null; let failed = false;
  for await (const message of frames(source,expected)) {
    if (failed || !hello && message.type !== 'hello') return invalid();
    if (message.type === 'hello') { if (hello) return invalid(); hello = true; }
    else if (message.type === 'data') { if (current === null) return invalid(); }
    else if (message.type === 'entry_begin' || message.type === 'entry_end') {
      const p = message.payload as Record<string,unknown> | undefined;
      if (!p || !Number.isInteger(p.ordinal) || Number(p.ordinal) < 1 || Number(p.ordinal) > MAX_ARCHIVE_ENTRIES) return invalid();
      if (message.type === 'entry_begin') { if (current !== null) return invalid(); current = Number(p.ordinal); }
      else { if (current !== p.ordinal) return invalid(); current = null; }
    } else if (message.type === 'entry_error') {
      const payload=message.payload as Record<string,unknown>|undefined;
      if (!payload || !Number.isInteger(payload.ordinal) || Number(payload.ordinal)<1 || Number(payload.ordinal)>MAX_ARCHIVE_ENTRIES || current!==null && payload.ordinal!==current) return invalid();
      current=null;
    } else if (message.type === 'failure') { current = null; failed = true; }
    else if (['init','inventory','peek','read','finish'].includes(message.type) || current !== null) return invalid();
    if (message.type === 'prefix') {
      const p = message.payload as Record<string,unknown> | undefined;
      if (!p || typeof p.base64 !== 'string' || !/^(?:[A-Za-z0-9+/]{4})*(?:[A-Za-z0-9+/]{2}==|[A-Za-z0-9+/]{3}=)?$/.test(p.base64) || Buffer.from(p.base64,'base64').length > 512) return invalid();
    }
    yield message;
  }
  if (!hello || current !== null) return invalid();
}
export async function* readWorkerCommands(source: Readable, expected: WorkerIdentity): AsyncIterable<WorkerControl> {
  let initialized = false;
  for await (const message of frames(source,expected)) {
    if (message.type === 'data' || !['init','inventory','peek','read','finish'].includes(message.type)) return invalid();
    if (!initialized && message.type !== 'init' || initialized && message.type === 'init') return invalid();
    initialized = true; yield message;
  }
}
export async function writeWorkerControl(target: Writable, message: WorkerControl): Promise<void> {
  const bytes = encodeControl(message);
  await new Promise<void>((resolve,reject) => { target.write(bytes,error => error ? reject(error) : resolve()); });
}
