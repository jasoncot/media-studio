import { createHash } from 'node:crypto';
import type { Readable, Writable } from 'node:stream';
import { StudioError } from '../errors';
import type { AnalysisControl, AnalysisControlType, AnalysisIdentity, AnalysisMessage } from './analysisTypes';
const types: AnalysisControlType[] = ['hello', 'init', 'batch', 'batch_end', 'execute', 'artifact_begin', 'artifact_end', 'regions', 'result', 'failure'];
function invalid(): never { throw new StudioError(422, 'analysis_protocol_error'); }
export function analysisOutputBudget(): (message: AnalysisControl) => void {
  let frames = 0, bytes = 0;
  const regions = { face: 0, person: 0 };
  return message => {
    const length = Buffer.byteLength(JSON.stringify(message));
    if (++frames > 1024 || length > 16_384 || (bytes += length) > 1_048_576) return invalid();
    if (message.type !== 'regions') return;
    const p = message.payload as Record<string, unknown> | null;
    if (!p || Object.keys(p).length !== 2 || !Object.hasOwn(p, 'role') || !Object.hasOwn(p, 'regions') || p.role !== 'face' && p.role !== 'person' || !Array.isArray(p.regions) || p.regions.length < 1 || p.regions.length > 32) return invalid();
    regions[p.role] += p.regions.length;
    if (regions[p.role] > 256) return invalid();
  };
}
function uuid(value: unknown): boolean { return typeof value === 'string' && /^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value); }
function validate(value: unknown, expected?: AnalysisIdentity): AnalysisControl {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return invalid();
  const row = value as Record<string, unknown>;
  if (Object.keys(row).length !== 9 || Object.keys(row).some(key => !['protocol', 'domain', 'studioId', 'jobId', 'attemptId', 'entryId', 'runId', 'type', 'payload'].includes(key)) || row.protocol !== 2 || row.domain !== 'analysis' || !uuid(row.studioId) || !uuid(row.runId) || !types.includes(row.type as AnalysisControlType)) return invalid();
  if (!(row.jobId === null && row.attemptId === null && row.entryId === null || uuid(row.jobId) && uuid(row.attemptId) && uuid(row.entryId))) return invalid();
  if (expected && ['studioId', 'jobId', 'attemptId', 'entryId', 'runId'].some(key => row[key] !== expected[key as keyof AnalysisIdentity])) return invalid();
  return value as AnalysisControl;
}
function frame(kind: number, payload: Uint8Array): Buffer {
  if (payload.length > (kind === 0 ? 16_384 : 65_536)) return invalid();
  const bytes = Buffer.allocUnsafe(payload.length + 5); bytes[0] = kind; bytes.writeUInt32BE(payload.length, 1); bytes.set(payload, 5); return bytes;
}
export function encodeAnalysisControl(value: AnalysisControl): Buffer { return frame(0, Buffer.from(JSON.stringify(validate(value)))); }
export function encodeAnalysisData(value: Uint8Array): Buffer { return frame(1, value); }
async function* frames(source: Readable, identity: AnalysisIdentity): AsyncGenerator<AnalysisMessage> {
  const iterator = source[Symbol.asyncIterator](); let pending: Buffer = Buffer.alloc(0);
  async function exact(size: number, eof = false): Promise<Buffer | null> {
    const bytes = Buffer.allocUnsafe(size); let offset = 0;
    while (offset < size) {
      if (!pending.length) {
        const next = await iterator.next();
        if (next.done) { if (eof && offset === 0) return null; return invalid(); }
        if (!(next.value instanceof Uint8Array) || next.value.length > 131_072) return invalid();
        pending = Buffer.from(next.value.buffer, next.value.byteOffset, next.value.byteLength);
      }
      const count = Math.min(size - offset, pending.length); pending.copy(bytes, offset, 0, count); pending = pending.subarray(count); offset += count;
    }
    return bytes;
  }
  try {
    for (;;) {
      const header = await exact(5, true); if (!header) return;
      const kind = header[0], size = header.readUInt32BE(1);
      if (kind > 1 || size > (kind === 0 ? 16_384 : 65_536)) return invalid();
      const bytes = (await exact(size))!;
      if (kind === 1) { yield { type: 'data', data: bytes }; continue; }
      let value: unknown;
      try { value = JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(bytes)); } catch { return invalid(); }
      yield validate(value, identity);
    }
  } finally { await iterator.return?.(); }
}
export async function* readAnalysisFrames(source: Readable, identity: AnalysisIdentity): AsyncIterable<AnalysisMessage> {
  let hello = false, terminal = false;
  let current: { id: string; bytes: number; expected: number; sha256: string; hash: ReturnType<typeof createHash> } | null = null;
  const budget = analysisOutputBudget();
  for await (const message of frames(source, identity)) {
    if (message.type !== 'data') budget(message);
    if (terminal || !hello && message.type !== 'hello') return invalid();
    if (message.type === 'hello') { if (hello || current) return invalid(); hello = true; }
    else if (message.type === 'data') {
      if (!current || message.data.length > current.expected - current.bytes) return invalid();
      current.bytes += message.data.length; current.hash.update(message.data);
    } else if (message.type === 'artifact_begin') {
      const p = message.payload as Record<string, unknown> | null;
      if (current || !p || !uuid(p.id) || !Number.isSafeInteger(p.bytes) || Number(p.bytes) < 1 || Number(p.bytes) > 67_108_864 || typeof p.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(p.sha256)) return invalid();
      current = { id: String(p.id), bytes: 0, expected: Number(p.bytes), sha256: p.sha256, hash: createHash('sha256') };
    } else if (message.type === 'artifact_end') {
      const p = message.payload as Record<string, unknown> | null;
      if (!current || !p || p.id !== current.id || p.bytes !== current.expected || p.sha256 !== current.sha256 || current.bytes !== current.expected || current.hash.digest('hex') !== current.sha256) return invalid();
      current = null;
    } else if (message.type === 'failure') { current = null; terminal = true; }
    else {
      if (current || !['regions', 'result'].includes(message.type)) return invalid();
      if (message.type === 'regions') {
        // The cumulative budget validates the batch before it reaches a collector.
      } else terminal = true;
    }
    yield message;
  }
  if (!hello || current || !terminal) return invalid();
}
export async function* readAnalysisCommands(source: Readable, identity: AnalysisIdentity): AsyncIterable<AnalysisControl> {
  let initialized = false, executed = false, evaluation = false, released = false, count = 0;
  for await (const message of frames(source, identity)) {
    if (++count > 512 || message.type === 'data') return invalid();
    if (executed) {
      const payload = message.payload as Record<string, unknown> | null;
      if (!evaluation || released || message.type !== 'execute' || !payload || Object.keys(payload).length !== 1 || payload.operation !== 'evaluation_release') return invalid();
      released = true; yield message; continue;
    }
    if (!['init', 'batch', 'batch_end', 'execute'].includes(message.type) || !initialized && message.type !== 'init' || initialized && message.type === 'init') return invalid();
    if (message.type === 'init') evaluation = (message.payload as Record<string,unknown>|null)?.evaluation === true;
    initialized = true; if (message.type === 'execute') executed = true; yield message;
  }
}
export async function writeAnalysisControl(target: Writable, value: AnalysisControl): Promise<void> {
  const bytes = encodeAnalysisControl(value);
  await new Promise<void>((resolve, reject) => target.write(bytes, error => error ? reject(error) : resolve()));
}
