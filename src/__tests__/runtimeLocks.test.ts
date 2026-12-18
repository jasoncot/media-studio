import { readFileSync } from 'node:fs';
import { describe, expect, it } from 'vitest';

// BUG-029: archive.ubuntu.com drops superseded package versions from its pool, so a pin pointing there
// eventually 404s and the image can no longer build. The snapshot service keeps every version.
const read = (path: string): string => readFileSync(new URL(`../../${path}`, import.meta.url), 'utf8');
const snapshot = /^ARG UBUNTU_SNAPSHOT=(\d{8}T\d{6}Z)$/m.exec(read('Dockerfile'))?.[1];

describe('native package pins', () => {
  it("download from the Dockerfile's Ubuntu snapshot", () => {
    expect(snapshot).toBeDefined();
    for (const lock of ['runtime/build-deps.lock.json', 'runtime/vision-native.lock.json']) {
      const { packages } = JSON.parse(read(lock)) as { packages: Array<{ filename: string; url: string; sha256: string }> };
      expect(packages.length, lock).toBeGreaterThan(0);
      for (const pin of packages) {
        expect(pin.url, pin.filename).toMatch(new RegExp(`^https://snapshot\\.ubuntu\\.com/ubuntu/${snapshot}/pool/`));
        expect(pin.sha256, pin.filename).toMatch(/^[0-9a-f]{64}$/);
      }
    }
  });
});
