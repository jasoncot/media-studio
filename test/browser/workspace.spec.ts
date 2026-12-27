import { test, expect } from '@playwright/test';
import { join } from 'node:path';
import { report } from '../../ui/src/__tests__/fixtures';

test('long filenames and independent scrolling keep the viewer stationary', async ({ page }) => {
  const items = Array.from({ length: 100 }, (_, i) => ({
    entryId: String(i),
    status: 'available',
    displayName: 'x'.repeat(300) + i + '.jpeg',
    purpose: 'crop_review',
    reviewState: 'pending',
    renderState: 'none',
    hasPreview: true
  }));
  await page.route('**/*', (route) => {
    const path = new URL(route.request().url()).pathname;
    if (path.startsWith('/review/')) return route.fulfill({ path: join('dist/ui', path.slice(8) || 'index.html') });
    if (path.endsWith('/entries'))
      return route.fulfill({ json: { items, nextAfter: null, progress: { prepared: 100, total: 100 } } });
    if (path.endsWith('/media/test'))
      return route.fulfill({
        contentType: 'image/svg+xml',
        body: '<svg xmlns="http://www.w3.org/2000/svg" width="100" height="80"><rect width="100" height="80" fill="blue"/></svg>'
      });
    if (path.includes('/entries/'))
      return route.fulfill({
        json: { ...report(), media: [{ id: 'test', entryId: '0', purpose: 'crop_review', kind: 'preview' }] }
      });
    return route.fulfill({ json: { items: [], nextAfter: null } });
  });
  await page.goto('http://localhost/review/#/review');
  await page.getByLabel('Operator credential').fill('synthetic');
  await page.getByText('Open review workspace').click();
  const rail = page.locator('.collection-list ul'),
    viewer = page.getByAltText('Normalized image preview');
  await rail.getByRole('button').first().click();
  await expect(viewer).toBeVisible();
  const before = await viewer.boundingBox();
  await rail.evaluate((el) => {
    el.scrollTop = 1200;
  });
  expect(await rail.evaluate((el) => el.scrollTop)).toBeGreaterThan(0);
  expect(await viewer.boundingBox()).toEqual(before);
  expect(await rail.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
  await page.getByText('Next', { exact: true }).click();
  await expect(rail.locator('.selected')).toBeInViewport();
  await page.getByLabel('Preview zoom').selectOption('150');
  const overlay = page.locator('svg.crop-drawing');
  await expect(overlay).toBeVisible();
  const bounds = (await overlay.boundingBox())!;
  await page.mouse.move(bounds.x + bounds.width * 0.1, bounds.y + bounds.height * 0.1);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width * 0.3, bounds.y + bounds.height * 0.3);
  await page.mouse.up();
  expect(Number(await page.getByLabel('x for crop 1').inputValue())).toBeCloseTo(10, 0);
  const handle = (await overlay.locator('[data-corner="bottom-right"]').boundingBox())!;
  await page.mouse.move(handle.x + handle.width / 2, handle.y + handle.height / 2);
  await page.mouse.down();
  await page.mouse.move(bounds.x + bounds.width * .45, bounds.y + bounds.height * .4);
  await page.mouse.up();
  expect(Number(await page.getByLabel('width for crop 1').inputValue())).toBeCloseTo(35, 0);
  page.once('dialog', (dialog) => dialog.dismiss());
  await page.getByText('Next', { exact: true }).click();
  await expect(page.getByRole('heading', { level: 1 })).toHaveText(items[1].displayName);
  await page.setViewportSize({ width: 390, height: 760 });
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});
