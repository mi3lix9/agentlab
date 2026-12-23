import { expect, test, type Locator, type Page, type Route, type TestInfo } from '@playwright/test';
import {
  asksAll,
  atRest,
  fakeKeyboard,
  group,
  guard,
  isPhone,
  keyboard,
  menuItem,
  opened,
  settled,
  sheetsSettled,
  shotName,
  shots,
  still,
  toast,
  withHostAgent,
} from '#tests/web/support/e2e.ts';

// a handler passing a request through to the hub may still run as the test ends: let it finish before the page goes
test.afterEach(({ page }) => page.unrouteAll({ behavior: 'wait' }));

const bottom = (box: { y: number; height: number } | null) => (box ? box.y + box.height : Infinity);

// Agents: the list, an agent's page and its parts (devices, sign-ins), setting one up, and who sees what.

test('the agents list: each with what it is doing, opening its page @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/agents');
  await settled(page);
  const main = page.getByRole('main');
  await expect(main.getByText('3 of 3 agents online')).toBeVisible();
  await expect(main.getByRole('link', { name: /^admin .*Waiting on you/ })).toHaveAttribute('href', '/agents/admin');
  await main.getByRole('link', { name: /^sara/ }).click();
  await expect(page).toHaveURL(/\/agents\/sara$/);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('sara');
});

test('a paused agent’s card opens its paused chats, each saying who continues it (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  const at = Date.now();
  const idle = { chat: '', chats: [], running: 0, background: 0, waiting: 0, done: 0, failed: 0, recovered: 0 };
  await asksAll(page);
  await page.route(/\/api\/now$/, (route) =>
    route.fulfill({ json: { agents: [{ ...idle, name: 'admin', limited: 2, resumesAt: at + 3_600_000 }], at } }),
  );
  const chat = { stopped: at - 600_000, resets_at: at + 3_600_000, background: false, nudge: null };
  await page.route(/\/api\/agents\/admin\/paused$/, (route) =>
    route.fulfill({
      json: {
        chats: [
          {
            ...chat,
            thread: 'mcp:r1',
            title: 'Review example/app#12',
            run: 'r1',
            by: 'companion',
            companion: 'Scout',
            background: true,
            link: '',
          },
          {
            ...chat,
            thread: 't2',
            title: 'Tidy the release notes',
            run: 'r2',
            by: 'you',
            companion: '',
            link: 't3code://threads/e/t2',
          },
        ],
      },
    }),
  );
  await page.goto('/agents');
  await settled(page);
  const card = page.getByRole('main').getByRole('link', { name: /^admin .*Waiting on someone/ });
  await expect(card).toHaveAttribute('href', '/agents/admin#restarts');
  await card.click();
  await expect(page).toHaveURL(/\/agents\/admin#restarts$/);
  const paused = group(page, 'Paused · 2');
  await expect(paused).toContainText('Scout continues it');
  await expect(paused).toContainText('Nobody continues it: continue it yourself');
  await expect(paused.getByRole('button', { name: 'Open' })).toBeVisible(); // in the app, or on the web signed in
  await expect(page.getByText('Nothing paused now')).toHaveCount(0);
});

test('an agent page opens its chat, terminal, files and browser through the hub, and its companions @one-theme', async ({
  page,
}) => {
  await guard(page);
  await page.goto('/agents/admin');
  await settled(page);
  const open = page.getByRole('main').getByRole('navigation', { name: 'Open' });
  const via = (next: string) => new RegExp(`/_agentlab/view/admin\\?next=${next.replace(/[/?]/g, String.raw`\$&`)}$`);
  // the chat through the hub's redirect, which signs this browser in to T3 on the way (in a new tab)
  await page
    .context()
    .route(/\/api\/agents\/admin\/t3$/, (route) => route.fulfill({ body: 'T3', contentType: 'text/plain' }));
  const tab = page.waitForEvent('popup');
  await open.getByRole('button', { name: 'Chat' }).click();
  await expect(await tab).toHaveURL(/\/api\/agents\/admin\/t3$/);
  await expect(open.getByRole('link', { name: 'Terminal' })).toHaveAttribute('href', via('/_agentlab/terminal/'));
  await expect(open.getByRole('link', { name: 'Files' })).toHaveAttribute('href', via('/_agentlab/files/'));
  // the live browser view, while a browser is open
  await expect(open.getByRole('link', { name: 'Browser' })).toHaveAttribute('href', via('/_agentlab/accounts/browser'));
  await group(page, 'Companions')
    .getByRole('link', { name: /^Scout/ })
    .click();
  await expect(page).toHaveURL(/\/companions\/scout$/);
});

test('sign-ins: AI accounts, the account pool, tools, connectors and the environment in one page @one-theme', async ({
  page,
}) => {
  await guard(page);
  await page.goto('/agents/admin');
  await settled(page);
  await group(page, 'Settings')
    .getByRole('link', { name: /^Sign-ins and connectors/ })
    .click();
  await expect(page).toHaveURL(/\/agents\/admin\/accounts$/);
  await settled(page);
  await expect(group(page, 'AI accounts')).toContainText(/Claude\s*signed in as admin@example\.com/);
  await expect(group(page, 'Account pool')).toContainText('Upstream rejected its refresh token');
  await expect(group(page, /^Connectors/)).toContainText('Linear');
  await expect(group(page, /^Environment/)).toContainText('EXAMPLE_TOKEN');
  // a value never shows whole
  await expect(group(page, /^Environment/)).not.toContainText('example-secret');
});

const SIGN_IN_LINK = 'https://mcp.sentry.dev/oauth/authorize?response_type=code&client_id=agentlab';
const SIGN_IN_SCREEN =
  'Please authorize this client by visiting:\nhttps://mcp.sentry.dev/oauth/authorize?…\nConnected.';
// a connector sign-in's steps, as the hub answers them: the flow is under way without a link, with one, or finished
const SIGN_IN_STEPS: [string, { url: string; finished: boolean; ok: boolean }][] = [
  ['waiting', { url: '', finished: false, ok: false }],
  ['link', { url: SIGN_IN_LINK, finished: false, ok: false }],
  ['finished-ok', { url: '', finished: true, ok: true }],
  ['finished-failed', { url: SIGN_IN_LINK, finished: true, ok: false }],
];

