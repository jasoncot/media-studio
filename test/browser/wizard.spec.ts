import { test, expect } from '@playwright/test';
import type { Page } from '@playwright/test';
import { randomBytes } from 'node:crypto';
import { readFile, writeFile } from 'node:fs/promises';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import sharp from 'sharp';
import { createBrowserFixture } from './fixture';
import type { BrowserFixture } from './fixture';
import { makeZip } from '../../src/__tests__/archiveFixtures';
import type { BatchPage, BatchSummary } from '../../shared/batchDtos';

// US-100: the whole setup wizard against a real service, without curl.
test.describe.configure({ mode: 'serial' });
let fixture: BrowserFixture;
const UUID = /#\/batches\/([0-9a-f-]{36})$/;

async function enterCredential(page: Page): Promise<void> {
  await expect(page.getByLabel('Operator credential')).toBeVisible();
  // Set the value without typing it, as review.spec.ts does, so the secret never appears in an action log.
  await page.evaluate(secret => { const input = document.querySelector<HTMLInputElement>('input[type=password]'); if (!input) throw new Error('login_input_missing'); Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, secret); input.dispatchEvent(new Event('input', { bubbles: true })); }, fixture.secret);
  await page.getByRole('button', { name: 'Open review workspace' }).click();
}
async function login(page: Page): Promise<void> { await page.goto(new URL('/review/', fixture.address()).href); await enterCredential(page); }
// The picker's <label> wraps its <select>, so the label's text also holds the option names.
const picker = (page: Page, label: 'Photographer' | 'Project') => page.locator('.record-picker > label', { hasText: new RegExp(`^${label}`) }).locator('select');
const batchOf = async (id: string): Promise<BatchSummary> => (await fixture.call<{ batch: BatchSummary }>(`batches/${id}`)).batch;

test.beforeAll(async () => { fixture = await createBrowserFixture(); });
test.afterAll(async () => {
  if (!fixture) return;
  try {
    // Batches made through the UI aren't the fixture's own contributions: withdraw their media so dispose() finds nothing left.
    const page = await fixture.call<BatchPage>('batches?limit=100');
    for (const item of page.items) {
      if (!item.import) continue;
      await fixture.call(`submissions/${item.submissionId}/media-withdrawals`, 'POST', {});
      for (let index = 0; index < 600; index++) { const { import: job } = await fixture.call<{ import: { state: string; cleanupPending: boolean } }>(`imports/${item.import.id}`); if (job.state === 'withdrawn' && !job.cleanupPending) break; await delay(100); }
    }
  } finally { await fixture.dispose(); }
});

