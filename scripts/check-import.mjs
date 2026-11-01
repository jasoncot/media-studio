import assert from 'node:assert/strict';
import { spawn, execFileSync } from 'node:child_process';
import { randomBytes, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { DatabaseSync } from 'node:sqlite';
import { crc32 } from 'node:zlib';
import sharp from 'sharp';

// Synthetic acceptance only. The independent preload observes real SQLite
// durable boundaries in an unchanged production bundle, then parks the parent
// until this harness SIGKILLs it. Nothing is injected into contained workers.
function zip(entries) {
  const local = []; const central = []; let offset = 0;
  for (const [name, bytes] of entries) {
    const encoded = Buffer.from(name); const header = Buffer.alloc(30); const record = Buffer.alloc(46);
    header.writeUInt32LE(0x04034b50); header.writeUInt16LE(20, 4); header.writeUInt16LE(0x800, 6);
    header.writeUInt32LE(crc32(bytes), 14); header.writeUInt32LE(bytes.length, 18); header.writeUInt32LE(bytes.length, 22); header.writeUInt16LE(encoded.length, 26);
    record.writeUInt32LE(0x02014b50); record.writeUInt16LE(20, 4); record.writeUInt16LE(20, 6); record.writeUInt16LE(0x800, 8);
    record.writeUInt32LE(crc32(bytes), 16); record.writeUInt32LE(bytes.length, 20); record.writeUInt32LE(bytes.length, 24); record.writeUInt16LE(encoded.length, 28); record.writeUInt32LE(offset, 42);
    local.push(header, encoded, bytes); central.push(record, encoded); offset += header.length + encoded.length + bytes.length;
  }
  const directory = Buffer.concat(central); const end = Buffer.alloc(22); end.writeUInt32LE(0x06054b50); end.writeUInt16LE(entries.length, 8); end.writeUInt16LE(entries.length, 10); end.writeUInt32LE(directory.length, 12); end.writeUInt32LE(offset, 16);
  return Buffer.concat([...local, directory, end]);
}
const root = await mkdtemp(join(tmpdir(), 'studio-import-check-')); const data = join(root, 'data');
const studioId = randomUUID(); const secret = randomBytes(32).toString('hex'); const children = new Set();
const began = performance.now(); let peakApiRssBytes = 0; let service; let observation;
const crashEvidence = []; const contributions = [];
const preload = join(root, 'checkpoint.mjs');
await writeFile(preload, `
import {DatabaseSync} from 'node:sqlite'; import {writeSync} from 'node:fs';
const point=process.env.STUDIO_ACCEPTANCE_CRASH; const prepare=DatabaseSync.prototype.prepare; const exec=DatabaseSync.prototype.exec;
let pending=false,done=false;
function barrier(){if(done)return;done=true;writeSync(1,JSON.stringify({event:'acceptance_checkpoint',point})+'\\n');Atomics.wait(new Int32Array(new SharedArrayBuffer(4)),0,0);}
DatabaseSync.prototype.prepare=function(sql){const stmt=prepare.call(this,sql);const run=stmt.run;const db=this;
 stmt.run=function(...args){const result=run.apply(this,args);
  if(point==='staged'&&sql.includes("SET state='staged'"))barrier();
  if(point==='validated'&&sql.includes("SET state='validated'"))barrier();
  if(point==='promoted'&&sql.includes("SET state='promoted'"))pending=true;
  if(point==='committed'&&sql.startsWith('UPDATE import_jobs SET state=?,counts_json=')&&String(args[0]).startsWith('completed'))pending=true;
  return result;};return stmt;};
DatabaseSync.prototype.exec=function(sql){const result=exec.call(this,sql);if(sql==='COMMIT'&&pending)barrier();return result;};
`, { mode: 0o600 });
function inspect(sql, ...args) {
  const db = new DatabaseSync(join(data, 'db/studio.sqlite'), { readOnly: true });
  try { return db.prepare(sql).all(...args); } finally { db.close(); }
}
async function launch(point) {
  let captured = ''; let errors = ''; let ready = false;
  const child = spawn(process.execPath, [...(point ? ['--import', preload] : []), fileURLToPath(new URL('../dist/main.mjs', import.meta.url))], {
    env: { ...process.env, STUDIO_MEDIA_STUDIO_ID: studioId, STUDIO_MEDIA_DATA_DIRECTORY: data, STUDIO_MEDIA_ADMIN_SECRET: secret, STUDIO_MEDIA_BIND_HOST: '127.0.0.1', STUDIO_MEDIA_PORT: '0', ...(point ? { STUDIO_ACCEPTANCE_CRASH: point } : {}) },
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  const exited = new Promise(resolve => child.once('exit', resolve));
  const item = { child, exited }; children.add(item);
  const address = await new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error('service_start_timeout')), 30_000);
    child.once('error', reject); child.once('exit', () => { clearTimeout(timer); if (!ready) reject(new Error('service_exited_before_ready: ' + errors)); });
    child.stderr.on('data', chunk => { errors += chunk.toString(); });
    child.stdout.on('data', chunk => {
      captured += chunk.toString();
      for (const line of captured.split('\n').filter(Boolean)) {
        if (!line.startsWith('{')) continue; const value = JSON.parse(line);
        if (value.event === 'studio_media_ready' && !ready) { ready = true; clearTimeout(timer); resolve(new URL(value.address)); }
      }
    });
  });
  return { ...item, address, checkpoint: async () => {
    for (let n = 0; n < 1500; n++) { if (captured.includes('acceptance_checkpoint')) return; if (child.exitCode !== null) throw new Error('checkpoint_child_exited'); await delay(20); }
    throw new Error('checkpoint_not_reached: ' + point);
  } };
}
async function stop(item, signal = 'SIGTERM') {
  if (item.child.exitCode === null && item.child.signalCode === null) item.child.kill(signal);
  await item.exited; children.delete(item);
}
async function call(path, method = 'GET', body, key = randomUUID()) {
  const response = await fetch(new URL('/api/v1/' + path, service.address), { method, headers: { Authorization: 'Bearer ' + secret, 'Content-Type': 'application/json', 'Idempotency-Key': key }, ...(body === undefined ? {} : { body: JSON.stringify(body) }) });
  const value = await response.json(); assert.ok(response.status < 400, `${method} ${path}: ${response.status} ${JSON.stringify(value)}`); return value;
}
async function waitJob(id, states, cleaned = true) {
  for (let n = 0; n < 1500; n++) { const value = (await call('imports/' + id)).import; if (states.includes(value.state) && (!cleaned || !value.cleanupPending)) return value; await delay(20); }
  throw new Error('import_timeout: ' + id);
}
async function upload(bytes, photographerId, projectId) {
  const { submission } = await call('submissions', 'POST', { name: 'Synthetic batch', photographerId, projectId, declaredBytes: bytes.length }); contributions.push(submission.id);
  const { upload } = await call(`submissions/${submission.id}/upload`, 'PUT', {});
  for (let offset = 0; offset < bytes.length; offset += 4_194_304) {
    const response = await fetch(new URL(upload.uploadPath, service.address), { method: 'PATCH', headers: { Authorization: 'Bearer ' + secret, 'Tus-Resumable': '1.0.0', 'Upload-Offset': String(offset), 'Content-Type': 'application/offset+octet-stream' }, body: bytes.subarray(offset, offset + 4_194_304) }); assert.equal(response.status, 204);
  }
  for (let n = 0; n < 500; n++) { const row = (await call(`submissions/${submission.id}/upload`)).upload; if (row.state === 'bytes_verified') return { submission, upload }; await delay(10); }
  throw new Error('upload_verification_timeout');
}
const settings = { manifestPath: 'manifest.csv', defaults: { profileRef: 'model', permissionRef: 'declared' }, folders: [] };
try {
  service = await launch();
  observation = setInterval(() => { const pid = service?.child.pid; if (pid) void readFile(`/proc/${pid}/status`, 'utf8').then(text => { const match = /^VmHWM:\s+(\d+) kB$/m.exec(text); if (match) peakApiRssBytes = Math.max(peakApiRssBytes, Number(match[1]) * 1024); }, () => {}); }, 50);
  const caps = await call('import-capacity'); assert.equal(caps.workers.available, true, 'supported worker controls required');
  const { project } = await call('projects', 'POST', { name: 'Synthetic set' });
  const first = (await call('photographers', 'POST', { name: 'Synthetic credit A' })).photographer;
  const second = (await call('photographers', 'POST', { name: 'Synthetic credit B' })).photographer;
  for (const [kind, ref] of [['profile', 'model'], ['permission', 'declared'], ['scene', 'room']]) await call('media/references', 'POST', { kind, ref });
  const raw = { create: { width: 32, height: 24, channels: 3, background: '#6c9a75' } };
  const jpeg = await sharp(raw).jpeg().toBuffer(); const png = await sharp(raw).png().toBuffer(); const webp = await sharp(raw).webp().toBuffer();
  const manifest = Buffer.from('path,profile_ref,permission_ref,asset_role,scene_ref\nportrait.jpg,model,declared,source,\nbaseline.png,,,scene_baseline,room\nimage.webp,model,declared,source,\n');
  const batch = zip([['portrait.jpg', jpeg], ['baseline.png', png], ['image.webp', webp], ['broken.jpg', jpeg.subarray(0, jpeg.length - 20)], ['manifest.csv', manifest]]);
  const a = await upload(batch, first.id, project.id); const b = await upload(batch, second.id, project.id);
  const aJob = (await call(`submissions/${a.submission.id}/import`, 'POST', { settings })).import;
  const aReport = await waitJob(aJob.id, ['completed_with_issues']); assert.equal(aReport.counts.importedImages, 3); assert.equal(aReport.counts.rejected, 1);
  const entries = (await call(`imports/${aJob.id}/entries`)).items; const baseline = entries.find(item => item.displayPath === 'baseline.png');
  assert.deepEqual(baseline.claims.effectiveProfileRefs, []); assert.equal(baseline.claims.permissionRef, null); assert.equal(baseline.claims.assetRole, 'scene_baseline');
  await call(`import-entries/${baseline.id}/review`, 'PUT', { expectedRevision: 0, disposition: 'accepted', profileRefs: [], permissionRef: null, assetRole: 'scene_baseline', sceneRef: 'room' });
  const bJob = (await call(`submissions/${b.submission.id}/import`, 'POST', { settings })).import; await waitJob(bJob.id, ['completed_with_issues']);
  assert.equal(inspect('SELECT * FROM media_refs').length, 8); assert.equal(inspect('SELECT * FROM media_blobs').length, 4);
  const current = (await call('imports/' + aJob.id)).import; const ackKey = randomUUID();
  const ack = await call(`imports/${aJob.id}/acknowledgements`, 'POST', { expectedReportRevision: current.reportRevision }, ackKey);
  assert.equal((await call(`imports/${aJob.id}/acknowledgements`, 'POST', { expectedReportRevision: current.reportRevision }, ackKey)).retireAt, ack.retireAt);
  await stop(service);
  // Advance the synthetic retention deadline offline, never a production clock.
  const offline = new DatabaseSync(join(data, 'db/studio.sqlite')); offline.prepare('UPDATE import_jobs SET retire_at=? WHERE id=?').run(Date.now() - 1, aJob.id); offline.close();
  service = await launch(); assert.equal((await call(`submissions/${a.submission.id}/upload`)).upload.state, 'retired');
  assert.equal((await call(`submissions/${a.submission.id}/import`, 'POST', { settings })).import.id, aJob.id);
  await call(`submissions/${a.submission.id}/media-withdrawals`, 'POST', {}); await waitJob(aJob.id, ['withdrawn']);
  assert.equal(inspect('SELECT * FROM media_refs').length, 4); assert.equal(inspect('SELECT * FROM media_blobs').length, 4);
  await call(`submissions/${b.submission.id}/media-withdrawals`, 'POST', {}); await waitJob(bJob.id, ['withdrawn']); assert.equal(inspect('SELECT * FROM media_blobs').length, 0);
  for (const [name, payload, expected] of [['../escape.png', png, 'unsafe_archive_path'], ['nested.png', zip([['x', Buffer.from('x')]]), 'nested_archive']]) {
    const item = await upload(zip([[name, payload]]), first.id, project.id); const job = (await call(`submissions/${item.submission.id}/import`, 'POST', { settings })).import;
    const rejected = await waitJob(job.id, ['rejected']); assert.equal(rejected.reasonCode, expected);
  }
  for (const forgeSize of [false, true]) {
    const concealed = zip([['visible.jpg', jpeg], ['../hidden.jpg', jpeg]]); const end = concealed.length - 22;
    concealed.writeUInt16LE(1, end + 8); concealed.writeUInt16LE(1, end + 10);
    if (forgeSize) concealed.writeUInt32LE(46 + Buffer.byteLength('visible.jpg'), end + 12);
    const item = await upload(concealed, first.id, project.id);
    const job = (await call(`submissions/${item.submission.id}/import`, 'POST', { settings })).import;
    const rejected = await waitJob(job.id, ['rejected']); assert.equal(rejected.reasonCode, 'invalid_zip_structure'); assert.equal(rejected.inventoryComplete, false);
    assert.equal(inspect('SELECT * FROM media_refs WHERE job_id=?', job.id).length, 0);
  }
  for (const hideAll of [false, true]) {
    const concealed = zip([['../hidden.jpg', jpeg], ['visible.jpg', jpeg]]); const end = concealed.length - 22;
    const size = concealed.readUInt32LE(end + 12); const offset = concealed.readUInt32LE(end + 16); const skip = 46 + Buffer.byteLength('../hidden.jpg');
    concealed.writeUInt16LE(hideAll ? 0 : 1, end + 8); concealed.writeUInt16LE(hideAll ? 0 : 1, end + 10);
    concealed.writeUInt32LE(hideAll ? 0 : size - skip, end + 12); concealed.writeUInt32LE(offset + (hideAll ? size : skip), end + 16);
    const item = await upload(concealed, first.id, project.id); const job = (await call(`submissions/${item.submission.id}/import`, 'POST', { settings })).import;
    const rejected = await waitJob(job.id, ['rejected']); assert.equal(rejected.reasonCode, 'invalid_zip_structure'); assert.equal(rejected.inventoryComplete, false);
    assert.equal(inspect('SELECT * FROM media_refs WHERE job_id=?', job.id).length, 0);
  }
  const mismatch = await upload(zip([['portrait.jpg', jpeg]]), first.id, project.id); await stop(service);
  const sourcePath = join(data, 'intake', mismatch.upload.id + '.bin'); const changed = await readFile(sourcePath); changed[35] ^= 1; await writeFile(sourcePath, changed, { mode: 0o600 });
  service = await launch(); const mismatchJob = (await call(`submissions/${mismatch.submission.id}/import`, 'POST', { settings })).import;
  assert.equal((await waitJob(mismatchJob.id, ['rejected'])).reasonCode, 'archive_source_changed');
  for (const point of ['staged', 'validated', 'promoted', 'committed']) {
    const item = await upload(zip([['portrait.jpg', jpeg]]), first.id, project.id); await stop(service); service = await launch(point);
    const job = (await call(`submissions/${item.submission.id}/import`, 'POST', { settings: { ...settings, manifestPath: null } })).import;
    await service.checkpoint(); const durable = inspect('SELECT state FROM media_candidates WHERE job_id=?', job.id).map(row => row.state);
    assert.deepEqual(durable, point === 'committed' ? [] : [point === 'promoted' ? 'object' : point]);
    assert.equal(inspect('SELECT * FROM media_refs WHERE job_id=?', job.id).length, point === 'committed' ? 1 : 0);
    const entryId = inspect('SELECT id FROM import_entries WHERE job_id=?', job.id)[0].id;
    await stop(service, 'SIGKILL'); service = await launch();
    assert.equal(inspect("SELECT * FROM import_worker_runs WHERE state!='stopped'").length, 0);
    const recovered = (await call('imports/' + job.id)).import;
    if (point !== 'committed') { assert.equal(recovered.state, 'interrupted'); await call(`imports/${job.id}/retry`, 'POST', {}); }
    const result = await waitJob(job.id, ['completed']); assert.equal(result.counts.importedImages, 1);
    assert.equal(inspect('SELECT id FROM import_entries WHERE job_id=?', job.id)[0].id, entryId);
    assert.equal(inspect('SELECT * FROM media_refs WHERE job_id=?', job.id).length, 1);
    crashEvidence.push({ point, recoveredState: recovered.state, stableEntryId: true });
  }
  const cancelled = await upload(zip(Array.from({ length: 100 }, (_, i) => [`image-${i}.jpg`, jpeg])), first.id, project.id);
  const cancelJob = (await call(`submissions/${cancelled.submission.id}/import`, 'POST', { settings: { ...settings, manifestPath: null } })).import;
  await waitJob(cancelJob.id, ['inventory', 'streaming', 'validating'], false); await call(`imports/${cancelJob.id}/cancel`, 'POST', {}); await waitJob(cancelJob.id, ['cancelled']);
  await stop(service); service = await launch(); assert.equal((await call('imports/' + cancelJob.id)).import.state, 'cancelled');
  for (const id of contributions) await call(`submissions/${id}/media-withdrawals`, 'POST', {});
  for (let n = 0; n < 500; n++) { if (!inspect("SELECT * FROM media_withdrawals WHERE state!='complete'").length) break; await delay(20); }
  assert.equal(inspect("SELECT * FROM media_withdrawals WHERE state!='complete'").length, 0);
  assert.equal((await call('import-capacity')).originals.chargedBytes, 0); assert.equal((await call('intake/capacity')).reservedBytes, 0);
  await stop(service); assert.equal(inspect("SELECT * FROM import_worker_runs WHERE state!='stopped'").length, 0);
  assert.equal((await readdir(join(data, 'intake'))).length, 0);
  const units = execFileSync('/usr/bin/systemctl', ['--user', 'list-units', '--state=running', '--no-legend', `studio-media-${studioId}-*.service`], { encoding: 'utf8' }); assert.equal(units.trim(), '');
  console.log(JSON.stringify({ result: 'pass', syntheticImagesPerMixedBatch: 3, mixedEntriesPerBatch: 5, contributions: contributions.length, crashEvidence, peakApiRssBytes, elapsedMs: Math.round(performance.now() - began), checks: ['contained_native_decode', 'partial_report', 'blank_baseline', 'revisioned_review', 'shared_photographer_provenance', 'retention_offline_deadline', 'withdrawal', 'source_rehash', 'unsafe_path', 'nested_archive', 'cancel_restart', 'stable_crash_resume', 'no_live_units', 'zero_charges'] }));
} finally {
  clearInterval(observation); for (const item of children) await stop(item, 'SIGKILL');
  // Dedicated synthetic namespace only; ensure even a failed acceptance leaves no worker.
  try { execFileSync('/usr/bin/systemctl', ['--user', 'stop', `studio-media-${studioId}-*.service`], { stdio: 'ignore' }); } catch { /* No matching units is expected after success. */ }
  await rm(root, { recursive: true, force: true });
}
