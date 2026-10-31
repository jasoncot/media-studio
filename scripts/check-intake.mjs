import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { request as httpRequest } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { crc32 } from 'node:zlib';

const totalBytes = 1_000_000_000;
const chunkBytes = 4_194_304;
const name = Buffer.from('payload.bin');
const payloadBytes = totalBytes - (30 + name.length + 16 + 46 + name.length + 22);

// A stored ZIP with a streamed data descriptor. No images or ZIP parser needed.
function* syntheticZip() {
  const local = Buffer.alloc(30 + name.length);
  local.writeUInt32LE(0x04034b50, 0); local.writeUInt16LE(20, 4); local.writeUInt16LE(8, 6);
  local.writeUInt16LE(0x21, 12); local.writeUInt16LE(name.length, 26); name.copy(local, 30);
  yield local;
  let remaining = payloadBytes; let crc = 0;
  const zeros = Buffer.alloc(chunkBytes);
  while (remaining) {
    const chunk = zeros.subarray(0, Math.min(remaining, chunkBytes));
    crc = crc32(chunk, crc); remaining -= chunk.length; yield chunk;
  }
  const descriptor = Buffer.alloc(16);
  descriptor.writeUInt32LE(0x08074b50, 0); descriptor.writeUInt32LE(crc, 4);
  descriptor.writeUInt32LE(payloadBytes, 8); descriptor.writeUInt32LE(payloadBytes, 12); yield descriptor;
  const central = Buffer.alloc(46 + name.length);
  central.writeUInt32LE(0x02014b50, 0); central.writeUInt16LE(20, 4); central.writeUInt16LE(20, 6);
  central.writeUInt16LE(8, 8); central.writeUInt16LE(0x21, 14); central.writeUInt32LE(crc, 16);
  central.writeUInt32LE(payloadBytes, 20); central.writeUInt32LE(payloadBytes, 24); central.writeUInt16LE(name.length, 28);
  name.copy(central, 46); yield central;
  const end = Buffer.alloc(22);
  end.writeUInt32LE(0x06054b50, 0); end.writeUInt16LE(1, 8); end.writeUInt16LE(1, 10);
  end.writeUInt32LE(central.length, 12); end.writeUInt32LE(local.length + payloadBytes + descriptor.length, 16); yield end;
}

const directory = await mkdtemp(join(tmpdir(), 'studio-intake-check-'));
const secret = randomBytes(32).toString('hex'); const studioId = randomUUID();
const auth = { Authorization: 'Bearer ' + secret };
const children = new Set(); let peakRssBytes = 0;
const began = performance.now();

async function sampleRss(child) {
  try {
    const status = await readFile(`/proc/${child.pid}/status`, 'utf8');
    const match = /^VmHWM:\s+(\d+) kB$/m.exec(status);
    if (match) peakRssBytes = Math.max(peakRssBytes, Number(match[1]) * 1024);
  } catch { /* A process that just exited has no proc entry. */ }
}

async function launch() {
  const child = spawn(process.execPath, [fileURLToPath(new URL('../dist/main.mjs', import.meta.url))], {
    env: { ...process.env, STUDIO_MEDIA_STUDIO_ID: studioId, STUDIO_MEDIA_DATA_DIRECTORY: directory,
      STUDIO_MEDIA_ADMIN_SECRET: secret, STUDIO_MEDIA_BIND_HOST: '127.0.0.1', STUDIO_MEDIA_PORT: '0', STUDIO_MEDIA_INTAKE_QUOTA_BYTES: '10737418240' },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise(resolve => child.once('exit', resolve));
  const processState = { child, exited }; children.add(processState);
  child.stderr.resume();
  const address = await new Promise((resolve, reject) => {
    let buffer = ''; const timer = setTimeout(() => reject(new Error('service_start_timeout')), 20_000);
    child.once('error', reject); child.once('exit', () => { clearTimeout(timer); reject(new Error('service_exited_before_ready')); });
    child.stdout.on('data', chunk => {
      buffer += chunk.toString(); let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end); buffer = buffer.slice(end + 1);
        try {
          const value = JSON.parse(line);
          if (value.event === 'studio_media_ready') { clearTimeout(timer); resolve(new URL(value.address)); }
        } catch { /* Ignore non-protocol output. */ }
      }
    });
  });
  return { ...processState, address };
}

async function stop(processState, signal = 'SIGTERM') {
  await sampleRss(processState.child);
  if (processState.child.exitCode === null && processState.child.signalCode === null) processState.child.kill(signal);
  await processState.exited;
  for (const item of children) if (item.child === processState.child) children.delete(item);
}

