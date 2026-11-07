import { readFile } from 'node:fs/promises';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { cgroupRoot } from '../workers/linuxContainment';
import type { AnalysisJournal, AnalysisRunner, AnalysisWorkerExit } from './analysisTypes';

export interface EvaluationStageResources {
  runId: string; stage: string; detector: string | null; elapsedMs: number; kernelMemoryPeakBytes: number | null;
  processTreeRssSamplePeakBytes: number | null; rssSampleCount: number; cpuUsageMicros: number | null;
  sampleIntervalMs: 20; measurementIncomplete: boolean; confirmedStopped: boolean; terminalResultObserved: boolean; releaseSent: boolean; lastFrame: string | null; modelTimingsMs: Record<string,number> | null;
}
export function createMeasuredEvaluationRunner(native: AnalysisRunner,journal: AnalysisJournal): { runner: AnalysisRunner; stages: EvaluationStageResources[] } {
  const stages:EvaluationStageResources[]=[];
  return { stages, runner:{...native,async start(run,input) {
    const began=performance.now(),record:EvaluationStageResources={runId:run.id,stage:run.kind,detector:input.kind==='vision'&&input.payload.evaluationDetector==='blazeface'?'blazeface':input.kind==='vision'?'yunet':null,elapsedMs:0,kernelMemoryPeakBytes:null,processTreeRssSamplePeakBytes:null,rssSampleCount:0,cpuUsageMicros:null,sampleIntervalMs:20,measurementIncomplete:false,confirmedStopped:false,terminalResultObserved:false,releaseSent:false,lastFrame:null,modelTimingsMs:null};stages.push(record);
    let session:Awaited<ReturnType<AnalysisRunner['start']>>;
    try { session=await native.start(run,input); } catch(error) { record.elapsedMs=performance.now()-began;record.measurementIncomplete=true;throw error; }
    const path=journal.workers(run.jobId??undefined).find(value=>value.id===run.id)?.cgroupPath;
    let root:string|null=null;try { if(path)root=cgroupRoot(path,run); } catch { record.measurementIncomplete=true; }
    let tail=Promise.resolve();
    async function sample():Promise<void> {
      if(!root){record.measurementIncomplete=true;return;}
      try {
        const [peak,procs,cpu]=await Promise.all(['memory.peak','cgroup.procs','cpu.stat'].map(file=>readFile(join(root,file),'utf8')));
        const memory=Number(peak.trim());if(!Number.isSafeInteger(memory)||memory<0)throw new Error('invalid_cgroup_measurement');record.kernelMemoryPeakBytes=Math.max(record.kernelMemoryPeakBytes??0,memory);
        const cpuMatch=/^usage_usec\s+(\d+)$/m.exec(cpu);if(cpuMatch)record.cpuUsageMicros=Number(cpuMatch[1]);
        const pids=procs.trim().split(/\s+/).filter(Boolean);if(pids.length>32||pids.some(pid=>!/^\d{1,10}$/.test(pid)))throw new Error('invalid_cgroup_measurement');
        const statuses=await Promise.allSettled(pids.map(pid=>readFile(`/proc/${pid}/status`,'utf8')));let rss=0,count=0;
        for(const status of statuses)if(status.status==='fulfilled'){const value=/^VmRSS:\s+(\d+)\s+kB$/m.exec(status.value);if(value){rss+=Number(value[1])*1024;count++;}}
        if(count){record.processTreeRssSamplePeakBytes=Math.max(record.processTreeRssSamplePeakBytes??0,rss);record.rssSampleCount++;}
      } catch {record.measurementIncomplete=true;}
    }
    const enqueue=():void=>{tail=tail.then(sample);};enqueue();const timer=setInterval(enqueue,20);timer.unref();
    let stopping:Promise<AnalysisWorkerExit>|undefined,capturedTerminal=false;
    const stop=():Promise<AnalysisWorkerExit>=>{stopping??=(async()=>{clearInterval(timer);if(!capturedTerminal)enqueue();await tail;const result=await session.stop();record.elapsedMs=performance.now()-began;record.confirmedStopped=result.confirmedStopped;return result;})();return stopping;};
    void session.exited.then(()=>clearInterval(timer),()=>clearInterval(timer));
    return {...session,stop,messages:(async function*(){for await(const frame of session.messages){record.lastFrame=frame.type;if(frame.type==='result'&&journal.get(run.jobId??'')?.kind==='evaluation'){record.terminalResultObserved=true;const timings=(frame.payload as Record<string,unknown>|null)?.timingsMs;if(timings&&typeof timings==='object'&&!Array.isArray(timings)){const entries=Object.entries(timings);if(entries.every(([key,value])=>['face','person','segment'].includes(key)&&typeof value==='number'&&Number.isFinite(value)&&value>=0&&value<=60_000))record.modelTimingsMs=Object.fromEntries(entries) as Record<string,number>;else record.measurementIncomplete=true;}clearInterval(timer);enqueue();await tail;capturedTerminal=true;await session.send({...frame,type:'execute',payload:{operation:'evaluation_release'}});record.releaseSent=true;}yield frame;}})()};
  } } };
}
