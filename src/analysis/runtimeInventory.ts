import { createHash } from 'node:crypto';
import { constants } from 'node:fs';
import { lstat, open, readFile, readdir, readlink, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, join, relative, resolve } from 'node:path';
import type { Capability } from '../../shared/analysisDtos';
import modelPins from '../../runtime/models.lock.json';
import pythonPins from '../../runtime/python-pins.json';

export type ModelRole = keyof typeof modelPins;
export interface RuntimeAsset { path: string; bytes: number; sha256: string }
export interface RuntimeInventory {
  fingerprint: string; runtime: Capability; pythonVersion: string | null;
  packageVersions: Record<string, string>; models: Partial<Record<ModelRole, RuntimeAsset>>;
  nativeLibraryPaths: string[];
  availability: Record<ModelRole, Capability>;
}
export function parseNativeDependencies(output: string): string[] {
  if (/=>\s+not found(?:\s|$)/m.test(output)) throw new Error('unresolved_native_library');
  return output.split('\n').flatMap(line => {
    const match = /(?:=>\s+|^\s*)(\/[^\s]+)/.exec(line);
    return match ? [match[1]] : [];
  });
}
const roles = Object.keys(modelPins) as ModelRole[];
function record(value: unknown): Record<string, unknown> {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new Error('invalid_runtime_manifest');
  return value as Record<string, unknown>;
}
function asset(value: unknown): RuntimeAsset {
  const row = record(value);
  if (typeof row.path !== 'string' || typeof row.bytes !== 'number' || !Number.isSafeInteger(row.bytes) || row.bytes < 0 || typeof row.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(row.sha256)) throw new Error('invalid_runtime_asset');
  return { path: row.path, bytes: row.bytes, sha256: row.sha256 };
}
async function verifyFile(directory: string, expected: RuntimeAsset): Promise<boolean> {
  try {
    if (isAbsolute(expected.path) || expected.path.includes('\\') || expected.path.split('/').some(part => !part || part === '.' || part === '..')) return false;
    let path = directory;
    for (const part of expected.path.split('/')) { path = join(path, part); if ((await lstat(path)).isSymbolicLink()) return false; }
    const stat = await lstat(path);
    if (!stat.isFile() || stat.size !== expected.bytes) return false;
    const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      const current = await file.stat();
      if (!current.isFile() || current.size !== expected.bytes) return false;
      const hash = createHash('sha256');
      for await (const chunk of file.createReadStream({ autoClose: false })) hash.update(chunk as Buffer);
      return hash.digest('hex') === expected.sha256;
    } finally { await file.close(); }
  } catch { return false; }
}
async function verifyClosure(directory: string, manifest: Record<string, unknown>, seen: Set<string>): Promise<boolean> {
  try {
    const links = manifest.symlinks ?? [], libraries = manifest.sharedLibraries ?? [];
    if (!Array.isArray(links) || !Array.isArray(libraries) || links.length > 10_000 || libraries.length > 10_000) return false;
    const linkPaths = new Set<string>();
    for (const item of links) {
      const link = record(item);
      if (typeof link.path !== 'string' || typeof link.target !== 'string' || isAbsolute(link.path) || link.path.includes('\\') || link.path.split('/').some(part => !part || part === '..' || part === '.') || linkPaths.has(link.path)) return false;
      const path = join(directory, link.path);
      if (!(await lstat(path)).isSymbolicLink() || await readlink(path) !== link.target || !(await realpath(path)).startsWith(directory + '/')) return false;
      linkPaths.add(link.path);
    }
    for (const value of libraries) {
      const library = asset(value);
      if (!isAbsolute(library.path) || await realpath(library.path) !== library.path || !await verifyFile(dirname(library.path), { ...library, path: basename(library.path) })) return false;
    }
    let entries = 0;
    async function walk(path: string): Promise<boolean> {
      for (const name of await readdir(path)) {
        if (++entries > 100_000) return false;
        const file = join(path, name), stat = await lstat(file), local = relative(directory, file);
        if (stat.isSymbolicLink()) { if (!linkPaths.has(local)) return false; }
        else if (stat.isDirectory()) { if (!await walk(file)) return false; }
        else if (!stat.isFile() || !seen.has(local)) return false;
      }
      return true;
    }
    for (const name of ['python', 'native', 'notices', 'workers']) {
      const path = join(directory, name);
      try {
        if (!(await lstat(path)).isDirectory() || (await lstat(path)).isSymbolicLink() || !await walk(path)) return false;
      } catch (error) { if (!(error instanceof Error && 'code' in error && error.code === 'ENOENT')) return false; }
    }
    return true;
  } catch { return false; }
}
export async function readAnalysisRuntime(directory: string): Promise<RuntimeInventory> {
  const unavailable = (reasonCode: string): Capability => ({ available: false, reasonCode });
  const result: RuntimeInventory = { fingerprint: createHash('sha256').update('unavailable').digest('hex'), runtime: unavailable('runtime_missing'), pythonVersion: null, packageVersions: {}, models: {}, nativeLibraryPaths: [], availability: Object.fromEntries(roles.map(role => [role, unavailable('runtime_missing')])) as Record<ModelRole, Capability> };
  function fail(reasonCode: string): RuntimeInventory {
    result.runtime = unavailable(reasonCode); result.models = {}; result.nativeLibraryPaths = [];
    for (const role of roles) result.availability[role] = unavailable(reasonCode);
    return result;
  }
  try {
    if (!isAbsolute(directory) || (await realpath(directory)) !== resolve(directory) || (await lstat(join(directory, 'runtime.json'))).isSymbolicLink()) throw new Error('invalid_runtime_path');
    const stat = await lstat(join(directory, 'runtime.json'));
    if (!stat.isFile() || stat.size > 8_388_608) throw new Error('invalid_runtime_manifest');
    const bytes = await readFile(join(directory, 'runtime.json'));
    result.fingerprint = createHash('sha256').update(bytes).digest('hex');
    result.runtime = unavailable('invalid_runtime_manifest');
    const manifest = record(JSON.parse(bytes.toString()) as unknown);
    if (manifest.schema !== 1 || manifest.complete !== true || !Array.isArray(manifest.files) || manifest.files.length < 1 || manifest.files.length > 100_000) return fail('invalid_runtime_manifest');
    const python = record(manifest.python), packages = record(manifest.packages), native = record(manifest.nativeVersions);
    result.pythonVersion = typeof python.version === 'string' ? python.version : null;
    if (python.version !== pythonPins.version || python.sourceSha256 !== pythonPins.sha256 || native.opencv !== '4.12.0' || Object.entries(pythonPins.packages).some(([name, version]) => packages[name] !== version) || Object.keys(packages).some(name => name.startsWith('opencv-') && name !== 'opencv-contrib-python')) {
      return fail('runtime_versions_mismatch');
    }
    for (const [name, version] of Object.entries(packages)) { if (typeof version !== 'string') return fail('invalid_runtime_manifest'); result.packageVersions[name] = version; }
    const seen = new Set<string>();
    for (const value of manifest.files) {
      const file = asset(value);
      if (seen.has(file.path) || !await verifyFile(directory, file)) return fail('runtime_integrity_failed');
      seen.add(file.path);
    }
    if (!await verifyClosure(directory, manifest, seen)) return fail('runtime_integrity_failed');
    const libraryPaths = manifest.nativeLibraryPaths ?? [];
    if (!Array.isArray(libraryPaths) || libraryPaths.length > 4) return fail('invalid_runtime_manifest');
    for (const path of libraryPaths as unknown[]) {
      if (typeof path !== 'string' || path !== resolve(path) || !path.startsWith(directory + '/native/') || await realpath(path) !== path || !(await lstat(path)).isDirectory()) return fail('invalid_runtime_manifest');
      result.nativeLibraryPaths.push(path);
    }
    result.runtime = { available: true, reasonCode: null };
    const models = record(manifest.models);
    if (Object.keys(models).some(role => !roles.includes(role as ModelRole))) return fail('invalid_runtime_manifest');
    for (const role of roles) {
      if (role === 'person' && (manifest.personLabelIndex !== 0 || manifest.personNativeLimit !== 25)) { result.availability[role] = unavailable('person_metadata_mismatch'); continue; }
      if (!models[role]) { result.availability[role] = unavailable('model_missing'); continue; }
      const file = asset(models[role]), pin = modelPins[role];
      if (file.bytes !== pin.bytes || file.sha256 !== pin.sha256) { result.availability[role] = unavailable('model_pin_mismatch'); continue; }
      if (!await verifyFile(directory, file)) { result.availability[role] = unavailable('model_integrity_failed'); continue; }
      result.models[role] = { ...file, path: join(directory, file.path) };
      result.availability[role] = { available: true, reasonCode: null };
    }
  } catch (error) {
    return fail(error instanceof Error && 'code' in error && error.code === 'ENOENT' ? 'runtime_missing' : 'invalid_runtime_manifest');
  }
  if (!result.runtime.available) for (const role of roles) result.availability[role] = unavailable(result.runtime.reasonCode ?? 'runtime_unavailable');
  return result;
}