try {
  const hash = createHash('sha256'); let counted = 0;
  for (const chunk of syntheticZip()) { hash.update(chunk); counted += chunk.length; }
  assert.equal(counted, totalBytes); const expectedSha256 = hash.digest('hex');
  let service = await launch();
  const call = (path, init = {}) => fetch(new URL(path, service.address), { ...init, headers: { ...auth, ...init.headers } });
  const json = async (path, value, method = 'POST') => {
    const response = await call(path, { method, headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }, body: JSON.stringify(value) });
    assert.equal(response.status, 201); return response.json();
  };
  const { photographer } = await json('/api/v1/photographers', { name: 'Synthetic acceptance photographer' });
  const { project } = await json('/api/v1/projects', { name: 'Synthetic acceptance project' });
  const input = { photographerId: photographer.id, projectId: project.id, name: 'Synthetic 1 GB ZIP', declaredBytes: totalBytes, declaredSha256: expectedSha256 };
  const over = await call('/api/v1/submissions', { method: 'POST', headers: { 'Content-Type': 'application/json', 'Idempotency-Key': randomUUID() }, body: JSON.stringify({ ...input, declaredBytes: totalBytes + 1 }) });
  assert.equal(over.status, 400);
  const { submission } = await json('/api/v1/submissions', input);
  const statusPath = `/api/v1/submissions/${submission.id}/upload`;
  const { upload } = await json(statusPath, {}, 'PUT');
  let offset = 0; let interruptedAt = null;
  for (const chunk of syntheticZip()) {
    if (interruptedAt === null && offset >= 32 * 1024 * 1024) {
      const request = httpRequest(new URL(upload.uploadPath, service.address), { method: 'PATCH', headers: { ...auth,
        'Tus-Resumable': '1.0.0', 'Upload-Offset': String(offset), 'Content-Type': 'application/offset+octet-stream', 'Content-Length': String(chunk.length), Expect: '100-continue' } });
      const settled = new Promise(resolve => { request.once('error', resolve); request.once('response', response => { response.resume(); response.once('end', resolve); }); });
      request.flushHeaders(); await once(request, 'continue'); request.write(chunk.subarray(0, 65_536));
      await delay(20); await stop(service, 'SIGKILL'); request.destroy(); await settled;
      service = await launch();
      const head = await call(upload.uploadPath, { method: 'HEAD', headers: { 'Tus-Resumable': '1.0.0' } });
      assert.equal(head.status, 200); assert.equal(Number(head.headers.get('upload-offset')), offset);
      interruptedAt = offset;
    }
    const response = await call(upload.uploadPath, { method: 'PATCH', headers: { 'Tus-Resumable': '1.0.0', 'Upload-Offset': String(offset), 'Content-Type': 'application/offset+octet-stream' }, body: chunk });
    assert.equal(response.status, 204); offset += chunk.length; assert.equal(Number(response.headers.get('upload-offset')), offset);
  }
  assert.equal(offset, totalBytes); assert.notEqual(interruptedAt, null);
  let verified; const deadline = Date.now() + 30_000;
  do {
    verified = (await (await call(statusPath)).json()).upload;
    if (verified.state === 'bytes_verified') break;
    assert.equal(verified.state, 'verifying'); assert.ok(Date.now() < deadline, 'verification_timeout'); await delay(50);
  } while (true);
  assert.equal(verified.actualSha256, expectedSha256); assert.equal(verified.id, upload.id);
  assert.equal(verified.committedBytes, totalBytes);
  assert.equal((await (await call('/api/v1/intake/capacity')).json()).reservedBytes, totalBytes);
  assert.equal((await call(upload.uploadPath)).status, 404);
  assert.equal((await call(statusPath, { method: 'DELETE' })).status, 204);
  assert.equal((await (await call('/api/v1/intake/capacity')).json()).reservedBytes, 0);
  await stop(service);
  console.log(JSON.stringify({ result: 'pass', bytes: totalBytes, sha256: expectedSha256, interruptedAt, recoveredOffset: interruptedAt, peakChildRssBytes: peakRssBytes, elapsedMs: Math.round(performance.now() - began), checks: ['max_size', 'oversize_rejected', 'partial_chunk_kill', 'restart_resume', 'declared_sha256', 'retained_quota', 'no_download', 'cancel_releases_quota'] }));
} finally {
  for (const item of children) await stop(item, 'SIGKILL');
  await rm(directory, { recursive: true, force: true });
}
