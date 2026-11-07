import { fileURLToPath } from 'node:url';
import { createServer } from 'node:net';
import { join } from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { createHash } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import { workspaceFixture, registerCleanup } from '../../__tests__/fixtures';
import { createPilotAuthorizations } from '../pilotAuthorizations';
import { createAnalysisJournal } from '../analysisJournal';
import { createLinuxAnalysisRunner } from '../linuxAnalysisRunner';
import { readAnalysisRuntime } from '../runtimeInventory';

describe('actual analysis namespaces', () => {
  it('concurrentAdmissionSharesContainmentProbe', async () => {
    const f = await workspaceFixture();
    f.config.workerRuntimeDirectory = fileURLToPath(new URL('../../../dist/workers', import.meta.url));
    f.config.analysisRuntimeDirectory = fileURLToPath(new URL('../../../.analysis-runtime', import.meta.url));
    const authorizations = createPilotAuthorizations({ db: f.db, now: Date.now });
    const journal = createAnalysisJournal({ db: f.db, authorizations, now: Date.now });
    const runner = createLinuxAnalysisRunner({ config: f.config, journal, now: Date.now });
    registerCleanup(async () => { await runner.recover(journal.workers()); });
    const results = await Promise.all([runner.capabilities(), runner.capabilities(), runner.capabilities()]);
    expect(results.every(result => result.stages.prepare.available && result.stages.face.available)).toBe(true);
    expect(new Set(results.map(result => result.fingerprint)).size).toBe(1);
    expect(journal.workers()).toHaveLength(2);
    expect(journal.workers().every(worker => worker.state === 'stopped')).toBe(true);
  });

  it.each(['node', 'python'] as const)('analysisNamespaceHasNoHostSecrets using %s', async runtime => {
    const f = await workspaceFixture();
    expect((await readFile(join(f.directory, 'db/studio.sqlite'))).length).toBeGreaterThan(0);
    const server = createServer(); server.listen(0, '127.0.0.1');
    await new Promise<void>(resolve => server.once('listening', resolve));
    registerCleanup(() => new Promise<void>(resolve => server.close(() => resolve())));
    const address = server.address(); if (!address || typeof address === 'string') throw new Error('missing test port');
    f.config.workerRuntimeDirectory = fileURLToPath(new URL('../../../dist/workers', import.meta.url));
    f.config.analysisRuntimeDirectory = fileURLToPath(new URL('../../../.analysis-runtime', import.meta.url));
    const authorizations = createPilotAuthorizations({ db: f.db, now: Date.now });
    const journal = createAnalysisJournal({ db: f.db, authorizations, now: Date.now });
    const runner = createLinuxAnalysisRunner({ config: f.config, journal, now: Date.now });
    const capabilities = await runner.capabilities();
    const run = journal.prepareWorker(null, 'probe');
    const session = await runner.start(run, { kind: 'probe', runtime, fingerprint: capabilities.fingerprint, remainingMs: 10_000, probeInput: 'model' });
    registerCleanup(async () => { await session.stop(); });
    await session.send({ protocol: 2, domain: 'analysis', studioId: f.db.studioId, jobId: null, attemptId: null, entryId: null, runId: run.id, type: 'execute', payload: { operation: 'inspect', forbiddenPath: join(f.directory, 'db/studio.sqlite'), hostPort: address.port } });
    let proof: unknown;
    for await (const frame of session.messages) if (frame.type === 'result') proof = frame.payload;
    expect(proof).toMatchObject({ rootReadOnly: true, runtimeReadOnly: true, inputReadOnly: true, modelsReadOnly: true, privateFilesDenied: true, environmentClean: true, tmpBounded: true, tmpLimit: true, onlyPrivateTmpWritable: true, gpuDenied: true, networkDenied: true });
    expect((await session.stop()).confirmedStopped).toBe(true);
    expect(journal.workers().every(worker => worker.state === 'stopped')).toBe(true);
    expect(capabilities.fingerprint).toMatch(/^[a-f0-9]{64}$/);
    expect(() => journal.prepareWorker(null, 'vision')).toThrow('analysis_attempt_conflict');
  });
  it.each(['oom', 'descendant', 'stderr'] as const)('contains %s and confirms the entire unit stopped', async mode => {
    const f = await workspaceFixture(), sourceSha256 = 'a'.repeat(64);
    const runtime = f.config.workerRuntimeDirectory;
    const version = join(runtime, 'analysis', sourceSha256); await mkdir(version, { recursive: true });
    const code = scenario(mode), sha256 = createHash('sha256').update(code).digest('hex');
    await writeFile(join(version, 'probe.mjs'), code);
    const manifest = Buffer.from(JSON.stringify({ schema: 1, protocol: 2, nodeVersion: process.versions.node, sourceSha256, nativeVersions: {}, programs: { probe: { file: `analysis/${sourceSha256}/probe.mjs`, sha256, bytes: Buffer.byteLength(code) } } }));
    await writeFile(join(runtime, 'analysis-runtime.json'), manifest);
    f.config.analysisRuntimeDirectory = fileURLToPath(new URL('../../../.analysis-runtime', import.meta.url));
    const inventory = await readAnalysisRuntime(f.config.analysisRuntimeDirectory);
    const fingerprint = createHash('sha256').update(manifest).update(inventory.fingerprint).update('analysis-policy-1').digest('hex');
    const authorizations = createPilotAuthorizations({ db: f.db, now: Date.now });
    const journal = createAnalysisJournal({ db: f.db, authorizations, now: Date.now });
    const runner = createLinuxAnalysisRunner({ config: f.config, journal, now: Date.now });
    const run = journal.prepareWorker(null, 'probe');
    const session = await runner.start(run, { kind: 'probe', runtime: 'node', fingerprint, remainingMs: 10_000 });
    registerCleanup(async () => { await session.stop(); });
    let oomObserved = false;
    const cg = journal.workers().find(row => row.id === run.id)!.cgroupPath!;
    const monitor = mode === 'oom' ? setInterval(() => { void readFile('/sys/fs/cgroup' + cg + '/memory.events', 'utf8').then(events => { if (/^oom_kill [1-9]\d*$/m.test(events)) oomObserved = true; }).catch(() => undefined); }, 2) : undefined;
    registerCleanup(() => { clearInterval(monitor); return Promise.resolve(); });
    await session.send({ protocol: 2, domain: 'analysis', studioId: f.db.studioId, jobId: null, attemptId: null, entryId: null, runId: run.id, type: 'execute', payload: {} });
    let disconnectedAt = 0;
    if (mode === 'descendant') {
      for await (const frame of session.messages) if (frame.type === 'result') {
        expect(frame.payload).toEqual({ descendant: true });
        const row = journal.workers().find(row => row.id === run.id)!;
        expect((await readFile('/sys/fs/cgroup' + row.cgroupPath! + '/cgroup.procs', 'utf8')).trim().split(/\s+/).length).toBeGreaterThanOrEqual(3);
        disconnectedAt = Date.now(); process.kill(session.clientPid, 'SIGKILL'); break;
      }
    }
    const exit = await session.exited;
    clearInterval(monitor);
    if (mode === 'oom') expect(oomObserved).toBe(true);
    if (disconnectedAt) expect(Date.now() - disconnectedAt).toBeLessThan(5000);
    expect(exit.code).not.toBe(0);
    expect((await session.stop()).confirmedStopped).toBe(true);
    expect(journal.workers().every(worker => worker.state === 'stopped')).toBe(true);
  });
});

