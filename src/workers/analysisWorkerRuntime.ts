import { createHash } from 'node:crypto';
import { readFile, readlink } from 'node:fs/promises';
import { encodeAnalysisData, readAnalysisCommands, writeAnalysisControl } from '../analysis/analysisProtocol';
import type { AnalysisControl, AnalysisControlType, AnalysisIdentity } from '../analysis/analysisTypes';
export interface AnalysisRuntime {
  identity: AnalysisIdentity;
  commands: AsyncIterable<AnalysisControl>;
  send(type: AnalysisControlType, payload: unknown): Promise<void>;
  artifact(id: string, bytes: Uint8Array, metadata: Record<string, unknown>): Promise<void>;
}
export async function openAnalysisRuntime(extra: Record<string, unknown> = {}): Promise<AnalysisRuntime> {
  const identity = JSON.parse(process.argv[2]) as AnalysisIdentity;
  const status = await readFile('/proc/self/status', 'utf8');
  const namespaces: Record<string, string> = Object.fromEntries(await Promise.all(['mnt', 'net', 'pid', 'user', 'ipc', 'uts', 'cgroup'].map(async name => [name, await readlink('/proc/self/ns/' + name)] as const)));
  const codeSha256 = createHash('sha256').update(await readFile('/app/worker.mjs')).digest('hex');
  const send = (type: AnalysisControlType, payload: unknown): Promise<void> => writeAnalysisControl(process.stdout, { ...identity, type, payload });
  await send('hello', { runtime: 'node', nodeVersion: process.versions.node, ...extra, codeSha256, namespaces, capEff: /^CapEff:\s+(\S+)/m.exec(status)?.[1], noNewPrivileges: /^NoNewPrivs:\s+1$/m.test(status) });
  return {
    identity, commands: readAnalysisCommands(process.stdin, identity), send,
    async artifact(id, bytes, metadata) {
      const sha256 = createHash('sha256').update(bytes).digest('hex');
      await send('artifact_begin', { ...metadata, id, bytes: bytes.length, sha256 });
      for (let offset = 0; offset < bytes.length; offset += 65_536) await new Promise<void>((resolve, reject) => process.stdout.write(encodeAnalysisData(bytes.subarray(offset, offset + 65_536)), error => error ? reject(error) : resolve()));
      await send('artifact_end', { id, bytes: bytes.length, sha256 });
    },
  };
}
