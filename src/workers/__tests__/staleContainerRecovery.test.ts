import {beforeEach,expect,it,vi} from 'vitest';

const fixture=vi.hoisted(()=>({membership:'',properties:[] as string[],calls:0,exists:false,denied:false}));
vi.mock('node:child_process',()=>({execFile:(_file:string,_args:string[],_options:unknown,callback:(error:Error|null,stdout:string,stderr:string)=>void)=>{
  const index=fixture.calls++;callback(null,fixture.properties[Math.min(index,fixture.properties.length-1)],'');
}}));
vi.mock('node:fs',()=>({readFileSync:()=>fixture.membership}));
vi.mock('node:fs/promises',()=>({
  readFile:()=>Promise.resolve('populated 0\n'),readlink:()=>Promise.resolve(''),
  lstat:()=>fixture.denied?Promise.reject(Object.assign(Error('denied'),{code:'EACCES'})):
    fixture.exists?Promise.resolve({}):Promise.reject(Object.assign(Error('gone'),{code:'ENOENT'})),
}));
import {stopContainedUnit} from '../linuxContainment';
const oldRoot='/system.slice/docker-'+'a'.repeat(64)+'.scope';
const currentRoot='/system.slice/docker-'+'b'.repeat(64)+'.scope';
const run={unitName:'studio-analysis-recovery.service',cgroupPath:oldRoot+'/user.slice/user-10001.slice/user@10001.service/app.slice/studio-analysis-recovery.service'};
const missing='LoadState=not-found\nActiveState=inactive\nControlGroup=\nResult=success\n';
beforeEach(()=>{fixture.membership='0::'+currentRoot+'/init.scope\n';fixture.properties=[missing];fixture.calls=0;fixture.exists=false;fixture.denied=false;});

it('confirms an old container worker stopped only when its unit and validated cgroup are both absent',async()=>{
  await expect(stopContainedUnit(run)).resolves.toBeUndefined();
});
it('keeps a foreign container cgroup blocked while it still exists',async()=>{
  fixture.exists=true;await expect(stopContainedUnit(run)).rejects.toThrow('invalid_worker_cgroup');
});
it('does not confuse inability to inspect a cgroup with proof it is absent',async()=>{
  fixture.denied=true;await expect(stopContainedUnit(run)).rejects.toThrow();
});
it.each([
  '/unrelated/user.slice/studio-analysis-recovery.service',
  oldRoot+'/user.slice/../studio-analysis-recovery.service',
  oldRoot+'/user.slice/another.service',
  oldRoot+'/nested/docker-'+'c'.repeat(64)+'.scope/user.slice/studio-analysis-recovery.service',
])('refuses malformed or unrelated recorded paths: %s',async cgroupPath=>{
  await expect(stopContainedUnit({...run,cgroupPath})).rejects.toThrow('invalid_worker_cgroup');
});
it('requires the current manager to report the worker unit missing before accepting an old absent cgroup',async()=>{
  fixture.properties=['LoadState=loaded\nActiveState=active\nControlGroup=\nResult=success\n'];
  await expect(stopContainedUnit(run)).rejects.toThrow('invalid_worker_cgroup');
});
it('refuses stop confirmation if the unit becomes active again during recovery',async()=>{
  fixture.properties=[missing,'LoadState=loaded\nActiveState=active\nControlGroup='+currentRoot+'/user.slice/'+run.unitName+'\n'];
  await expect(stopContainedUnit(run)).rejects.toThrow('worker_stop_unconfirmed');
});
it('requires the old unit to stay missing even if a replacement reports inactive',async()=>{
  fixture.properties=[missing,'LoadState=loaded\nActiveState=inactive\nControlGroup='+currentRoot+'/user.slice/'+run.unitName+'\n'];
  await expect(stopContainedUnit(run)).rejects.toThrow('worker_stop_unconfirmed');
});
