import { expect, test, type Page } from '@playwright/test';
import {
  atRest,
  group,
  guard,
  menuItem,
  opened,
  openSearch,
  settled,
  shots,
  withHostAgent,
} from '#tests/web/support/e2e.ts';

// The shell around every screen: installing, live updates and new builds, search, the phone's tab bar, the theme,
// losing the hub, and taps while a sheet or a question closes.

test.describe('installable', () => {
  test.use({ serviceWorkers: 'allow' });
  test('a manifest from the favicon set, and a service worker that keeps nothing itself @one-theme', async ({
    page,
    request,
  }) => {
    await guard(page);
    const manifest = (await (await request.get('/manifest.webmanifest')).json()) as {
      display: string;
      icons: { src: string }[];
    };
    expect(manifest.display).toBe('standalone');
    expect(manifest.icons.map((i) => i.src)).toEqual(['/favicon.svg', '/apple-touch-icon.png', '/favicon-32.png']);
    const worker = await (await request.get('/sw.js')).text();
    expect(worker).not.toMatch(/caches\.open|\.put\(|\.addAll/); // it answers with what the app keeps, and never writes
    await page.goto('/notifications');
    await settled(page);
    await expect.poll(() => page.evaluate(async () => !!(await navigator.serviceWorker.getRegistration()))).toBe(true);
    await expect(page.getByRole('switch', { name: 'Notify me here' })).toBeVisible();
    expect(await page.evaluate(() => caches.keys())).toEqual([]); // a browser tab, not the installed app
  });

  test('the installed app opens from the device, then shows the hub’s own; a sign-in that ran out drops it @one-theme', async ({
    page,
    context,
  }) => {
    await page.addInitScript(() => {
      Object.defineProperty(navigator, 'standalone', { configurable: true, get: () => true });
    });
    const keptPage = () => page.evaluate(async () => !!(await caches.match('/kept/page')));
    const fromDevice = page.locator('meta[name="hub-kept"]');
    await guard(page);
    await page.goto('/agents');
    await settled(page);
    await expect(fromDevice).toHaveCount(0);
    await expect.poll(keptPage, { timeout: 15_000 }).toBe(true);
    await expect.poll(() => page.evaluate(async () => !!(await caches.match('/kept/answers')))).toBe(true);
    const row = page.getByRole('main').getByText('sara').first();
    await expect(row).toBeVisible();

    // the hub answers nothing: the page and what it showed are there all the same
    let release: (() => void) | undefined;
    const held = new Promise<void>((resolve) => {
      release = resolve;
    });
    let hub: 'answers' | 'asks to sign in' = 'answers';
    await context.route(/^[^?]*\/(?:agents|api\/[^?]*)$/, async (route) => {
      await held;
      return hub === 'answers' ? route.continue() : route.fulfill({ status: 403, body: 'Not allowed.' });
    });
    await page.goto('/agents');
    await expect(fromDevice).toHaveCount(1);
    await expect(row).toBeVisible();
    const fresh = page.waitForResponse((r) => new URL(r.url()).pathname === '/agents' && r.status() === 200);
    release?.();
    await fresh;
    expect(await keptPage()).toBe(true);

    hub = 'asks to sign in';
    await page.goto('/agents');
    await expect(fromDevice).toHaveCount(0); // loaded again, from the hub and its sign-in
    expect(await page.evaluate(() => caches.keys())).toEqual([]);
  });
});

test.describe('in an iPhone Safari tab', () => {
  test.use({
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  });
  test('notifications say they need the Home Screen, and offer no switch @one-theme', async ({ page }) => {
    await guard(page);
    await page.goto('/notifications');
    await settled(page);
    const here = page.getByRole('main').getByRole('list', { name: 'On this device', exact: true });
    await expect(page.getByRole('main')).toContainText('Add to Home Screen');
    await expect(here.getByRole('switch')).toHaveCount(0);
  });
});

test('live updates: a change notice from the hub refetches only the screen it names (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  let release: (() => void) | undefined;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  await page.route(/\/api\/events$/, async (route) => {
    await held;
    await route.fulfill({
      headers: { 'Content-Type': 'text/event-stream' },
      body: 'retry: 600000\n\ndata: {"changed":["overview"]}\n\n',
    });
  });
  const asked: string[] = [];
  page.on('request', (r) => asked.push(new URL(r.url()).pathname));
  await page.goto('/');
  await settled(page);
  const count = (path: string) => asked.filter((p) => p === path).length;
  const [overviews, navs] = [count('/api/overview'), count('/api/nav')];
  release?.();
  await expect.poll(() => count('/api/overview')).toBeGreaterThan(overviews);
  expect(count('/api/nav')).toBe(navs); // the menu did not change: not asked again
});

