import { expect, type Locator, type Page, type TestInfo } from '@playwright/test';

// What every browser test shares: the screens, the guard that keeps writes off the fixture hub, and waiting for a page.

export const SCREENS = [
  '/',
  '/agents',
  '/agents/admin',
  '/agents/admin/accounts',
  '/agents/admin/models',
  '/agents/sara/onboarding',
  '/companions',
  '/companions/scout',
  '/companions/scout/cases',
  '/companions/scout/history',
  '/companions/scout/sent',
  '/companions/scout/polls',
  '/companions/scout/pulls',
  '/companions/scout/settings',
  '/companions/scout/settings/channels',
  '/companions/scout/settings/routing',
  '/companions/scout/settings/instructions',
  '/companions/scout/settings/diagnostics',
  '/companions/scout/channels/slack',
  '/companions/helper',
  '/channels',
  '/people',
  '/system',
  '/services',
  '/config',
  '/config/agentlab-core',
  '/storage',
  '/cleanup',
  '/secrets',
  '/notifications',
  '/display',
  '/manage',
  '/activity',
  '/jobs',
  '/docket',
  '/design',
];

// Only reads, a logs request and display settings may reach the server; anything else is answered here.
const MUTATIONS =
  /\/api\/(services\/restart|config\/deploy|storage\/|cleanup\/|secrets\/(save|create|delete|restore)|channels(\/[\w-]+\/[\w-]+)?$|companions\/[\w-]+\/(restart|remove|settings|ask|stop|decide|undo|change|poll|pulls|review|secret|home|pause|connect|disconnect|test|whatsapp-link|whatsapp-allow|whatsapp-deny|notice|rule|rule-delete|rule-move|instructions|feature)$|inbox\/snooze|jobs\/(act|bulk|schedule)|manage\/(add|address|disks|remove|resize)|notify\/|agents\/[\w-]+\/(pair|onboarding\/finish|devices\/revoke|restart|qa-kits|nudges\/\w+|companions(\/[\w-]+)?|watches\/(start|act))$|agents\/[\w-]+\/accounts\/(act|env\/))/;

export const shots = process.env.SHOTS;

export async function guard(page: Page) {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  page.on('console', (m) => m.type() === 'error' && !m.text().includes('fonts.g') && errors.push(m.text()));
  // a read on the same path (GET .../instructions, GET /api/channels) goes through
  await page.route(MUTATIONS, (route) =>
    route.request().method() === 'GET'
      ? route.continue()
      : route.fulfill({ json: { ok: true, message: '(test) not sent' } }),
  );
  return errors;
}

/** The page asks the hub for every answer, as after its first look: a test that answers a read itself needs it, since
 * the hub sends the first ones inside the page. */
export async function asksAll(page: Page) {
  // before the app's script runs, which the browser holds until the document is read
  await page.addInitScript(() => {
    document.addEventListener('readystatechange', () => document.querySelector('#hub-first')?.remove());
  });
}

export async function settled(page: Page) {
  // the page's loading rows (the kit's SkeletonRows), not a button busy with its own action; the gallery shows them
  if (!new URL(page.url()).pathname.endsWith('/design'))
    await expect(page.locator('[aria-busy="true"][aria-label="Loading"]:visible')).toHaveCount(0, { timeout: 20_000 });
  await expect(page.locator('main h1')).toBeVisible();
}

/**
 * No sheet's history entry left: a sheet closed in its own UI steps back off its entry a moment later (the shell's
 * guardSheets), and a page.goto sent meanwhile is aborted or undone by that step.
 */
export async function sheetsSettled(page: Page) {
  await page.waitForFunction(
    () =>
      (history.state as { hubSheet?: boolean } | null)?.hubSheet !== true &&
      !document.querySelector('[aria-modal="true"]:not([data-closed])'),
  );
}

/** The palette, by its shortcut; the listener attaches after the shell's first render, which a loaded machine delays. */
export async function openSearch(page: Page) {
  const field = page.getByRole('combobox', { name: /Search/ });
  await expect(async () => {
    if (!(await field.isVisible()) || !(await field.evaluate((el) => el === document.activeElement)))
      await page.keyboard.press('Control+KeyK');
    await expect(field).toBeFocused({ timeout: 1000 });
  }).toPass({ timeout: 15_000 });
  return field;
}

const HOST_CHAT = 'http://127.0.0.1:7181/';