test('adds a batch from a ZIP and opens it in review', async ({ page }) => {
  test.setTimeout(480_000);
  const astronaut = await readFile(fileURLToPath(new URL('../../resources/evaluation/astronaut.png', import.meta.url)));
  const second = await sharp({ create: { width: 96, height: 64, channels: 3, background: '#4274a8' } }).jpeg().toBuffer();
  const zipPath = join(fixture.root, 'wizard-batch.zip');
  await writeFile(zipPath, makeZip([{ name: 'astronaut.png', bytes: astronaut }, { name: 'blue.jpg', bytes: second }]));

  await login(page);
  await expect(page.getByRole('heading', { name: 'Batches' })).toBeVisible();
  await expect(page.getByRole('link', { name: 'Batches' })).toHaveAttribute('aria-current', 'page');
  await page.getByRole('link', { name: '+ New batch' }).click();
  for (const [kind, name] of [['photographer', 'Wizard photographer'], ['project', 'Wizard project']] as const) {
    await page.getByRole('button', { name: `+ New ${kind}` }).click();
    await page.getByLabel(`New ${kind} name`).fill(name);
    await page.getByRole('button', { name: 'Add' }).click();
    await expect(picker(page, kind === 'photographer' ? 'Photographer' : 'Project').locator('option:checked')).toHaveText(name);
  }
  await page.getByLabel('ZIP file').setInputFiles(zipPath);
  await expect(page.getByLabel('Batch name')).toHaveValue('wizard-batch');
  await page.getByRole('button', { name: 'Start upload' }).click();
  await page.waitForURL(UUID);
  const submissionId = UUID.exec(page.url())![1];

  await page.getByRole('button', { name: 'Import', exact: true }).click({ timeout: 60_000 });
  await expect(page.getByText('Imported 2 images').first()).toBeVisible({ timeout: 120_000 });
  await page.getByLabel('Permission record').fill('Browser fixture');
  await page.getByRole('button', { name: 'Authorize & analyse' }).click();
  await page.getByRole('link', { name: 'Open in review' }).click({ timeout: 240_000 });
  await expect(page).toHaveURL(new RegExp(`#/review\\?submission=${submissionId}$`));
  await expect(page.getByLabel('Submission ID', { exact: true })).toHaveValue(submissionId);
  await expect(page.locator('.collection-list li')).toHaveCount(2);
  await expect(page.locator('.collection-list li', { hasText: 'astronaut.png' })).toHaveCount(1);
  expect((await batchOf(submissionId)).purposes).toEqual(['crop_review', 'exclusion_review']);
  await page.getByRole('button', { name: /astronaut\.png/ }).click();
  await expect(page.getByAltText('Normalized image preview')).toBeVisible();
  await page.getByRole('button', { name: /Confirm & (next|finish)/ }).click();
  await expect(page.getByRole('button', { name: /astronaut\.png/ })).toHaveCount(0);
  await fixture.call('media/references', 'POST', {kind:'profile',ref:'wizard-model',name:'Fixture model'});
  await page.getByRole('button', { name: 'Assign models', exact: true }).click();
  await expect(page.getByRole('img', { name: 'Confirmed face 1' })).toBeVisible();
  await page.getByRole('searchbox', { name: 'Search models' }).fill('Fixture');
  await page.getByLabel('Model for face 1').selectOption('wizard-model');
  await page.getByRole('button', { name: 'Save assignments' }).click();
  await expect(page.getByText('Model assignments saved.')).toBeVisible();
  await page.getByRole('button', {name:'Browse confirmed faces'}).click();
  await expect(page.getByLabel('Model for face 1')).toHaveValue('wizard-model');
});

test('resumes an upload after a reload', async ({ page }) => {
  test.setTimeout(240_000);
  const zipPath = join(fixture.root, 'resume-batch.zip'), bytes = makeZip([{ name: 'padding.bin', bytes: randomBytes(9_000_000) }]);
  expect(bytes.length).toBeGreaterThan(8_388_608);
  await writeFile(zipPath, bytes);
  // Its own records, so this test doesn't depend on the one before it.
  await fixture.call('photographers', 'POST', { name: 'Resume photographer' });
  await fixture.call('projects', 'POST', { name: 'Resume project' });
  // Slow every piece after the first, so the reload lands mid-upload.
  let patches = 0, reloaded = false;
  const offsetsAfterReload: number[] = [];
  await page.route('**/api/v1/uploads/**', async route => {
    if (route.request().method() === 'PATCH') { if (reloaded) offsetsAfterReload.push(Number(route.request().headers()['upload-offset'])); if (++patches > 1) await delay(1000); }
    try { await route.continue(); } catch { /* The reload aborted this request. */ }
  });
  await login(page);
  await page.getByRole('link', { name: '+ New batch' }).click();
  await picker(page, 'Photographer').selectOption({ label: 'Resume photographer' });
  await picker(page, 'Project').selectOption({ label: 'Resume project' });
  await page.getByLabel('ZIP file').setInputFiles(zipPath);
  await page.getByRole('button', { name: 'Start upload' }).click();
  await page.waitForURL(UUID);
  const submissionId = UUID.exec(page.url())![1];
  await expect.poll(async () => (await batchOf(submissionId)).upload?.committedBytes ?? 0, { timeout: 60_000 }).toBeGreaterThanOrEqual(4_194_304);

  await page.reload();
  reloaded = true;
  expect((await batchOf(submissionId)).upload?.committedBytes).toBeLessThan(bytes.length);
  await enterCredential(page);
  await page.getByLabel('Choose the same ZIP to continue').setInputFiles(zipPath);
  await expect.poll(async () => (await batchOf(submissionId)).upload?.committedBytes, { timeout: 120_000 }).toBe(bytes.length);
  // It resumed from what the studio had stored rather than starting over.
  expect(offsetsAfterReload[0]).toBeGreaterThanOrEqual(4_194_304);
  expect(['verifying', 'bytes_verified']).toContain((await batchOf(submissionId)).upload?.state);
});