/** Sentry's row, whose sign-in is in the state `now.flow` holds; `show` opens its sheet, `close` ends it. */
async function connectorSignIns(page: Page) {
  const now = { flow: SIGN_IN_STEPS[0]?.[1] ?? { url: '', finished: false, ok: false } };
  // an active flow makes the page ask again every 2 s: a reload cancels a request still being answered
  const inflight = new Set<Promise<void>>();
  let reloading = false;
  const serve = async (route: Route) => {
    try {
      const res = await route.fetch();
      const body = (await res.json()) as { connectors: unknown[] };
      body.connectors.push({
        key: 'sentry',
        name: 'Sentry',
        what: 'Errors',
        added: true,
        custom: false,
        ready: now.flow.ok,
        flow: { active: !now.flow.finished, screen: SIGN_IN_SCREEN, ...now.flow },
      });
      await route.fulfill({ response: res, json: body });
    } catch (error) {
      // only our own reload may cancel an answer; any other failure is a real one
      if (!reloading) throw error;
    }
  };
  await asksAll(page);
  await page.route(/\/api\/agents\/admin\/accounts$/, (route) => {
    const task: Promise<void> = serve(route).finally(() => inflight.delete(task));
    inflight.add(task);
    return task;
  });
  await page.goto('/agents/admin/accounts');
  await settled(page);
  const row = group(page, /^Connectors/)
    .getByRole('listitem')
    .filter({ hasText: 'Sentry' });
  return {
    // A finished one is no longer under way, so its row opens nothing: the sheet is opened under way, then it finishes.
    async show(flow: typeof now.flow) {
      now.flow = flow.finished ? (SIGN_IN_STEPS[0]?.[1] ?? flow) : flow;
      reloading = true;
      await page.reload();
      // answers the reload cancelled have ended by now, so a later failure is not hidden
      await Promise.all(inflight);
      reloading = false;
      await settled(page);
      await row.click();
      const sheet = await opened(page.getByRole('dialog', { name: 'Sign in to Sentry' }));
      if (flow.finished) {
        now.flow = flow;
        await expect(row).toContainText(flow.ok ? 'Ready' : 'Signed out', { timeout: 10_000 });
        await expect(row).not.toContainText('Signing in');
      }
      return sheet;
    },
    /** Before the test ends: the page may still be asking, and an answer after the end has nowhere to go. */
    end: () => page.unrouteAll({ behavior: 'ignoreErrors' }),
    async close(sheet: Locator) {
      await sheet
        .getByRole('button', { name: /^(Close|Cancel sign-in)$/ })
        .last()
        .click();
      await sheetsSettled(page);
    },
  };
}

async function expectSignInSteps(sheet: Locator, state: string) {
  const outcome = {
    link: sheet.getByRole('link', { name: /^Open Sentry sign-in/ }),
    waiting: sheet.getByText('Waiting for the sign-in link…'),
    paste: sheet.getByText(/^2 · Paste the address/),
  };
  if (state === 'waiting' || state === 'link') {
    await expect(state === 'link' ? outcome.link : outcome.waiting).toBeVisible();
    await expect(state === 'link' ? outcome.waiting : outcome.link).toHaveCount(0);
    await expect(outcome.paste).toBeVisible();
    return;
  }
  await expect(
    sheet.getByText(state === 'finished-ok' ? 'Signed in, for Claude and Codex' : /ended without success/),
  ).toBeVisible();
  for (const hidden of Object.values(outcome)) await expect(hidden).toHaveCount(0);
  await expect(sheet.getByRole('button', { name: 'Close' }).last()).toBeVisible();
}

test('a connector’s sign-in sheet: waiting, the link, then only the result once it finished (intercepted) @one-theme', async ({
  page,
}, info) => {
  test.skip(isPhone(info));
  await guard(page);
  const signIns = await connectorSignIns(page);
  for (const [state, flow] of SIGN_IN_STEPS) {
    const sheet = await signIns.show(flow);
    await expectSignInSteps(sheet, state);
    if (shots) {
      await page.setViewportSize({ width: 1440, height: 1000 });
      await still(sheet);
      await page.screenshot({ path: shotName(info, `/agents/admin/accounts#connector-sign-in-${state}-1440`) });
    }
    await signIns.close(sheet);
  }
  await signIns.end();
});

test('a connector’s sign-in sheet on a phone at 390 and 320: every state fits @phone', async ({ page }, info) => {
  test.skip(!isPhone(info));
  const errors = await guard(page);
  const signIns = await connectorSignIns(page);
  for (const [state, flow] of SIGN_IN_STEPS) {
    const sheet = await signIns.show(flow);
    await expectSignInSteps(sheet, state);
    for (const width of [390, 320]) {
      await page.setViewportSize({ width, height: 700 });
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      if (shots) {
        await still(sheet);
        await page.screenshot({ path: shotName(info, `/agents/admin/accounts#connector-sign-in-${state}-${width}`) });
      }
    }
    await page.setViewportSize({ width: 390, height: 700 });
    await signIns.close(sheet);
  }
  await signIns.end();
  expect(errors).toEqual([]);
});

// the sheet's pages, as the hub answers them (the throwaway hub has no relay address of its own)
const RELAY = 'https://relay.example.com';
// the PowerShell command's arguments, a line each (a backtick continues the command), as the sheet's text reads
const POWERSHELL_ARGS = `-Hub ${RELAY} \` -Agent admin \` -Code ABCD-2345`;
const NO_RELAY = { relay: '', pairing: null, computer: null };
const WAITING = { relay: RELAY, pairing: { code: 'ABCD-2345', expiresMs: Date.now() + 900_000 }, computer: null };
const EXPIRED = { ...WAITING, pairing: { code: 'ABCD-2345', expiresMs: Date.now() - 30_000 } };
const COMPUTER = {
  name: 'laptop',
  address: `${RELAY}/local/0123456789abcdef/mcp`,
  token: 'ab'.repeat(32),
  online: true,
  seenMs: Date.now() - 4000,
  why: '',
};
const CONNECTED = { relay: RELAY, pairing: null, computer: COMPUTER };
const OFFLINE = { ...CONNECTED, computer: { ...COMPUTER, online: false, seenMs: Date.now() - 7_200_000 } };
const UNREACHABLE = {
  ...CONNECTED,
  computer: { ...COMPUTER, why: 'nothing answers at the tunnel: connection refused' },
};

async function sheetAnswers(page: Page, answer: () => unknown) {
  await page.route(/\/api\/agents\/admin\/computer$/, (route) => route.fulfill({ json: answer() }));
}

