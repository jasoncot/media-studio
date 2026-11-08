import { spawnSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { dirname, resolve } from 'node:path';

const packageRoot = resolve(dirname(fileURLToPath(import.meta.url)), '..');
const probeRoot = resolve(packageRoot, 'docker/probe');
const image = process.env.STUDIO_DOCKER_PROBE_IMAGE ?? 'studio-media-runtime-probe:local';
const probeOnly = process.argv.includes('--probe-only');
function run(command, args, options = {}) {
  const result = spawnSync(command, args, { cwd: packageRoot, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'], ...options });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || command + ' failed').trim());
  return result.stdout;
}
function fail(message) { process.stderr.write('docker_runtime_probe_failed: ' + message + '\n'); process.exitCode = 1; }
function pause(milliseconds) { Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, milliseconds); }

let container;
try {
  const version = JSON.parse(run('docker', ['version', '--format', '{{json .Server}}']));
  if (!version || typeof version.Os !== 'string' || version.Os !== 'linux') throw new Error('linux_docker_engine_required');
  run('docker', ['build', '--platform', 'linux/amd64', '--tag', image, '--file', 'docker/probe/Dockerfile', probeRoot]);
  container = 'studio-runtime-probe-' + randomUUID();
  run('docker', [
    'run', '--detach', '--name', container, '--privileged', '--cgroupns=host',
    '--volume=/sys/fs/cgroup:/sys/fs/cgroup:rw',
    '--platform', 'linux/amd64', image,
  ]);
  let result;
  for (let attempt = 0; attempt < 120; attempt++) {
    try {
      result = JSON.parse(run('docker', ['exec', container, 'cat', '/run/studio-probe-report.json']));
      break;
    } catch {
      const running = run('docker', ['inspect', '--format', '{{.State.Running}}', container]).trim();
      if (running !== 'true') throw new Error('probe_container_exited');
      pause(500);
    }
  }
  if (!result) throw new Error('probe_result_timeout');
  if (result.schema !== 1 || result.ok !== true || result.user !== 'studio') throw new Error([result.error, result.diagnostic].filter(Boolean).join(': ') || 'probe_result_invalid');
  if (result.systemdUserBus !== true || result.workerExitedCleanly !== true) throw new Error('systemd_user_manager_unavailable');
  if (!/^\/.*\/docker-[a-f0-9]{64}\.scope$/.test(result.containerCgroupRoot || '') || !result.cgroupPath?.startsWith(result.containerCgroupRoot + '/user.slice/')) throw new Error('worker_cgroup_path_invalid');
  if (result.limits?.memoryBytes !== 2_147_483_648 || result.limits?.swapBytes !== 0 || result.limits?.cpuQuotaPercent !== 100 || result.limits?.tasks !== 32) throw new Error('worker_cgroup_limits_invalid');
  if (result.bwrap?.userNamespace !== true || result.bwrap?.networkIsolated !== true || result.bwrap?.rootReadOnly !== true || result.bwrap?.privateTmpBytes !== 67_108_864) throw new Error('bubblewrap_isolation_invalid');
  process.stdout.write(JSON.stringify({ ok: true, platform: 'linux/amd64', containerCgroupRoot: result.containerCgroupRoot, cgroupPath: result.cgroupPath, limits: result.limits, bwrap: result.bwrap }) + '\n');
} catch (error) {
  fail(error instanceof Error ? error.message : 'unknown_error');
} finally {
  if (container) {
    try { run('docker', ['stop', '--time', '5', container]); } catch { /* Container may already have exited. */ }
    try { run('docker', ['rm', '--force', container]); } catch { /* Container may already have been removed. */ }
  }
}

if (!probeOnly && process.exitCode === undefined) process.stdout.write('Docker runtime probe passed.\n');

