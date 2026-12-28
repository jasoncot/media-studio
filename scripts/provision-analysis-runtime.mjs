import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { chmod, lstat, mkdir, open, readFile, readdir, readlink, realpath, rename, rm, symlink, unlink, writeFile } from 'node:fs/promises';
import { arch, platform } from 'node:os';
import { dirname, isAbsolute, join, relative, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';
import { Readable } from 'node:stream';

const packageDirectory = fileURLToPath(new URL('..', import.meta.url));
const pythonPin = JSON.parse(await readFile(new URL('../runtime/python-pins.json', import.meta.url), 'utf8'));
const modelPins = JSON.parse(await readFile(new URL('../runtime/models.lock.json', import.meta.url), 'utf8'));
const args = process.argv.slice(2);
let directory = join(packageDirectory, '.analysis-runtime');
let resolveLock = false, verifyOnly = false, privateBuildDeps = false, logSetup = false, recognitionEvaluation = false;
let buildEnvironment = {};
let setupLog;
for (let i = 0; i < args.length; i++) {
  if (args[i] === '--directory' && args[i + 1]) directory = args[++i];
  else if (args[i] === '--resolve-lock') resolveLock = true;
  else if (args[i] === '--private-build-deps') privateBuildDeps = true;
  else if (args[i] === '--log') logSetup = true;
  else if (args[i] === '--verify') verifyOnly = true;
  else if (args[i] === '--recognition-evaluation') recognitionEvaluation = true;
  else throw new Error('unknown_provision_option');
}
if (!isAbsolute(directory)) throw new Error('absolute_analysis_runtime_required');
directory = resolve(directory);
if (verifyOnly) {
  const { readAnalysisRuntime } = await import('../dist/analysis-runtime.mjs');
  const inventory = await readAnalysisRuntime(directory);
  console.log(JSON.stringify(inventory));
  if (!inventory.runtime.available || Object.entries(inventory.availability).some(([role, status]) =>
    (!modelPins[role]?.optional || recognitionEvaluation) && !status.available)) process.exitCode = 1;
} else {
  try { await provision(); } finally { await setupLog?.close(); }
}

async function exists(path) {
  try { return await lstat(path); } catch (error) { if (error.code === 'ENOENT') return null; throw error; }
}
async function hashFile(path) {
  const hash = createHash('sha256');
  for await (const bytes of createReadStream(path)) hash.update(bytes);
  return hash.digest('hex');
}
async function run(program, argv, options = {}) {
  return new Promise((accept, reject) => {
    if (setupLog && !options.capture) console.log(JSON.stringify({ event: 'runtime_setup_step', program, operation: argv[0] ?? null }));
    const child = spawn(program, argv, { cwd: directory, stdio: options.capture ? ['ignore', 'pipe', setupLog?.fd ?? 'inherit'] : setupLog ? ['ignore', setupLog.fd, setupLog.fd] : 'inherit', env: { ...process.env, ...buildEnvironment, PYTHONNOUSERSITE: '1', PYTHONDONTWRITEBYTECODE: '1', PIP_DISABLE_PIP_VERSION_CHECK: '1', PIP_CACHE_DIR: join(directory, '.cache'), TMPDIR: join(directory, '.tmp') }, ...options });
    const chunks = []; let bytes = 0;
    if (options.capture) child.stdout.on('data', chunk => { bytes += chunk.length; if (bytes > 8_388_608) child.kill('SIGKILL'); else chunks.push(chunk); });
    child.once('error', reject);
    child.once('exit', (code, signal) => code === 0 ? accept(Buffer.concat(chunks).toString()) : reject(new Error(`runtime_setup_failed:${program}:${code ?? signal}`)));
  });
}
async function download(url, destination, expected = null, maxBytes = 50_000_000) {
  if (expected && await exists(destination) && (await lstat(destination)).size === expected.bytes && await hashFile(destination) === expected.sha256) return;
  const response = await fetch(url, { signal: AbortSignal.timeout(120_000) });
  if (!response.ok || !response.body) throw new Error(`runtime_download_failed:${response.status}`);
  const partial = destination + '.part';
  const file = await open(partial, 'wx', 0o600); let bytes = 0; const hash = createHash('sha256');
  try {
    for await (const chunk of Readable.fromWeb(response.body)) {
      bytes += chunk.length;
      if (bytes > (expected?.bytes ?? maxBytes)) throw new Error('runtime_download_too_large');
      hash.update(chunk);
      let offset = 0;
      while (offset < chunk.length) { const result = await file.write(chunk, offset, chunk.length - offset); if (!result.bytesWritten) throw new Error('runtime_download_short_write'); offset += result.bytesWritten; }
    }
    if (expected && (bytes !== expected.bytes || hash.digest('hex') !== expected.sha256)) throw new Error('runtime_download_integrity_failed');
    await file.sync(); await file.close(); await rename(partial, destination);
  } catch (error) { await file.close().catch(() => {}); await rm(partial, { force: true }); throw error; }
}
async function provision() {
  if (platform() !== 'linux' || arch() !== 'x64') throw new Error('unsupported_analysis_packaging_host');
  const stat = await exists(directory);
  if (stat?.isSymbolicLink() || (stat && !stat.isDirectory())) throw new Error('unsafe_runtime_directory');
  if (await exists(join(directory, 'runtime.json'))) throw new Error('immutable_runtime_already_published');
  const marker = join(directory, '.provisioning.json');
  if (stat && !await exists(marker)) throw new Error('nonempty_unowned_runtime_directory');
  await mkdir(directory, { recursive: true, mode: 0o700 });
  if (await realpath(directory) !== directory) throw new Error('symlinked_runtime_directory');
  if (await exists(marker)) {
    if ((await readFile(marker, 'utf8')) !== JSON.stringify(pythonPin)) throw new Error('incompatible_incomplete_runtime');
  } else await writeFile(marker, JSON.stringify(pythonPin), { flag: 'wx', mode: 0o600 });
  if (logSetup) setupLog = await open(join(directory, 'setup.log'), 'a', 0o600);
  for (const name of ['.tmp', '.build', 'models', 'notices', 'wheelhouse']) await mkdir(join(directory, name), { recursive: true, mode: 0o700 });
  const native = join(directory, 'native');
  if (privateBuildDeps) {
    const lock = JSON.parse(await readFile(new URL('../runtime/build-deps.lock.json', import.meta.url), 'utf8'));
    const visionLock = JSON.parse(await readFile(new URL('../runtime/vision-native.lock.json', import.meta.url), 'utf8'));
    const release = await readFile('/etc/os-release', 'utf8');
    if (!/^ID=ubuntu$/m.test(release) || !/^VERSION_ID="26\.04"$/m.test(release) || lock.distribution !== 'ubuntu-26.04-amd64') throw new Error('unsupported_private_build_dependency_host');
    await mkdir(native, { recursive: true, mode: 0o700 });
    await mkdir(join(directory, 'native-packages'), { recursive: true, mode: 0o700 });
    for (const pin of [...lock.packages, ...visionLock.packages]) {
      const file = join(directory, 'native-packages', pin.filename);
      await download(pin.url, file, pin);
      await run('dpkg-deb', ['-x', file, native]);
    }
    async function rebase(path) {
      for (const name of await readdir(path)) {
        const file = join(path, name), stat = await lstat(file);
        if (stat.isSymbolicLink()) {
          const target = await readlink(file);
          if (isAbsolute(target)) {
            const candidates = [join(native, target.slice(1)), join(native, 'usr', target.slice(1))];
            const match = (await Promise.all(candidates.map(async candidate => await exists(candidate) ? candidate : null))).find(Boolean);
            if (!match) throw new Error('external_private_dependency_link');
            await unlink(file); await symlink(relative(dirname(file), match), file);
          }
          if (!(await realpath(file)).startsWith(native + '/')) throw new Error('external_private_dependency_link');
        } else if (stat.isDirectory()) await rebase(file);
      }
    }
    await rebase(native); await writeFile(join(native, 'BUILD-DEPS.json'), JSON.stringify(lock), { mode: 0o600 });
  }
  const privateHeaders = !!await exists(join(native, 'BUILD-DEPS.json'));
  const includes = privateHeaders ? [join(native, 'usr/include'), join(native, 'usr/include/x86_64-linux-gnu')] : [];
  if (privateHeaders) {
    // Autoconf expands these variables after shell tokenization: embedded quotes
    // become literal directory-name bytes. Use a simple, explicit build prefix.
    if (/[^A-Za-z0-9_./-]/.test(directory)) throw new Error('private_build_prefix_requires_simple_characters');
    const library = join(native, 'usr/lib/x86_64-linux-gnu');
    buildEnvironment = { CPPFLAGS: includes.map(path => '-I' + path).join(' '), LDFLAGS: '-L' + library + ' -Wl,-rpath,' + library, PKG_CONFIG_PATH: join(library, 'pkgconfig'), PKG_CONFIG_SYSROOT_DIR: native, LD_LIBRARY_PATH: library };
  }
  const python = join(directory, 'python/bin/python3.12');
  const source = join(directory, '.build/Python-3.12.16.tar.xz');
  await download(pythonPin.url, source, pythonPin);
  if (!await exists(python) || !await exists(join(directory, 'python-ready.json'))) {
    const buildDirectory = join(directory, '.build/Python-3.12.16');
    const headerProbe = join(directory, '.build/headers.c');
    await writeFile(headerProbe, '#include <zlib.h>\n#include <openssl/ssl.h>\n#include <ffi.h>\n#include <bzlib.h>\n#include <lzma.h>\nint main(void) { return 0; }\n', { mode: 0o600 });
    try { await run('cc', [...includes.map(path => '-I' + path), '-fsyntax-only', headerProbe]); }
    catch { throw new Error('analysis_build_headers_required:zlib,OpenSSL,libffi,bzip2,xz'); }
    if (!await exists(buildDirectory)) await run('tar', ['-xf', source, '-C', join(directory, '.build')]);
    await run('./configure', ['--prefix=' + join(directory, 'python'), '--with-ensurepip=install'], { cwd: buildDirectory });
    await run('make', ['-j4'], { cwd: buildDirectory });
    await run('./python', ['-E', '-c', 'import zlib,ssl,_ctypes,bz2,lzma'], { cwd: buildDirectory });
    await run('make', ['install', 'COMPILEALL_OPTS=-j1'], { cwd: buildDirectory });
    await run(python, ['-I', '-c', 'import zlib,ssl,_ctypes,bz2,lzma,pip']);
    await writeFile(join(directory, 'python-ready.json'), JSON.stringify(pythonPin), { mode: 0o600 });
  }
  const version = (await run(python, ['-c', 'import platform; print(platform.python_version())'], { capture: true })).trim();
  if (version !== pythonPin.version) throw new Error('runtime_python_version_mismatch');
  const lockPath = join(directory, 'requirements.lock');
  let lock = await readFile(new URL('../runtime/requirements.lock', import.meta.url), 'utf8');
  const wheelhouse = join(directory, 'wheelhouse');
  if (resolveLock) {
    await run(python, ['-m', 'pip', 'download', '--only-binary=:all:', '--dest', wheelhouse, ...Object.entries(pythonPin.packages).map(([name, version]) => `${name}==${version}`)]);
    const wheels = JSON.parse(await run(python, ['-c', `import email,json,pathlib,zipfile
items=[]
for path in sorted(pathlib.Path(${JSON.stringify(wheelhouse)}).glob('*.whl')):
 with zipfile.ZipFile(path) as archive:
  names=[n for n in archive.namelist() if n.endswith('.dist-info/METADATA')]
  if len(names)!=1: raise ValueError('wheel_metadata_invalid')
  meta=email.message_from_bytes(archive.read(names[0]))
  items.append({'name':meta['Name'].lower().replace('_','-'),'version':meta['Version'],'file':path.name})
print(json.dumps(items))`], { capture: true }));
    const seen = new Set(); const lines = [];
    for (const wheel of wheels) {
      if (seen.has(wheel.name)) throw new Error('duplicate_resolved_distribution'); seen.add(wheel.name);
      const hash = await hashFile(join(wheelhouse, wheel.file));
      if (pythonPin.wheelHashes[wheel.name] && hash !== pythonPin.wheelHashes[wheel.name]) throw new Error('pinned_wheel_integrity_failed');
      lines.push(`${wheel.name}==${wheel.version} --hash=sha256:${hash}`);
    }
    if (Object.keys(pythonPin.packages).some(name => !seen.has(name))) throw new Error('missing_pinned_distribution');
    lock = '# Linux x86_64, CPython 3.12.16; every installed application wheel is pinned.\n' + lines.sort().join('\n') + '\n';
  } else {
    if (lock.includes('# Bootstrap:')) throw new Error('complete_requirement_lock_required');
    await writeFile(lockPath, lock, { mode: 0o600 });
    await run(python, ['-m', 'pip', 'download', '--require-hashes', '--only-binary=:all:', '--dest', wheelhouse, '-r', lockPath]);
  }
  await writeFile(lockPath, lock, { mode: 0o600 });
  await run(python, ['-m', 'pip', 'install', '--no-index', '--find-links', wheelhouse, '--require-hashes', '--only-binary=:all:', '-r', lockPath]);
  await run(python, ['-m', 'pip', 'check']);
  const nativeVersions = JSON.parse(await run(python, ['-c', 'import cv2,json; print(json.dumps({"opencv":cv2.__version__,"opencvBuild":cv2.getBuildInformation()}))'], { capture: true }));
  const packages = JSON.parse(await run(python, ['-c', 'import importlib.metadata,json;print(json.dumps({d.metadata["Name"].lower().replace("_","-"):d.version for d in importlib.metadata.distributions()}))'], { capture: true }));
  if (nativeVersions.opencv !== '4.12.0' || Object.entries(pythonPin.packages).some(([key, value]) => packages[key] !== value) || Object.keys(packages).some(name => name.startsWith('opencv-') && name !== 'opencv-contrib-python')) throw new Error('runtime_native_version_mismatch');
  const models = {};
  for (const [role, pin] of Object.entries(modelPins)) {
    if (pin.optional && !recognitionEvaluation) continue;
    const path = 'models/' + pin.filename;
    await download(pin.url, join(directory, path), pin);
    models[role] = { path, bytes: pin.bytes, sha256: pin.sha256 };
  }
  const labels = JSON.parse(await run(python, ['-c', `import json,zipfile
with zipfile.ZipFile(${JSON.stringify(join(directory, models.person.path))}) as archive:
 names=[name for name in archive.namelist() if name.endswith('.txt') and 'label' in name.lower()]
 if len(names)!=1: raise ValueError('person_label_map_missing')
 labels=archive.read(names[0]).decode('utf8').splitlines()
 if labels[0]!='person': raise ValueError('unexpected_person_label_map')
 print(json.dumps({'file':names[0],'labels':labels}))`], { capture: true }));
  await writeFile(join(directory, 'notices/person-labels.json'), JSON.stringify(labels), { mode: 0o600 });
  const notices = {
    'yunet-LICENSE': 'https://raw.githubusercontent.com/opencv/opencv_zoo/48b10fa505aeb51fbd127fc60a5c660040e823b7/models/face_detection_yunet/LICENSE',
    'blazeface-card.pdf': 'https://storage.googleapis.com/mediapipe-assets/MediaPipe%20BlazeFace%20Model%20Card%20%28Full%20Range%29.pdf',
    'segmentation-card.pdf': 'https://storage.googleapis.com/mediapipe-assets/Model%20Card%20Multiclass%20Segmentation.pdf',
    'efficientdet-publisher.json': 'https://www.kaggle.com/api/v1/models/list?search=efficientdet&owner=tensorflow',
  };
  if (recognitionEvaluation) notices['sface-LICENSE'] = 'https://raw.githubusercontent.com/opencv/opencv_zoo/48b10fa505aeb51fbd127fc60a5c660040e823b7/models/face_recognition_sface/LICENSE';
  for (const [name, url] of Object.entries(notices)) await download(url, join(directory, 'notices', name));
  const compiler = await run('cc', ['--version'], { capture: true });
  await writeFile(join(directory, 'notices/build.json'), JSON.stringify({ compiler, pythonSource: pythonPin, labelMap: labels.file, nativeVersions }), { mode: 0o600 });
  const files = [], symlinks = [], libraries = new Set();
  async function walk(path) {
    for (const name of (await readdir(path)).sort()) {
      const file = join(path, name), stat = await lstat(file);
      if (stat.isSymbolicLink()) {
        const target = await realpath(file);
        if (!target.startsWith(directory + '/')) throw new Error('external_runtime_symlink');
        symlinks.push({ path: relative(directory, file), target: await readlink(file) });
      } else if (stat.isDirectory()) await walk(file);
      else if (stat.isFile()) {
        files.push({ path: relative(directory, file), bytes: stat.size, sha256: await hashFile(file), role: 'runtime' });
        // OpenCV's Qt platform plugins are not loaded by the headless inference pipeline.
        // Their optional desktop/X11 dependency tree is intentionally outside the worker closure.
        const localPath = relative(directory, file);
        const optionalUnsupportedCodec = localPath.includes('/site-packages/cv2/qt/plugins/') || /\/site-packages\/opencv_contrib_python\.libs\/lib(?:Qt|avcodec|avformat|avutil|avif|swresample|swscale)[^/]*\.so/.test(localPath);
        if ((name.endsWith('.so') || /\.so\.\d/.test(name) || file === python) && !optionalUnsupportedCodec) {
          const oldLibraryPath = buildEnvironment.LD_LIBRARY_PATH;
          buildEnvironment.LD_LIBRARY_PATH = [oldLibraryPath, process.env.LD_LIBRARY_PATH,
            join(directory, 'python/lib/python3.12/site-packages/opencv_contrib_python.libs'),
            join(directory, 'python/lib/python3.12/site-packages/numpy.libs')].filter(Boolean).join(':');
          let output;
          try { output = await run('ldd', [file], { capture: true }); }
          finally { if (oldLibraryPath === undefined) delete buildEnvironment.LD_LIBRARY_PATH; else buildEnvironment.LD_LIBRARY_PATH = oldLibraryPath; }
          const { parseNativeDependencies } = await import('../dist/analysis-runtime.mjs');
          let dependencies;
          try { dependencies = parseNativeDependencies(output); }
          catch { throw new Error('unresolved_native_library:' + relative(directory, file) + ':' + (output.split('\n').find(line => /=>\s+not found/.test(line))?.trim() ?? 'missing_dependency_unknown')); }
          for (const path of dependencies) {
            const library = await realpath(path); if (!library.startsWith(directory + '/')) libraries.add(library);
          }
        }
      } else throw new Error('special_runtime_file');
    }
  }
  await walk(join(directory, 'python')); await walk(join(directory, 'notices')); if (privateHeaders) await walk(native);
  files.push({ path: 'requirements.lock', bytes: Buffer.byteLength(lock), sha256: await hashFile(lockPath), role: 'runtime' });
  const sharedLibraries = [];
  for (const path of [...libraries].sort()) sharedLibraries.push({ path, bytes: (await lstat(path)).size, sha256: await hashFile(path) });
  // Build/cache material is never part of the read-only worker runtime.
  for (const name of ['.build', '.cache', '.tmp', 'wheelhouse', 'native-packages']) await rm(join(directory, name), { recursive: true, force: true });
  const manifest = { schema: 1, complete: true, python: { version, sourceSha256: pythonPin.sha256 }, packages, nativeVersions, files, symlinks, sharedLibraries, models, nativeLibraryPaths: privateHeaders ? [join(native, 'usr/lib/x86_64-linux-gnu')] : [], personLabelIndex: 0, personNativeLimit: 25 };
  const pending = join(directory, 'runtime.json.part');
  await writeFile(pending, JSON.stringify(manifest), { flag: 'wx', mode: 0o600 });
  const file = await open(pending, 'r'); try { await file.sync(); } finally { await file.close(); }
  await rename(pending, join(directory, 'runtime.json'));
  const parent = await open(dirname(pending), 'r'); try { await parent.sync(); } finally { await parent.close(); }
  await chmod(directory, 0o700);
  console.log(JSON.stringify({ event: 'analysis_runtime_provisioned', packages, files: files.length, sharedLibraries: sharedLibraries.length, lock: lockPath }));
}
