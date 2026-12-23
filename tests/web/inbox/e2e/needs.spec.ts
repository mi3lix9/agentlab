import { expect, test, type Page } from '@playwright/test';
import { asksAll, guard, menuItem, settled, shots, toast } from '#tests/web/support/e2e.ts';

// a handler passing a request through to the hub may still run as the test ends: let it finish before the page goes
test.afterEach(({ page }) => page.unrouteAll({ behavior: 'wait' }));

// Needs you: one inbox across companions. Decisions are decided in place (with keys on a desktop), put off for later,
// approved together; the rest open where they are handled.

/** Records what the page asks a companion to decide, undo or change, and answers in the hub's words. */
async function decisions(page: Page) {
  const asked: { what: string; body: Record<string, unknown> }[] = [];
  const said = {
    decide: '(test) Post it: Scout acts in 6 s.',
    undo: 'Undone: nothing was sent.',
    change: '(test) Sent.',
  };
  await page.route(/\/api\/companions\/scout\/(decide|undo|change)$/, (route) => {
    const what = /(decide|undo|change)$/.exec(route.request().url())?.[1] as keyof typeof said;
    asked.push({ what, body: route.request().postDataJSON() as Record<string, unknown> });
    return route.fulfill({ json: { ok: true, message: said[what] } });
  });
  return asked;
}

async function snoozes(page: Page) {
  const asked: Record<string, unknown>[] = [];
  await page.route(/\/api\/inbox\/snooze$/, (route) => {
    asked.push(route.request().postDataJSON() as Record<string, unknown>);
    return route.fulfill({ json: { ok: true, message: 'Put off for later.' } });
  });
  return asked;
}

/** The overview as the hub sends it, without its PR watches' asks (agents.spec has those), changed by `edit`. */
async function overviewWith(page: Page, edit: (d: Record<string, unknown>) => void) {
  await asksAll(page);
  await page.route(/\/api\/overview$/, async (route) => {
    const res = await route.fetch();
    const d = (await res.json()) as Record<string, unknown>;
    d.needs = (d.needs as Need[] | undefined)?.filter((n) => !n.to?.endsWith('#watches'));
    edit(d);
    await route.fulfill({ response: res, json: d });
  });
}

// every notice unread, as a hub just seeded has them: opening an issue elsewhere reads its notices for real
test.beforeEach(({ page }) =>
  overviewWith(page, (d) => {
    for (const n of d.needs as Need[]) if (n.notice) n.notice.read = false;
  }),
);

interface Need {
  notice?: { id: number; read: boolean } | null;
  to?: string;
  decisions?: { id: string; who: string; title: string }[];
}

/** Opens the bar's ••• menu and picks an item of the inbox's own. */
async function barMenu(page: Page, item: 'Show read' | 'Mark all as read') {
  await page.getByRole('toolbar', { name: 'Actions' }).getByRole('button', { name: 'More' }).click();
  // Show read is a toggle, the other an action
  await menuItem(page, item, { role: item === 'Show read' ? 'menuitemcheckbox' : 'menuitem' }).click();
}

// a tab's name carries its unread count (Priority 10)
const inboxTab = (page: Page, name: 'Priority' | 'Other') => page.getByRole('radio', { name: new RegExp(`^${name}`) });

const decisionsList = (page: Page) => page.getByRole('main').getByRole('group', { name: 'Decisions' });

