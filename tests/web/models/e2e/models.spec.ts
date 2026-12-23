import { expect, test, type Page, type TestInfo } from '@playwright/test';
import { asksAll, guard, settled, shotName, shots } from '#tests/web/support/e2e.ts';

// a handler passing a request through to the hub may still run as the test ends: let it finish before the page goes
test.afterEach(({ page }) => page.unrouteAll({ behavior: 'wait' }));

// the widths the owner's screenshots are looked at in: desktop, an iPhone and the narrowest phone
const WIDTHS = [
  [1440, 900],
  [390, 844],
  [320, 640],
] as const;

async function look(page: Page, info: TestInfo, state: string) {
  if (!shots) return;
  for (const [width, height] of WIDTHS) {
    await page.setViewportSize({ width, height });
    await page.screenshot({ path: shotName(info, `/models-keepalive-${state}-${width}`), fullPage: true });
  }
}

// Models: the usage window pings are off until the owner turns them on, then each provider shows its last and next ping.

test('keeping the usage windows running: off at first, on shows each provider’s last and next ping', async ({
  page,
}, info) => {
  const errors = await guard(page);
  await page.goto('/agents/admin/models');
  await settled(page);
  const main = page.getByRole('main');
  const toggle = main.getByRole('switch', { name: 'Keep usage windows running' });
  await expect(toggle).not.toBeChecked();
  await expect(main.getByText('Providers')).toHaveCount(0);
  await look(page, info, 'off');
  await toggle.click();
  await expect(toggle).toBeChecked();
  await expect(main.getByText(/Last\sping\s12\smin\sago · Next\sping\sin\s4\sh\s48\smin/)).toBeVisible();
  await expect(main.getByText(/Not pinged yet · Next\sping\snow · claude-haiku-5-5/)).toBeVisible();
  await look(page, info, 'on');
  await toggle.click();
  await expect(toggle).not.toBeChecked();
  expect(errors).toEqual([]);
});

test('keeping the usage windows running with no signed-in provider says so (intercepted)', async ({ page }, info) => {
  const errors = await guard(page);
  await asksAll(page);
  await page.route(/\/api\/agents\/admin\/keepalive$/, (route) =>
    route.fulfill({ json: { enabled: true, providers: [] } }),
  );
  await page.goto('/agents/admin/models');
  await settled(page);
  const main = page.getByRole('main');
  await expect(main.getByRole('switch', { name: 'Keep usage windows running' })).toBeChecked();
  await expect(main.getByText('No signed-in provider')).toBeVisible();
  await look(page, info, 'empty');
  expect(errors).toEqual([]);
});
