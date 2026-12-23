import { expect, test } from '@playwright/test';
import { group, guard, menuItem, settled, shotName, shots, withHostAgent } from '#tests/web/support/e2e.ts';

// System: the machine's pages (services, secrets, storage, notifications) and what shows while presenting.

test('system: how the machine is doing, and its pages a row each @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/system');
  await settled(page);
  const main = page.getByRole('main');
  await expect(main.getByRole('link', { name: /^Agents online 3 of 3/ })).toHaveAttribute('href', '/agents');
  await main.getByRole('link', { name: /^Services/ }).click();
  await expect(page).toHaveURL(/\/services$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Services');
});

test('system: the host agent on top, up or down, and outside the agents’ count (intercepted) @one-theme', async ({
  page,
}, info) => {
  await guard(page);
  await withHostAgent(page, 'offline');
  await page.goto('/system');
  await settled(page);
  const main = page.getByRole('main');
  const host = main.getByRole('region', { name: 'Host agent' });
  await expect(host).toContainText('Offline');
  await expect(host.getByRole('button', { name: 'Chat' })).toHaveCount(0); // nothing to chat with while it's down
  await expect(main.getByText('Host agent offline')).toBeVisible();
  await expect(main.getByRole('link', { name: /^Agents online 3 of 3/ })).toBeVisible();
  if (shots) await page.screenshot({ path: shotName(info, '/system_host'), fullPage: true });
});

test('services: logs open with text, and a restart asks first (intercepted) @one-theme', async ({ page }) => {
  await guard(page);
  const restarted: unknown[] = [];
  await page.route(/\/api\/services\/restart$/, (route) => {
    restarted.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true, message: '(test) restarting' } });
  });
  await page.goto('/services');
  await settled(page);
  const row = group(page, 'admin').getByRole('listitem').filter({ hasText: 'Scout' });
  await row.getByRole('button', { name: 'Scout: actions' }).click();
  await menuItem(page, 'Logs').click();
  const logs = page.getByRole('dialog').locator('pre[data-logs]');
  await expect(logs).toBeVisible();
  await expect(logs).not.toHaveText(/Fetching the last/, { timeout: 30_000 });
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await row.getByRole('button', { name: 'Scout: actions' }).click();
  await menuItem(page, 'Restart…').click();
  const confirm = page.getByRole('alertdialog', { name: /^Restart .+\?$/ });
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toBeHidden();
  expect(restarted).toEqual([]);
  await row.getByRole('button', { name: 'Scout: actions' }).click();
  await menuItem(page, 'Restart…').click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Restart' }).click();
  await expect.poll(() => restarted.length).toBe(1);
  await expect(row).toContainText('Restarting…');
});

test('secrets: search and filters narrow the list and live in the URL @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/secrets');
  await settled(page);
  const main = page.getByRole('main');
  const rows = group(page, 'Cluster secrets').getByRole('listitem');
  await expect(rows.nth(2)).toBeVisible(); // the list is drawn once the secrets are read
  const total = await rows.count();
  await main.getByRole('searchbox', { name: 'Search secrets' }).fill('scout');
  await expect(rows).not.toHaveCount(total);
  expect(await rows.count()).toBeGreaterThan(0);
  for (const text of await rows.allInnerTexts()) expect(text.toLowerCase()).toContain('scout');
  await expect(page).toHaveURL(/[?&]q=scout/);
  await main.getByRole('searchbox', { name: 'Search secrets' }).fill('');
  await expect(rows).toHaveCount(total);
  await expect(page).not.toHaveURL(/[?&]q=/);
  await main.getByRole('button', { name: /^On change:/ }).click();
  await menuItem(page, /^Read when used/, { role: 'menuitemradio' }).click();
  await expect(page).toHaveURL(/effect=read/);
  await expect(rows).not.toHaveCount(total);
  const reads = await rows.count();
  expect(reads).toBeGreaterThan(0);
  await page.reload();
  await settled(page);
  await expect(rows).toHaveCount(reads);
  await main.getByRole('searchbox', { name: 'Search secrets' }).fill('no-such-secret-anywhere');
  await expect(main.getByText('No secrets match')).toBeVisible();
});