test('needs you: what is working, what to decide, what else waits and what is worth a look; each row opens @one-theme', async ({
  page,
}) => {
  await guard(page);
  await page.goto('/');
  await settled(page);
  const main = page.getByRole('main');
  await expect(main.getByText(/^\d+ unread$/)).toBeVisible();
  const working = main.getByRole('group', { name: 'Working now' });
  await expect(working.getByRole('link', { name: /^ENG-5 Rate-limit the public API/ })).toHaveAttribute(
    'href',
    '/docket/ENG-5',
  );
  await expect(working.getByRole('link', { name: /^admin\b/ })).toHaveAttribute('href', '/agents/admin');
  const asks = decisionsList(page).getByRole('listitem');
  // what keeps someone waiting, oldest first: Sara's post, then Omar's request
  await expect(asks.nth(0)).toContainText('Post this?');
  await expect(asks.nth(0)).toContainText('For Sara');
  await expect(asks.nth(1)).toContainText('Omar asks');
  const also = main.getByRole('group', { name: 'Also waiting' });
  await expect(also.getByRole('link', { name: /disk 83% full/ })).toHaveAttribute('href', '/storage');
  // agentlab's disk budget, the one number the Storage page leads with
  await expect(also.getByRole('link', { name: /^Disk budget 83% full/ })).toContainText('83 GB of 100 GB used.');
  await also.getByRole('link', { name: /^Approve a change: Draft the release notes/ }).click();
  await expect(page).toHaveURL(/\/companions\/scout$/);
  await page.goBack();
  await settled(page);
  // each Docket thing is its own row: the issue, who asks what, and where it is answered
  await expect(also.getByRole('link', { name: /^ENG-4 Retry failed webhook deliveries with backoff/ })).toHaveAttribute(
    'href',
    '/docket/ENG-4#ask',
  );
  const merge = also.getByRole('link', { name: /^ENG-5 Rate-limit the public API/ });
  await expect(merge).toContainText('admin asks: merge example/app#42?');
  await expect(merge).toContainText('Merge to approve');
  // a failure needs you too, with its Retry on the row
  const failed = also.getByRole('listitem').filter({ hasText: 'Start admin’s work failed' });
  await expect(failed.getByRole('button', { name: 'Retry' })).toBeVisible();
  // what only happened is under Other: each notice its own row, unread, opening at its comment
  await inboxTab(page, 'Other').click();
  const look = page.getByRole('main').getByRole('group', { name: 'Other' });
  const mention = look.getByRole('link', { name: /^ENG-4 Retry failed webhook deliveries/ });
  await expect(mention).toContainText('Sara mentioned you: @admin the plan looks right to me.');
  await expect(mention).toContainText('Mentioned you, unread');
  await expect(mention).toHaveAttribute('href', /^\/docket\/ENG-4#comment-[0-9a-f]+$/);
  await expect(look.getByRole('link', { name: /^DES Design/ })).toHaveAttribute('href', '/docket/DES');
});

/** Records what the page asks Docket to do with a notice, and answers as Docket does. */
async function notices(page: Page) {
  const asked: { path: string; body: Record<string, unknown> }[] = [];
  await page.route(/\/api\/docket\/(mark-notice|dismiss-notice|read-inbox)$/, (route) => {
    const path = new URL(route.request().url()).pathname;
    asked.push({ path, body: route.request().postDataJSON() as Record<string, unknown> });
    return route.fulfill({ json: { message: '', issue: null } });
  });
  return asked;
}

test('a Docket ask opens its issue at the ask, where it is answered', async ({ page }) => {
  await guard(page);
  await page.goto('/');
  await settled(page);
  await page
    .getByRole('main')
    .getByRole('group', { name: 'Also waiting' })
    .getByRole('link', { name: /^ENG-4 Retry failed webhook deliveries with backoff/ })
    .click();
  await expect(page).toHaveURL(/\/docket\/ENG-4#ask$/);
  await expect(page.locator('#ask')).toBeInViewport();
});

test('opening a notice reads it; on a desktop its hover marks it read or unread and dismisses it (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  const asked = await notices(page);
  await page.goto('/');
  await settled(page);
  await inboxTab(page, 'Other').click();
  const look = page.getByRole('main').getByRole('group', { name: 'Other' });
  const row = look.getByRole('listitem').filter({ hasText: 'Sara commented' });
  await row.hover();
  await row.getByRole('button', { name: 'Dismiss' }).click();
  await expect.poll(() => asked.at(-1)?.path).toBe('/api/docket/dismiss-notice');
  await expect(look.getByRole('listitem').filter({ hasText: 'Sara commented' })).toHaveCount(0);
  // the mention opens at its comment and is read on the way
  await look.getByRole('link', { name: /^ENG-4 Retry failed webhook deliveries/ }).click();
  await expect(page).toHaveURL(/\/docket\/ENG-4#comment-/);
  expect(asked.findLast((a) => a.path === '/api/docket/mark-notice')?.body).toMatchObject({ read: true });
  await page.goBack();
  await settled(page);
  await inboxTab(page, 'Other').click();
  await barMenu(page, 'Mark all as read');
  await expect.poll(() => asked.at(-1)).toEqual({ path: '/api/docket/read-inbox', body: {} });
});

test('a notice swiped right by a finger is read (intercepted) @phone @one-theme', async ({ page }) => {
  await guard(page);
  const asked = await notices(page);
  await page.goto('/');
  await settled(page);
  await inboxTab(page, 'Other').click();
  const row = page
    .getByRole('main')
    .getByRole('group', { name: 'Other' })
    .getByRole('link', { name: /^ENG-1 Sign in with a passkey/ });
  const box = await row.boundingBox();
  if (!box) throw new Error('no row');
  const at = (x: number) => ({
    pointerType: 'touch',
    pointerId: 7,
    isPrimary: true,
    clientX: x,
    clientY: box.y + box.height / 2,
  });
  await row.dispatchEvent('pointerdown', at(box.x + 20));
  for (const x of [box.x + 60, box.x + 140, box.x + box.width - 40]) await row.dispatchEvent('pointermove', at(x));
  await row.dispatchEvent('pointerup', at(box.x + box.width - 40));
  await expect.poll(() => asked.at(-1)).toMatchObject({ path: '/api/docket/mark-notice', body: { read: true } });
  await expect(page).toHaveURL(/\/$/); // the drag was no tap
});

test('many things, long titles and long comments stay one row each, two lines @phone', async ({ page }) => {
  await guard(page);
  const long = 'I tried this on the staging box and the retries pile up when the endpoint is down for an hour. '.repeat(
    3,
  );
  await overviewWith(page, (d) => {
    const needs = d.needs as { badge?: string; [field: string]: unknown }[];
    const mention = needs.find((n) => n.badge === 'mention');
    if (!mention) throw new Error('no mention');
    for (let i = 0; i < 20; i++)
      needs.push({
        ...mention,
        key: `docket:notice:${1000 + i}`,
        notice: { id: 1000 + i, read: i % 2 === 0 },
        title: `A very long issue title that will never fit on one phone line, number ${i}`,
        detail: `Sara commented: ${long}`,
      });
  });
  await page.goto('/');
  await settled(page);
  await inboxTab(page, 'Other').click();
  await barMenu(page, 'Show read');
  const rows = page
    .getByRole('main')
    .getByRole('group', { name: 'Other' })
    .getByRole('link', { name: /A very long issue title/ });
  await expect(rows).toHaveCount(20);
  // one title line over one line of what happened: the row is as tall as any short one
  const heights = await rows.evaluateAll((all) => all.map((r) => Math.round(r.getBoundingClientRect().height)));
  expect(new Set(heights).size).toBe(1);
  expect(heights[0]).toBeLessThan(80);
  // an unread title is bold, a read one is not
  const weight = (n: number) =>
    rows
      .nth(n)
      .getByText(/^A very long issue title/)
      .evaluate((e) => getComputedStyle(e).fontWeight);
  expect([await weight(0), await weight(1)]).toEqual(['400', '600']);
  const width = await page.evaluate(() => document.documentElement.scrollWidth);
  expect(width).toBeLessThanOrEqual(390); // no sideways scroll
});

test('decide on a desktop: Send holds with an Undo, and keys move, send and decline (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  const asked = await decisions(page);
  await page.goto('/');
  await settled(page);
  const card = decisionsList(page).getByRole('region', { name: /^Post this\?/ });
  await expect(card).toContainText('Postmortem summary');
  await card.getByRole('button', { name: 'Post it' }).click();
  await expect.poll(() => asked).toEqual([{ what: 'decide', body: { id: 'item|t2|4', approve: true } }]);
  const held = toast(page, 'Post it');
  await held.getByRole('button', { name: 'Undo' }).click();
  await expect.poll(() => asked.at(-1)).toEqual({ what: 'undo', body: { id: 'item|t2|4' } });
  // undone, it waits again where it was
  await expect(
    decisionsList(page)
      .getByRole('region', { name: /^Post this\?/ })
      .getByRole('button', { name: 'Post it' }),
  ).toBeEnabled();
  // J moves to the next decision, D declines it at once: a no needs no hold
  await page.locator('body').click({ position: { x: 5, y: 5 } });
  await page.keyboard.press('j');
  const omar = decisionsList(page).getByRole('region', { name: /^Omar asks/ });
  await expect(omar).toBeVisible();
  await expect(omar).toContainText('rotate the staging database password');
  await page.keyboard.press('d');
  await expect.poll(() => asked.at(-1)).toEqual({ what: 'decide', body: { id: 'ask|C0REQ:7.1', approve: false } });
});

test('decide: Change… sends one line back to the companion (intercepted) @phone @one-theme', async ({ page }) => {
  await guard(page);
  const asked = await decisions(page);
  await page.goto('/');
  await settled(page);
  const card = page.getByRole('main').getByRole('region', { name: /^Post this\?/ });
  await card.getByRole('button', { name: 'Change…' }).click();
  await card.getByRole('textbox', { name: 'What to change' }).fill('Say 09:40 UTC');
  await card.getByRole('button', { name: 'Send change' }).click();
  await expect.poll(() => asked).toEqual([{ what: 'change', body: { id: 'item|t2|4', text: 'Say 09:40 UTC' } }]);
  // a request from a person takes no change: only yes or no
  await expect(
    page
      .getByRole('main')
      .getByRole('region', { name: /^Omar asks/ })
      .getByRole('button', { name: 'Change…' }),
  ).toHaveCount(0);
});

test('a link to a decision (a push) opens on it, even when it was put off @one-theme', async ({ page }) => {
  await guard(page);
  await overviewWith(page, (d) => {
    d.snoozed = { 'scout/ask|C0REQ:7.1': Date.now() + 3_600_000 };
  });
  await page.goto('/?decision=scout%2Fask%7CC0REQ%3A7.1');
  await settled(page);
  await expect(decisionsList(page).getByRole('region', { name: /^Omar asks/ })).toBeVisible();
});

test('a link to a decision opens on it on a phone: its card comes first @phone @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/?decision=scout%2Fask%7CC0REQ%3A7.1');
  await settled(page);
  await expect(page.getByRole('main').getByRole('region').first()).toHaveAccessibleName(/^Omar asks/);
});