test('connect your computer: the command, then connected with the connector, offline, unreachable and not set up (intercepted) @one-theme', async ({
  page,
}, info) => {
  await guard(page);
  let answer: unknown = WAITING;
  await sheetAnswers(page, () => answer);
  const token = { added: true, custom: true, token: true };
  await asksAll(page);
  await page.route(/\/api\/agents\/admin\/accounts$/, async (route) => {
    const res = await route.fetch();
    const body = (await res.json()) as { connectors: unknown[] };
    body.connectors.push(
      { ...token, key: 'laptop', name: 'laptop', what: 'laptop.example.com', ready: true, offline: false },
      { ...token, key: 'desk', name: 'desk', what: '192.168.1.20:8000', ready: false, offline: true },
    );
    await route.fulfill({ response: res, json: body });
  });
  const posted: unknown[] = [];
  await page.route(/\/api\/agents\/admin\/accounts\/act$/, (route) => {
    posted.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true, message: '' } });
  });
  await page.goto('/agents/admin/accounts');
  await settled(page);
  const connectors = group(page, /^Connectors/);
  await expect(connectors.getByRole('listitem').filter({ hasText: 'laptop' })).toContainText('Ready');
  await expect(connectors.getByRole('listitem').filter({ hasText: 'desk' })).toContainText('Offline');
  await connectors.getByRole('button', { name: /^Connect your computer/ }).click();
  const sheet = await opened(page.getByRole('dialog', { name: 'Connect your computer' }));
  const shoot = async (state: string) => {
    if (!shots) return;
    await page.setViewportSize({ width: 1440, height: 1000 });
    await still(sheet);
    await page.screenshot({ path: shotName(info, `/agents/admin/accounts#connect-computer-${state}-1440`) });
  };
  // waiting: one command with everything in it, for each system
  await sheet.getByRole('radio', { name: 'Linux' }).click();
  await expect(sheet).toContainText(`install.sh | sh -s -- --hub ${RELAY} --agent admin --code ABCD-2345`);
  await expect(sheet).toContainText('Waiting for your computer…');
  await shoot('waiting');
  await sheet.getByRole('radio', { name: 'Windows' }).click();
  await expect(sheet).toContainText(POWERSHELL_ARGS);
  await shoot('waiting-windows');
  // the computer runs it: the sheet flips on its own
  answer = CONNECTED;
  await expect(sheet).toContainText('Connected', { timeout: 15_000 });
  await expect(sheet).toContainText(COMPUTER.address);
  await expect(sheet).toContainText(COMPUTER.token);
  await shoot('connected');
  await sheet.getByRole('button', { name: /^Add to admin/ }).click();
  await expect
    .poll(() => posted)
    .toContainEqual({ action: 'mcp-custom', name: 'laptop', url: COMPUTER.address, token: COMPUTER.token });
  // a connected sheet looks again every 10 s or more: each of the next states loads the page afresh
  const show = async (next: unknown, text: string, state: string) => {
    answer = next;
    await page.reload();
    await settled(page);
    await connectors.getByRole('button', { name: /^Connect your computer/ }).click();
    await expect(await opened(page.getByRole('dialog', { name: 'Connect your computer' }))).toContainText(text);
    await shoot(state);
  };
  await show(OFFLINE, 'It reconnects by itself', 'offline');
  await show(UNREACHABLE, 'nothing answers at the tunnel', 'unreachable');
  await show(EXPIRED, 'That code expired', 'expired');
  await show(NO_RELAY, 'Not set up on this hub yet', 'empty');
});

// one page at both phone widths: resized, not loaded again
test('connect your computer on a phone at 390 and 320: every state fits, nothing sideways @phone', async ({
  page,
}, info) => {
  test.skip(!isPhone(info));
  const errors = await guard(page);
  let answer: unknown = WAITING;
  await sheetAnswers(page, () => answer);
  await page.setViewportSize({ width: 390, height: 700 });
  await page.goto('/agents/admin/accounts');
  await settled(page);
  await group(page, /^Connectors/)
    .getByRole('button', { name: /^Connect your computer/ })
    .tap();
  let sheet = await opened(page.getByRole('dialog', { name: 'Connect your computer' }));
  await sheet.getByRole('radio', { name: 'macOS' }).tap();
  // the whole command shows, wrapped: nothing of it is out of sight sideways
  const command = sheet.locator('pre[aria-label="Run this in a terminal"]');
  await expect(command).toContainText(`install.sh | sh -s -- --hub ${RELAY} --agent admin --code ABCD-2345`);
  const fits = async (width: number, state: string) => {
    await page.setViewportSize({ width, height: 700 });
    for (const pre of await sheet.locator('pre').all()) {
      expect(await pre.evaluate((el) => el.scrollWidth <= el.clientWidth)).toBe(true);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    if (shots) {
      await still(sheet);
      await page.screenshot({ path: shotName(info, `/agents/admin/accounts#connect-computer-${state}-${width}`) });
    }
  };
  for (const width of [390, 320]) await fits(width, 'waiting');
  // the PowerShell command wraps too, whole
  await sheet.getByRole('radio', { name: 'Windows' }).tap();
  await expect(sheet.locator('pre[aria-label="Run this in PowerShell"]')).toContainText(POWERSHELL_ARGS);
  for (const width of [390, 320]) await fits(width, 'waiting-windows');
  for (const [state, next, text] of [
    ['connected', CONNECTED, COMPUTER.token],
    ['offline', OFFLINE, 'It reconnects by itself'],
    ['unreachable', UNREACHABLE, 'nothing answers at the tunnel'],
    ['expired', EXPIRED, 'That code expired'],
    ['empty', NO_RELAY, 'Not set up on this hub yet'],
  ] as const) {
    // a connected sheet looks again every 10 s or more: each state loads the page afresh
    answer = next;
    await page.reload();
    await settled(page);
    await group(page, /^Connectors/)
      .getByRole('button', { name: /^Connect your computer/ })
      .tap();
    sheet = await opened(page.getByRole('dialog', { name: 'Connect your computer' }));
    await expect(sheet).toContainText(text);
    for (const width of [390, 320]) await fits(width, state);
  }
  expect(errors).toEqual([]);
});

// the add form's fields ride the keyboard (the computer sheet has no field to type in)
test('the MCP server form on a phone at 320 and 390 rides the keyboard: its fields and Add stay in sight @phone @keyboard', async ({
  page,
}, info) => {
  test.skip(!isPhone(info));
  const errors = await guard(page);
  await fakeKeyboard(page);
  await page.setViewportSize({ width: 320, height: 700 });
  await page.goto('/agents/admin/accounts');
  await settled(page);
  await group(page, /^Connectors/)
    .getByRole('button', { name: /^Add any MCP server/ })
    .tap();
  // visible, not opened(): WebKit keeps a sheet open from the first render in its starting style for seconds after it
  // is in place, and the sheet's own position is what the checks below wait on
  const form = page.getByRole('dialog', { name: 'MCP server', exact: true });
  await expect(form).toBeVisible();
  await form.getByRole('textbox', { name: 'Address' }).focus();
  for (const width of [320, 390]) {
    await page.setViewportSize({ width, height: 700 });
    await keyboard(page, 300);
    // the whole sheet, its fields and its Add sit above the keyboard
    await expect.poll(async () => bottom(await form.boundingBox())).toBeLessThanOrEqual(700 - 300);
    // it can still be gliding up to its place: the keyboard met it while it opened
    await atRest(form);
    for (const part of [
      form.getByRole('button', { name: 'Add' }),
      form.getByRole('textbox', { name: 'Name' }),
      form.getByRole('textbox', { name: 'Address' }),
      form.getByLabel('Token'),
    ]) {
      const box = await part.boundingBox();
      expect(box?.y).toBeGreaterThanOrEqual(0);
      expect(bottom(box)).toBeLessThanOrEqual(700 - 300);
    }
    if (shots) {
      await still(form);
      await page.screenshot({ path: shotName(info, `/agents/admin/accounts#connect-computer-form-${width}`) });
    }
  }
  expect(errors).toEqual([]);
});

test('pair the T3 app: a name, then a QR code and link that expires; or why it cannot (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  let answer: Record<string, unknown> = {
    available: true,
    kind: 'app',
    url: 'https://admin-t3.example.com/pair#token=t',
    expires: new Date(Date.now() + 600_000).toISOString(),
    id: 'p',
  };
  const asked: unknown[] = [];
  await page.route(/\/api\/agents\/admin\/pair$/, (route) => {
    asked.push(route.request().postDataJSON());
    return route.fulfill({ json: { ok: true, message: answer } });
  });
  await page.goto('/agents/admin');
  await settled(page);
  await group(page, 'Settings')
    .getByRole('link', { name: /^Devices/ })
    .click();
  await expect(page).toHaveURL(/\/agents\/admin#devices$/);
  await expect(page.getByRole('main')).toContainText('iPhone');
  await page.getByRole('main').getByRole('button', { name: 'Pair the T3 app' }).click();
  const naming = await opened(page.getByRole('dialog', { name: 'Pair the T3 app' }));
  await naming.getByRole('textbox', { name: 'Device name' }).fill('Laptop');
  await naming.getByRole('button', { name: 'Make a code' }).click();
  await expect.poll(() => asked).toEqual([expect.objectContaining({ kind: 'app', label: 'Laptop' })]);
  const code = page.getByRole('dialog', { name: 'Pairing code' });
  await expect(code.getByRole('img', { name: 'Pairing code for the T3 app' })).toBeVisible();
  await expect(code).toContainText(/Expires in \d+ min/);
  await page.keyboard.press('Escape');
  await expect(code).toBeHidden();
  answer = { available: false, reason: 'No pair_domain on this cluster.' };
  await page.getByRole('main').getByRole('button', { name: 'Pair the T3 app' }).click();
  await (await opened(naming)).getByRole('button', { name: 'Make a code' }).click();
  await expect(
    page.locator('[data-slot="toast"]').filter({ hasText: 'No pair_domain on this cluster.' }),
  ).toBeVisible();
});