test.describe('a new hub build', () => {
  // the stream names `build` (none: a quiet one) and ends, so the page reconnects for the next word every half second
  async function fakeBuild(page: Page) {
    const said = { build: '' };
    await page.route(/\/api\/events$/, (route) =>
      route.fulfill({
        headers: { 'Content-Type': 'text/event-stream' },
        body: `retry: 500\n\n${said.build ? `data: {"changed":[],"build":"${said.build}"}` : ': quiet'}\n\n`,
      }),
    );
    return said;
  }
  const setVisibility = (page: Page, state: 'hidden' | 'visible') =>
    page.evaluate((s) => {
      Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => s });
      document.dispatchEvent(new Event('visibilitychange'));
    }, state);
  const mark = (page: Page) => page.evaluate(() => Object.assign(window, { sameLoad: true }));
  const sameLoad = (page: Page) => page.evaluate(() => 'sameLoad' in window);

  test('coming back to the app reloads it quietly, where it was (intercepted) @one-theme', async ({ page }) => {
    await guard(page);
    const said = await fakeBuild(page);
    await page.goto('/companions/scout/cases');
    await settled(page);
    const url = page.url();
    await mark(page);
    await setVisibility(page, 'hidden');
    said.build = 'newer';
    const loaded = page.waitForEvent('load');
    await setVisibility(page, 'visible');
    await loaded;
    expect(await sameLoad(page)).toBe(false);
    expect(page.url()).toBe(url);
  });

  test('mid-typing it never reloads: a toast offers it once, and keeps the focus where it is (intercepted) @one-theme', async ({
    page,
  }) => {
    await guard(page);
    const said = await fakeBuild(page);
    await page.goto('/');
    await settled(page);
    await mark(page);
    const field = await openSearch(page);
    await field.pressSequentially('scou');
    said.build = 'newer';
    const offer = page.locator('[data-slot="toast"]', { hasText: 'A new version of the hub is ready' });
    await expect(offer).toBeVisible();
    await expect(field).toBeFocused();
    await setVisibility(page, 'hidden'); // coming back while still typing: still no reload
    await setVisibility(page, 'visible');
    for (let notice = 0; notice < 3; notice++) await page.waitForResponse(/\/api\/events$/); // more notices of the same build
    await expect(offer).toHaveCount(1);
    expect(await sameLoad(page)).toBe(true);
    await expect(field).toHaveValue('scou');
    said.build = '';
    const loaded = page.waitForEvent('load');
    await offer.getByRole('button', { name: 'Reload' }).click();
    await loaded;
    expect(await sameLoad(page)).toBe(false);
  });
});

test('search: Ctrl+K finds a page by a few letters and Enter goes there @one-theme', async ({ page }, info) => {
  await guard(page);
  await page.goto('/');
  await settled(page);
  const field = await openSearch(page);
  await field.fill('helper');
  const first = page.getByRole('dialog').getByRole('option').first();
  await expect(first).toContainText('Open Helper');
  if (shots) await page.screenshot({ path: `${shots}/${info.project.name}_search.png` });
  await page.keyboard.press('Enter'); // the best match runs
  await expect(page).toHaveURL(/\/companions\/helper$/);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await openSearch(page);
  await page.keyboard.press('Escape');
  await expect(page.getByRole('dialog')).toHaveCount(0);
});