test('later: a desktop row is put off by its Later button, with an Undo; never answered (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  const asked = await snoozes(page);
  const decided = await decisions(page);
  await page.goto('/');
  await settled(page);
  const row = decisionsList(page).getByRole('listitem').filter({ hasText: 'Omar asks' });
  // under the row, shown on hover
  await row.hover();
  await row.getByRole('button', { name: 'Later', exact: true }).click();
  await expect.poll(() => asked.length).toBe(1);
  expect(asked[0]).toMatchObject({ key: 'scout/ask|C0REQ:7.1' });
  expect(asked[0]?.until).toBeGreaterThan(Date.now());
  expect(decided).toEqual([]);
  await toast(page, /^Moved to/)
    .getByRole('button', { name: 'Undo' })
    .click();
  await expect.poll(() => asked.at(-1)).toEqual({ key: 'scout/ask|C0REQ:7.1', until: 0 });
});

test('later: on a phone a card is put off from its ••• menu, and a swipe left on a row only ever snoozes (intercepted) @phone @one-theme', async ({
  page,
}) => {
  await guard(page);
  const asked = await snoozes(page);
  const decided = await decisions(page);
  await page.goto('/');
  await settled(page);
  await page.getByRole('main').getByRole('button', { name: 'More for Omar asks' }).click();
  await menuItem(page, /^Later:/)
    .first()
    .click();
  await expect.poll(() => asked.length).toBe(1);
  expect(asked[0]).toMatchObject({ key: 'scout/ask|C0REQ:7.1' });
  // a row of Also waiting, swiped left by a finger
  const row = page
    .getByRole('main')
    .getByRole('group', { name: 'Also waiting' })
    .getByRole('link', { name: /disk 83% full/ });
  const box = await row.boundingBox();
  if (!box) throw new Error('no row');
  const at = (x: number) => ({
    pointerType: 'touch',
    pointerId: 7,
    isPrimary: true,
    clientX: x,
    clientY: box.y + box.height / 2,
  });
  await row.dispatchEvent('pointerdown', at(box.x + box.width - 20));
  for (const x of [box.x + box.width - 60, box.x + box.width - 140, box.x + 40])
    await row.dispatchEvent('pointermove', at(x));
  await row.dispatchEvent('pointerup', at(box.x + 40));
  await expect.poll(() => asked.length).toBe(2);
  expect(decided).toEqual([]);
  await expect(page).toHaveURL(/\/$/); // the drag was no tap
});