test('onboarding: sign-in steps, Finish, then Open T3 signs this browser in (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  const finished: unknown[] = [];
  await page.route(/\/api\/agents\/sara\/onboarding\/finish$/, (route) => {
    finished.push(route.request().method());
    return route.fulfill({ json: { ok: true, message: '(test) finished' } });
  });
  // the hub's redirect, which pairs this browser on the way (its own tests: tests/hub/pairing/unit/t3open.test.ts)
  await page.route(/\/api\/agents\/sara\/t3$/, (route) => route.fulfill({ body: 'T3', contentType: 'text/plain' }));
  await page.goto('/agents/sara/onboarding');
  await settled(page);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Set up sara');
  await expect(group(page, '1 · Sign in to an AI · done')).toBeVisible();
  await expect(group(page, '2 · Connect your tools · done')).toBeVisible();
  await expect(group(page, '3 · GitHub · optional')).toBeVisible();
  await page.getByRole('button', { name: 'Finish setup' }).click();
  await expect.poll(() => finished).toEqual(['POST']);
  await asksAll(page);
  await page.route(/\/api\/agents\/sara\/accounts$/, async (route) => {
    const response = await route.fetch();
    const json = (await response.json()) as { onboarding: { done: boolean } };
    json.onboarding.done = true;
    await route.fulfill({ response, json });
  });
  await page.reload();
  await settled(page);
  await page.getByRole('button', { name: 'Open T3' }).click();
  await expect(page).toHaveURL(/\/api\/agents\/sara\/t3$/);
});

test('the host agent: a card of its own above the people’s agents, never counted among them (intercepted) @one-theme', async ({
  page,
}, info) => {
  await guard(page);
  const chat = await withHostAgent(page);
  await page.goto('/agents');
  await settled(page);
  const main = page.getByRole('main');
  const host = main.getByRole('region', { name: 'Host agent' });
  await expect(host).toContainText('Root on this machine · manages agentlab');
  await expect(host.locator('[data-mark="host"]')).toBeVisible();
  await page.context().route(chat, (route) => route.fulfill({ body: 'T3', contentType: 'text/plain' }));
  const tab = page.waitForEvent('popup');
  await host.getByRole('button', { name: 'Chat' }).click();
  await expect(await tab).toHaveURL(chat);
  // the people's agents below it, counted without it
  await expect(main.getByText('3 of 3 agents online')).toBeVisible();
  await expect(group(page, 'Yours').getByRole('link', { name: /^admin/ })).toBeVisible();
  await expect(main.getByRole('list', { name: 'Host' })).toHaveCount(0);
  if (shots) await page.screenshot({ path: shotName(info, '/agents_host'), fullPage: true });
  await host.getByRole('link', { name: /^Host agent/ }).click();
  await expect(page).toHaveURL(/\/agents\/host$/);
});

