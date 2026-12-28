import { execFile } from 'node:child_process';
import { readFileSync } from 'node:fs';
import { lstat,readFile, readlink } from 'node:fs/promises';
import { basename, join } from 'node:path';
export interface ContainedRun { unitName: string; cgroupPath?: string | null }

const namespaces = ['mnt','net','pid','user','ipc','uts','cgroup'];
export const helperEnv = (): NodeJS.ProcessEnv => ({ PATH:'/usr/bin:/bin', XDG_RUNTIME_DIR:process.env.XDG_RUNTIME_DIR, DBUS_SESSION_BUS_ADDRESS:process.env.DBUS_SESSION_BUS_ADDRESS });
export function command(file: string, args: string[], timeout = 5000): Promise<string> {
  return new Promise((resolve,reject) => { execFile(file,args,{ env:helperEnv(),timeout,maxBuffer:16_384 },(error,stdout) => error ? reject(new Error('worker_helper_failed',{ cause:error })) : resolve(stdout)); });
}
export async function deadline<T>(work: Promise<T>, milliseconds: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try { return await Promise.race([work,new Promise<never>((_,reject) => { timer=setTimeout(() => reject(new Error('worker_deadline')),milliseconds); })]); }
  finally { clearTimeout(timer); }
}
export async function unitProperties(name: string): Promise<Record<string,string>> {
  const text = await command('/usr/bin/systemctl',['--user','show',name,'--property=LoadState,ActiveState,ControlGroup,Result']);
  return Object.fromEntries(text.trim().split('\n').map(line => { const index=line.indexOf('='); return [line.slice(0,index),line.slice(index+1)]; }));
}
export function cgroupRoot(path: string, run: ContainedRun, pid1Cgroup?: string): string {
  const segments = path.split('/');
  if (!path.startsWith('/') || segments.includes('..') || segments.includes('.') || basename(path) !== run.unitName || !/^[A-Za-z0-9_.@:-]+$/.test(run.unitName)) throw new Error('invalid_worker_cgroup');
  if (!path.startsWith('/user.slice/')) {
    let membership: string;
    try { membership = pid1Cgroup ?? readFileSync('/proc/1/cgroup', 'utf8'); }
    catch { throw new Error('invalid_worker_cgroup'); }
    const unified = membership.split('\n').filter(line => line.startsWith('0::')).map(line => line.slice(3));
    if (unified.length !== 1 || !unified[0].startsWith('/') || unified[0].includes('//') || unified[0].split('/').some(segment => segment === '.' || segment === '..')) throw new Error('invalid_worker_cgroup');
    const matches = [...unified[0].matchAll(/\/(docker-[a-f0-9]{64}\.scope)(?=\/|$)/g)];
    if (matches.length !== 1) throw new Error('invalid_worker_cgroup');
    const scopeEnd = matches[0].index + matches[0][0].length;
    const dockerRoot = unified[0].slice(0, scopeEnd);
    if (!path.startsWith(`${dockerRoot}/user.slice/`)) throw new Error('invalid_worker_cgroup');
  }
  return '/sys/fs/cgroup'+path;
}
export async function verifyControls(run: ContainedRun, path: string, hello: unknown, memoryLimit: number): Promise<void> {
  const root=cgroupRoot(path,run);
  const [memory,swap,cpu,pids,processes] = await Promise.all(['memory.max','memory.swap.max','cpu.max','pids.max','cgroup.procs'].map(file => readFile(join(root,file),'utf8')));
  const [quota,period]=cpu.trim().split(' ').map(Number);
  if (Number(memory.trim()) !== memoryLimit || swap.trim() !== '0' || pids.trim() !== '32' || !Number.isSafeInteger(quota) || !Number.isSafeInteger(period) || quota<=0 || period<=0 || quota>period) throw new Error('worker_controls_unavailable');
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

export async function stopContainedUnit(run: ContainedRun): Promise<void> {
  const end = Date.now() + 5000, props = await unitProperties(run.unitName);
  let absentOldContainer=false;
  const cg = props.ControlGroup || run.cgroupPath;
  if (props.LoadState !== 'not-found') {
    await command('/usr/bin/systemctl', ['--user', 'kill', '--kill-whom=all', '--signal=KILL', run.unitName], Math.max(1, end - Date.now())).catch(() => undefined);
    await command('/usr/bin/systemctl', ['--user', 'stop', run.unitName], Math.max(1, end - Date.now())).catch(() => undefined);
  }
  if (cg) {
    let root:string|null;
    try {root=cgroupRoot(cg,run);}
    catch(error) {
      // Docker recreation removes the old manager and its cgroups. A missing
      // old scope is stop evidence; an existing foreign scope stays forbidden.
      if(props.LoadState!=='not-found'||props.ControlGroup||!['inactive',''].includes(props.ActiveState??''))throw error;
      const scopes=[...cg.matchAll(/\/docker-[a-f0-9]{64}\.scope(?=\/|$)/g)];
      if(scopes.length!==1)throw error;
      const scope=cg.slice(0,scopes[0].index+scopes[0][0].length);
      let oldRoot:string;
      try {oldRoot=cgroupRoot(cg,run,`0::${scope}/init.scope`);}catch{throw error;}
      try {await lstat(oldRoot);throw error;}
      catch(absence) {if(!(absence instanceof Error&&'code' in absence&&absence.code==='ENOENT'))throw absence;}
      root=null;
      absentOldContainer=true;
    }
    if(root) {
      const path = join(root, 'cgroup.events');
      for (;;) {
        let events: string;
        try { events = await readFile(path, 'utf8'); }
        catch (error) { if (error instanceof Error && 'code' in error && error.code === 'ENOENT') break; throw error; }
        if (/^populated 0$/m.test(events)) break;
        if (Date.now() >= end) throw new Error('worker_stop_unconfirmed');
        await new Promise(resolve => setTimeout(resolve, 20));
      }
    }
  }
  const after = await unitProperties(run.unitName);
  if(absentOldContainer&&(after.LoadState!=='not-found'||after.ControlGroup))throw new Error('worker_stop_unconfirmed');
  if (!['inactive', 'failed', ''].includes(after.ActiveState ?? '') && after.LoadState !== 'not-found') throw new Error('worker_stop_unconfirmed');
}

