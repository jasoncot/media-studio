import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { writeFile, mkdir, readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { workspaceFixture, registerCleanup } from '../../__tests__/fixtures';
import { createImportJournal } from '../../imports/importJournal';
import { createLinuxWorkerRunner } from '../linuxWorkerRunner';

describe('actual Linux worker isolation', () => {
  it('verifies namespaces, read-only mounts, network denial and hard cgroup limits', async () => {
    const f = await workspaceFixture();
    f.config.workerRuntimeDirectory = fileURLToPath(new URL('../../../dist/workers', import.meta.url));
    const server = createServer(); server.listen(0,'127.0.0.1'); await new Promise<void>(resolve => server.once('listening',resolve));
    registerCleanup(() => new Promise<void>(resolve => server.close(() => resolve())));
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('missing test port');
    const journal = createImportJournal(f.db,Date.now); const runner = createLinuxWorkerRunner({ config:f.config,journal,now:Date.now });
    const cap = await runner.capabilities(); expect(cap).toMatchObject({ available:true });
    await mkdir(join(f.directory,'intake')); const input=join(f.directory,'intake',randomUUID()+'.bin'); await writeFile(input,'private-input');
    const run = journal.prepareWorker(null,'probe',null);
    const session = await runner.start(run,{ kind:'probe',inputPath:input,importerId:cap.importerId,remainingMs:10000 });
    registerCleanup(async () => { await session.stop(); });
    await session.send({ protocol:1,jobId:null,attemptId:null,runId:run.id,type:'peek',payload:{ hostPort:address.port, forbiddenPath:join(f.directory,'workspace.sqlite') } });
    let proof: Record<string,unknown> | undefined;
    for await (const message of session.messages) if (message.type === 'decode_result') proof = message.payload as Record<string,unknown>;
    expect(proof).toMatchObject({ networkDenied:true,privateFilesDenied:true,rootReadOnly:true,runtimeReadOnly:true,devReadOnly:true,procReadOnly:true,tmpLimit:true,tmpBounded:true,inputReadOnly:true });
    expect(proof?.writableOrdinaryMounts).toEqual(['/tmp']);
    expect((await session.stop()).confirmedStopped).toBe(true);
    expect(journal.listWorkers().every(worker => worker.state === 'stopped')).toBe(true);
  });
  it.each(['oom','descendant'] as const)('contains %s and confirms process-tree cleanup', async mode => {
    const f = await workspaceFixture(); const runtime = f.config.workerRuntimeDirectory; await mkdir(runtime);
    await writeFile(join(runtime,'probe.mjs'),scenario(mode));
    const journal = createImportJournal(f.db,Date.now); const runner = createLinuxWorkerRunner({ config:f.config,journal,now:Date.now });
    const run = journal.prepareWorker(null,'probe',null); const session = await runner.start(run,{ kind:'probe',inputPath:null,importerId:'fixture',remainingMs:10000 });
    registerCleanup(async () => { await session.stop(); });
    await session.send({ protocol:1,jobId:null,attemptId:null,runId:run.id,type:'peek',payload:{} });
    let disconnectedAt=0;
    if (mode==='descendant') {
      for await (const message of session.messages) if (message.type==='decode_result') {
        expect(message.payload).toMatchObject({ descendant:true });
        const row=journal.listWorkers().find(row => row.id===run.id)!;
        expect((await readFile('/sys/fs/cgroup'+row.cgroupPath+'/cgroup.procs','utf8')).trim().split(/\s+/).length).toBeGreaterThanOrEqual(3);
        disconnectedAt=Date.now(); process.kill(session.clientPid,'SIGKILL'); break;
      }
    }
    const exit = await session.exited;
    if (disconnectedAt) expect(Date.now()-disconnectedAt).toBeLessThan(5000);
    expect(exit.code).not.toBe(0); expect((await session.stop()).confirmedStopped).toBe(true);
  });
});

function scenario(mode: 'oom' | 'descendant'): string {
  return `import {readFile,readlink} from 'node:fs/promises';
import {spawn} from 'node:child_process';
const identity=JSON.parse(process.argv[2]);
const send=(type,payload)=>{const body=Buffer.from(JSON.stringify({...identity,type,payload}));const h=Buffer.alloc(5);h.writeUInt32BE(body.length,1);process.stdout.write(Buffer.concat([h,body]));};
const status=await readFile('/proc/self/status','utf8');const namespaces=Object.fromEntries(await Promise.all(['mnt','net','pid','user','ipc','uts','cgroup'].map(async n=>[n,await readlink('/proc/self/ns/'+n)])));
send('hello',{namespaces,capEff:status.match(/^CapEff:\\s+(\\S+)/m)?.[1],noNewPrivileges:/^NoNewPrivs:\\s+1$/m.test(status)});
let pending=Buffer.alloc(0);process.stdin.on('data',chunk=>{pending=Buffer.concat([pending,chunk]);while(pending.length>=5&&pending.length>=5+pending.readUInt32BE(1)){const size=pending.readUInt32BE(1);const message=JSON.parse(pending.subarray(5,5+size));pending=pending.subarray(5+size);if(message.type==='peek'){
${mode==='oom' ? "const memory=[]; for(;;) memory.push(Buffer.alloc(16*1024*1024,1));" : "spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});send('decode_result',{descendant:true});"}
}}});`;
}