test('search: the host agent sits with the machine, never among the agents, nothing to restart (intercepted) @one-theme', async ({
  page,
}, info) => {
  await guard(page);
  await withHostAgent(page);
  await page.goto('/');
  await settled(page);
  const field = await openSearch(page);
  await field.fill('host');
  const palette = page.getByRole('dialog');
  await expect(
    palette.getByRole('group', { name: 'Machine' }).getByRole('option', { name: /^Open host agent/ }),
  ).toBeVisible();
  await expect(palette.getByRole('group', { name: 'Agents' }).getByRole('option', { name: /host/i })).toHaveCount(0);
  await expect(palette.getByRole('option', { name: /^Restart host/i })).toHaveCount(0);
  if (shots) await page.screenshot({ path: `${shots}/${info.project.name}_search_host.png` });
  await page.keyboard.press('Enter');
  await expect(page).toHaveURL(/\/agents\/host$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Host agent');
});

test('search finds cases and people on the hub, and runs a decision (intercepted) @one-theme', async ({ page }) => {
  await guard(page);
  const decided: unknown[] = [];
  await page.route(/\/api\/companions\/scout\/decide$/, (route) => {
    decided.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true, message: '(test) not sent' } });
  });
  await page.goto('/');
  await settled(page);
  const field = await openSearch(page);
  await field.fill('incident');
  await page
    .getByRole('dialog')
    .getByRole('option', { name: /Summarise the incident thread/ })
    .first()
    .click();
  await expect(page).toHaveURL(/\/companions\/scout\/cases\/t2$/);
  await expect(page.getByRole('dialog')).toHaveCount(0);
  await (await openSearch(page)).fill('post this');
  await page
    .getByRole('dialog')
    .getByRole('option', { name: /^Post it: Post this\?/ })
    .click();
  await expect.poll(() => decided).toEqual([{ id: 'item|t2|4', approve: true }]);
});

test('the live board never shows what chats are about, nor does search @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/agents');
  await settled(page);
  for (const title of [
    'Migrate billing to the new API',
    'Which region should staging use?',
    'Fix the flaky login test',
  ])
    await expect(page.getByText(title)).toHaveCount(0);
  await (await openSearch(page)).fill('billing');
  await expect(page.getByRole('dialog').getByRole('option', { name: /Migrate billing/ })).toHaveCount(0);
});

test('the theme switches to the other look from the bar’s ••• and is remembered', async ({ page }, info) => {
  await guard(page);
  await page.goto('/');
  await settled(page);
  const bg = () => page.evaluate(() => getComputedStyle(document.body).backgroundColor);
  const dark = info.project.name.includes('dark');
  const before = await bg();
  await page.getByRole('toolbar', { name: 'Actions' }).getByRole('button', { name: 'More' }).click();
  await menuItem(page, dark ? 'Light appearance' : 'Dark appearance').click();
  await expect.poll(bg).not.toBe(before);
  const after = await bg();
  await page.reload();
  await settled(page);
  expect(await bg()).toBe(after);
  await page.getByRole('toolbar', { name: 'Actions' }).getByRole('button', { name: 'More' }).click();
  await expect(page.getByRole('menuitem', { name: dark ? 'Dark appearance' : 'Light appearance' })).toBeVisible();
});

