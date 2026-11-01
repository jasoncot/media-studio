import { spawn, execFile } from 'node:child_process';
import { createHash } from 'node:crypto';
import { readFile, readdir, realpath, lstat, readlink } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, join, relative } from 'node:path';
import type { StudioConfig } from '../config';
import { StudioError } from '../errors';
import type { ImportJournal, WorkerRun } from '../imports/importTypes';
import { readWorkerFrames, writeWorkerControl } from './workerProtocol';
import type { WorkerCapabilities, WorkerCommand, WorkerExit, WorkerIdentity, WorkerInput, WorkerRunner, WorkerSession } from './workerTypes';

const namespaces = ['mnt','net','pid','user','ipc','uts','cgroup'];
const helperEnv = (): NodeJS.ProcessEnv => ({ PATH:'/usr/bin:/bin', XDG_RUNTIME_DIR:process.env.XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS:process.env.DBUS_SESSION_BUS_ADDRESS });
function command(file: string, args: string[], timeout = 5000): Promise<string> {
  return new Promise((resolve,reject) => { execFile(file,args,{ env:helperEnv(),timeout,maxBuffer:16_384 },(error,stdout) => error ? reject(new Error('worker_helper_failed',{ cause:error })) : resolve(stdout)); });
}
async function deadline<T>(work: Promise<T>, milliseconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([work,new Promise<never>((_,reject) => { timer=setTimeout(() => reject(new Error('worker_deadline')),milliseconds); })]); }
  finally { clearTimeout(timer); }
}
async function unitProperties(name: string): Promise<Record<string,string>> {
  const text = await command('/usr/bin/systemctl',['--user','show',name,'--property=LoadState,ActiveState,ControlGroup,Result']);
  return Object.fromEntries(text.trim().split('\n').map(line => { const index=line.indexOf('='); return [line.slice(0,index),line.slice(index+1)]; }));
}
function cgroupRoot(path: string, run: WorkerRun): string {
  if (!path.startsWith('/user.slice/') || path.includes('..') || basename(path) !== run.unitName) throw new Error('invalid_worker_cgroup');
  return '/sys/fs/cgroup'+path;
}
async function verifyControls(run: WorkerRun, path: string, hello: unknown): Promise<void> {
  const root=cgroupRoot(path,run);
  const [memory,swap,cpu,pids,processes] = await Promise.all(['memory.max','memory.swap.max','cpu.max','pids.max','cgroup.procs'].map(file => readFile(join(root,file),'utf8')));
  const [quota,period]=cpu.trim().split(' ').map(Number);
  if (Number(memory.trim()) !== (run.kind === 'decode' ? 2_147_483_648 : 268_435_456) || swap.trim() !== '0' || pids.trim() !== '32' || !Number.isSafeInteger(quota) || !Number.isSafeInteger(period) || quota<=0 || period<=0 || quota>period) throw new Error('worker_controls_unavailable');
  if (!hello || typeof hello !== 'object') throw new Error('invalid_worker_hello');
  const payload = hello as Record<string,unknown>; const ns=payload.namespaces as Record<string,unknown> | undefined;
  if (!ns || payload.capEff !== '0000000000000000' || payload.noNewPrivileges !== true) throw new Error('worker_namespaces_unavailable');
  for (const name of namespaces) {
    if (typeof ns[name] !== 'string' || ns[name] === await readlink('/proc/self/ns/'+name)) throw new Error('worker_namespaces_unavailable');
  }
  // A forged hello cannot substitute for a process actually inside these namespaces.
  let matched = false;
  for (const pid of processes.trim().split(/\s+/)) {
    if (!/^\d+$/.test(pid)) continue;
    try {
      if ((await Promise.all(namespaces.map(name => readlink(`/proc/${pid}/ns/${name}`)))).every((value,index) => value === ns[namespaces[index]])) matched=true;
    } catch { /* A process can exit during inspection; a live matching worker is required. */ }
  }
  if (!matched) throw new Error('worker_namespace_process_missing');
}