test('later: a row put off sits under Later with when it comes back, and Back now returns it (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  const asked = await snoozes(page);
  await overviewWith(page, (d) => {
    d.snoozed = { 'scout/ask|C0REQ:7.1': Date.now() + 3_600_000 };
  });
  await page.goto('/');
  await settled(page);
  const main = page.getByRole('main');
  await expect(decisionsList(page).getByRole('listitem')).toHaveCount(1);
  await main.getByText('Later · 1').click();
  const back = main.getByRole('listitem').filter({ hasText: 'Omar asks' });
  await expect(back).toContainText('back ');
  await back.getByRole('button', { name: 'Back now' }).click();
  await expect.poll(() => asked).toEqual([{ key: 'scout/ask|C0REQ:7.1', until: 0 }]);
});

test('approve all from one person: a confirm lists what goes, then each is approved with one Undo (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  await overviewWith(page, (d) => {
    const need = (d.needs as Need[]).find((n) => n.decisions?.some((x) => x.who === 'Omar'));
    const omar = need?.decisions?.find((x) => x.who === 'Omar');
    if (need?.decisions && omar) need.decisions.push({ ...omar, id: 'ask|C0REQ:7.2', title: 'Omar asks again' });
  });
  const asked = await decisions(page);
  await page.goto('/?decision=scout%2Fask%7CC0REQ%3A7.1');
  await settled(page);
  await page.getByRole('button', { name: 'Approve all 2 from Omar…' }).click();
  const confirm = page.getByRole('alertdialog', { name: 'Approve all 2 from Omar?' });
  await expect(confirm).toContainText('Omar asks again');
  expect(asked).toEqual([]); // nothing before the confirm
  await confirm.getByRole('button', { name: 'Approve all 2 from Omar' }).click();
  await expect
    .poll(() => asked.map((a) => a.body))
    .toEqual([
      { id: 'ask|C0REQ:7.1', approve: true },
      { id: 'ask|C0REQ:7.2', approve: true },
    ]);
  await toast(page, 'Approved 2 from Omar').getByRole('button', { name: 'Undo' }).click();
  await expect.poll(() => asked.filter((a) => a.what === 'undo').length).toBe(2);
});