test('phone tab bar: four places and Search along the foot, with what waits on you; System in ••• @phone', async ({
  page,
}) => {
  await guard(page);
  await page.goto('/');
  await settled(page);
  const tabs = page.getByRole('navigation', { name: 'Places' }).getByRole('tab');
  await expect(tabs).toHaveCount(5);
  await expect(tabs.filter({ hasText: 'Needs you' })).toHaveAttribute('aria-selected', 'true');
  await tabs.filter({ hasText: 'Agents' }).click();
  await expect(page).toHaveURL(/\/agents$/);
  await expect(tabs.filter({ hasText: 'Agents' })).toHaveAttribute('aria-selected', 'true');
  await tabs.filter({ hasText: 'Docket' }).click();
  await expect(page).toHaveURL(/\/docket$/);
  // a 320 px phone: side by side, each tab still named
  await page.setViewportSize({ width: 320, height: 700 });
  const boxes = await Promise.all((await tabs.all()).map((t) => t.boundingBox()));
  for (const [i, b] of boxes.entries()) {
    expect(b && b.width > 0).toBe(true);
    const next = boxes[i + 1];
    if (b && next) expect(b.x + b.width).toBeLessThanOrEqual(next.x + 0.5);
  }
  await tabs.filter({ hasText: 'Search' }).click();
  await expect(page.getByRole('combobox', { name: 'Search and run' })).toBeFocused();
  await page.keyboard.press('Escape');
  // System, the machine's settings, opens from the bar's ••• menu; no tab stands for it
  await page.getByRole('toolbar', { name: 'Actions' }).getByRole('button', { name: 'More' }).click();
  await menuItem(page, 'System').click();
  await expect(page).toHaveURL(/\/system$/);
  await expect(page.getByRole('navigation', { name: 'Places' }).getByRole('tab', { selected: true })).toHaveCount(0);
});

test('a phone says so when the hub stops answering @phone @one-theme', async ({ page }) => {
  await guard(page);
  await page.route(/\/api\/events$/, (route) => route.abort()); // no live stream: the pages poll
  await page.goto('/');
  await settled(page);
  await page.route(/\/api\/nav$/, (route) => route.abort());
  await expect(page.locator('output').getByText('Reconnecting…')).toBeVisible({ timeout: 45_000 });
});

// A tap right after a sheet or a question starts closing reaches what it lands on: UI SDK swallows presses inside a
// leaving backdrop's box, so the kit's backdrops shrink to nothing as they close (iOS takes such a tap at once).
for (const gap of [0, 80])
  test(`a tap ${gap} ms into a closing sheet or question is handled @phone @webkit`, async ({ page }) => {
    await guard(page);
    await page.goto('/');
    await settled(page);
    // the bar's •••: the tab bar steps aside while the sheet's field has the keyboard, and is still coming back
    const more = page.getByRole('toolbar', { name: 'Actions' }).getByRole('button', { name: 'More' });
    const at = await more.boundingBox();
    if (!at) throw new Error('no bar');
    await page.getByRole('toolbar', { name: 'Actions' }).getByRole('button', { name: 'New issue' }).tap();
    const sheet = page.getByRole('dialog', { name: 'New issue' });
    await opened(sheet);
    await atRest(sheet);
    await sheet.getByRole('button', { name: 'Close' }).tap();
    if (gap) await page.waitForTimeout(gap);
    await page.touchscreen.tap(at.x + at.width / 2, at.y + at.height / 2);
    await expect(page.getByRole('menuitem', { name: 'System' })).toBeVisible({ timeout: 2000 });
    // a question (Restart?) answered No, then a tap on the button under where it was
    await page.goto('/companions/scout');
    await settled(page);
    const restart = page.getByRole('navigation', { name: 'Open' }).getByRole('button', { name: 'Restart' });
    await restart.tap();
    const confirm = page.getByRole('alertdialog', { name: /^Restart Scout\?/ });
    await opened(confirm);
    await confirm.getByRole('button', { name: 'Cancel' }).tap();
    if (gap) await page.waitForTimeout(gap);
    await restart.tap({ force: true });
    await expect(confirm).toBeVisible({ timeout: 2000 });
  });

