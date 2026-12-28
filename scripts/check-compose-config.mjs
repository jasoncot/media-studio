import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const source = await readFile(new URL('../compose.yml', import.meta.url), 'utf8');
// Ubuntu 23.10+ hosts (kernel.apparmor_restrict_unprivileged_userns=1) deny bubblewrap's user
// namespace unless the container runs under a profile that allows `userns` (BUG-028).
const readContract = async (path, code) => { try { return await readFile(new URL(path, import.meta.url), 'utf8'); } catch { throw new Error(code); } };
const apparmorOverride = await readContract('../compose.apparmor.yml', 'compose_apparmor_override_missing');
const apparmorProfile = await readContract('../docker/apparmor/studio-media-container', 'apparmor_profile_missing');
if (!/^profile studio-media-container flags=\(unconfined\) \{$/m.test(apparmorProfile) || !/^\s+userns,$/m.test(apparmorProfile)) throw new Error('apparmor_profile_contract_missing');
if (!apparmorOverride.includes('apparmor=studio-media-container') || /ports:|privileged:|volumes:/.test(apparmorOverride)) throw new Error('compose_apparmor_override_contract_invalid');
const required = [
  // The host side publishes on localhost unless STUDIO_MEDIA_HOST_ADDR names a LAN address (US-100).
  'platform: linux/amd64', '${STUDIO_MEDIA_HOST_ADDR:-127.0.0.1}:${STUDIO_MEDIA_HOST_PORT:-8792}:8792',
  'studio-data:/var/lib/studio-media', '/sys/fs/cgroup:/sys/fs/cgroup:rw',
  'cgroup: host', 'privileged: true', 'read_only: true', 'studio-bridge:',
  '${STUDIO_MEDIA_ANALYSIS_CONCURRENCY:-4}', '${STUDIO_MEDIA_CONTAINER_MEMORY:-16g}',
  '${STUDIO_MEDIA_CONTAINER_CPUS:-8.0}', '${STUDIO_MEDIA_CONTAINER_TASKS:-512}', 'healthcheck:',
];
for (const entry of required) if (!source.includes(entry)) throw new Error(`compose_contract_missing:${entry}`);
if (/^    internal:\s*true$/m.test(source)) throw new Error('compose_internal_network_blocks_loopback_publication');
const portBlock = /^    ports:\s*\n((?:      - .*\n)+)/m.exec(source)?.[1] ?? '';
if (source.includes('/var/run/docker.sock') || !portBlock || portBlock.trim().split('\n').some(line => /^\s*-\s*["']?\$\{STUDIO_MEDIA_HOST_ADDR:-127\.0\.0\.1\}:/.test(line) === false)) throw new Error('compose_exposes_unapproved_host_mount_or_port');
const directory = await mkdtemp(join(tmpdir(), 'studio-compose-contract-'));
const environmentFile = join(directory, 'studio.env');
await writeFile(environmentFile, 'STUDIO_MEDIA_STUDIO_ID=10000000-0000-4000-8000-000000000001\nSTUDIO_MEDIA_ADMIN_SECRET=compose-contract-validation-secret-0123456789abcdef\nSTUDIO_MEDIA_DATA_DIRECTORY=/var/lib/studio-media\n', { mode: 0o600 });
const env = {
  STUDIO_MEDIA_ENV_FILE: environmentFile,
  STUDIO_MEDIA_HOST_PORT: '18792',
  STUDIO_MEDIA_STUDIO_ID: '10000000-0000-4000-8000-000000000001',
  STUDIO_MEDIA_ADMIN_SECRET: 'compose-contract-validation-secret-0123456789abcdef',
  STUDIO_MEDIA_DATA_DIRECTORY: '/var/lib/studio-media',
};
const hostEnv = { ...process.env };
delete hostEnv.STUDIO_MEDIA_HOST_ADDR;
for(const key of ['STUDIO_MEDIA_ANALYSIS_CONCURRENCY','STUDIO_MEDIA_CONTAINER_CPUS','STUDIO_MEDIA_CONTAINER_MEMORY','STUDIO_MEDIA_CONTAINER_TASKS'])delete hostEnv[key];
try {
  for(const [overrides,expected] of [[{},[4,8,17179869184,512]],[{STUDIO_MEDIA_ANALYSIS_CONCURRENCY:'8',STUDIO_MEDIA_CONTAINER_CPUS:'12',STUDIO_MEDIA_CONTAINER_MEMORY:'24g',STUDIO_MEDIA_CONTAINER_TASKS:'768'},[8,12,25769803776,768]]]){
    const configured=spawnSync('docker',['compose','--env-file',environmentFile,'-f',new URL('../compose.yml',import.meta.url).pathname,'config','--format','json'],{encoding:'utf8',env:{...hostEnv,...env,...overrides},maxBuffer:1000000});
    if(configured.error)throw configured.error;
    if(configured.status!==0)throw new Error('compose_resource_config_invalid');
    const service=JSON.parse(configured.stdout).services['studio-media'];
    const actual=[Number(service.environment.STUDIO_MEDIA_ANALYSIS_CONCURRENCY),Number(service.cpus),Number(service.mem_limit),Number(service.pids_limit)];
    if(JSON.stringify(actual)!==JSON.stringify(expected))throw new Error('compose_resource_limits_invalid');
  }
  const check = spawnSync('docker', ['compose', '--env-file', environmentFile, '-f', new URL('../compose.yml', import.meta.url).pathname, 'config'], { encoding: 'utf8', env: { ...hostEnv, ...env }, maxBuffer: 1_000_000 });
  if (check.error) throw check.error;
  if (check.status !== 0) throw new Error((check.stderr || check.stdout || 'compose_config_invalid').trim());
  if (!check.stdout.includes('published: "18792"') || !check.stdout.includes('host_ip: 127.0.0.1')) throw new Error('compose_loopback_port_resolution_invalid');
  const lan = spawnSync('docker', ['compose', '--env-file', environmentFile, '-f', new URL('../compose.yml', import.meta.url).pathname, 'config'], { encoding: 'utf8', env: { ...hostEnv, ...env, STUDIO_MEDIA_HOST_ADDR: '192.0.2.10' }, maxBuffer: 1_000_000 });
  if (lan.error) throw lan.error;
  if (lan.status !== 0 || !lan.stdout.includes('host_ip: 192.0.2.10') || lan.stdout.includes('host_ip: 127.0.0.1')) throw new Error('compose_lan_port_resolution_invalid');
  const layered = spawnSync('docker', ['compose', '--env-file', environmentFile, '-f', new URL('../compose.yml', import.meta.url).pathname, '-f', new URL('../compose.apparmor.yml', import.meta.url).pathname, 'config'], { encoding: 'utf8', env: { ...hostEnv, ...env }, maxBuffer: 1_000_000 });
  if (layered.error) throw layered.error;
  if (layered.status !== 0) throw new Error((layered.stderr || layered.stdout || 'compose_apparmor_config_invalid').trim());
  if (!/^\s+- apparmor=studio-media-container$/m.test(layered.stdout) || !layered.stdout.includes('host_ip: 127.0.0.1')) throw new Error('compose_apparmor_resolution_invalid');
  process.stdout.write(JSON.stringify({ result: 'pass', contract: 'loopback-default-published-bridge-container', runtimeEgress: 'docker-bridge-permitted' }) + '\n');
} finally { await rm(directory, { recursive: true, force: true }); }
