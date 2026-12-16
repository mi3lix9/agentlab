import { expect, test } from '@playwright/test';
import { guard, settled, shotName, shots } from '#tests/web/support/e2e.ts';

// The T3 desktop frontend: System's card with the address to paste, and the hub inside the desktop's frame (?embed=t3).

test('system: the card gives the address, the fingerprint and the build, and Rebuild asks for one @one-theme', async ({
  page,
}, info) => {
  await guard(page);
  const asked: unknown[] = [];
  await page.route(/\/api\/t3-frontend\/build$/, (route) => {
    asked.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true, message: '(test) building' } });
  });
  await page.goto('/system');
  await settled(page);
  const main = page.getByRole('main');
  await expect(main.getByText('Use in T3 desktop')).toBeVisible();
  await expect(main.getByText(/^http:\/\/.+:\d+$/)).toBeVisible();
  await expect(main.getByText(/^[\da-f]{4}( [\da-f]{4}){5}$/)).toBeVisible();
  await expect(main.getByText(/^Built for T3 /)).toBeVisible();
  if (shots) await page.screenshot({ path: shotName(info, '/system_t3desktop'), fullPage: true });
  await main.getByRole('button', { name: 'Rebuild' }).click();
  await expect.poll(() => asked.length).toBe(1);
});

// the widths the owner's screenshots are looked at in: desktop, an iPhone and the narrowest phone
const WIDTHS = [
  [1440, 900],
  [390, 844],
  [320, 640],
] as const;

test('needs you: a row opens the card on System, where the address and the fingerprint copy', async ({
  page,
}, info) => {
  await guard(page);
  await page.goto('/');
  await settled(page);
  const row = page.getByRole('main').getByRole('link', { name: /Use in T3 desktop/ });
  await expect(row).toBeVisible();
  const card = page.locator('#t3-desktop');
  for (const [width, height] of WIDTHS) {
    await page.setViewportSize({ width, height });
    if (shots) await page.screenshot({ path: shotName(info, `/needs_t3row-${width}`), fullPage: true });
  }
  await row.click();
  await expect(page).toHaveURL(/\/system#t3-desktop$/);
  await expect(card.getByRole('button', { name: 'Copy address' })).toBeVisible();
  await expect(card.getByRole('button', { name: 'Copy fingerprint' })).toBeVisible();
  await expect(card).toBeInViewport();
  for (const [width, height] of WIDTHS) {
    await page.setViewportSize({ width, height });
    await card.scrollIntoViewIfNeeded();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    if (shots) await page.screenshot({ path: shotName(info, `/system_t3card-${width}`), fullPage: false });
  }
});

test('embed: no chrome in the frame, and it stays that way on the next page @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/?embed=t3');
  await settled(page);
  await expect(page.getByRole('navigation')).toHaveCount(0);
  await page.goto('/agents');
  await expect(page.getByRole('navigation')).toHaveCount(0);
  await page.goto('/system');
  await expect(page.getByRole('navigation')).toHaveCount(0);
});

test('embed: only the desktop may frame it, everywhere else it is denied @one-theme', async ({ request }) => {
  const framed = await request.get('/?embed=t3');
  expect(framed.headers()['content-security-policy']).toBe('frame-ancestors t3code://app');
  const plain = await request.get('/');
  expect(plain.headers()['x-frame-options']).toBe('DENY');
  const read = await request.get('/api/nav', { headers: { origin: 't3code://app' } });
  expect(read.headers()['access-control-allow-origin']).toBe('t3code://app');
  const other = await request.get('/api/nav', { headers: { origin: 'https://other.example' } });
  expect(other.headers()['access-control-allow-origin']).toBeUndefined();
});