test('the host agent’s page: chat and pair, admins only, none of a container agent’s parts (intercepted) @one-theme', async ({
  page,
}, info) => {
  await guard(page);
  const chat = await withHostAgent(page);
  await page.goto('/agents/host');
  await settled(page);
  const main = page.getByRole('main');
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('Host agent');
  await expect(main.getByText('Admins only · on this machine')).toBeVisible();
  await expect(main.locator('header [data-mark="host"]')).toBeVisible();
  const open = main.getByRole('navigation', { name: 'Open' });
  await expect(open.getByRole('button')).toHaveText(['Chat']);
  await expect(open.getByRole('link')).toHaveText(['Pair']);
  await page.context().route(chat, (route) => route.fulfill({ body: 'T3', contentType: 'text/plain' }));
  const tab = page.waitForEvent('popup');
  await open.getByRole('button', { name: 'Chat' }).click();
  await expect(await tab).toHaveURL(chat);
  const settings = group(page, 'Settings');
  await expect(settings.getByRole('link')).toHaveText([
    /^Sign-ins/,
    /^Devices/,
    /^Usage-limit restarts/,
    /^Memory.*of this machine/,
    /^Jobs\s*Its chats’ restarts/,
  ]);
  await expect(settings).toContainText('[host_agent] in cluster.toml');
  for (const gone of [/^Terminal/, /^Files/, /^Browser/, /^Containers/, /^Config/, /Docket/, /companion/i])
    await expect(main.getByRole('link', { name: gone })).toHaveCount(0);
  await expect(main.getByRole('list', { name: 'Companions' })).toHaveCount(0);
  await expect(main.getByRole('button', { name: 'Restart agent' })).toHaveCount(0);
  await expect(settings.getByRole('link', { name: /^Jobs/ })).toHaveAttribute('href', '/jobs?where=agent%3Ahost');
  if (shots) await page.screenshot({ path: shotName(info, '/agents/host'), fullPage: true });
  // Pair opens the naming sheet at once
  await open.getByRole('link', { name: 'Pair' }).click();
  await expect(page).toHaveURL(/\/agents\/host\?pair#devices$/);
  await expect(page.getByRole('dialog', { name: 'Pair the T3 app' })).toBeVisible();
});

test('restart agent asks first (intercepted) @one-theme', async ({ page }) => {
  await guard(page);
  const asked: unknown[] = [];
  await page.route(/\/api\/agents\/admin\/restart$/, (route) => {
    asked.push(1);
    return route.fulfill({ json: { ok: true, message: '(test) restarting' } });
  });
  await page.goto('/agents/admin');
  await settled(page);
  await page.getByRole('main').getByRole('button', { name: 'Restart agent' }).click();
  const confirm = page.getByRole('alertdialog', { name: /^Restart admin\?/ });
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toBeHidden();
  expect(asked).toEqual([]);
});

test('a person sees only their own agents and companions @one-theme', async ({ browser, request }) => {
  const sara = { 'X-Agentlab-User': 'sara@example.com' };
  const nav = (await (await request.get('/api/nav', { headers: sara })).json()) as { agents: { name: string }[] };
  expect(nav.agents.map((a) => a.name)).toEqual(['sara', 'lab']);
  for (const path of [
    '/api/agents/admin',
    '/api/companions/scout',
    '/api/companions/scout/logs',
    '/api/services',
    '/api/secrets',
  ])
    expect((await request.get(path, { headers: sara })).status(), path).toBe(403);
  expect((await request.post('/api/agents/admin/pair', { headers: sara, data: { kind: 'browser' } })).status()).toBe(
    403,
  );
  const context = await browser.newContext({ extraHTTPHeaders: sara });
  const page = await context.newPage();
  await page.goto('/agents');
  await settled(page);
  const main = page.getByRole('main');
  // only their own agents: still under Yours
  await expect(group(page, 'Yours').getByRole('link', { name: /^sara/ })).toBeVisible();
  await expect(group(page, 'Yours').getByRole('link', { name: /^lab/ })).toBeVisible();
  await expect(main.getByRole('link', { name: /^admin/ })).toHaveCount(0);
  // System keeps the hub's look and their notifications; the machine's pages are the admin's
  await page.goto('/system');
  await settled(page);
  for (const machine of [/^Services/, /^Secrets/, /^Manage agents/, /^Configs/])
    await expect(main.getByRole('link', { name: machine })).toHaveCount(0);
  await page.goto('/agents/sara');
  await settled(page);
  await expect(group(page, 'Companions').getByRole('link')).toHaveCount(1);
  await expect(group(page, 'Companions').getByRole('link', { name: /^Helper/ })).toContainText('Telegram');
  await context.close();
});

test('an admin sees how someone else’s agent and companion are, never their insides @one-theme', async ({
  browser,
}) => {
  const context = await browser.newContext({ extraHTTPHeaders: { 'X-Agentlab-User': 'admin@example.com' } });
  const page = await context.newPage();
  const errors = await guard(page);
  await page.goto('/agents/sara');
  await settled(page);
  await expect(page.getByRole('heading', { level: 1 })).toHaveText('sara');
  const main = page.getByRole('main');
  for (const insides of [/Sign-ins/, /Devices/, /Set up/, /^(Chat|Terminal|Files|Browser)$/])
    await expect(main.getByRole('link', { name: insides })).toHaveCount(0);
  await expect(main.getByRole('button', { name: /Pair/ })).toHaveCount(0);
  await page.goto('/companions/helper');
  await settled(page);
  await expect(main.getByText(/for its owner/)).toBeVisible();
  for (const insides of [/^Settings/, /^Diagnostics/, /^Tasks/, /^Cases/])
    await expect(main.getByRole('link', { name: insides })).toHaveCount(0);
  expect(errors).toEqual([]);
  await context.close();
});

// PR watches: an agent's owner sees each watch as a card read from its machines, acts on it, and starts one.

// A watch's card, found by its PR's number and title: its groups (the PR, its claims, its issues, its activity).
const card = (page: Page, n: number) => page.getByRole('main').getByRole('group', { name: new RegExp(`^#${n} `) });

// A screenshot of the cards the redesign most changed: a watch mid-check (#6941), one held on its owner (#401 with Retry,
// #403 with its Allow), one with a fix to approve (#409), a fresh one (#395), and the finished ones.
async function cardShots(page: Page, info: TestInfo, tag: string) {
  const shot = (name: string, locator: Locator) =>
    locator.screenshot({ path: shotName(info, `/agents/admin#watch-${name}-${tag}`) });
  for (const [name, n] of [
    ['midcheck', 6941],
    ['held', 401],
    ['allow', 403],
    ['fix', 409],
    ['issue', 412],
    ['fresh', 395],
    ['limit', 411],
    ['traffic', 410],
  ] as const)
    await shot(name, card(page, n));
  await shot('finished', group(page, 'Finished'));
  await shot('batch-allow', group(page, 'Allow 2 watches?'));
  await shot('group', group(page, /^Watching together/));
}

// What a tap on a row opens: the dialog on a desktop, the sheet on a phone.
const detail = (page: Page) => page.getByRole('dialog');

test('PR watches: a card per PR on its way to production: a summary, claims and issues with a chip each, the activity', async ({
  page,
}, info) => {
  const errors = await guard(page);
  await page.goto('/agents/admin');
  await settled(page);
  const row = page.getByRole('main').getByRole('link', { name: /^PR watches/ });
  await expect(row).toContainText(/19 running: #412 .+ \+18 · 8 need you/);
  await row.click();
  await expect(page).toHaveURL(/\/agents\/admin#watches$/);
  await settled(page);
  // its way to production: each stage reached, the one it's at, and before the merge its review and checks
  const track = card(page, 400).getByRole('list', { name: '#400 on its way to production' });
  await expect(track.getByRole('listitem')).toHaveText([
    /^Open, done/,
    /^Merged, done/,
    /^In production, done/,
    /^Checking \(4\sh\), now, until /,
    /^Verdict, not yet/,
  ]);
  await expect(card(page, 396)).toContainText('changes asked · checks failing');
  // one summary line, then each claim and each new issue as one row with a chip: no paragraphs on the card
  await expect(card(page, 400)).toContainText('2 of 3 claims working · 1 unclear · no new issues');
  await expect(card(page, 400).getByRole('button', { name: /^Speeds up the board query\s*Working$/ })).toBeVisible();
  await expect(
    card(page, 400).getByRole('button', { name: /^Keeps the board loading for everyone\s*Confirmed$/ }),
  ).toBeVisible();
  await expect(
    card(page, 400).getByRole('button', { name: /^Serves repeat board loads from cache\s*Unclear$/ }),
  ).toBeVisible();
  // a usage limit holds its checks: the card says when they resume, and the window waits
  await expect(card(page, 411)).toContainText(/Waiting for the usage limit · resumes .+ · window extended to /);
  // past its window with claims only traffic can show, it waits for them, and the owner can stop it from there
  await expect(card(page, 410)).toContainText('Waiting for traffic on 2 claims · checks every 6 h');
  await expect(card(page, 410).getByRole('button', { name: /^Stop watching/ })).toBeVisible();
  await expect(
    card(page, 410).getByRole('button', { name: /^Sends a receipt to the gift recipient\s*Waiting for traffic$/ }),
  ).toBeVisible();
  await expect(card(page, 410)).toContainText('Set aside (can’t be checked from production)');
  await expect(card(page, 410)).toContainText('Set aside by you');
  // both set-aside rows are collapsed, and open and close the same way
  const asideRows = [
    {
      row: /^Set aside \(can’t be checked from production\)/,
      words: 'Can’t be checked from production: an email’s words can’t be seen in production logs',
    },
    { row: /^Set aside by you/, words: 'Set aside by you: the watch no longer waits for it' },
  ];
  for (const { words } of asideRows) await expect(card(page, 410)).not.toContainText(words);
  for (const { row, words } of asideRows) {
    await card(page, 410).getByRole('button', { name: row }).click();
    await expect(card(page, 410)).toContainText(words);
  }
  for (const { row, words } of asideRows) {
    await card(page, 410).getByRole('button', { name: row }).click();
    await expect(card(page, 410)).not.toContainText(words);
  }
  await expect(card(page, 400)).not.toContainText('p95 is 315 ms');
  await expect(card(page, 400)).not.toContainText('Checked in');
  await expect(card(page, 409)).toContainText(
    '0 of 1 claim working · 1 not working · no new issues · 1 fix to approve',
  );
  await expect(
    card(page, 409).getByRole('button', { name: /^Adds the gift card balance check\s*Not working$/ }),
  ).toBeVisible();
  await expect(
    card(page, 412).getByRole('button', { name: /^PaymentDeclined: card_token missing\s*Looking into it$/ }),
  ).toBeVisible();
  await expect(card(page, 412).getByRole('list', { name: /on its way/ })).toContainText('New issues');
  // the checks' settings in one line
  await expect(card(page, 400)).toContainText(/Checks every 15 min · next .+ · reads errors, logs/);
  await expect(card(page, 400)).not.toContainText('Also watching for');
  // the activity: checks that came out the same are one line; missed ones say why, with no separate counter
  await expect(card(page, 400).getByRole('button', { name: /^5 checks · all working\s*.+–.+/ })).toHaveCount(1);
  await expect(card(page, 401)).toContainText('3 checks missed · it asked for a tool it may not use: Bash');
  await expect(card(page, 401)).not.toContainText('3 missed');
  // what is next, said once in the header
  await expect(card(page, 400)).toContainText(/Checking.*next check .+ · until /);
  await expect(card(page, 401)).toContainText('on hold');
  await expect(card(page, 405).getByRole('link', { name: /^Sign in…/ })).toHaveAttribute(
    'href',
    '/agents/admin/accounts',
  );
  // a confirm shows the plan: what its checks read and a release call that isn't marked read-only, with its arguments
  await expect(card(page, 403)).toContainText(
    '#403’s watch needs your OK for a call that isn’t read-only. To see the release it calls deploys/run_query, which isn’t marked read-only, so it could change data. Its checks read errors, logs, metrics with only the read tools named below (allowed on their own), on a quick model, every 15 minutes at first. Allow?',
  );
  // and each connector's read tools by name, which the Allow covers
  await expect(card(page, 403)).toContainText('Reads logs');
  await expect(card(page, 403)).toContainText('count_events, describe_dataset, get_dataset_fields');
  await expect(card(page, 403)).toContainText('No read tools');
  await expect(card(page, 403).locator('code')).toContainText("deploys | where env == 'production' | top 5");
  await expect(card(page, 403).getByRole('button', { name: /^Allow/ })).toBeVisible();
  await expect(
    card(page, 403).getByRole('button', { name: /^Rewords the coupon email\s*Not observable$/ }),
  ).toBeVisible();
  await expect(card(page, 403)).not.toContainText('An email’s words');
  await expect(card(page, 402)).toContainText('I can’t see production for acme/shop');
  const finished = group(page, 'Finished');
  await expect(finished).toContainText('Verified · acme/shop · No new issues in 4 h after release');
  await expect(finished).toContainText('Partly verified');
  await expect(finished).toContainText('Didn’t work · acme/shop · 1 new issue since release');
  if (shots) {
    await page.screenshot({ path: shotName(info, '/agents/admin#watches'), fullPage: true });
    await cardShots(page, info, 'desktop');
  }
  // what each press sends names what the page showed (the reviewed commit, the calls' hash), which the hub signs
  const acted: unknown[] = [];
  await page.route(/\/api\/agents\/admin\/watches\/act$/, async (route) => {
    acted.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true, message: '(test) not sent' } });
  });
  // the fix waits on the owner: a merge goes to the agent at once, with 6 s to take it back
  await card(page, 409)
    .getByRole('button', { name: /^Merge the fix/ })
    .click();
  const undo = toast(page, 'Merging #415');
  await expect(undo).toBeVisible();
  await undo.getByRole('button', { name: 'Undo' }).click();
  await expect(toast(page, '(test) not sent')).toBeVisible();
  await card(page, 403)
    .getByRole('button', { name: /^Allow/ })
    .click();
  await expect.poll(() => acted.length).toBe(3);
  expect(acted).toEqual([
    expect.objectContaining({ action: 'merge', seen: 'c415' }),
    expect.objectContaining({ action: 'undo', seen: 'c415' }),
    expect.objectContaining({ action: 'confirm', seen: 'a403' }),
  ]);
  expect(errors).toEqual([]);
});

