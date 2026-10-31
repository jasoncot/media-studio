import { readFile, readlink, writeFile, open, unlink } from 'node:fs/promises';
import { connect } from 'node:net';
import { readWorkerCommands, writeWorkerControl } from './workerProtocol';
import type { WorkerIdentity } from './workerTypes';

const identity=JSON.parse(process.argv[2]) as WorkerIdentity;
async function denied(path: string): Promise<boolean> { try { await writeFile(path,'probe'); return false; } catch { return true; } }
async function inspect(value: unknown): Promise<Record<string,unknown>> {
  const p=(value ?? {}) as Record<string,unknown>;
  const mounts=(await readFile('/proc/self/mountinfo','utf8')).split('\n').map(line => line.split(' '));
  const readOnly=(path: string): boolean => mounts.some(fields => fields[4]===path && fields[5]?.split(',').includes('ro'));
  const temporary=mounts.find(fields => fields[4]==='/tmp');
  const size=/\bsize=(\d+)([kmg]?)(?:,|$)/.exec(temporary?.join(' ') ?? '');
  const tmpBounded=Boolean(temporary && temporary[temporary.indexOf('-')+1]==='tmpfs' && size && Number(size[1]) * 1024 ** ({ '':0,k:1,m:2,g:3 }[size[2]] ?? 10)===67_108_864);
  const writableMounts=mounts.filter(fields => fields[5]?.split(',').includes('rw'));
  // Character devices and devpts cannot hold ordinary bulk files; /dev/null remains writable by design.
  const specialDevices=['/dev/null','/dev/zero','/dev/full','/dev/random','/dev/urandom','/dev/tty'];
  const writableOrdinaryMounts=writableMounts.filter(fields => !specialDevices.includes(fields[4]) && !(fields[4]==='/dev/pts' && fields[fields.indexOf('-')+1]==='devpts')).map(fields => fields[4]);
  const onlyPrivateTmpWritable=writableOrdinaryMounts.length===1 && writableOrdinaryMounts[0]==='/tmp';
  let privateFilesDenied=true;
  try { await readFile(typeof p.forbiddenPath==='string' ? p.forbiddenPath : '/studio-private-database'); privateFilesDenied=false; } catch { /* Denied or absent is expected in the empty root. */ }
  const networkDenied=await new Promise<boolean>(resolve => {
    const socket=connect({ host:'127.0.0.1',port:typeof p.hostPort==='number' ? p.hostPort : 1 });
    socket.once('connect',() => { socket.destroy(); resolve(false); }); socket.once('error',() => resolve(true)); socket.setTimeout(200,() => { socket.destroy(); resolve(true); });
  });
  let tmpLimit=false;
  if (p.hostPort) {
    const file=await open('/tmp/space','wx');
    try { const bytes=Buffer.alloc(1_048_576,1); for (let n=0;n<65;n++) await file.write(bytes); }
    catch (error) { tmpLimit=(error as NodeJS.ErrnoException).code==='ENOSPC'; }
    finally { await file.close(); await unlink('/tmp/space'); }
  }
  return { rootReadOnly:readOnly('/') && await denied('/probe'),runtimeReadOnly:readOnly('/runtime/node') && await denied('/app/probe'),devReadOnly:readOnly('/dev') && await denied('/dev/probe'),procReadOnly:readOnly('/proc'),privateFilesDenied,networkDenied,tmpLimit,tmpBounded,writableOrdinaryMounts,onlyPrivateTmpWritable,environmentClean:!process.env.STUDIO_MEDIA_ADMIN_SECRET,inputReadOnly:readOnly('/input') && await denied('/input') };
}
async function main(): Promise<void> {
  const status=await readFile('/proc/self/status','utf8');
  const namespaces=Object.fromEntries(await Promise.all(['mnt','net','pid','user','ipc','uts','cgroup'].map(async (name): Promise<[string,string]> => [name,await readlink('/proc/self/ns/'+name)])));
  await writeWorkerControl(process.stdout,{ ...identity,type:'hello',payload:{ namespaces,capEff:/^CapEff:\s+(\S+)/m.exec(status)?.[1],noNewPrivileges:/^NoNewPrivs:\s+1$/m.test(status) } });
  for await (const message of readWorkerCommands(process.stdin,identity)) {
    if (message.type==='init') continue;
    if (message.type==='peek') { await writeWorkerControl(process.stdout,{ ...identity,type:'decode_result',payload:await inspect(message.payload) }); break; }
    if (message.type==='finish') break;
  }
  process.stdin.destroy();
}
void main().catch(() => { process.exitCode=1; process.stdin.destroy(); });