/** An admin's hub as on a homelab host: the host agent beside the container agents, added to the hub's own answers. */
export async function withHostAgent(page: Page, state: 'online' | 'offline' = 'online') {
  await asksAll(page);
  const online = state === 'online';
  const card = {
    name: 'host',
    online,
    state,
    host: true,
    ...(online
      ? {
          mine: true,
          onboarded: true,
          accounts: [{ key: 'claude', label: 'Claude', signedIn: true, active: true, detail: '' }],
          connectors: [],
          links: { chat: HOST_CHAT },
          resources: { usedMB: 3072, limitMB: 65_536, running: [], waiting: [], paused: 0 },
        }
      : {}),
  };
  interface Answer {
    agents?: unknown[];
    tiles?: { host?: unknown };
  }
  const add = (url: RegExp, change: (json: Answer) => void) =>
    page.route(url, async (route) => {
      if (route.request().method() !== 'GET') return route.fallback();
      const response = await route.fetch();
      const json = (await response.json()) as Answer;
      change(json);
      return route.fulfill({ response, json });
    });
  await add(/\/api\/nav$/, (json) => {
    json.agents?.unshift({ name: 'host', up: online, state, mine: true, host: true, companions: [] });
  });
  await add(/\/api\/agents$/, (json) => {
    json.agents?.unshift(card);
  });
  await add(/\/api\/overview$/, (json) => {
    if (json.tiles) json.tiles.host = { state };
  });
  await page.route(/\/api\/agents\/host$/, (route) =>
    route.fulfill({
      json: {
        agent: card,
        up: online,
        companions: [],
        disk: null,
        convert: null,
        owner: 'admin@example.com',
        mine: true,
      },
    }),
  );
  await page.route(/\/api\/agents\/host\/devices$/, (route) => route.fulfill({ json: { devices: [] } }));
  await page.route(/\/api\/agents\/host\/nudges$/, (route) => route.fulfill({ json: { nudges: [] } }));
  return HOST_CHAT;
}

/** A list (a Group) by its header. */
export const group = (page: Page, name: string | RegExp) =>
  page.getByRole('main').getByRole('list', { name, exact: typeof name === 'string' });

/** An item of the open menu, found only once the menu has finished opening: a tap on a menu still moving can miss. */
export const menuItem = (
  page: Page,
  name: string | RegExp,
  { role = 'menuitem', exact }: { role?: 'menuitem' | 'menuitemradio' | 'menuitemcheckbox'; exact?: boolean } = {},
) => page.locator('[role="menu"][data-settled]').getByRole(role, { name, exact });

/** A sheet or dialog once it has finished opening: a sheet slides on the compositor, which Playwright's stable check
 * can miss, and a click aimed at a button while it still slides lands beside it. */
export async function opened(dialog: Locator) {
  await expect(dialog).toBeVisible();
  await expect(dialog).not.toHaveAttribute('data-starting-style');
  // the slide only: animations on a scroll or view timeline never finish
  await dialog.evaluate((el) =>
    Promise.all(
      el
        .getAnimations()
        .filter((a) => a.timeline === document.timeline && Number.isFinite(a.effect?.getComputedTiming().endTime))
        .map((a) => a.finished.catch(() => undefined)),
    ),
  );
  return dialog;
}

/** Everything inside `part` done moving (a control's thumb, a disclosure opening), for a screenshot of how it rests. */
export async function still(part: Locator) {
  await part.evaluate((el) =>
    Promise.all(
      el
        .getAnimations({ subtree: true })
        .filter((a) => a.timeline === document.timeline && Number.isFinite(a.effect?.getComputedTiming().endTime))
        .map((a) => a.finished.catch(() => undefined)),
    ),
  );
}

/** `part` at rest: its box the same over several frames. A sheet the keyboard meets while it opens glides to its place
 * (the kit's keyboard slide starts from where the sheet was parked), through spots above and below it. */
export async function atRest(part: Locator) {
  await part.evaluate(
    (el) =>
      new Promise<void>((resolve) => {
        let last = '';
        let same = 0;
        const frame = () => {
          const { top, bottom } = el.getBoundingClientRect();
          const now = `${top} ${bottom}`;
          same = now === last ? same + 1 : 0;
          last = now;
          if (same >= 6) resolve();
          else requestAnimationFrame(frame);
        };
        frame();
      }),
  );
}

/** The toast that says `text`. */
export const toast = (page: Page, text: string | RegExp) =>
  page.locator('[data-slot="toast"]').filter({ hasText: text });

export const shotName = (info: TestInfo, path: string) =>
  `${shots}/${info.project.name}${path.replace(/\//g, '_') || '_'}.png`;

export const isPhone = (info: TestInfo) => info.project.name.startsWith('phone');

// A keyboard as iOS opens one: the visible viewport shrinks under it while the layout viewport stays. The page's
// visualViewport is a stand-in that `keyboard(page, px)` raises or lowers.
export async function fakeKeyboard(page: Page) {
  await page.addInitScript(() => {
    let up = 0;
    const fake = new EventTarget();
    Object.defineProperties(fake, {
      height: { get: () => window.innerHeight - up },
      width: { get: () => window.innerWidth },
      offsetTop: { value: 0 },
      offsetLeft: { value: 0 },
      pageTop: { get: () => window.scrollY },
      pageLeft: { value: 0 },
      scale: { value: 1 },
    });
    Object.defineProperty(window, 'visualViewport', { value: fake, configurable: true });
    Object.assign(window, {
      testKeyboard: (px: number) => {
        up = px;
        // drawn too, so a screenshot shows what the keyboard covers; presses go through it
        document.querySelector('[data-test-keyboard]')?.remove();
        if (px) {
          const keys = document.createElement('div');
          keys.dataset.testKeyboard = '';
          keys.style.cssText = `position:fixed;left:0;right:0;bottom:0;height:${px}px;background:#8e8e93;opacity:.92;z-index:2147483647;pointer-events:none`;
          document.body.append(keys);
        }
        fake.dispatchEvent(new Event('resize'));
      },
    });
  });
}

export const keyboard = (page: Page, px: number) =>
  page.evaluate((n) => {
    (window as unknown as { testKeyboard: (px: number) => void }).testKeyboard(n);
  }, px);
