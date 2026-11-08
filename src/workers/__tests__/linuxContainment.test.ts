import { describe, expect, it } from 'vitest';
import { cgroupRoot } from '../linuxContainment';

const run = { unitName: 'studio-import-abc.service' };
const scope = '/system.slice/docker-' + 'a'.repeat(64) + '.scope';
const worker = `${scope}/user.slice/user-10001.slice/user@10001.service/app.slice/${run.unitName}`;

describe('Linux worker cgroup validation', () => {
  it('accepts a worker beneath the unique Docker scope containing PID 1', () => {
    expect(cgroupRoot(worker, run, `0::${scope}\n`)).toBe('/sys/fs/cgroup' + worker);
  });
  it('rejects sibling scopes, traversal and malformed or ambiguous PID 1 membership', () => {
    expect(() => cgroupRoot(worker, run, `0::/system.slice/docker-${'b'.repeat(64)}.scope\n`)).toThrow('invalid_worker_cgroup');
    expect(() => cgroupRoot(`${scope}/user.slice/../${run.unitName}`, run, `0::${scope}\n`)).toThrow('invalid_worker_cgroup');
    expect(() => cgroupRoot(worker, run, '0::/system.slice/other.scope\n')).toThrow('invalid_worker_cgroup');
    expect(() => cgroupRoot(worker, run, `0::/system.slice/../${scope.slice('/system.slice/'.length)}\n`)).toThrow('invalid_worker_cgroup');
    expect(() => cgroupRoot(worker, run, `0::${scope}/nested/docker-${'b'.repeat(64)}.scope\n`)).toThrow('invalid_worker_cgroup');
  });
  it('preserves exact native user.slice behavior and rejects a wrong unit basename', () => {
    expect(cgroupRoot(`/user.slice/user-10001.slice/${run.unitName}`, run)).toBe(`/sys/fs/cgroup/user.slice/user-10001.slice/${run.unitName}`);
    expect(() => cgroupRoot('/user.slice/user-10001.slice/other.service', run)).toThrow('invalid_worker_cgroup');
  });
});