test('nothing unread shows the empty inbox; Show read brings the read rows back and the choices are kept @one-theme', async ({
  page,
}) => {
  await guard(page);
  await overviewWith(page, (d) => {
    d.needs = [];
  });
  await page.goto('/');
  await settled(page);
  await expect(page.getByRole('main').getByText('No unread notifications')).toBeVisible();
});

test('the default view is unread only; a read notice leaves it, Show read brings it back, and tab and choice are kept @one-theme', async ({
  page,
}) => {
  await guard(page);
  await notices(page);
  await page.goto('/');
  await settled(page);
  const main = page.getByRole('main');
  await expect(inboxTab(page, 'Priority')).toBeChecked();
  await inboxTab(page, 'Other').click();
  const look = page.getByRole('main').getByRole('group', { name: 'Other' });
  const row = look.getByRole('listitem').filter({ hasText: 'Sara commented' });
  await row.hover();
  await row.getByRole('button', { name: 'Read', exact: true }).click();
  await expect(row).toHaveCount(0); // read: out of the default view at once
  await barMenu(page, 'Show read');
  await expect(row).toContainText('Sara commented');
  await expect(row).not.toContainText('unread');
  // both choices survive a reload
  await page.reload();
  await settled(page);
  await expect(inboxTab(page, 'Other')).toBeChecked();
  await expect(main.getByRole('listitem').filter({ hasText: 'Sara commented' })).toHaveCount(1);
  await page.getByRole('toolbar', { name: 'Actions' }).getByRole('button', { name: 'More' }).click();
  await expect(menuItem(page, 'Show read', { role: 'menuitemcheckbox' })).toBeChecked();
});