export function createLinuxWorkerRunner(deps: { config: StudioConfig; journal: ImportJournal; now: () => number }): WorkerRunner {
  const { config,journal }=deps; const stopping=new Map<string,Promise<WorkerExit>>();
  let cached: WorkerCapabilities | undefined;
  const validRun = (run: WorkerRun): void => {
    if (run.studioId!==config.studioId || run.unitName!==`studio-media-${config.studioId}-${run.id}.service` || !/^[0-9a-f-]{36}$/.test(run.id) || !journal.listWorkers().some(row => row.id===run.id && row.unitName===run.unitName && row.kind===run.kind && row.attemptId===run.attemptId && row.jobId===run.jobId && row.state!=='stopped')) throw new StudioError(409,'invalid_worker_identity');
  };
  const stop = (run: WorkerRun): Promise<WorkerExit> => {
    const previous=stopping.get(run.id); if (previous) return previous;
    const operation=(async (): Promise<WorkerExit> => {
      try {
        if (run.unitName!==`studio-media-${config.studioId}-${run.id}.service` || run.studioId!==config.studioId || !/^[0-9a-f-]{36}$/.test(run.id)) throw new Error('invalid_worker_identity');
        const end=Date.now()+5000; const props=await unitProperties(run.unitName);
        const cg=props.ControlGroup || run.cgroupPath;
        if (props.LoadState!=='not-found') {
          await command('/usr/bin/systemctl',['--user','kill','--kill-whom=all','--signal=KILL',run.unitName],Math.max(1,end-Date.now())).catch(() => undefined);
          // --collect can remove the unit between kill and stop. Commands are not the proof: verify cgroup emptiness and final unit state below.
          await command('/usr/bin/systemctl',['--user','stop',run.unitName],Math.max(1,end-Date.now())).catch(() => undefined);
        }
        if (cg) {
          const path=join(cgroupRoot(cg,run),'cgroup.events');
          for (;;) {
            let events: string;
            try { events=await readFile(path,'utf8'); } catch (error) { if ((error as NodeJS.ErrnoException).code==='ENOENT') break; throw error; }
            if (/^populated 0$/m.test(events)) break;
            if (Date.now()>=end) throw new Error('worker_stop_unconfirmed');
            await new Promise(resolve => setTimeout(resolve,20));
          }
        }
        const after=await unitProperties(run.unitName);
        if (!['inactive','failed',''].includes(after.ActiveState ?? '') && after.LoadState!=='not-found') throw new Error('worker_stop_unconfirmed');
        journal.updateWorker(run.id,{ state:'stopped' });
        return { code:null,signal:null,reasonCode:null,confirmedStopped:true };
      } catch (error) { return { code:null,signal:null,reasonCode:'worker_stop_unconfirmed',confirmedStopped:false,diagnostic:error }; }
    })();
    stopping.set(run.id,operation);
    // A failed stop remains retryable; do not cache a false proof of termination.
    void operation.then(result => { if (!result.confirmedStopped) stopping.delete(run.id); }); return operation;
  };
  async function start(run: WorkerRun, input: WorkerInput): Promise<WorkerSession> {
    validRun(run);
    if (input.kind!==run.kind || !Number.isSafeInteger(input.remainingMs) || input.remainingMs<=0 || stopping.has(run.id)) throw new StudioError(409,'invalid_worker_input');
    let source: string | null=null;
    if (input.inputPath) {
      const rel=relative(config.dataDirectory,input.inputPath);
      if (!/^(?:intake\/[0-9a-f-]{36}\.bin|media\/jobs\/[0-9a-f-]{36}\/[0-9a-f-]{36}\.part)$/.test(rel)) throw new StudioError(409,'invalid_worker_input');
      const stat=await lstat(input.inputPath); if (!stat.isFile() || stat.isSymbolicLink()) throw new StudioError(409,'invalid_worker_input'); source=input.inputPath;
    } else if (run.kind!=='probe') throw new StudioError(409,'invalid_worker_input');
    const file=run.kind==='probe' ? 'probe.mjs' : run.kind==='decode' ? 'image.mjs' : 'archive.mjs';
    const bundle=join(config.workerRuntimeDirectory,file);
    if (!(await lstat(bundle)).isFile()) throw new StudioError(503,'worker_isolation_unavailable');
    let modules=dirname(createRequire(import.meta.url).resolve('@tus/server'));
    while (basename(modules)!=='node_modules') { const parent=dirname(modules); if (parent===modules) throw new StudioError(503,'worker_isolation_unavailable'); modules=parent; }
    const identity: WorkerIdentity={ protocol:1,jobId:run.jobId,attemptId:run.attemptId,runId:run.id };
    const bwrap=['/usr/bin/bwrap','--unshare-all','--unshare-user','--disable-userns','--die-with-parent','--new-session','--cap-drop','ALL','--clearenv',
      '--ro-bind',await realpath(process.execPath),'/runtime/node','--ro-bind','/usr/lib','/usr/lib','--ro-bind','/lib','/lib','--ro-bind','/lib64','/lib64',
      '--ro-bind',bundle,'/app/worker.mjs','--ro-bind',modules,'/app/node_modules',
      '--proc','/proc','--dev','/dev','--size','67108864','--tmpfs','/tmp'];
    if (source) bwrap.push('--ro-bind',source,'/input');
    bwrap.push('--remount-ro','/proc','--remount-ro','/dev','--remount-ro','/','--chdir','/app','--','/runtime/node','/app/worker.mjs',JSON.stringify(identity));
    const limit=run.kind==='decode' ? 2_147_483_648 : 268_435_456;
    const seconds=Math.max(1,Math.ceil(Math.min(input.remainingMs,run.kind==='decode' ? 30000 : 3_600_000)/1000));
    const child=spawn('/usr/bin/systemd-run',['--user','--quiet','--wait','--pipe','--collect','--unit='+run.unitName,
      '--property=MemoryMax='+limit,'--property=MemorySwapMax=0','--property=CPUQuota=100%','--property=TasksMax=32','--property=KillMode=control-group','--property=NoNewPrivileges=yes','--property=TimeoutStopSec=5','--property=RuntimeMaxSec='+seconds,'--property=WorkingDirectory=/',...bwrap],{ env:helperEnv(),stdio:['pipe','pipe','pipe'] });
    const closed=new Promise<{ code:number|null; signal:NodeJS.Signals|null }>(resolve => { child.once('error',() => resolve({ code:null,signal:null })); child.once('exit',(code,signal) => resolve({ code,signal })); });
    child.stdin.on('error',() => { /* Write callbacks reject; prevent an unhandled stream error. */ });
    let stderrBytes=0; let diagnostics: Buffer=Buffer.alloc(0);
    child.stderr.on('data',(chunk: Buffer) => { stderrBytes+=chunk.length; if (diagnostics.length<65_536) diagnostics=Buffer.concat([diagnostics,chunk.subarray(0,65_536-diagnostics.length)]); if (stderrBytes>65_536) void stop(run).then(() => child.kill()); });
    const exited=closed.then(async result => ({ ...result, reasonCode:result.code===0 ? null : 'worker_exit',confirmedStopped:(await stop(run)).confirmedStopped }));
    const iterator=readWorkerFrames(child.stdout,identity)[Symbol.asyncIterator]();
    try {
      const hello=await deadline(iterator.next(),5000);
      if (hello.done || hello.value.type!=='hello') throw new Error('worker_hello_missing');
      const props=await unitProperties(run.unitName); const cg=props.ControlGroup;
      if (!cg) throw new Error('worker_cgroup_missing');
      journal.updateWorker(run.id,{ cgroupPath:cg,state:'running' }); run={ ...run,cgroupPath:cg,state:'running' };
      await verifyControls(run,cg,hello.value.payload);
      if(run.kind==='decode'){
        const manifest=JSON.parse(await readFile(join(config.workerRuntimeDirectory,'runtime.json'),'utf8')) as Record<string,unknown>;
        if(JSON.stringify((hello.value.payload as Record<string,unknown>).nativeVersions)!==JSON.stringify(manifest.nativeVersions))throw new Error('native_runtime_mismatch');
      }
      await writeWorkerControl(child.stdin,{ ...identity,type:'init',payload:{ kind:run.kind,inputPath:source ? '/input' : null,importerId:input.importerId } });
      return {
        clientPid:child.pid!,
        messages:(async function* () { yield hello.value; for (;;) { const next=await iterator.next(); if (next.done) return; yield next.value; } })(),
        async send(message: WorkerCommand): Promise<void> {
          if (message.runId!==run.id || message.jobId!==run.jobId || message.attemptId!==run.attemptId || !['inventory','peek','read','finish'].includes(message.type)) throw new StudioError(422,'worker_protocol_error');
          await writeWorkerControl(child.stdin,message);
        },
        exited,
        async stop(): Promise<WorkerExit> { const result=await stop(run); if (result.confirmedStopped) { child.stdin.destroy(); child.stdout.destroy(); child.kill(); } return result; },
      };
    } catch (error) {
      await stop(run); child.stdin.destroy(); child.stdout.destroy(); child.kill();
      const failure=new StudioError(503,'worker_isolation_unavailable'); failure.cause={ error,stderr:diagnostics.toString('utf8') }; throw failure;
    }
  }
  return {
    start,stop,
    async recover(runs) {
      const stoppedRunIds: string[]=[]; const blockedRunIds: string[]=[];
      for (const run of runs.filter(row => row.state!=='stopped')) ((await stop(run)).confirmedStopped ? stoppedRunIds : blockedRunIds).push(run.id);
      return { stoppedRunIds,blockedRunIds };
    },
    async capabilities(): Promise<WorkerCapabilities> {
      if (cached) return cached;
      let importerId='unavailable';
      try {
        if (process.platform!=='linux' || process.versions.unicode!=='17.0') throw new Error('unsupported_worker_host');
        const names=(await readdir(config.workerRuntimeDirectory)).filter(name => /^(probe|archive|image)\.mjs$/.test(name)).sort();
        if (!names.includes('probe.mjs')) throw new Error('worker_runtime_missing');
        if(!names.includes('archive.mjs')||!names.includes('image.mjs'))throw new Error('worker_runtime_missing');
        const hash=createHash('sha256').update(JSON.stringify(process.versions)).update(await readFile(join(config.workerRuntimeDirectory,'runtime.json')));
        for (const name of names) hash.update(name).update(await readFile(join(config.workerRuntimeDirectory,name)));
        importerId=hash.digest('hex');
        const run=journal.prepareWorker(null,'probe',null);
        const session=await start(run,{ kind:'probe',inputPath:null,importerId,remainingMs:10000 });
        let stopped=false;
        try {
          await session.send({ protocol:1,jobId:null,attemptId:null,runId:run.id,type:'peek',payload:{} });
          let verified=false;
          await deadline((async () => { for await (const message of session.messages) if (message.type==='decode_result') {
            const proof=message.payload as Record<string,unknown>;
            verified=['rootReadOnly','runtimeReadOnly','devReadOnly','procReadOnly','privateFilesDenied','environmentClean','tmpBounded','onlyPrivateTmpWritable'].every(key => proof[key]===true);
          } })(),5000);
          if (!verified) throw new Error('worker_isolation_probe_failed');
        } finally { stopped=(await session.stop()).confirmedStopped; }
        if (!stopped) throw new Error('worker_stop_unconfirmed');
        cached={ available:true,reasonCode:null,importerId }; return cached;
      } catch { return { available:false,reasonCode:'worker_isolation_unavailable',importerId }; }
    },
  };
}
