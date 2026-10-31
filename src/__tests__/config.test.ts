import { describe, expect, it } from 'vitest';
import { parseStudioConfig } from '../config';

const validEnvironment = {
  STUDIO_MEDIA_STUDIO_ID: '10000000-0000-4000-8000-000000000001',
  STUDIO_MEDIA_DATA_DIRECTORY: '/tmp/studio-media-config-example',
  STUDIO_MEDIA_ADMIN_SECRET: 'operator-only-studio-test-secret-at-least-32-bytes',
};

describe('studio configuration', () => {
  it('bounds original storage and requires an absolute worker runtime', () => {
    expect(parseStudioConfig(validEnvironment)).toMatchObject({ originalQuotaBytes: 85_899_345_920 });
    expect(() => parseStudioConfig({ ...validEnvironment, STUDIO_MEDIA_ORIGINAL_QUOTA_BYTES: '67108863' })).toThrow('invalid_original_quota');
    expect(() => parseStudioConfig({ ...validEnvironment, STUDIO_MEDIA_WORKER_RUNTIME_DIRECTORY: 'relative' })).toThrow('absolute_worker_runtime_required');
  });
  it('defaults the intake budget and accepts an exact decimal override', () => {
    expect(parseStudioConfig(validEnvironment).intakeQuotaBytes).toBe(10_737_418_240);
    expect(parseStudioConfig({ ...validEnvironment, STUDIO_MEDIA_INTAKE_QUOTA_BYTES: '1000000000' }).intakeQuotaBytes).toBe(1_000_000_000);
  });
  it.each(['0', '999999999', '1.5', '-1', '1e10', '9007199254740992', ''])('rejects invalid intake budget %s', value => {
    expect(() => parseStudioConfig({ ...validEnvironment, STUDIO_MEDIA_INTAKE_QUOTA_BYTES: value })).toThrow('invalid_intake_quota');
  });
  it('requires a canonical studio UUID before starting', () => {
    expect(() => parseStudioConfig({})).toThrow('studio_id_required');
    for (const value of ['not-a-uuid', '10000000-0000-4000-8000-00000000000Z', '10000000-0000-4000-8000-00000000000A']) {
      expect(() => parseStudioConfig({ ...validEnvironment, STUDIO_MEDIA_STUDIO_ID: value })).toThrow('invalid_studio_id');
    }
  });
  it('uses loopback defaults and accepts isolated ephemeral ports', () => {
    expect(parseStudioConfig(validEnvironment)).toMatchObject({ host: '127.0.0.1', port: 8792 });
    expect(parseStudioConfig({ ...validEnvironment, STUDIO_MEDIA_BIND_HOST: '::1', STUDIO_MEDIA_PORT: '0' }))
      .toMatchObject({ host: '::1', port: 0 });
  });
  it.each(['0.0.0.0', 'localhost', 'example.org', '192.0.2.1'])('refuses a non-numeric-loopback bind %s', host => {
    expect(() => parseStudioConfig({ ...validEnvironment, STUDIO_MEDIA_BIND_HOST: host })).toThrow('loopback_bind_required');
  });
  it.each(['-1', '65536', '1.5', '8792oops', ''])('rejects invalid port %s', port => {
    expect(() => parseStudioConfig({ ...validEnvironment, STUDIO_MEDIA_PORT: port })).toThrow('invalid_port');
  });
  it('requires an absolute directory and a sufficiently long secret', () => {
    expect(() => parseStudioConfig({ ...validEnvironment, STUDIO_MEDIA_DATA_DIRECTORY: 'relative' })).toThrow('absolute_data_directory_required');
    expect(() => parseStudioConfig({ ...validEnvironment, STUDIO_MEDIA_ADMIN_SECRET: 'short' })).toThrow('administrator_secret_required');
    expect(parseStudioConfig({ ...validEnvironment, STUDIO_MEDIA_ADMIN_SECRET: 'x'.repeat(32) }).adminSecret).toBe('x'.repeat(32));
  });
  it.each(['🙂'.repeat(8), ' '.repeat(32), 'x'.repeat(32) + '\n'])('refuses credentials that cannot be sent as an ASCII bearer token', secret => {
    expect(() => parseStudioConfig({ ...validEnvironment, STUDIO_MEDIA_ADMIN_SECRET: secret })).toThrow('invalid_administrator_secret');
  });
});
