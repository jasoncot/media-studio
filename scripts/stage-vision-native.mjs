import { createHash, randomUUID } from 'node:crypto';
import { execFile } from 'node:child_process';
import { lstat, mkdir, open, readFile, readdir, readlink, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { dirname, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

const base = fileURLToPath(new URL('..', import.meta.url));
const args = process.argv.slice(2);
if (args.length && (args.length !== 2 || args[0] !== '--directory')) throw new Error('invalid_native_stage_option');
const directory = args.length ? resolve(args[1]) : join(base, '.analysis-runtime');
const lockBytes = await readFile(join(base, 'runtime/vision-native.lock.json')), lock = JSON.parse(lockBytes), version = createHash('sha256').update(lockBytes).digest('hex');
const release = await readFile('/etc/os-release', 'utf8');
if (!/^ID=ubuntu$/m.test(release) || !/^VERSION_ID="26\.04"$/m.test(release) || process.arch !== 'x64') throw new Error('unsupported_private_native_host');
const { readAnalysisRuntime } = await import('../dist/analysis-runtime.mjs');
const inventory = await readAnalysisRuntime(directory);
if (!inventory.runtime.available) throw new Error('verified_runtime_required_for_native_staging');
const manifest = JSON.parse(await readFile(join(directory, 'runtime.json'), 'utf8'));
if (manifest.visionNativePackage?.sha256 === version) { console.log('Verified existing vision loader package.'); process.exit(0); }
if (!manifest.nativeLibraryPaths.length) throw new Error('private_native_prefix_required');
const extensions = join(directory, 'native/extensions'), destination = join(extensions, version);
await mkdir(extensions, { recursive: true, mode: 0o700 });
const stage = join(directory, '.native-stage-' + randomUUID()), root = join(stage, 'root');
await mkdir(root, { recursive: true, mode: 0o700 });
const files = [], symlinks = [];
try {
  for (const pin of lock.packages) {
    const response = await fetch(pin.url, { signal: AbortSignal.timeout(30000) });
    if (!response.ok) throw new Error('native_loader_download_failed');
    const chunks = []; let count = 0;
    for await (const chunk of response.body) { count += chunk.length; if (count > pin.bytes) throw new Error('native_loader_download_limit'); chunks.push(chunk); }
    const data = Buffer.concat(chunks);
    if (data.length !== pin.bytes || createHash('sha256').update(data).digest('hex') !== pin.sha256) throw new Error('native_loader_integrity_failed');
    const path = join(stage, pin.filename); await writeFile(path, data, { flag: 'wx', mode: 0o600 });
    await new Promise((accept, reject) => execFile('/usr/bin/dpkg-deb', ['-x', path, root], { timeout: 30000, maxBuffer: 16384 }, error => error ? reject(error) : accept()));
  }
  async function walk(path) {
    for (const name of (await readdir(path)).sort()) {
      const from = join(path, name), stat = await lstat(from), local = relative(root, from), target = join(destination, local);
      if (stat.isDirectory()) await walk(from);
      else if (stat.isSymbolicLink()) {
        try { if (!(await realpath(from)).startsWith(root + '/')) throw new Error('native_loader_external_link'); }
        catch (error) {
          if (error.code !== 'ENOENT') throw error;
          const link = await readlink(from), internal = resolve(dirname(from), link);
          if (!internal.startsWith(root + '/')) throw new Error('native_loader_external_link');
          const existing = await realpath(join(directory, 'native', relative(root, internal)));
          if (!manifest.files.some(file => file.path === relative(directory, existing))) throw new Error('native_loader_unverified_link');
          await unlink(from); await symlink(relative(dirname(target), existing), from);
        }
        symlinks.push({ path: relative(directory, target), target: await readlink(from) });
      } else if (stat.isFile()) files.push({ path: relative(directory, target), bytes: stat.size, sha256: createHash('sha256').update(await readFile(from)).digest('hex'), role: 'runtime' });
      else throw new Error('native_loader_special_file');
    }
  }
  await walk(root);
  // Existing native files remain immutable. Publish a separately versioned extension.
  await rename(root, destination);
  manifest.files.push(...files); manifest.symlinks.push(...symlinks);
  manifest.nativeLibraryPaths.push(join(destination, 'usr/lib/x86_64-linux-gnu'));
  manifest.visionNativePackage = { sha256: version, packages: lock.packages };
  const pending = join(directory, 'runtime.json.part'), file = await open(pending, 'wx', 0o600);
  try { await file.writeFile(JSON.stringify(manifest)); await file.sync(); } finally { await file.close(); }
  await rename(pending, join(directory, 'runtime.json'));
  for (const path of [dirname(destination), directory]) { const handle = await open(path, 'r'); try { await handle.sync(); } finally { await handle.close(); } }
  console.log(JSON.stringify({ event: 'vision_loader_staged', packages: lock.packages.map(pin => pin.package), files: files.length }));
} finally { await rm(stage, { recursive: true, force: true }); }
const verified = await readAnalysisRuntime(directory);
if (!verified.runtime.available) throw new Error('staged_native_inventory_verification_failed');
