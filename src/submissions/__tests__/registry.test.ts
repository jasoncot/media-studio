import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { readdir } from 'node:fs/promises';
import { createStudioRegistry } from '../registry';
import { parseCreateSubmission, parseDisplayName } from '../validation';
import { otherStudioId, workspaceFixture } from '../../__tests__/fixtures';

async function registryFixture() {
  const workspace = await workspaceFixture();
  const registry = createStudioRegistry(workspace.db, () => 1790000000000);
  const project = registry.createProject('Portrait project');
  const photographer = registry.createPhotographer('Photographer A');
  return { ...workspace, registry, project, photographer, input: { projectId: project.id, photographerId: photographer.id, name: 'Photos', declaredBytes: 100 } };
}

describe('submission registry', () => {
  it('registers an intended 1 GB submission with independent photographer credit', async () => {
    const f = await registryFixture();
    const input = { ...f.input, declaredBytes: 1_000_000_000, declaredSha256: 'a'.repeat(64) };
    const result = f.registry.createSubmission(input, randomUUID());
    expect(result.replayed).toBe(false);
    expect(result.submission).toMatchObject({
      name: 'Photos', projectId: f.project.id, photographerId: f.photographer.id,
      declaredBytes: 1_000_000_000, declaredSha256: 'a'.repeat(64),
      state: 'awaiting_upload', sourceKind: 'studio_contribution', createdAt: 1790000000000,
    });
    expect(f.registry.getSubmission(result.submission.id)).toEqual(result.submission);
    const second = f.registry.createPhotographer('Photographer A');
    expect(second.id).not.toBe(f.photographer.id);
  });
  it('replays normalized input without duplicating a submission, including after restart', async () => {
    const f = await registryFixture(); const key = randomUUID();
    const first = f.registry.createSubmission({ ...f.input, name: '  Photos  ' }, key);
    expect(f.registry.createSubmission(f.input, key)).toEqual({ submission: first.submission, replayed: true });
    expect(() => f.registry.createSubmission({ ...f.input, name: 'Changed' }, key)).toThrow('idempotency_conflict');
    const registry = createStudioRegistry(await f.reopen(), () => 1790000010000);
    expect(registry.createSubmission(f.input, key)).toEqual({ submission: first.submission, replayed: true });
    expect(registry.listSubmissions(0, 100).items).toHaveLength(1);
  });
  it('rejects absent references without consuming an idempotency key', async () => {
    const f = await registryFixture(); const key = randomUUID();
    expect(() => f.registry.createSubmission({ ...f.input, projectId: otherStudioId }, key)).toThrow('project_not_found');
    expect(() => f.registry.createSubmission({ ...f.input, photographerId: otherStudioId }, key)).toThrow('photographer_not_found');
    expect(f.registry.listSubmissions(0, 100).items).toEqual([]);
    expect(f.registry.createSubmission(f.input, key).replayed).toBe(false);
    expect(f.registry.getSubmission(otherStudioId)).toBeNull();
  });
  it('preserves stable pages when many records share the same timestamp', async () => {
    const f = await registryFixture();
    for (let i = 0; i < 101; i++) f.registry.createSubmission({ ...f.input, name: `Photos ${i}` }, randomUUID());
    const first = f.registry.listSubmissions(0, 40);
    const second = f.registry.listSubmissions(first.nextAfter!, 40);
    const third = f.registry.listSubmissions(second.nextAfter!, 40);
    const items = [...first.items, ...second.items, ...third.items];
    expect([first.items.length, second.items.length, third.items.length]).toEqual([40, 40, 21]);
    expect(third.nextAfter).toBeNull();
    expect(new Set(items.map(item => item.id)).size).toBe(101);
    expect(items[0].name).toBe('Photos 0'); expect(items.at(-1)!.name).toBe('Photos 100');
    expect(() => f.registry.listSubmissions(-1, 100)).toThrow('invalid_pagination');
    expect(() => f.registry.listSubmissions(0, 101)).toThrow('invalid_pagination');
  });
  it('treats path-like names as display text and never writes image bytes', async () => {
    const f = await registryFixture();
    f.registry.createSubmission({ ...f.input, name: '../../outside.zip' }, randomUUID());
    expect(await readdir(f.directory)).toEqual(['db']);
  });
  it('rejects invalid idempotency keys without creating records', async () => {
    const f = await registryFixture();
    expect(() => f.registry.createSubmission(f.input, 'invalid')).toThrow('invalid_idempotency_key');
    expect(f.registry.listSubmissions(0, 100).items).toEqual([]);
  });
});

describe('submission input validation', () => {
  const input = { projectId: '10000000-0000-4000-8000-000000000001', photographerId: '20000000-0000-4000-8000-000000000002', name: 'Photos', declaredBytes: 1 };
  it.each([0, -1, 1.5, 1_000_000_001, Number.MAX_SAFE_INTEGER + 1, NaN, Infinity, '100'])('rejects invalid declared size %s', declaredBytes => {
    expect(() => parseCreateSubmission({ ...input, declaredBytes })).toThrow('invalid_declared_bytes');
  });
  it.each(['sourceKind', 'studioId', 'state', 'id', 'seq', 'archivePath'])('rejects client-owned %s', field => {
    expect(() => parseCreateSubmission({ ...input, [field]: 'injected' })).toThrow('unknown_submission_field');
  });
  it.each(['bad', 'A'.repeat(64), '', null, 123])('rejects an invalid declared digest %s', declaredSha256 => {
    expect(() => parseCreateSubmission({ ...input, declaredSha256 })).toThrow('invalid_declared_sha256');
  });
  it.each([null, [], 'text', 4])('rejects a non-object submission %s', value => {
    expect(() => parseCreateSubmission(value)).toThrow('invalid_submission');
  });
  it('requires valid reference UUIDs', () => {
    expect(() => parseCreateSubmission({ ...input, projectId: 'missing' })).toThrow('invalid_project_id');
    expect(() => parseCreateSubmission({ ...input, photographerId: false })).toThrow('invalid_photographer_id');
  });
  it('trims labels, counts Unicode code points, and rejects raw controls', () => {
    expect(parseDisplayName('  Photos  ')).toBe('Photos');
    expect(parseDisplayName('🙂'.repeat(128))).toBe('🙂'.repeat(128));
    for (const value of ['', '  ', '\nPhotos', 'Photo\u0000s', '\u007f', '🙂'.repeat(129), null]) {
      expect(() => parseDisplayName(value)).toThrow('invalid_display_name');
    }
    expect(parseCreateSubmission(input)).toEqual(input);
  });
});
