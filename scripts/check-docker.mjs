import assert from 'node:assert/strict';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { spawnSync } from 'node:child_process';

if (process.argv.includes('--help')) {
  process.stdout.write('Usage: node scripts/check-docker.mjs [--help]\nBuilds and starts an isolated disposable Compose project, checks service health and registry persistence across container recreation, then removes only its own project and volume. Requires Docker Compose v2.\n');
  process.exit(0);
}
const root = new URL('..', import.meta.url);
const composeFile = new URL('../compose.yml', import.meta.url).pathname;
const project = `studio-check-${randomUUID().slice(0, 8)}`;
const directory = await mkdtemp(join(tmpdir(), 'studio-docker-check-'));
const envFile = join(directory, 'runtime.env');
const studioId = randomUUID();
const secret = randomBytes(32).toString('hex');
const port = 18_000 + Math.floor(Math.random() * 20_000);
await writeFile(envFile, [
  `STUDIO_MEDIA_STUDIO_ID=${studioId}`,
  `STUDIO_MEDIA_ADMIN_SECRET=${secret}`,
  'STUDIO_MEDIA_DATA_DIRECTORY=/var/lib/studio-media',
  `STUDIO_MEDIA_HOST_PORT=${port}`,
  'STUDIO_MEDIA_INTAKE_QUOTA_BYTES=10737418240',
  'STUDIO_MEDIA_ORIGINAL_QUOTA_BYTES=85899345920',
  'STUDIO_MEDIA_DERIVED_QUOTA_BYTES=21474836480',
].join('\n') + '\n', { mode: 0o600 });
const composeEnv = { ...process.env, STUDIO_MEDIA_ENV_FILE: envFile, STUDIO_MEDIA_HOST_PORT: String(port) };
function compose(...args) {
  const result = spawnSync('docker', ['compose', '--project-name', project, '--env-file', envFile, '-f', composeFile, ...args], { cwd: root, encoding: 'utf8', env: composeEnv, maxBuffer: 4_194_304 });
  if (result.error) throw result.error;
  if (result.status !== 0) throw new Error((result.stderr || result.stdout || `compose_${args[0]}_failed`).trim());
  return result.stdout;
}
const apiScript = `import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
const base = 'http://127.0.0.1:8792';
const secret = process.env.STUDIO_MEDIA_ADMIN_SECRET;
assert.ok(secret, 'studio_admin_secret_missing_from_container_environment');
const submissionId = process.env.STUDIO_DOCKER_VERIFY_SUBMISSION;
const headers = { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json' };
const capacity = await fetch(base + '/api/v1/analysis/capacity', { headers });
assert.equal(capacity.status, 200, 'managed_analysis_capacity_unavailable');
assert.equal((await capacity.json()).concurrency, Number(process.env.STUDIO_MEDIA_ANALYSIS_CONCURRENCY ?? '4'), 'image_worker_limit_missing_from_managed_service');
if (submissionId) {
  const response = await fetch(base + '/api/v1/submissions/' + submissionId, { headers });
  assert.equal(response.status, 200, 'persistent_registry_record_missing_after_recreation');
  assert.equal((await response.json()).submission.id, submissionId);
  process.stdout.write(JSON.stringify({ result: 'pass', submissionId }) + '\\n');
} else {
  async function post(path, body) {
    const response = await fetch(base + path, { method: 'POST', headers: { ...headers, 'Idempotency-Key': randomUUID() }, body: JSON.stringify(body) });
    assert.equal(response.status, 201, 'unexpected_status_' + path);
    return response.json();
  }
  const { photographer } = await post('/api/v1/photographers', { name: 'Disposable Docker acceptance' });
  const { project } = await post('/api/v1/projects', { name: 'Disposable Docker acceptance' });
  const { submission } = await post('/api/v1/submissions', { photographerId: photographer.id, projectId: project.id, name: 'Disposable persistence record', declaredBytes: 100 });
  process.stdout.write(JSON.stringify({ result: 'pass', submissionId: submission.id }) + '\\n');
}`;
function apiCheck(verifySubmission) {
  const args = ['exec', '-T', '--user', '10001:10001'];
  if (verifySubmission) args.push('-e', `STUDIO_DOCKER_VERIFY_SUBMISSION=${verifySubmission}`);
  args.push('studio-media', '/opt/node/bin/node', '--input-type=module', '-e', apiScript);
  return JSON.parse(compose(...args).trim().split('\n').at(-1) ?? '{}');
}
async function ready() {
  const deadline = Date.now() + 120_000;
  while (Date.now() < deadline) {
    try {
      compose('exec', '-T', '--user', '10001:10001', 'studio-media', '/opt/node/bin/node', '-e', "fetch('http://127.0.0.1:8792/healthz').then(r=>process.exit(r.ok?0:1)).catch(()=>process.exit(1))");
      return;
    } catch { /* Startup is still in progress. */ }
    await new Promise(resolve => setTimeout(resolve, 1000));
  }
  let details = '';
  try { details = `${compose('ps', '--format', 'json')}\n${compose('logs', '--no-color', '--tail=60', 'studio-media')}`; }
  catch { details = 'container_status_unavailable'; }
  throw new Error(`container_health_timeout:${details.replaceAll(secret, '[redacted]').slice(-6000)}`);
}
try {
  compose('up', '-d', ...(process.env.STUDIO_DOCKER_NO_BUILD === '1' ? ['--no-build'] : ['--build']));
  const published = compose('port', 'studio-media', '8792').trim();
  if (published !== `127.0.0.1:${port}`) {
    const diagnostics = `${compose('ps', '--format', 'json')}\n${compose('config', '--format', 'json')}`;
    throw new Error(`host_loopback_port_not_published:${published || 'missing'}:${diagnostics.replaceAll(secret, '[redacted]').slice(-6000)}`);
  }
  await ready();
  const intakeOutput = compose('exec', '-T', '--user', '10001:10001', '-e', 'TMPDIR=/var/lib/studio-media', 'studio-media', '/opt/node/bin/node', '/app/scripts/check-intake.mjs');
  const intake = JSON.parse(intakeOutput.trim().split('\n').at(-1) ?? '{}');
  assert.equal(intake.result, 'pass', 'one_gigabyte_resumable_intake_acceptance_failed');
  const analysisOutput = compose('exec', '-T', '--user', '10001:10001', '-e', 'TMPDIR=/var/lib/studio-media', '-e', 'XDG_RUNTIME_DIR=/run/user/10001', '-e', 'DBUS_SESSION_BUS_ADDRESS=unix:path=/run/user/10001/bus', '-e', 'STUDIO_MEDIA_ANALYSIS_RUNTIME_DIRECTORY=/opt/studio-analysis-runtime', 'studio-media', '/opt/node/bin/node', '/app/scripts/check-analysis.mjs');
  const analysis = JSON.parse(analysisOutput.trim().split('\n').at(-1) ?? '{}');
  assert.equal(analysis.result, 'pass', 'contained_analysis_and_review_acceptance_failed');
  const api = apiCheck();
  assert.equal(api.result, 'pass', 'operator_api_acceptance_failed');
  compose('down');
  compose('up', '-d');
  await ready();
  const recovered = apiCheck(api.submissionId);
  assert.equal(recovered.result, 'pass', 'persistent_registry_record_missing_after_recreation');
  process.stdout.write(JSON.stringify({ result: 'pass', checks: ['container_health', 'loopback_host_port_mapping', 'one_gigabyte_resumable_upload', 'contained_import_analysis_review_render_and_recovery', 'operator_api', 'persistent_volume_after_recreation'], hostPortReachability: 'not_testable_from_this_docker-client-network-namespace', project, port, intake: { bytes: intake.bytes, checks: intake.checks }, analysis: { crashes: analysis.crashes?.length, zeroCharges: analysis.zeroCharges, noLiveUnits: analysis.noLiveUnits } }) + '\n');
} catch (error) {
  process.stderr.write(`docker_acceptance_failed: ${error instanceof Error ? error.message : 'unknown_error'}\n`);
  process.exitCode = 1;
} finally {
  try { compose('down', '--volumes', '--remove-orphans'); } catch { /* Unique disposable project cleanup only. */ }
  await rm(directory, { recursive: true, force: true });
}