// Back, three ways that agree: the bar's button, the browser's back and (on an iPhone) the edge swipe, which Safari
// turns into the browser's back. Through the hub's own history when there is some, else up to the screen's parent.
test.describe('back', () => {
  // the phone's back is a circle named "Back to …"; the desktop's capsule shows the name itself
  const backTo = (page: Page, label: string) =>
    page.getByRole('button', { name: new RegExp(`^(Back to )?${label}$`) }).filter({ visible: true });
  const idx = (page: Page) => page.evaluate(() => (history.state as { idx?: number } | null)?.idx);

  test('returns where you came from: Needs you, an agent, its sign-ins, then back twice @webkit @one-theme', async ({
    page,
  }, info) => {
    await guard(page);
    await page.goto('/');
    await settled(page);
    // a phone reaches the agent through the Agents tab, a desktop from Needs you's Working now
    const phone = info.project.name.startsWith('phone');
    if (phone) {
      await page.getByRole('navigation', { name: 'Places' }).getByRole('tab').filter({ hasText: 'Agents' }).click();
      await expect(page).toHaveURL(/\/agents$/);
      await settled(page);
      await page
        .getByRole('main')
        .getByRole('list', { name: 'Yours' })
        .getByRole('link', { name: /^admin/ })
        .click();
    } else
      await page
        .getByRole('main')
        .getByRole('group', { name: 'Working now' })
        .getByRole('link', { name: /^admin\b/ })
        .click();
    await expect(page).toHaveURL(/\/agents\/admin$/);
    await settled(page);
    await group(page, 'Settings')
      .getByRole('link', { name: /^Sign-ins and connectors/ })
      .click();
    await expect(page).toHaveURL(/\/agents\/admin\/accounts$/);
    await settled(page);
    await backTo(page, 'admin').click();
    await expect(page).toHaveURL(/\/agents\/admin$/);
    await settled(page);
    if (phone) {
      await backTo(page, 'Agents').click();
      await expect(page).toHaveURL(/\/agents$/);
      await page.goBack();
    } else {
      // the agent's parent is Agents, but it was opened from Needs you
      await backTo(page, 'Needs you').click();
    }
    await expect(page).toHaveURL(/\/$/);
    await settled(page);
    expect(await idx(page)).toBe(0);
    // the browser agrees: forward retraces the same steps
    if (phone) await page.goForward();
    await page.goForward();
    await expect(page).toHaveURL(/\/agents\/admin$/);
    await page.goForward();
    await expect(page).toHaveURL(/\/agents\/admin\/accounts$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/agents\/admin$/);
  });

  test('a page opened directly goes up to its parent, in its place @webkit @one-theme', async ({ page }) => {
    await guard(page);
    await page.goto('/agents/admin/accounts');
    await settled(page);
    await backTo(page, 'admin').click();
    await expect(page).toHaveURL(/\/agents\/admin$/);
    await settled(page);
    await backTo(page, 'Agents').click();
    await expect(page).toHaveURL(/\/agents$/);
    // each step took the deep link's place: nothing of the hub is left behind it
    expect(await idx(page)).toBe(0);
  });

  test('back closes a sheet and stays on the page; the next back leaves it @webkit @one-theme', async ({ page }) => {
    await guard(page);
    await page.goto('/agents');
    await settled(page);
    await page.goto('/agents/admin');
    await settled(page);
    const field = await openSearch(page);
    await page.goBack();
    await expect(field).toBeHidden();
    await expect(page).toHaveURL(/\/agents\/admin$/);
    await expect(page.locator('main h1')).toBeVisible();
    // a page opened from inside a sheet leaves the sheet behind: back from it returns to the page under the sheet
    await (await openSearch(page)).fill('helper');
    await expect(page.getByRole('dialog').getByRole('option').first()).toContainText('Open Helper');
    await page.keyboard.press('Enter');
    await expect(page).toHaveURL(/\/companions\/helper$/);
    await page.goBack();
    await expect(page).toHaveURL(/\/agents\/admin$/);
  });
});