test('PR watches: PRs watched together are one group card with one Allow, and one stops alone (intercepted)', async ({
  page,
}, info) => {
  const errors = await guard(page);
  const acted: unknown[] = [];
  await page.route(/\/api\/agents\/admin\/watches\/act$/, async (route) => {
    acted.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true, message: '(test) not sent' } });
  });
  // tall, so one screenshot holds the whole page
  if (!isPhone(info)) await page.setViewportSize({ width: 1440, height: 2400 });
  await page.goto('/agents/admin#watches');
  await settled(page);
  // every PR watched at once, each with its own state, and the one check chat they share
  const together = group(page, /^Watching together · \d+$/);
  await expect(together).toContainText('#431 Round cart totals to the cent');
  await expect(together).toContainText('#432 Tax lines on the order email');
  await expect(together).toContainText('Check chat');
  await expect(together).toContainText('4 turns');
  // one Allow for the batch: what each PR reads, the PR left out and why
  const plan = group(page, 'Allow 2 watches?');
  await expect(plan).toContainText('#431 Round cart totals to the cent');
  await expect(plan).toContainText('#432 Tax lines on the order email');
  await expect(plan).toContainText('#434 Dark mode for the invoice');
  await expect(plan).toContainText('Left out of this Allow: nothing it could follow in production');
  if (shots) {
    await still(plan);
    await plan.screenshot({ path: shotName(info, '/agents/admin#watches-batch-allow') });
    await together.screenshot({ path: shotName(info, '/agents/admin#watches-group-card') });
    if (!isPhone(info)) await page.screenshot({ path: shotName(info, '/agents/admin#watches-together-1440') });
  }
  await plan.getByRole('button', { name: /^Allow all 2/ }).click();
  await expect.poll(() => acted.length).toBe(1);
  // one PR stops alone: the others keep going
  await together.getByRole('button', { name: '#431: actions' }).click();
  await menuItem(page, 'Stop watching').click();
  const one = page.getByRole('alertdialog', { name: /^Stop watching #431\?/ });
  await expect(one).toContainText('the other pull requests keep going');
  await one.getByRole('button', { name: 'Stop', exact: true }).click();
  await expect.poll(() => acted.length).toBe(2);
  // or all of the batch together
  await plan.getByRole('button', { name: /^Stop watching them all/ }).click();
  const all = page.getByRole('alertdialog', { name: /^Stop watching \d+ pull requests\?/ });
  await all.getByRole('button', { name: 'Stop all' }).click();
  await expect.poll(() => acted.length).toBe(3);
  expect(acted).toEqual([
    expect.objectContaining({ id: 'w-batch-a', action: 'confirm', seen: 'batch-seen-1' }),
    { id: 'w-batch-a', action: 'stop' },
    { id: 'w-batch-a', action: 'stop', all: true },
  ]);
  expect(errors).toEqual([]);
});

