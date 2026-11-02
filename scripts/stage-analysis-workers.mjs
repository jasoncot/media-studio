import { createHash } from 'node:crypto';
import { lstat, mkdir, open, readFile, readdir, rename, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const base = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--directory')) throw new Error('invalid_worker_stage_option');
const directory = args.length ? resolve(args[1]) : join(base, '.analysis-runtime');
const { readAnalysisRuntime } = await import('../dist/analysis-runtime.mjs');
const inventory = await readAnalysisRuntime(directory);
if (!inventory.runtime.available) throw new Error('verified_runtime_required_for_source_staging');
const node = JSON.parse(await readFile(join(base, 'dist/workers/analysis-runtime.json'), 'utf8'));
const target = join(directory, 'workers', node.sourceSha256, 'python', 'studio_vision');
await mkdir(target, { recursive: true, mode: 0o700 });
const additions = [];
for (const name of (await readdir(join(base, 'python/studio_vision'))).filter(name => name.endsWith('.py')).sort()) {
  const bytes = await readFile(join(base, 'python/studio_vision', name));
  const path = `workers/${node.sourceSha256}/python/studio_vision/${name}`;
  const sha256 = createHash('sha256').update(bytes).digest('hex');
  const destination = join(directory, path);
  try {
    const stat = await lstat(destination);
    if (!stat.isFile() || stat.isSymbolicLink() || createHash('sha256').update(await readFile(destination)).digest('hex') !== sha256) throw new Error('immutable_worker_version_conflict');
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    const file = await open(destination, 'wx', 0o600);
    try { await file.writeFile(bytes); await file.sync(); } finally { await file.close(); }
  }
  additions.push({ path, bytes: bytes.length, sha256, role: 'worker' });
}
const manifest = JSON.parse(await readFile(join(directory, 'runtime.json'), 'utf8'));
const byPath = new Map(manifest.files.map(file => [file.path, file]));
for (const file of additions) byPath.set(file.path, file);
manifest.files = [...byPath.values()].sort((a, b) => a.path.localeCompare(b.path));
const root = `workers/${node.sourceSha256}/python/studio_vision/`;
const probe = additions.find(file => file.path === root + 'probe.py');
const vision = additions.find(file => file.path === root + 'worker.py');
if (!probe) throw new Error('python_probe_source_missing');
manifest.workerPackage = { sourceSha256: node.sourceSha256, probe, ...(vision ? { vision } : {}) };
// New version files are append-only; switch the complete inventory atomically.
const pending = join(directory, 'runtime.json.part');
const file = await open(pending, 'w', 0o600);
try { await file.writeFile(JSON.stringify(manifest)); await file.sync(); } finally { await file.close(); }
await rename(pending, join(directory, 'runtime.json'));
const parent = await open(directory, 'r'); try { await parent.sync(); } finally { await parent.close(); }
console.log(JSON.stringify({ event: 'analysis_worker_package_staged', sourceSha256: node.sourceSha256, pythonFiles: additions.length }));
