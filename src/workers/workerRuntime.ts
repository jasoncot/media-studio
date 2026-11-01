import { readFile, readlink } from 'node:fs/promises';
import { encodeData, readWorkerCommands, writeWorkerControl } from './workerProtocol';
import type { ControlType, WorkerControl, WorkerIdentity } from './workerTypes';
export interface WorkerRuntime {
  commands:AsyncIterable<WorkerControl>;
  send(type:ControlType,payload?:unknown):Promise<void>;
  data(bytes:Uint8Array):Promise<void>;
}
export async function openWorkerRuntime(extra:Record<string,unknown>={}): Promise<WorkerRuntime> {
  const identity=JSON.parse(process.argv[2]) as WorkerIdentity;
  const send=(type:ControlType,payload?:unknown):Promise<void> => writeWorkerControl(process.stdout,{...identity,type,...(payload===undefined ? {} : {payload})});
  const status=await readFile('/proc/self/status','utf8');
  const namespaces=Object.fromEntries(await Promise.all(['mnt','net','pid','user','ipc','uts','cgroup'].map(async (name):Promise<[string,string]> => [name,await readlink('/proc/self/ns/'+name)])));
  await send('hello',{...extra,namespaces,capEff:/^CapEff:\s+(\S+)/m.exec(status)?.[1],noNewPrivileges:/^NoNewPrivs:\s+1$/m.test(status)});
  return { commands:readWorkerCommands(process.stdin,identity),send,async data(bytes):Promise<void> { await new Promise<void>((resolve,reject) => process.stdout.write(encodeData(bytes),error => error ? reject(error) : resolve())); } };
}