test('PR watches: a claim waiting for traffic is set aside from its sheet, and one set aside is put back (intercepted)', async ({
  page,
}, info) => {
  const errors = await guard(page);
  const acted: unknown[] = [];
  await page.route(/\/api\/agents\/admin\/watches\/act$/, async (route) => {
    acted.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true, message: '(test) not sent' } });
  });
  await page.goto('/agents/admin#watches');
  await settled(page);
  await card(page, 410)
    .getByRole('button', { name: /^Sends a receipt to the gift recipient/ })
    .click();
  const sheet = detail(page);
  await expect(sheet).toContainText(
    'No order with a gift flag has been placed yet · checks go on until traffic shows it',
  );
  await expect(sheet).toContainText('The watch stops waiting for it; you can put it back.');
  if (shots) {
    await still(sheet);
    await page.screenshot({ path: shotName(info, '/agents/admin#watches-claim-waiting') });
  }
  await sheet.getByRole('button', { name: 'Set aside', exact: true }).click();
  await expect.poll(() => acted.length).toBe(1);
  await page.keyboard.press('Escape');
  await expect(sheet).toBeHidden();
  await card(page, 410)
    .getByRole('button', { name: /^Set aside by you/ })
    .click();
  await card(page, 410)
    .getByRole('button', { name: /^Attaches the receipt as a PDF/ })
    .click();
  await expect(sheet).toContainText('Set aside by you: the watch no longer waits for it');
  if (shots) {
    await still(sheet);
    await page.screenshot({ path: shotName(info, '/agents/admin#watches-claim-aside') });
  }
  await sheet.getByRole('button', { name: 'Put it back' }).click();
  await expect.poll(() => acted.length).toBe(2);
  expect(acted).toEqual([
    { id: 'w-traffic', action: 'aside', claim: 'receipt-gift' },
    { id: 'w-traffic', action: 'aside', claim: 'receipt-pdf', undo: true },
  ]);
  expect(errors).toEqual([]);
});

test('PR watches: several pull requests, one a line, start together (intercepted) @one-theme', async ({
  page,
}, info) => {
  const errors = await guard(page);
  const started: unknown[] = [];
  await page.route(/\/api\/agents\/admin\/watches\/start$/, async (route) => {
    started.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true, message: 'Watching 2 pull requests to production.' } });
  });
  await page.goto('/agents/admin#watches');
  await settled(page);
  await page.getByRole('main').getByRole('button', { name: 'Watch a PR…' }).click();
  const sheet = await opened(page.getByRole('dialog', { name: 'Watch', exact: true }));
  await expect(sheet.getByRole('button', { name: 'Watch', exact: true })).toBeDisabled();
  const field = sheet.getByRole('textbox', { name: 'Pull requests' });
  // a line that is no PR link is named, and holds Watch back
  await field.fill('acme/shop#440\nnot a link');
  await expect(sheet.getByText('Line 2 isn’t a PR link.')).toBeVisible();
  await expect(sheet.getByRole('button', { name: 'Watch', exact: true })).toBeDisabled();
  // a repository with its own window starts on it
  await field.fill('acme/api#5');
  await expect(sheet.getByRole('radio', { name: /^12/ })).toBeChecked();
  await field.fill('https://github.com/acme/shop/pull/440\nacme/shop#441');
  await expect(sheet.getByRole('radio', { name: /^4/ })).toBeChecked();
  await sheet.getByRole('radio', { name: /^24/ }).click({ force: true });
  if (shots) await page.screenshot({ path: shotName(info, '/agents/admin#watches-start-several') });
  await sheet.getByRole('button', { name: 'Watch', exact: true }).click();
  await expect
    .poll(() => started)
    .toEqual([{ prs: ['https://github.com/acme/shop/pull/440', 'acme/shop#441'], hours: 24 }]);
  await expect(toast(page, 'Watching 2 pull requests')).toBeVisible();
  expect(errors).toEqual([]);
});

for (const width of [390, 320])
  test(`PR watches on a phone at ${width}: the start sheet with several pull requests rides the keyboard @phone @keyboard`, async ({
    page,
  }, info) => {
    test.skip(!isPhone(info));
    const errors = await guard(page);
    await fakeKeyboard(page);
    await page.setViewportSize({ width, height: 700 });
    await page.goto('/agents/admin#watches');
    await settled(page);
    await page.getByRole('main').getByRole('button', { name: 'Watch a PR…' }).tap();
    const sheet = page.getByRole('dialog', { name: 'Watch', exact: true });
    await expect(sheet).toBeVisible();
    const field = sheet.getByRole('textbox', { name: 'Pull requests' });
    await field.fill('https://github.com/acme/shop/pull/440\nacme/shop#441\nacme/shop#442');
    await field.focus();
    await keyboard(page, 300);
    // the field and its Watch button sit above the keyboard
    await expect.poll(async () => bottom(await sheet.boundingBox())).toBeLessThanOrEqual(700 - 300);
    // it can still be gliding up to its place: the keyboard met it while it opened
    await atRest(sheet);
    for (const part of [sheet.getByRole('button', { name: 'Watch', exact: true }), field]) {
      const box = await part.boundingBox();
      expect(box?.y).toBeGreaterThanOrEqual(0);
      expect(bottom(box)).toBeLessThanOrEqual(700 - 300);
    }
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    if (shots) {
      await still(sheet);
      await page.screenshot({ path: shotName(info, `/agents/admin#watches-start-several-${width}`) });
    }
    expect(errors).toEqual([]);
  });

