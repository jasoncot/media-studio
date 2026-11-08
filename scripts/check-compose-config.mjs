import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

const source = await readFile(new URL('../compose.yml', import.meta.url), 'utf8');
const required = [
  'platform: linux/amd64', '127.0.0.1:${STUDIO_MEDIA_HOST_PORT:-8792}:8792',
  'studio-data:/var/lib/studio-media', '/sys/fs/cgroup:/sys/fs/cgroup:rw',
  'cgroup: host', 'privileged: true', 'read_only: true', 'studio-bridge:',
  'mem_limit: 8g', 'cpus: 4.0', 'pids_limit: 256', 'healthcheck:',
];
for (const entry of required) if (!source.includes(entry)) throw new Error(`compose_contract_missing:${entry}`);
if (/^    internal:\s*true$/m.test(source)) throw new Error('compose_internal_network_blocks_loopback_publication');
const portBlock = /^    ports:\s*\n((?:      - .*\n)+)/m.exec(source)?.[1] ?? '';
if (source.includes('/var/run/docker.sock') || !portBlock || portBlock.trim().split('\n').some(line => /^\s*-\s*["']?127\.0\.0\.1:/.test(line) === false)) throw new Error('compose_exposes_unapproved_host_mount_or_port');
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
try {
  const check = spawnSync('docker', ['compose', '--env-file', environmentFile, '-f', new URL('../compose.yml', import.meta.url).pathname, 'config'], { encoding: 'utf8', env: { ...process.env, ...env }, maxBuffer: 1_000_000 });
  if (check.error) throw check.error;
  if (check.status !== 0) throw new Error((check.stderr || check.stdout || 'compose_config_invalid').trim());
  if (!check.stdout.includes('published: "18792"') || !check.stdout.includes('host_ip: 127.0.0.1')) throw new Error('compose_loopback_port_resolution_invalid');
  process.stdout.write(JSON.stringify({ result: 'pass', contract: 'loopback-published-bridge-container', runtimeEgress: 'docker-bridge-permitted' }) + '\n');
} finally { await rm(directory, { recursive: true, force: true }); }