function scenario(mode: 'oom' | 'descendant' | 'stderr'): string {
  return `import {readFile,readlink} from 'node:fs/promises';
import {createHash} from 'node:crypto';
import {spawn} from 'node:child_process';
const identity=JSON.parse(process.argv[2]);
const send=(type,payload)=>{const body=Buffer.from(JSON.stringify({...identity,type,payload}));const h=Buffer.alloc(5);h.writeUInt32BE(body.length,1);process.stdout.write(Buffer.concat([h,body]));};
const status=await readFile('/proc/self/status','utf8');const namespaces=Object.fromEntries(await Promise.all(['mnt','net','pid','user','ipc','uts','cgroup'].map(async n=>[n,await readlink('/proc/self/ns/'+n)])));
send('hello',{nodeVersion:process.versions.node,codeSha256:createHash('sha256').update(await readFile('/app/worker.mjs')).digest('hex'),namespaces,capEff:status.match(/^CapEff:\\s+(\\S+)/m)?.[1],noNewPrivileges:/^NoNewPrivs:\\s+1$/m.test(status)});
let pending=Buffer.alloc(0);process.stdin.on('data',chunk=>{pending=Buffer.concat([pending,chunk]);while(pending.length>=5&&pending.length>=5+pending.readUInt32BE(1)){const size=pending.readUInt32BE(1);const message=JSON.parse(pending.subarray(5,5+size));pending=pending.subarray(5+size);if(message.type==='execute'){
${mode === 'oom' ? 'const memory=[];for(;;) memory.push(Buffer.alloc(16*1024*1024,1));' : mode === 'stderr' ? "setInterval(()=>process.stderr.write(Buffer.alloc(16384,65)),1);" : "spawn(process.execPath,['-e','setInterval(()=>{},1000)'],{stdio:'ignore'});send('result',{descendant:true});"}
}}});`;
}