test('PR watches: a tap opens the full words behind a claim, an issue, a line of the activity and the checks', async ({
  page,
}, info) => {
  const errors = await guard(page);
  // the fixture hub has no T3 to link: give each watch's chats a link
  await asksAll(page);
  await page.route(/\/api\/agents\/admin\/watches$/, async (route) => {
    const response = await route.fetch();
    const body = (await response.json()) as { watches: { link: string; checks: { link: string } }[] };
    for (const w of body.watches)
      [w.link, w.checks.link] = ['https://t3.example.com/watch', 'https://t3.example.com/check'];
    await route.fulfill({ response, json: body });
  });
  await page.goto('/agents/admin#watches');
  await settled(page);
  const busy = card(page, 6941);
  await expect(busy).toContainText('3 of 3 claims working · 3 new issues');
  await expect(busy).toContainText(/New issue.*Looking into NODE-API-208.* · next check /);
  // an issue's chip says where it is; a triage is that issue's chip, never a row of its own
  await expect(busy.getByRole('button', { name: /^NODE-API-208.*Looking into it$/ })).toBeVisible();
  await expect(busy.getByRole('button', { name: /^RangeError.*Ours: fixing$/ })).toBeVisible();
  await expect(busy.getByRole('button', { name: /^TimeoutError.*Noise$/ })).toBeVisible();
  await expect(busy.getByRole('button', { name: /^ECONNRESET.*Not ours$/ })).toBeVisible();
  await expect(busy.getByRole('button', { name: /^Slow query.*New$/ })).toBeVisible();
  await expect(busy.getByText('Looking into it')).toHaveCount(1);
  // the latest few of the activity, one line an event, the time ago at its end; the rest behind Show all
  const lines = busy.getByRole('list').last().getByRole('button');
  const few = await lines.count();
  await expect(busy.getByRole('button', { name: /^Looking into NODE-API-208.*\s\d+m$/ })).toBeVisible();
  await expect(busy.getByRole('button', { name: /^Opened the fix PR #6950\s*\d+m$/ })).toBeVisible();
  await expect(busy).not.toContainText('https://');
  await busy.getByRole('button', { name: /^Show all \d+$/ }).click();
  expect(await lines.count()).toBeGreaterThan(few);
  // checks that came out the same are one line, which opens to them
  await expect(
    busy.getByRole('button', { name: /^2 checks missed · the check chat did not answer in time/ }),
  ).toBeVisible();
  await expect(busy.getByRole('button', { name: /^3 checks · 2 working, 1 unclear\s*.+–.+/ })).toBeVisible();
  const quiet = busy.getByRole('button', { name: /^Check: 3 working\s/ });
  await expect(quiet).toHaveCount(0);
  await busy.getByRole('button', { name: /^4 checks · all working/ }).click();
  await expect(quiet).toHaveCount(4);
  await busy.getByRole('button', { name: /^4 checks · all working/ }).click();
  await expect(quiet).toHaveCount(0);
  await expect(
    busy.getByRole('button', { name: /^You approved reading Axiom, Sentry, treemap for #6941/ }),
  ).toBeVisible();
  await expect(busy.getByRole('button', { name: /^In production: v3\.183\.5/ })).toBeVisible();
  await expect(busy.getByRole('button', { name: /^Extended it by 2 h: still unsure about/ })).toBeVisible();
  await expect(
    busy.getByRole('button', { name: /^Confirmed: Serves cached treemaps without stale data/ }),
  ).toBeVisible();
  // a claim: the check's why, its method and its evidence links
  await busy.getByRole('button', { name: /^Speeds up the treemap query/ }).click();
  const claim = await opened(detail(page));
  await expect(claim).toContainText('p95 is 210 ms since release, against 640 ms the day before');
  await expect(claim).toContainText('Axiom: p95 of treemap_query_ms where path == "/api/treemap" per hour');
  await expect(claim.getByRole('link', { name: 'treemap_query_ms | p95 by hour' })).toHaveAttribute(
    'href',
    /logs\.example\.com/,
  );
  if (shots) await page.screenshot({ path: shotName(info, '/agents/admin#watches-detail') });
  await claim
    .getByRole('button', { name: 'Close' })
    .or(claim.getByRole('button', { name: 'Done' }))
    .first()
    .click();
  await expect(detail(page)).toBeHidden();
  // an issue: what the check saw, the model that looked into it, its fix and evidence
  await busy.getByRole('button', { name: /^RangeError.*Ours: fixing$/ }).click();
  const issue = await opened(detail(page));
  await expect(issue).toContainText('raised 6 times since the cache warmed up');
  await expect(issue).toContainText('Opus 4.5');
  await expect(issue).toContainText('Fix opened');
  await expect(issue.getByRole('link', { name: /#6950/ })).toHaveAttribute('href', /pull\/6950$/);
  await issue
    .getByRole('button', { name: 'Close' })
    .or(issue.getByRole('button', { name: 'Done' }))
    .first()
    .click();
  await expect(detail(page)).toBeHidden();
  // the checks' settings: the schedule, the model, what is read by tool and what else is watched for
  await busy.getByRole('button', { name: /^Checks every 15 min/ }).click();
  const checks = await opened(detail(page));
  await expect(checks).toContainText('Haiku 4.5');
  await expect(checks).toContainText('Also watching for');
  await expect(checks).toContainText('New checkout errors');
  await expect(checks.getByRole('button', { name: 'Open the check chat' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('PR watches: none yet says what a watch is and how to start one @one-theme', async ({ page }, info) => {
  const errors = await guard(page);
  await asksAll(page);
  await page.route(/\/api\/agents\/admin\/watches$/, (route) =>
    route.fulfill({ json: { watches: [], connectors: [], repoHours: {}, waiting: 0 } }),
  );
  await page.goto('/agents/admin#watches');
  await settled(page);
  await expect(page.getByRole('main').getByText('No PR watches yet')).toBeVisible();
  await expect(page.getByRole('main').getByRole('button', { name: 'Watch a PR…' })).toBeVisible();
  if (shots) await page.screenshot({ path: shotName(info, '/agents/admin#watches-empty'), fullPage: true });
  expect(errors).toEqual([]);
});

for (const width of [390, 320])
  test(`PR watches on a phone at ${width}: the cards fit, the sheets ride the keyboard @phone @keyboard`, async ({
    page,
  }, info) => {
    test.skip(!isPhone(info));
    const errors = await guard(page);
    await page.setViewportSize({ width, height: 700 });
    await page.goto('/agents/admin#watches');
    await settled(page);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    if (shots) {
      await page.screenshot({ path: shotName(info, `/agents/admin#watches-${width}`), fullPage: true });
      await cardShots(page, info, String(width));
    }
    // a tap on a claim opens the sheet with its full words
    await card(page, 6941)
      .getByRole('button', { name: /^Speeds up the treemap query/ })
      .tap();
    const claim = await opened(detail(page));
    await expect(claim).toContainText('p95 is 210 ms since release');
    if (shots) await page.screenshot({ path: shotName(info, `/agents/admin#watches-detail-${width}`) });
    await claim.getByRole('button', { name: 'Done' }).tap();
    await expect(claim).toBeHidden();
    await page.getByRole('main').getByRole('button', { name: 'Watch a PR…' }).tap();
    const start = await opened(page.getByRole('dialog', { name: 'Watch', exact: true }));
    await start.getByRole('textbox', { name: 'Pull request' }).fill('https://github.com/acme/shop/pull/420');
    // the sheet holds the focus over the tab bar (the shell moves the bar aside once a real keyboard is up)
    await expect(start.getByRole('textbox', { name: 'Pull request' })).toBeFocused();
    await expect(page.getByRole('navigation', { name: 'Places' })).toHaveAttribute('inert', '');
    if (shots) await page.screenshot({ path: shotName(info, `/agents/admin#watches-start-${width}`) });
    await start.getByRole('button', { name: 'Watch', exact: true }).tap();
    await expect(start).toBeHidden();
    await card(page, 402)
      .getByRole('button', { name: /^Tell me how…/ })
      .tap();
    const answer = await opened(page.getByRole('dialog', { name: 'How do you check it?' }));
    await answer.getByRole('textbox', { name: 'How you check production' }).fill('The API errors board');
    if (shots) await page.screenshot({ path: shotName(info, `/agents/admin#watches-answer-${width}`) });
    expect(errors).toEqual([]);
  });

test('a pull request is watched after release from its menu @one-theme', async ({ page }) => {
  const errors = await guard(page);
  const asked: unknown[] = [];
  await page.route(/\/api\/agents\/admin\/watches\/start$/, async (route) => {
    asked.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true, message: 'Watching example/app#13 to production, then 4 h of checks.' } });
  });
  await page.goto('/companions/scout/pulls');
  await settled(page);
  await page.getByRole('main').getByRole('button', { name: '#13: actions' }).click();
  await menuItem(page, 'Watch to production').click();
  await expect(toast(page, 'Watching example/app#13')).toBeVisible();
  expect(asked).toEqual([{ pr: expect.stringContaining('/pull/13') }]);
  expect(errors).toEqual([]);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});
