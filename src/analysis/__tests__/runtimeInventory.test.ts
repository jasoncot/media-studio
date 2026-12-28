import { createHash } from 'node:crypto';
import { mkdir, symlink, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { describe, expect, it } from 'vitest';
import { temporaryDirectory } from '../../__tests__/fixtures';
import { parseNativeDependencies, readAnalysisRuntime } from '../runtimeInventory';

async function fixture() {
  const directory = await temporaryDirectory();
  const bytes = Buffer.from('trusted-fixture-interpreter');
  await mkdir(join(directory, 'python'));
  await writeFile(join(directory, 'python/python'), bytes);
  const manifest = {
    schema: 1, complete: true,
    python: { version: '3.12.16', sourceSha256: 'b5796915dc45ff745cfb4e990a7e7c93d6f546328a102ce31448d69ebc37575c' },
    packages: { mediapipe: '0.10.35', 'opencv-contrib-python': '4.12.0.88', numpy: '2.2.6' },
    nativeVersions: { opencv: '4.12.0' },
    files: [{ path: 'python/python', bytes: bytes.length, sha256: createHash('sha256').update(bytes).digest('hex'), role: 'runtime' }],
    models: {}, personLabelIndex: 0, personNativeLimit: 25,
  };
  const save = async (): Promise<void> => writeFile(join(directory, 'runtime.json'), JSON.stringify(manifest));
  await save();
  return { directory, manifest, save };
}
describe('pinned analysis runtime inventory', () => {
  it('keeps older runtimes valid when the optional recognition candidate is absent', async () => {
    const f = await fixture();
    const result = await readAnalysisRuntime(f.directory);
    expect(result.runtime.available).toBe(true);
    expect(result.availability.sface).toEqual({available:false,reasonCode:'model_missing'});
  });
  it('unresolvedNativeLibrariesCannotBecomeACompleteRuntime', () => {
    expect(() => parseNativeDependencies('libGLESv2.so.2 => not found\nlibc.so.6 => /lib/libc.so.6 (0x123)')).toThrow('unresolved_native_library');
    expect(parseNativeDependencies('linux-vdso.so.1 (0x123)\nlibc.so.6 => /lib/libc.so.6 (0x123)\n /lib/ld-linux-x86-64.so.2 (0x456)')).toEqual(['/lib/libc.so.6', '/lib/ld-linux-x86-64.so.2']);
  });
  it('runtimeHashMismatchDisablesOnlyItsCapability', async () => {
    const f = await fixture();
    const manifest = { ...f.manifest, models: { yunet: { path: 'yunet.onnx', bytes: 232589, sha256: '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4' } } };
    await writeFile(join(f.directory, 'yunet.onnx'), 'corrupt');
    await writeFile(join(f.directory, 'runtime.json'), JSON.stringify(manifest));
    const result = await readAnalysisRuntime(f.directory);
    expect(result.runtime.available).toBe(true);
    expect(result.availability.yunet).toEqual({ available: false, reasonCode: 'model_integrity_failed' });
    expect(result.availability.person).toEqual({ available: false, reasonCode: 'model_missing' });
    expect(result.fingerprint).toMatch(/^[a-f0-9]{64}$/);
  });
  it('openCvMajorCannotDrift', async () => {
    const f = await fixture(); f.manifest.nativeVersions.opencv = '5.0.0'; await f.save();
    expect((await readAnalysisRuntime(f.directory)).runtime).toEqual({ available: false, reasonCode: 'runtime_versions_mismatch' });
  });
  it('rejectsCompetingCv2OwnersAndWrongPythonWithoutUsingTheHost', async () => {
    const f = await fixture();
    await writeFile(join(f.directory, 'runtime.json'), JSON.stringify({ ...f.manifest, packages: { ...f.manifest.packages, 'opencv-python': '4.12.0.88' } }));
    expect((await readAnalysisRuntime(f.directory)).runtime.reasonCode).toBe('runtime_versions_mismatch');
    f.manifest.python.version = '3.14.4'; await f.save();
    expect((await readAnalysisRuntime(f.directory)).runtime.available).toBe(false);
  });
  it('modelPathsCannotEscapeRuntime', async () => {
    const f = await fixture();
    for (const path of ['../outside', '/etc/passwd', 'models/../../outside', 'models\\outside']) {
      await writeFile(join(f.directory, 'runtime.json'), JSON.stringify({ ...f.manifest, models: { yunet: { path, bytes: 232589, sha256: '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4' } } }));
      expect((await readAnalysisRuntime(f.directory)).availability.yunet.available).toBe(false);
    }
    await symlink(await temporaryDirectory(), join(f.directory, 'models'));
    await writeFile(join(f.directory, 'runtime.json'), JSON.stringify({ ...f.manifest, models: { yunet: { path: 'models/yunet.onnx', bytes: 232589, sha256: '8f2383e4dd3cfbb4553ea8718107fc0423210dc964f9f4280604804ed2552fa4' } } }));
    expect((await readAnalysisRuntime(f.directory)).availability.yunet.available).toBe(false);
  });
  it('rejectsRoleSubstitutionAndWrongLabelMap', async () => {
    const f = await fixture();
    await writeFile(join(f.directory, 'runtime.json'), JSON.stringify({ ...f.manifest, models: { yunet: { path: 'person.tflite', bytes: 4602795, sha256: '0720bf247bd76e6594ea28fa9c6f7c5242be774818997dbbeffc4da460c723bb' } } }));
    expect((await readAnalysisRuntime(f.directory)).availability.yunet.reasonCode).toBe('model_pin_mismatch');
    f.manifest.personLabelIndex = 1; await f.save();
    expect((await readAnalysisRuntime(f.directory)).availability.person.reasonCode).toBe('person_metadata_mismatch');
  });
  it('rejectsPartialUnknownSymlinkedAndAlteredRuntimeManifests', async () => {
    const f = await fixture();
    for (const change of [{ schema: 2 }, { complete: false }, { python: { ...f.manifest.python, sourceSha256: 'a'.repeat(64) } }]) {
      await writeFile(join(f.directory, 'runtime.json'), JSON.stringify({ ...f.manifest, ...change }));
      expect((await readAnalysisRuntime(f.directory)).runtime.available).toBe(false);
    }
    await f.save(); await writeFile(join(f.directory, 'python/python'), 'changed-runtime');
    expect((await readAnalysisRuntime(f.directory)).runtime.reasonCode).toBe('runtime_integrity_failed');
    const outside = await temporaryDirectory();
    await writeFile(join(outside, 'runtime.json'), JSON.stringify(f.manifest));
    const linked = join(await temporaryDirectory(), 'linked'); await symlink(outside, linked);
    expect((await readAnalysisRuntime(linked)).runtime.available).toBe(false);
    expect((await readAnalysisRuntime(join(outside, 'missing'))).runtime.reasonCode).toBe('runtime_missing');
  });
  it('rejectsChangedHostLibraries', async () => {
    const f = await fixture();
    const path = join(await temporaryDirectory(), 'libexample.so');
    await writeFile(path, 'original-library');
    const library = { path, bytes: 16, sha256: createHash('sha256').update('original-library').digest('hex') };
    await writeFile(join(f.directory, 'runtime.json'), JSON.stringify({ ...f.manifest, sharedLibraries: [library] }));
    expect((await readAnalysisRuntime(f.directory)).runtime.available).toBe(true);
    await writeFile(path, 'replaced-library');
    expect((await readAnalysisRuntime(f.directory)).runtime.reasonCode).toBe('runtime_integrity_failed');
  });
  it('rejectsUntrackedPythonModules', async () => {
    const f = await fixture();
    await writeFile(join(f.directory, 'python/injected.py'), 'new executable module');
    expect((await readAnalysisRuntime(f.directory)).runtime.reasonCode).toBe('runtime_integrity_failed');
  });
  it('rejectsChangedRuntimeSymlinkTargets', async () => {
    const f = await fixture();
    await symlink('python', join(f.directory, 'python/alias'));
    await writeFile(join(f.directory, 'runtime.json'), JSON.stringify({ ...f.manifest, symlinks: [{ path: 'python/alias', target: 'another-binary' }] }));
    expect((await readAnalysisRuntime(f.directory)).runtime.reasonCode).toBe('runtime_integrity_failed');
  });
  it('rejectsUntrackedPrivateNativeLibraries', async () => {
    const f = await fixture();
    await mkdir(join(f.directory, 'native'));
    await writeFile(join(f.directory, 'native/untracked.so'), 'changed-private-library');
    expect((await readAnalysisRuntime(f.directory)).runtime.reasonCode).toBe('runtime_integrity_failed');
  });
  it('rejectsALoaderSearchPathOutsideThePinnedRuntime', async () => {
    const f = await fixture();
    await writeFile(join(f.directory, 'runtime.json'), JSON.stringify({ ...f.manifest, nativeLibraryPaths: ['/tmp/untrusted-libraries'] }));
    expect((await readAnalysisRuntime(f.directory)).runtime.available).toBe(false);
  });
});
