import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { basename, dirname, join, resolve } from 'node:path';
import type { AnalysisCapabilities, Capability } from '../../shared/analysisDtos';
import type { StudioConfig } from '../config';
import { StudioError } from '../errors';
import { deadline, helperEnv, stopContainedUnit, unitProperties, verifyControls } from '../workers/linuxContainment';
import { readAnalysisRuntime } from './runtimeInventory';
import type { RuntimeInventory } from './runtimeInventory';
import { readAnalysisFrames, writeAnalysisControl } from './analysisProtocol';
import type { AnalysisIdentity, AnalysisJournal, AnalysisRunner, AnalysisWorkerExit, AnalysisWorkerInput, AnalysisWorkerRun, AnalysisWorkerSession } from './analysisTypes';

interface Program { path: string; sha256: string }
interface Package {
  fingerprint: string; sourceSha256: string; nativeVersions: unknown;
  node: { probe: Program; derivative?: Program }; python: RuntimeInventory;
  pythonPrograms: { probe?: Program; vision?: Program };
}
function object(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_analysis_package');
  return value as Record<string, unknown>;
}
function identity(run: AnalysisWorkerRun): AnalysisIdentity { return { protocol: 2, domain: 'analysis', studioId: run.studioId, jobId: run.jobId, attemptId: run.attemptId, entryId: run.entryId, runId: run.id }; }
export function createLinuxAnalysisRunner({ config, journal, authorizeRecognition }: { config: StudioConfig; journal: AnalysisJournal; now: () => number; authorizeRecognition?: (entryId: string, payload: Record<string, unknown>) => void }): AnalysisRunner {
  let packagePromise: Promise<Package> | undefined, cached: AnalysisCapabilities | undefined;
  let probing: Promise<AnalysisCapabilities> | undefined;
  const stopping = new Map<string, Promise<AnalysisWorkerExit>>();
  async function load(): Promise<Package> {
    if (packagePromise) return packagePromise;
    packagePromise = (async () => {
      if (process.platform !== 'linux' || await realpath(config.workerRuntimeDirectory) !== resolve(config.workerRuntimeDirectory)) throw new Error('unsupported_analysis_host');
      const raw = await readFile(join(config.workerRuntimeDirectory, 'analysis-runtime.json'));
      if (raw.length > 16_384) throw new Error('invalid_analysis_package');
      const manifest = object(JSON.parse(raw.toString()) as unknown), programs = object(manifest.programs);
      if (manifest.schema !== 1 || manifest.protocol !== 2 || manifest.nodeVersion !== process.versions.node || typeof manifest.sourceSha256 !== 'string' || !/^[a-f0-9]{64}$/.test(manifest.sourceSha256)) throw new Error('invalid_analysis_package');
      async function nodeProgram(role: 'probe' | 'derivative'): Promise<Program | undefined> {
        if (!programs[role]) return undefined;
        const spec = object(programs[role]), file = `analysis/${String(manifest.sourceSha256)}/${role}.mjs`;
        const path = join(config.workerRuntimeDirectory, file);
        if (spec.file !== file || !(await lstat(path)).isFile() || await realpath(path) !== resolve(path) || createHash('sha256').update(await readFile(path)).digest('hex') !== spec.sha256) throw new Error('analysis_bundle_integrity_failed');
        return { path, sha256: String(spec.sha256) };
      }
      const probe = await nodeProgram('probe'); if (!probe) throw new Error('analysis_probe_missing');
      const derivative = await nodeProgram('derivative'), python = await readAnalysisRuntime(config.analysisRuntimeDirectory);
      const pythonPrograms: Package['pythonPrograms'] = {};
      if (python.runtime.available) {
        const pyRaw = await readFile(join(config.analysisRuntimeDirectory, 'runtime.json'));
        if (createHash('sha256').update(pyRaw).digest('hex') !== python.fingerprint) throw new Error('analysis_runtime_changed');
        const py = object(JSON.parse(pyRaw.toString()) as unknown);
        const pack = py.workerPackage ? object(py.workerPackage) : null;
        if (pack?.sourceSha256 === manifest.sourceSha256) for (const role of ['probe', 'vision'] as const) {
          if (!pack[role]) continue;
          const spec = object(pack[role]), name = role === 'probe' ? 'probe.py' : 'worker.py';
          const expected = `workers/${manifest.sourceSha256}/python/studio_vision/${name}`;
          const files = Array.isArray(py.files) ? py.files as Array<Record<string, unknown>> : [];
          if (spec.path !== expected || typeof spec.sha256 !== 'string' || !files.some(file => file.path === expected && file.sha256 === spec.sha256)) throw new Error('invalid_python_worker_package');
          pythonPrograms[role] = { path: join(config.analysisRuntimeDirectory, expected), sha256: spec.sha256 };
        }
      }
      const fingerprint = createHash('sha256').update(raw).update(python.fingerprint).update('analysis-policy-1').digest('hex');
      return { fingerprint, sourceSha256: manifest.sourceSha256, nativeVersions: manifest.nativeVersions, node: { probe, ...(derivative ? { derivative } : {}) }, python, pythonPrograms };
    })();
    void packagePromise.catch(() => { packagePromise = undefined; });
    return packagePromise;
  }
  function valid(run: AnalysisWorkerRun): void {
    const stored = journal.workers().find(row => row.id === run.id);
    if (run.studioId !== config.studioId || run.unitName !== `studio-analysis-${config.studioId}-${run.id}.service` || !/^[a-f0-9-]{36}$/.test(run.id) || !stored || stored.unitName !== run.unitName || stored.studioId !== run.studioId || stored.kind !== run.kind || stored.jobId !== run.jobId || stored.attemptId !== run.attemptId || stored.entryId !== run.entryId) throw new StudioError(409, 'invalid_worker_identity');
  }
  function stop(run: AnalysisWorkerRun): Promise<AnalysisWorkerExit> {
    const previous = stopping.get(run.id); if (previous) return previous;
    const promise = (async (): Promise<AnalysisWorkerExit> => {
      try { valid(run); await stopContainedUnit(run); journal.updateWorker(run.id, { state: 'stopped' }); return { code: null, signal: null, reasonCode: null, confirmedStopped: true }; }
      catch (diagnostic) { return { code: null, signal: null, reasonCode: 'worker_stop_unconfirmed', confirmedStopped: false, diagnostic }; }
    })();
    stopping.set(run.id, promise); void promise.then(result => { if (!result.confirmedStopped) stopping.delete(run.id); }); return promise;
  }
  async function start(run: AnalysisWorkerRun, input: AnalysisWorkerInput): Promise<AnalysisWorkerSession> {
    valid(run); const descriptor = journal.validateInput(run, input), pack = await load();
    const evaluation = run.jobId !== null && journal.get(run.jobId)?.kind === 'evaluation';
    if (input.kind === 'vision' && input.payload.evaluationDetector !== undefined && (!evaluation || input.payload.evaluationDetector !== 'blazeface')) throw new StudioError(403,'evaluation_only_detector');
    if (input.kind === 'vision' && input.payload.recognitionTarget !== undefined) {
      if (!evaluation) throw new StudioError(403,'recognition_evaluation_only');
      if (!authorizeRecognition || !run.entryId) throw new StudioError(403,'grouping_not_authorized');
      authorizeRecognition(run.entryId,input.payload);
      if (!pack.python.availability.sface.available) throw new StudioError(503,'recognition_model_unavailable');
    }
    if (input.fingerprint !== pack.fingerprint || stopping.has(run.id)) throw new StudioError(409, 'analysis_version_mismatch');
    const python = input.kind === 'vision' || input.kind === 'probe' && input.runtime === 'python';
    const program = python ? (input.kind === 'probe' ? pack.pythonPrograms.probe : pack.pythonPrograms.vision) : input.kind === 'probe' ? pack.node.probe : pack.node.derivative;
    if (!program || python && !pack.python.runtime.available) throw new StudioError(503, python ? 'vision_worker_missing' : 'derivative_bundle_missing');
    let source: string | null = null, modelInput = false;
    if (descriptor) {
      if (!/^(?:media\/objects\/[a-f0-9]{2}\/[a-f0-9]{64}\.bin|derived\/objects\/[a-f0-9-]{36}\.bin|derived\/jobs\/[a-f0-9-]{36}\/[a-f0-9-]{36}\.part)$/.test(descriptor.relativePath)) throw new StudioError(409, 'invalid_worker_input');
      source = join(config.dataDirectory, descriptor.relativePath);
      const stat = await lstat(source);
      if (!stat.isFile() || stat.isSymbolicLink() || stat.size !== descriptor.bytes || await realpath(source) !== resolve(source)) throw new StudioError(409, 'invalid_worker_input');
    } else if (input.kind === 'probe' && input.probeInput === 'model') {
      source = pack.python.models.yunet?.path ?? null; modelInput = true;
      if (!source) throw new StudioError(503, 'model_missing');
    }
    const bwrap = ['/usr/bin/bwrap', '--unshare-all', '--unshare-user', '--disable-userns', '--die-with-parent', '--new-session', '--cap-drop', 'ALL', '--clearenv'];
    const mount = (from: string, to = from): void => {
      const data = resolve(config.dataDirectory), sourceRoot = resolve(from);
      if (data === sourceRoot || data.startsWith(sourceRoot + '/')) throw new StudioError(503, 'analysis_mount_overlaps_private_storage');
      bwrap.push('--ro-bind', from, to);
    };
    for (const library of ['/usr/lib', '/lib', '/lib64']) mount(library);
    let command: string[];
    if (python) {
      mount(join(config.analysisRuntimeDirectory, 'python'));
      if (pack.python.nativeLibraryPaths.length) mount(join(config.analysisRuntimeDirectory, 'native'));
      mount(join(config.analysisRuntimeDirectory, 'workers', pack.sourceSha256));
      for (const model of Object.values(pack.python.models)) if (model) mount(model.path);
      command = [join(config.analysisRuntimeDirectory, 'python/bin/python3.12'), '-I', '-B', program.path, JSON.stringify(identity(run))];
    } else {
      let modules = dirname(createRequire(import.meta.url).resolve('@tus/server'));
      while (basename(modules) !== 'node_modules') { const parent = dirname(modules); if (parent === modules) throw new StudioError(503, 'node_modules_unavailable'); modules = parent; }
      mount(await realpath(process.execPath), '/runtime/node'); mount(program.path, '/app/worker.mjs'); mount(modules, '/app/node_modules');
      command = ['/runtime/node', '/app/worker.mjs', JSON.stringify(identity(run))];
    }
    bwrap.push('--proc', '/proc', '--dev', '/dev', '--size', '67108864', '--tmpfs', '/tmp');
    if (source) bwrap.push('--ro-bind', source, '/input');
    const environment: Record<string, string> = { OMP_NUM_THREADS: '1', OPENBLAS_NUM_THREADS: '1', MKL_NUM_THREADS: '1', NUMEXPR_NUM_THREADS: '1', UV_THREADPOOL_SIZE: '1', VIPS_CONCURRENCY: '1', TMPDIR: '/tmp', MPLCONFIGDIR: '/tmp/mpl', XDG_CACHE_HOME: '/tmp/cache', MPLBACKEND: 'Agg', LC_ALL: 'C.UTF-8' };
    if (python && pack.python.nativeLibraryPaths.length) environment.LD_LIBRARY_PATH = pack.python.nativeLibraryPaths.join(':');
    for (const [key, value] of Object.entries(environment)) bwrap.push('--setenv', key, value);
    bwrap.push('--remount-ro', '/proc', '--remount-ro', '/dev', '--remount-ro', '/', '--chdir', '/tmp', '--', ...command);
    journal.updateWorker(run.id, { state: 'running' });
    const seconds = Math.max(1, Math.ceil(input.remainingMs / 1000));
    const child = spawn('/usr/bin/systemd-run', ['--user', '--quiet', '--wait', '--pipe', '--collect', '--unit=' + run.unitName, '--property=MemoryMax=2147483648', '--property=MemorySwapMax=0', '--property=CPUQuota=100%', '--property=TasksMax=32', '--property=KillMode=control-group', '--property=NoNewPrivileges=yes', '--property=TimeoutStopSec=5', '--property=RuntimeMaxSec=' + seconds, '--property=WorkingDirectory=/', ...bwrap], { env: helperEnv(), stdio: ['pipe', 'pipe', 'pipe'] });
    const closed = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(accept => { child.once('error', () => accept({ code: null, signal: null })); child.once('exit', (code, signal) => accept({ code, signal })); });
    child.stdin.on('error', () => {});
    let stderr = Buffer.alloc(0), stderrBytes = 0;
    child.stderr.on('data', (bytes: Buffer) => { stderrBytes += bytes.length; if (stderr.length < 65_536) stderr = Buffer.concat([stderr, bytes.subarray(0, 65_536 - stderr.length)]); if (stderrBytes > 65_536) void stop(run).then(() => child.kill()); });
    const exited = closed.then(async result => ({ ...result, reasonCode: result.code === 0 ? null : 'analysis_worker_exit', confirmedStopped: (await stop(run)).confirmedStopped, ...(stderr.length ? { diagnostic: { stderr: stderr.toString() } } : {}) }));
    const iterator = readAnalysisFrames(child.stdout, identity(run))[Symbol.asyncIterator]();
    try {
      const hello = await deadline(iterator.next(), Math.min(5000, input.remainingMs));
      if (hello.done || hello.value.type !== 'hello') throw new Error('analysis_hello_missing');
      const props = await unitProperties(run.unitName); if (!props.ControlGroup) throw new Error('analysis_cgroup_missing');
      journal.updateWorker(run.id, { state: 'running', cgroupPath: props.ControlGroup }); run = { ...run, state: 'running', cgroupPath: props.ControlGroup };
      await verifyControls(run, props.ControlGroup, hello.value.payload, 2_147_483_648);
      const payload = object(hello.value.payload);
      if (payload.codeSha256 !== program.sha256 || python && payload.pythonVersion !== '3.12.16' || !python && payload.nodeVersion !== process.versions.node) throw new Error('analysis_program_mismatch');
      if (!python && run.kind !== 'probe' && JSON.stringify(payload.nativeVersions) !== JSON.stringify(pack.nativeVersions)) throw new Error('analysis_native_mismatch');
      if (python && run.kind === 'vision') {
        const versions = object(payload.packageVersions);
        if (['opencv-contrib-python', 'numpy', 'mediapipe'].some(name => versions[name] !== pack.python.packageVersions[name]) || payload.opencvVersion !== '4.12.0' || payload.opencvThreads !== 1 || payload.opencl !== false || payload.delegate !== 'CPU') throw new Error('analysis_native_mismatch');
      }
      const attempt = run.attemptId ? journal.attempt(run.attemptId) : null;
      const purposes = attempt?.permits.map(permit => permit.purpose) ?? [];
      await writeAnalysisControl(child.stdin, { ...identity(run), type: 'init', payload: { ...(input.kind === 'probe' ? {} : input.payload), evaluation, kind: input.kind, fingerprint: input.fingerprint, inputPath: source ? '/input' : null, modelInput, runtimeRoot: config.analysisRuntimeDirectory, purposes, modelPaths: Object.fromEntries(Object.entries(pack.python.models).map(([role, asset]) => [role, asset?.path])), modelSpecs: pack.python.models } });
      return {
        clientPid: child.pid!, exited,
        messages: (async function* () { yield hello.value; for (;;) { const next = await iterator.next(); if (next.done) return; yield next.value; } })(),
        async send(value) {
          if (value.runId !== run.id || value.jobId !== run.jobId || value.attemptId !== run.attemptId || value.entryId !== run.entryId || value.studioId !== run.studioId || !['batch', 'batch_end', 'execute'].includes(value.type)) throw new StudioError(422, 'analysis_protocol_error');
          await writeAnalysisControl(child.stdin, value);
        },
        async stop() { const result = await stop(run); if (result.confirmedStopped) { child.stdin.destroy(); child.stdout.destroy(); child.kill(); } return result; },
      };
    } catch (error) {
      await stop(run); child.stdin.destroy(); child.stdout.destroy(); child.kill();
      const failure = new StudioError(503, 'analysis_isolation_unavailable'); failure.cause = { error, stderr: stderr.toString() }; throw failure;
    }
  }
  return {
    start, stop,
    async recover(runs) {
      const stoppedRunIds: string[] = [], blockedRunIds: string[] = [];
      for (const run of runs.filter(value => value.state !== 'stopped')) ((await stop(run)).confirmedStopped ? stoppedRunIds : blockedRunIds).push(run.id);
      return { stoppedRunIds, blockedRunIds };
    },
    async capabilities() {
      if (cached) return cached;
      if (probing) return probing;
      probing = (async (): Promise<AnalysisCapabilities> => {
        const no = (reasonCode: string): Capability => ({ available: false, reasonCode });
        let fingerprint = '0'.repeat(64);
        try {
          const pack = await load(); fingerprint = pack.fingerprint;
          for (const runtime of ['node', ...(pack.pythonPrograms.probe ? ['python'] : [])] as Array<'node' | 'python'>) {
            const run = journal.prepareWorker(null, 'probe');
            const session = await start(run, { kind: 'probe', runtime, fingerprint, remainingMs: 10_000, probeInput: 'none' });
            try {
              await session.send({ ...identity(run), type: 'execute', payload: { operation: 'inspect', forbiddenPath: join(config.dataDirectory, 'db/studio.sqlite') } });
              let verified = false;
              await deadline((async () => { for await (const frame of session.messages) if (frame.type === 'result') { const proof = object(frame.payload); verified = ['rootReadOnly', 'runtimeReadOnly', 'privateFilesDenied', 'environmentClean', 'tmpBounded', 'onlyPrivateTmpWritable', 'gpuDenied', 'networkDenied'].every(key => proof[key] === true); } })(), 10_000);
              if (!verified) throw new Error('analysis_probe_failed');
            } finally { await session.stop(); }
            if (!(await session.stop()).confirmedStopped) throw new Error('worker_stop_unconfirmed');
          }
          const node = pack.node.derivative ? { available: true, reasonCode: null } : no('derivative_bundle_missing');
          const stage = (role: 'yunet' | 'person' | 'segment' | 'sface'): Capability => !pack.pythonPrograms.vision ? no('vision_worker_missing') : pack.python.availability[role];
          cached = { fingerprint, stages: { prepare: node, render: node, face: stage('yunet'), person: stage('person'), segment: stage('segment') },recognition:stage('sface') };
          return cached;
        } catch { return { fingerprint, stages: { prepare: no('analysis_isolation_unavailable'), render: no('analysis_isolation_unavailable'), face: no('analysis_isolation_unavailable'), person: no('analysis_isolation_unavailable'), segment: no('analysis_isolation_unavailable') } }; }
      })();
      try { return await probing; } finally { probing = undefined; }
    },
  };
}