// Search opens from its tab, ⌘K or a button, never from a swipe: a thumb's swipe up that starts on the tab bar scrolls.
test('a swipe up from the tab bar, or along any page, changes nothing @phone @webkit @one-theme', async ({ page }) => {
  await guard(page);
  const palette = page.getByRole('combobox', { name: 'Search and run' });
  const tabs = page.getByRole('navigation', { name: 'Places' }).getByRole('tab');
  await page.goto('/');
  await settled(page);
  for (const path of ['/', '/agents', '/agents/admin', '/companions', '/docket', '/system']) {
    // the next page in the same app, as the router's own history moves do: a reload per page costs WebKit seconds
    if (path !== '/') {
      const was = await page.locator('main h1').textContent();
      await page.evaluate((to) => {
        const state: unknown = history.state;
        const idx = ((state as { idx?: number } | null)?.idx ?? 0) + 1;
        const next = { usr: null, key: `swipe${idx}`, idx };
        history.pushState(next, '', to);
        dispatchEvent(new PopStateEvent('popstate', { state: next }));
      }, path);
      await expect(page.locator('main h1')).not.toHaveText(was ?? '');
      await settled(page);
    }
    const url = page.url();
    for (const name of ['Search', 'Agents']) {
      const at = await tabs.filter({ hasText: name }).boundingBox();
      if (!at) throw new Error(`no ${name} tab`);
      const x = at.x + at.width / 2;
      const y = at.y + at.height / 2;
      // a drag that leaves the bar: sideways a little at first, then up the page (each step waits on a frame, which
      // WebKit draws slowly: the path's turns, not its step count, are what the bar reads)
      await page.mouse.move(x, y);
      await page.mouse.down();
      await page.mouse.move(x - 20, y - 12, { steps: 2 });
      await page.mouse.move(x - 50, y - 320, { steps: 4 });
      await page.mouse.up();
    }
    // a finger's swipe down then up the page, from its top
    await page.evaluate(async () => {
      const main = document.querySelector('main');
      if (!main) return;
      // WebKit off iOS has no constructible Touch: the bar's drags cover it there
      const touch = (y: number) => [new Touch({ identifier: 1, target: main, clientX: 180, clientY: y })];
      try {
        touch(0);
      } catch {
        return;
      }
      const send = (type: string, y: number) =>
        main.dispatchEvent(
          new TouchEvent(type, {
            touches: type === 'touchend' ? [] : touch(y),
            changedTouches: touch(y),
            bubbles: true,
          }),
        );
      send('touchstart', 200);
      for (const y of [260, 340, 420, 340, 200, 60]) {
        send('touchmove', y);
        await new Promise((resolve) => {
          setTimeout(resolve, 16);
        });
      }
      send('touchend', 60);
    });
    // frames, not a delay: anything the gestures set off has been drawn, then nothing may have moved or opened
    await page.evaluate(
      () =>
        new Promise<void>((resolve) => {
          let frames = 0;
          const frame = () => {
            if (++frames >= 12) resolve();
            else requestAnimationFrame(frame);
          };
          requestAnimationFrame(frame);
        }),
    );
    expect(page.url()).toBe(url);
    await expect(palette).toBeHidden();
  }
  // a scrub along the bar still picks the tab it ends on, and a tap on Search still opens it
  const agents = await tabs.filter({ hasText: 'Agents' }).boundingBox();
  const docket = await tabs.filter({ hasText: 'Docket' }).boundingBox();
  if (!agents || !docket) throw new Error('no tabs');
  await page.mouse.move(agents.x + agents.width / 2, agents.y + agents.height / 2);
  await page.mouse.down();
  await page.mouse.move(docket.x + docket.width / 2, docket.y + docket.height / 2, { steps: 8 });
  await page.mouse.up();
  await expect(page).toHaveURL(/\/docket$/);
  await tabs.filter({ hasText: 'Search' }).click();
  await expect(palette).toBeFocused();
});