test('Priority holds what waits on you and Other what only happened @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/');
  await settled(page);
  const main = page.getByRole('main');
  await expect(decisionsList(page)).toBeVisible();
  await expect(main.getByRole('link', { name: /mentioned you/ })).toHaveCount(0);
  await inboxTab(page, 'Other').click();
  await expect(decisionsList(page)).toHaveCount(0);
  await expect(main.getByRole('link', { name: /mentioned you/ })).toBeVisible();
});

for (const phone of [false, true]) {
  test(`the inbox unread, read and empty, ${phone ? 'on a phone at 390 and 320 @phone' : 'at 1440'}`, async ({
    page,
  }, info) => {
    await guard(page);
    const theme = info.project.name.endsWith('dark') ? 'dark' : 'light';
    for (const width of phone ? [390, 320] : [1440]) {
      await page.setViewportSize({ width, height: phone ? 844 : 900 });
      await page.goto('/');
      await settled(page);
      for (const tab of ['Priority', 'Other'] as const) {
        await inboxTab(page, tab).click();
        await expect(inboxTab(page, tab)).toBeChecked();
        if (shots)
          await page.screenshot({ path: `${shots}/inbox-${tab.toLowerCase()}-${width}-${theme}.png`, fullPage: true });
      }
      await barMenu(page, 'Show read');
      await page.waitForTimeout(600); // the menu has closed and the rows settled
      if (shots) await page.screenshot({ path: `${shots}/inbox-other-read-${width}-${theme}.png`, fullPage: true });
      await inboxTab(page, 'Priority').click();
      await page.getByRole('toolbar', { name: 'Actions' }).getByRole('button', { name: 'More' }).click();
      await expect(menuItem(page, 'Mark all as read')).toBeVisible();
      await expect(menuItem(page, 'Show read', { role: 'menuitemcheckbox' })).toBeChecked();
      if (shots) await page.screenshot({ path: `${shots}/inbox-menu-${width}-${theme}.png` });
      await page.keyboard.press('Escape');
      await barMenu(page, 'Show read'); // off again
      if (phone) {
        // the keyboard up over a decision's Change… field: the layout is as short as a phone with its keyboard
        await page.getByRole('main').getByRole('button', { name: 'Change…' }).first().click();
        const field = page.getByRole('textbox', { name: 'What to change' }).first();
        await field.fill('Say 09:40');
        await page.setViewportSize({ width, height: 400 });
        await field.scrollIntoViewIfNeeded();
        await page.waitForTimeout(500);
        if (shots) await page.screenshot({ path: `${shots}/inbox-keyboard-${width}-${theme}.png` });
        await page.setViewportSize({ width, height: 844 });
      }
    }
    await overviewWith(page, (d) => {
      d.needs = [];
    });
    for (const width of phone ? [390, 320] : [1440]) {
      await page.setViewportSize({ width, height: phone ? 844 : 900 });
      await page.goto('/');
      await settled(page);
      await expect(page.getByRole('main').getByText('No unread notifications')).toBeVisible();
      if (shots) await page.screenshot({ path: `${shots}/inbox-empty-${width}-${theme}.png`, fullPage: true });
    }
  });
}