test('secrets: a secret opens read-only and explains itself; its ••• has the rest @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/secrets');
  await settled(page);
  const rows = group(page, 'Cluster secrets');
  await rows.getByRole('button', { name: /^Cloudflare API token Read when used/ }).click();
  const sheet = page.getByRole('dialog');
  await expect(sheet.getByLabel('Value')).toBeVisible();
  await expect(sheet.getByRole('textbox')).toHaveCount(0); // read, not edited
  await expect(sheet).toContainText('How to get or replace it');
  await page.keyboard.press('Escape');
  await expect(sheet).toHaveCount(0);
  await rows.getByRole('button', { name: 'Cloudflare API token: actions' }).click();
  for (const item of ['View', 'Edit', /^(History|No earlier versions)/, 'Delete…'])
    await expect(page.getByRole('menuitem', { name: item })).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(page.getByRole('menu')).toHaveCount(0);
});

test('secrets: a delete asks first (intercepted) @one-theme', async ({ page }) => {
  await guard(page);
  const deleted: unknown[] = [];
  await page.route(/\/api\/secrets\/delete$/, (route) => {
    deleted.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true, message: '(test) not deleted' } });
  });
  await page.goto('/secrets');
  await settled(page);
  await group(page, 'Cluster secrets').getByRole('button', { name: 'unmapped-note.txt: actions' }).click();
  await menuItem(page, 'Delete…').click();
  const confirm = page.getByRole('alertdialog');
  await expect(confirm).toContainText('unmapped-note.txt');
  await confirm.getByRole('button', { name: 'Delete' }).click();
  await expect.poll(() => deleted).toEqual([expect.objectContaining({ name: 'unmapped-note.txt' })]);
});

test('storage: what is used, per disk and folder, and a cleanup on demand (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  await page.goto('/storage');
  await settled(page);
  // the budget is the one number; the disks below are its detail
  await expect(page.getByRole('main').getByText('83 GB of 100 GB used · 83%')).toBeVisible();
  await expect(page.getByRole('main').getByText(/disks together/)).toHaveCount(0);
  await expect(group(page, 'Disks')).toContainText('admin@example.com');
  await expect(group(page, 'Disks')).toContainText('sara@example.com');
  await expect(group(page, /^admin · /)).toContainText('workspace/app');
  await group(page, 'Reclaim space').getByRole('button', { name: 'Clean up now' }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Clean up every agent now?' });
  await confirm.getByRole('button', { name: 'Clean up' }).click();
  await expect(page.locator('[data-slot="toast"]').filter({ hasText: '(test) not sent' })).toBeVisible();
});

test('notifications: this device, linking an iPhone, and the homelab alerts @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/notifications');
  await settled(page);
  await expect(group(page, 'On this device').getByRole('switch', { name: 'Notify me here' })).toBeVisible();
  await expect(group(page, 'Link your iPhone')).toContainText('Install Bark');
  await expect(group(page, 'Homelab alerts').getByRole('switch', { name: 'Memory pressure' })).toBeChecked();
});

test('presenting: three states per item, and a hidden one is gone from its page @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/display');
  await settled(page);
  const pick = async (item: string, mode: string) => {
    await group(page, 'Overview')
      .getByRole('button', { name: new RegExp(`^${item}:`) })
      .click();
    await menuItem(page, mode, { role: 'menuitemradio', exact: true }).click();
    await expect(group(page, 'Overview').getByRole('button', { name: `${item}: ${mode}` })).toBeVisible();
  };
  try {
    await pick('Needs you', 'Always hide');
    await page.goto('/');
    await settled(page);
    await expect(page.getByRole('main').getByRole('group', { name: 'Decisions' })).toHaveCount(0);
  } finally {
    await page.goto('/display');
    await settled(page);
    await pick('Needs you', 'Show');
  }
});

test('presenting by shortcut hides infrastructure and leaves no trace @one-theme', async ({ page, request }) => {
  await guard(page);
  await page.goto('/services');
  await settled(page);
  await page.keyboard.press('Alt+Shift+KeyP');
  try {
    await expect(page).toHaveURL(/\/$/);
    await expect(page.getByText(/presenting/i)).toHaveCount(0);
    await expect.poll(async () => (await request.get('/api/services')).status()).toBe(404);
    expect((await request.get('/api/secrets/value?name=companions/scout/owner.txt')).status()).toBe(404);
  } finally {
    await page.keyboard.press('Alt+Shift+KeyP');
    await expect.poll(async () => (await request.get('/api/services')).status()).toBe(200);
  }
});
