import { expect, test, type Page } from '@playwright/test';
import {
  asksAll,
  group,
  guard,
  isPhone,
  menuItem,
  settled,
  shotName,
  shots,
  still,
  toast,
} from '#tests/web/support/e2e.ts';

// a handler passing a request through to the hub may still run as the test ends: let it finish before the page goes
test.afterEach(({ page }) => page.unrouteAll({ behavior: 'wait' }));

// A companion's pages: its work, Tell, cases, tasks, polls, pull requests, and its settings.

/** Records what reaches `path` (under /api/companions/<name>/) and answers it. */
async function capture(page: Page, name: string, path: string) {
  const sent: Record<string, unknown>[] = [];
  await page.route(new RegExp(`/api/companions/${name}/${path}$`), (route) => {
    if (route.request().method() === 'GET') return route.continue();
    sent.push(route.request().postDataJSON() as Record<string, unknown>);
    return route.fulfill({ json: { ok: true, message: '(test) not sent' } });
  });
  return sent;
}

test('tell the companion: write, pick a channel by typing, send; the toast sits at the top (intercepted)', async ({
  page,
}) => {
  await guard(page);
  const sent = await capture(page, 'scout', 'ask');
  await page.goto('/companions/scout');
  await settled(page);
  await page.getByRole('button', { name: /^Tell Scout/ }).click();
  const sheet = page.getByRole('dialog', { name: 'Tell Scout' });
  const send = sheet.getByRole('button', { name: 'Send', exact: true });
  await expect(send).toBeDisabled();
  await sheet.getByRole('textbox', { name: 'Tell Scout' }).fill('Make a poll: pizza or sushi, ends at 2pm');
  await sheet.getByRole('button', { name: /Slack channel/ }).click();
  const picker = page.getByRole('dialog', { name: 'Slack channel' });
  await picker.getByRole('searchbox', { name: 'Search channels' }).fill('gen');
  // typing narrows the list: only matching channels stay
  await expect(picker.getByRole('button', { name: /^#/ })).toHaveCount(1);
  await picker.getByRole('button', { name: '#general' }).click();
  await expect(sheet.getByRole('button', { name: /Slack channel/ })).toContainText('#general');
  await send.click();
  await expect
    .poll(() => sent)
    .toEqual([expect.objectContaining({ text: 'Make a poll: pizza or sushi, ends at 2pm', review: true })]);
  expect(sent[0]?.channel).toMatch(/^C/);
  await expect(sheet).toBeHidden();
  const note = toast(page, '(test) not sent');
  await expect(note).toBeVisible();
  const at = await note.boundingBox();
  const view = page.viewportSize();
  // at the top, centred: where no bar (Safari's own on a phone) covers it
  expect(at?.y).toBeLessThan(60);
  expect(at && view && Math.abs(at.x + at.width / 2 - view.width / 2)).toBeLessThan(4);
});

test('the companion page: what to decide first, then what runs, its pull requests and its history @one-theme', async ({
  page,
}) => {
  await guard(page);
  const decided = await capture(page, 'scout', 'decide');
  await page.goto('/companions/scout');
  await settled(page);
  const main = page.getByRole('main');
  await expect(main.getByRole('heading', { level: 1 })).toHaveText('Scout');
  const post = main.getByRole('region', { name: /^Post this\?/ });
  await expect(post).toContainText('Postmortem summary');
  await expect(main.getByRole('region', { name: /^Omar asks/ })).toBeVisible();
  await expect(group(page, 'Working now')).toContainText('Summarise the incident thread');
  await expect(main.getByRole('link', { name: /open pull requests/ })).toHaveAttribute(
    'href',
    '/companions/scout/pulls',
  );
  await expect(group(page, 'History').getByRole('link', { name: /Tasks/ })).toHaveAttribute(
    'href',
    '/companions/scout/history',
  );
  await post.getByRole('button', { name: "Don't post" }).click();
  await expect.poll(() => decided.length).toBe(1);
  expect(decided[0]).toMatchObject({ approve: false });
});

test('cases: each case on its own page, the ledger like the chat, private exchanges folded @one-theme', async ({
  page,
}, info) => {
  await guard(page);
  await page.goto('/companions/scout/cases');
  await settled(page);
  const main = page.getByRole('main');
  // it opens on what needs you: both of Sara's cases wait on an approval
  await expect(main.getByRole('button', { name: /^Show: Needs you/ })).toBeVisible();
  await main
    .getByRole('link', { name: /^Summarise the incident thread Sara/ })
    .first()
    .click();
  await expect(page).toHaveURL(/\/companions\/scout\/cases\/[^/]+$/);
  await expect(page).toHaveTitle(/^Summarise the incident thread/);
  await expect(group(page, 'One thing needs you')).toContainText('Post the summary in #incidents');
  const thread = main.getByRole('region', { name: "The conversation in Scout's records" });
  await expect(thread.getByRole('article', { name: /^Sara at/ }).first()).toBeVisible();
  await expect(
    thread.getByRole('article', { name: /^Scout at/ }).filter({ hasText: '09:12 alerts fired' }),
  ).toBeVisible();
  // your private exchange sits where it happened, folded to its first words; a tap opens it
  const mine = thread.getByRole('article', { name: 'You → Scout · Only you' });
  await expect(mine).toContainText('Did you check the on-call notes too?');
  const refused = thread.getByRole('article', { name: 'Scout to nobody named' });
  await expect(refused).toContainText('Refused');
  await expect(refused).toContainText('"to" is required');
  // asked, and its decision attached under it; the state's history is a tap away
  const asked = thread.getByRole('article', { name: 'Approval: Post the summary in #general' });
  await expect(asked).toContainText('Replaced');
  await asked.getByRole('button', { name: 'Details' }).click();
  await expect(asked).toContainText('replaced by a newer request: Post the summary in #incidents');
  await expect(thread.getByRole('article', { name: 'Approval: Post the summary in #incidents' })).toContainText(
    'Needs you',
  );
  // what happened to its T3 chat, with why
  const chat = group(page, 'Its chat in T3');
  await expect(chat).toContainText('Chat settled');
  await expect(chat).toContainText('it waits on you');
  // one way to the chat app per case
  await expect(main.getByRole('link', { name: 'Open in Slack' })).toHaveCount(1);
  if (shots) await page.screenshot({ path: `${shots}/${info.project.name}_case_open.png`, fullPage: true });
});

test('cases: the thread as it stands in Slack, people and apps, edits and deletions, the summary on top @one-theme', async ({
  page,
}) => {
  await guard(page);
  await page.goto('/companions/scout/cases');
  await settled(page);
  await page
    .getByRole('main')
    .getByRole('link', { name: /^Draft the release notes Sara/ })
    .click();
  const main = page.getByRole('main');
  await expect(group(page, 'So far')).toContainText('postmortem summary of the incident thread');
  const thread = main.getByRole('region', { name: 'The conversation in #incidents' });
  await expect(thread.getByRole('article', { name: /^Sara at/ }).first()).toContainText(
    'summarise the incident thread',
  );
  await expect(thread.getByRole('article', { name: /^Floos at/ }).first()).toContainText('APP');
  const edited = thread.getByRole('article', { name: /^Sara at/ }).filter({ hasText: 'Include the timeline too' });
  await expect(edited).toContainText('edited');
  await expect(edited).toContainText('timeline.png');
  await expect(thread).toContainText('This message was deleted.');
  await expect(thread.getByRole('article', { name: 'You → Scout · Only you' })).toContainText(
    'Keep it under a page, please',
  );
  // your DM copy's progress, and a way to make it again
  await expect(main.getByRole('progressbar', { name: 'Copying into your Slack DM · 3 of 5' })).toBeVisible();
  await expect(main.getByRole('button', { name: /^Copy again/ })).toBeVisible();
});

test('cases: a refused Copy again says why in a toast, and an errand has none to offer @one-theme', async ({
  page,
}) => {
  await guard(page);
  await page.route('**/api/companions/scout/remirror', (route) =>
    route.fulfill({ status: 422, json: { error: 'The chat app did not take the new copy’s first message.' } }),
  );
  await page.goto('/companions/scout/cases');
  await settled(page);
  const main = page.getByRole('main');
  // it opens on what needs you: the errand is done, so it is under All
  await main.getByRole('button', { name: /^Show: Needs you/ }).click();
  await menuItem(page, /^All/, { role: 'menuitemradio' }).click();
  await main.getByRole('link', { name: /^Book the meeting room Omar/ }).click();
  await settled(page);
  await expect(main).toContainText('Booked Room 2 and told Omar.'); // its thread has loaded
  await expect(main.getByRole('button', { name: /^Copy again/ })).toHaveCount(0);
  await page.goBack();
  await settled(page);
  await main
    .getByRole('link', { name: /^Draft the release notes Sara/ })
    .first()
    .click();
  await main.getByRole('button', { name: /^Copy again/ }).click();
  await page.getByRole('button', { name: 'Copy again', exact: true }).last().click();
  await expect(page.getByText('The chat app did not take the new copy’s first message.')).toBeVisible();
});

test('tasks: filter by kind, outcome and who asked; Slack links read as links @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/companions/scout/history');
  await settled(page);
  const main = page.getByRole('main');
  const rows = main
    .getByRole('list')
    .filter({ hasNot: page.getByRole('heading') })
    .last()
    .getByRole('listitem');
  await expect(rows).toHaveCount(4);
  await expect(main).not.toContainText('<https://');
  await main.getByRole('button', { name: /^Kind:/ }).click();
  await menuItem(page, /^Errands/, { role: 'menuitemradio' }).click();
  await expect(rows).toHaveCount(1);
  await expect(rows).toContainText('Errand · for Omar');
  await main.getByRole('button', { name: /^Kind:/ }).click();
  await menuItem(page, /^All kinds/, { role: 'menuitemradio' }).click();
  await main.getByRole('button', { name: /^Asked by:/ }).click();
  // everyone who asked, with the hub's count of their tasks
  await expect(page.getByRole('menuitemradio')).toHaveText(['Anyone · 4', 'You · 1', 'Omar · 1', 'Sara · 2']);
  await menuItem(page, 'Sara · 2', { role: 'menuitemradio' }).click();
  await expect(rows).toHaveCount(2);
  await expect(rows.first()).toContainText('started by Sara in the requests channel #asks · approved by Admin');
  await main.getByRole('button', { name: /^Outcome:/ }).click();
  await menuItem(page, /^Done/, { role: 'menuitemradio' }).click();
  await expect(main.getByText('Nothing here')).toBeVisible();
  // a review's link opens from its row's menu, never cut off in the row
  await page.goto('/companions/scout/history');
  await settled(page);
  await main.getByRole('button', { name: 'Review example/app#12: open' }).click();
  await expect(page.getByRole('menuitem', { name: /^Open example\/app#12/ })).toBeVisible();
});

test('sent: what went out, filtered by who it went to @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/companions/scout/sent');
  await settled(page);
  // by day: just after midnight some fall on Yesterday
  const sent = page.getByRole('main').getByRole('listitem');
  await expect(sent).toHaveCount(9);
  await expect(sent.filter({ hasText: 'Not sent: Review result for app#12' })).toHaveCount(1);
  // a reminder lists its exact text, and the source filter narrows to it
  await expect(sent.filter({ hasText: 'Reminded Ali' })).toContainText('Reminder · Ali');
  await page
    .getByRole('main')
    .getByRole('button', { name: /^From:/ })
    .click();
  await menuItem(page, /^Reminders/, { role: 'menuitemradio' }).click();
  await expect(sent).toHaveCount(1);
  await expect(sent).toContainText('Reminded Ali');
  await page
    .getByRole('main')
    .getByRole('button', { name: /^From:/ })
    .click();
  await menuItem(page, /^Everything sent/, { role: 'menuitemradio' }).click();
  await page
    .getByRole('main')
    .getByRole('button', { name: /^Sent to:/ })
    .click();
  await menuItem(page, /^In Slack channels/, { role: 'menuitemradio' }).click();
  await expect(sent).toHaveCount(1);
  await expect(sent).toContainText('#general');
});

test('polls: results with voters, and an open one can be changed (intercepted) @one-theme', async ({ page }) => {
  await guard(page);
  const sent = await capture(page, 'scout', 'poll');
  await page.goto('/companions/scout/polls');
  await settled(page);
  const poll = group(page, 'Lunch on Thursday?');
  await expect(poll.getByRole('progressbar', { name: 'Pizza · 2 votes' })).toBeVisible();
  await expect(poll).toContainText('Sara, Admin');
  await poll.getByRole('radio', { name: 'Multiple' }).click();
  await expect.poll(() => sent.length).toBe(1);
  expect(sent[0]).toMatchObject({ multiple: true });
  const closes = poll.getByRole('textbox', { name: 'Closing time' });
  await closes.fill('2030-01-01T12:00');
  await closes.blur();
  await expect.poll(() => sent.length).toBe(2);
  expect(sent[1]?.closes).toBe(new Date('2030-01-01T12:00').getTime());
  // closing announces the result, so it asks first
  await poll.getByRole('button', { name: 'Close the poll now' }).click();
  const confirm = page.getByRole('alertdialog', { name: /^Close "Lunch on Thursday\?" now\?/ });
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toBeHidden();
  expect(sent).toHaveLength(2);
});

const PULL = {
  repo: 'example/app',
  url: 'https://github.com/example/app/pull/1',
  draft: false,
  avatar: '',
  additions: 12,
  deletions: 3,
  created: '2026-11-01T10:00:00Z',
  head: 'abc',
  ci: 'passing',
  review: null,
  outcome: 'unreviewed',
};

/** `github.ready: false` stands for a companion without a GitHub App. */
async function withPulls(page: Page, github: Record<string, unknown>, items: Record<string, unknown>[]) {
  await asksAll(page);
  await page.route(/\/api\/companions\/scout$/, async (route) => {
    const response = await route.fetch();
    const json = (await response.json()) as Record<string, unknown>;
    json.pulls = { github, me: 'example-admin', items, batch: null };
    await route.fulfill({ response, json });
  });
}

test('pull requests: mine first, searchable, and Review sends the agent (intercepted) @one-theme', async ({ page }) => {
  await guard(page);
  const asked = await capture(page, 'scout', 'review');
  const refreshed = await capture(page, 'scout', 'pulls');
  await withPulls(
    page,
    { ready: true, bot: 'scout-example', accounts: ['example'], at: Date.now() - 600_000, error: '' },
    [
      {
        ...PULL,
        id: 'example/app#5922',
        number: 5922,
        title: 'test(api): remove duplicate cases',
        author: 'example-admin',
        labels: [{ name: 'lane:green', color: '0e8a16' }],
        updated: '2026-11-02T10:00:00Z',
      },
      {
        ...PULL,
        id: 'example/app#5026',
        number: 5026,
        title: 'feat(tree-wallet-mobile): read HealthKit',
        author: 'example-dev',
        labels: [],
        updated: '2026-11-01T10:00:00Z',
        review: {
          status: 'done',
          outcome: '2 findings (1 blocking) · QA found problems',
          task: 't',
          head: 'old',
          at: '',
          counts: { findings: 2, blocking: 1, open: 0, open_blocking: 0, qa: 'fail' },
        },
        outcome: 'blocking',
      },
    ],
  );
  await page.goto('/companions/scout/pulls');
  await settled(page);
  // a stale list refreshes itself
  await expect.poll(() => refreshed.length).toBeGreaterThan(0);
  const main = page.getByRole('main');
  // what waits on your review comes first (a review of older commits does), then your own
  await expect(group(page, /^Needs your review/)).toContainText('read HealthKit');
  await expect(group(page, /^Yours/)).toContainText('test(api): remove duplicate cases');
  const theirs = main.getByRole('listitem').filter({ hasText: 'read HealthKit' });
  await expect(theirs).toContainText('Reviewed · changes asked · new commits');
  await main.getByRole('searchbox', { name: 'Search pull requests' }).fill('label:green');
  await expect(main.getByRole('listitem').filter({ hasText: 'read HealthKit' })).toHaveCount(0);
  await main.getByRole('button', { name: '#5922: actions' }).click();
  await menuItem(page, /^Review/).click();
  await expect.poll(() => asked).toEqual([{ pr: 'example/app#5922' }]);
  await page.unrouteAll({ behavior: 'ignoreErrors' }); // the page keeps polling while it starts
});

test('pull requests: Review and Watch are one click or key from a row, and the lenses narrow the list @one-theme', async ({
  page,
}) => {
  await guard(page);
  const asked = await capture(page, 'scout', 'review');
  const watched: unknown[] = [];
  await page.route(/\/api\/agents\/admin\/watches\/start$/, async (route) => {
    watched.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true, message: 'Watching it.' } });
  });
  await withPulls(page, { ready: true, bot: 'scout-example', accounts: ['example'], at: Date.now(), error: '' }, [
    {
      ...PULL,
      id: 'example/app#1',
      number: 1,
      title: 'feat: one',
      author: 'example-dev',
      updated: '2026-11-02T10:00:00Z',
      labels: [],
    },
    {
      ...PULL,
      id: 'example/app#2',
      number: 2,
      url: 'https://github.com/example/app/pull/2',
      title: 'feat: two',
      author: 'example-dev',
      updated: '2026-11-01T10:00:00Z',
      labels: [],
    },
    {
      ...PULL,
      id: 'example/app#3',
      number: 3,
      title: 'feat: mine',
      author: 'example-admin',
      updated: '2026-10-31T10:00:00Z',
      labels: [],
    },
  ]);
  await page.goto('/companions/scout/pulls');
  await settled(page);
  const main = page.getByRole('main');
  // the buttons wait for a hover
  await main.getByRole('listitem').filter({ hasText: 'feat: one' }).hover();
  await main.getByRole('button', { name: '#1: Review', exact: true }).click();
  await expect.poll(() => asked).toEqual([{ pr: 'example/app#1' }]);
  // W watches the row the keys are in; J and K move between rows
  await page.locator('[data-pull-open="example/app#2"]').focus();
  await page.keyboard.press('w');
  await expect.poll(() => watched).toEqual([{ pr: 'https://github.com/example/app/pull/2' }]);
  await page.keyboard.press('k');
  await expect(page.locator('[data-pull-open="example/app#1"]')).toBeFocused();
  await page.keyboard.press('j');
  await page.keyboard.press('j');
  await expect(page.locator('[data-pull-open="example/app#3"]')).toBeFocused();
  // / goes to the search
  await page.keyboard.press('/');
  await expect(main.getByRole('searchbox', { name: 'Search pull requests' })).toBeFocused();
  await page.keyboard.press('Escape');
  await main.getByRole('button', { name: /^Mine/ }).click();
  await expect(main.getByRole('listitem').filter({ hasText: 'feat: mine' })).toBeVisible();
  await expect(main.getByRole('listitem').filter({ hasText: 'feat: one' })).toHaveCount(0);
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

const pickable = (n: number) => ({
  ...PULL,
  id: `example/app#${n}`,
  number: n,
  url: `https://github.com/example/app/pull/${n}`,
  title: `feat: change ${n}`,
  author: 'example-dev',
  updated: `2026-11-0${n}T10:00:00Z`,
  labels: [],
});

const GITHUB = { ready: true, bot: 'scout-example', accounts: ['example'], at: Date.now(), error: '' };

test('pull requests: pick several with the box, shift and X, then watch them together (intercepted) @one-theme', async ({
  page,
}, info) => {
  test.skip(isPhone(info));
  await guard(page);
  const watched: unknown[] = [];
  await page.route(/\/api\/agents\/admin\/watches\/start$/, async (route) => {
    watched.push(route.request().postDataJSON());
    await route.fulfill({ json: { ok: true, message: 'Watching 3 pull requests to production.' } });
  });
  await page.setViewportSize({ width: 1440, height: 900 });
  await withPulls(page, GITHUB, [pickable(1), pickable(2), pickable(3), pickable(4)]);
  await page.goto('/companions/scout/pulls');
  await settled(page);
  const main = page.getByRole('main');
  const bar = page.getByRole('toolbar', { name: 'Pull requests to watch' });
  await expect(bar).toBeHidden();
  if (shots) await page.screenshot({ path: shotName(info, '/companions/scout/pulls#pick-none'), fullPage: true });
  // the box waits for a hover, then a click picks and shift reaches the other end
  await main.getByRole('listitem').filter({ hasText: 'feat: change 1' }).hover();
  await page.getByRole('checkbox', { name: /^Select #1 / }).click();
  await expect(bar).toContainText('1 selected');
  await page.getByRole('checkbox', { name: /^Select #3 / }).click({ modifiers: ['Shift'] });
  await expect(bar).toContainText('3 selected');
  if (shots) {
    await still(page.locator('body'));
    await page.screenshot({ path: shotName(info, '/companions/scout/pulls#pick-three') });
  }
  // X toggles the row the keys are in; Escape lets go of them all
  await page.locator('[data-pull-open="example/app#4"]').focus();
  await page.keyboard.press('x');
  await expect(bar).toContainText('4 selected');
  await page.keyboard.press('x');
  await expect(bar).toContainText('3 selected');
  await page.keyboard.press('Escape');
  await expect(bar).toBeHidden();
  await page.getByRole('checkbox', { name: /^Select #1 / }).click();
  await page.getByRole('checkbox', { name: /^Select #2 / }).click();
  await bar.getByRole('button', { name: 'Watch 2 pull requests to production' }).click();
  await expect
    .poll(() => watched)
    .toEqual([{ prs: ['https://github.com/example/app/pull/1', 'https://github.com/example/app/pull/2'] }]);
  await expect(toast(page, 'Watching 3 pull requests')).toBeVisible();
  await expect(bar).toBeHidden();
  await page.unrouteAll({ behavior: 'ignoreErrors' });
});

for (const width of [390, 320])
  test(`pull requests on a phone at ${width}: Select turns the rows into a pick list, Watch N starts them together @phone`, async ({
    page,
  }, info) => {
    test.skip(!isPhone(info));
    await guard(page);
    await page.setViewportSize({ width, height: 700 });
    const watched: unknown[] = [];
    await page.route(/\/api\/agents\/admin\/watches\/start$/, async (route) => {
      watched.push(route.request().postDataJSON());
      await route.fulfill({ json: { ok: true, message: 'Watching 2 pull requests to production.' } });
    });
    await withPulls(page, GITHUB, [pickable(1), pickable(2), pickable(3)]);
    await page.goto('/companions/scout/pulls');
    await settled(page);
    const main = page.getByRole('main');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await page.getByRole('button', { name: 'Select', exact: true }).tap();
    // nothing picked yet: the hint says what the mode is for
    await expect(main.getByText('Pick the pull requests to watch together')).toBeVisible();
    if (shots) await page.screenshot({ path: shotName(info, `/companions/scout/pulls#select-empty-${width}`) });
    await main.getByRole('button', { name: /^feat: change 1/ }).tap();
    await main.getByRole('button', { name: /^feat: change 3/ }).tap();
    const bar = page.getByRole('toolbar', { name: 'Pull requests to watch' });
    await expect(bar).toContainText('2 selected');
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    if (shots) {
      await still(page.locator('body'));
      await page.screenshot({ path: shotName(info, `/companions/scout/pulls#select-two-${width}`) });
    }
    await bar.getByRole('button', { name: 'Watch 2 pull requests to production' }).tap();
    await expect
      .poll(() => watched)
      .toEqual([{ prs: ['https://github.com/example/app/pull/1', 'https://github.com/example/app/pull/3'] }]);
    await expect(bar).toBeHidden();
    await page.unrouteAll({ behavior: 'ignoreErrors' });
  });

for (const width of [390, 320])
  test(`a case on a phone at ${width}: folded private lines stay inside the card, nothing scrolls sideways @phone`, async ({
    page,
  }, info) => {
    test.skip(!isPhone(info));
    await guard(page);
    await page.setViewportSize({ width, height: 700 });
    await page.goto('/companions/scout/cases');
    await settled(page);
    await page
      .getByRole('main')
      .getByRole('link', { name: /^Summarise the incident thread Sara/ })
      .first()
      .click();
    await expect(page.getByRole('region', { name: "The conversation in Scout's records" })).toBeVisible();
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    if (shots) await page.screenshot({ path: shotName(info, `/companions/scout/cases#case-${width}`), fullPage: true });
  });

test('pull requests: without a GitHub App the page says how to connect one @one-theme', async ({ page }) => {
  await guard(page);
  await withPulls(page, { ready: false, bot: '', accounts: [], at: 0, error: 'not set up' }, []);
  await page.goto('/companions/scout/pulls');
  await settled(page);
  await expect(page.getByRole('main').getByText('Connect a GitHub App')).toBeVisible();
});

test('pull requests: a batch of reviews shows how far along it is @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/companions/scout/pulls');
  await settled(page);
  await expect(page.getByRole('progressbar', { name: 'Reviewing 3 pull requests · 1 of 3 done' })).toBeVisible();
  await expect(page.getByRole('main')).toContainText('Now #13 Fix the date picker on Safari');
});

// a companion on Slack and Telegram with nothing set yet (or these rules): what GET .../routing answers
const routing = (rules: object[] = []) => ({
  notices: { approval: 'origin', question: 'origin', finished: 'origin', failed: 'origin', review: 'origin' },
  rules,
  broken: [],
  apps: ['slack', 'telegram'],
  home: 'slack',
});

const rule = (id: string, position: number, note: string) => ({
  id,
  position,
  enabled: true,
  note,
  match: { work: ['review'], came_in_on: 'slack' },
  action: { do: 'notify', to: 'telegram' },
});

test('routing: each kind of notice goes where you pick (intercepted) @one-theme', async ({ page }) => {
  await guard(page);
  await page.route('**/api/companions/scout/routing', (route) => route.fulfill({ json: routing() }));
  const asked = await capture(page, 'scout', 'notice');
  await page.goto('/companions/scout/settings/routing');
  await settled(page);
  await group(page, 'Notices')
    .getByRole('button', { name: /^Where approvals go:/ })
    .click();
  await menuItem(page, 'Telegram', { role: 'menuitemradio' }).click();
  await expect.poll(() => asked).toEqual([{ kind: 'approval', dest: 'telegram' }]);
});

test('routing rules: a rule opens in a sheet and saves together; its menu duplicates and moves it (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  await page.route('**/api/companions/scout/routing', (route) =>
    route.fulfill({ json: routing([rule('a1', 0, 'First'), rule('b2', 1, 'Reviews from Slack')]) }),
  );
  const saved = await capture(page, 'scout', 'rule');
  const moved = await capture(page, 'scout', 'rule-move');
  await page.goto('/companions/scout/settings/routing');
  await settled(page);
  const rules = group(page, 'Rules');
  await rules.getByRole('button', { name: /^Reviews from Slack When/ }).click();
  const sheet = page.getByRole('dialog', { name: 'Edit rule' });
  await sheet.getByRole('button', { name: /^Who asks:/ }).click();
  await menuItem(page, 'Someone else', { role: 'menuitemradio' }).click();
  // nothing goes until Save
  expect(saved).toEqual([]);
  await sheet.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(sheet).toBeHidden();
  expect(saved).toEqual([expect.objectContaining({ id: 'b2', match: { ...rule('b2', 1, '').match, by: 'person' } })]);
  await rules.getByRole('button', { name: 'Reviews from Slack options' }).click();
  await menuItem(page, 'Move up').click();
  await expect.poll(() => moved).toEqual([{ id: 'b2', up: true }]);
  await rules.getByRole('button', { name: 'Reviews from Slack options' }).click();
  await menuItem(page, 'Duplicate').click();
  await expect.poll(() => saved.length).toBe(2);
  expect(saved[1]).toMatchObject({ note: 'Reviews from Slack (copy)', action: rule('b2', 1, '').action });
  expect(saved[1]?.id).toBeUndefined();
  await rules.getByRole('button', { name: 'Add a rule' }).click();
  const added = page.getByRole('dialog', { name: 'New rule' });
  await added.getByRole('button', { name: /^What it does:/ }).click();
  await menuItem(page, /^Hold every post/, { role: 'menuitemradio' }).click();
  await added.getByRole('button', { name: 'Add', exact: true }).click();
  await expect(added).toBeHidden();
  expect(saved[2]).toEqual({ match: {}, action: { do: 'approval' }, note: '', enabled: true });
});

test('routing rules fit a phone: nothing scrolls sideways with the sheet open (intercepted) @phone', async ({
  page,
}) => {
  await guard(page);
  await page.route('**/api/companions/scout/routing', (route) =>
    route.fulfill({ json: routing([rule('b2', 0, 'Reviews from Slack')]) }),
  );
  await page.goto('/companions/scout/settings/routing');
  await settled(page);
  await group(page, 'Rules')
    .getByRole('button', { name: /^Reviews from Slack When/ })
    .click();
  await expect(page.getByRole('dialog', { name: 'Edit rule' })).toBeVisible();
  expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(390);
});

test('instructions: a line in both is pointed out, and keeping it in one saves that one (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  const asked: unknown[] = [];
  await page.route('**/api/companions/scout/instructions', (route) => {
    if (route.request().method() === 'POST') {
      asked.push(route.request().postDataJSON());
      return route.fulfill({ json: { message: '(test) not sent' } });
    }
    return route.fulfill({ json: { instructions: { companion: 'Never promise a deadline.', slack: '' } } });
  });
  await page.goto('/companions/scout/settings/instructions');
  await settled(page);
  const main = page.getByRole('main');
  await main.getByRole('button', { name: /^On Slack/ }).click();
  const sheet = page.getByRole('dialog', { name: 'On Slack' });
  await sheet.getByRole('textbox', { name: 'On Slack' }).fill('Use threads.\nnever promise a deadline.');
  await sheet.getByRole('button', { name: 'Save', exact: true }).click();
  await expect(sheet).toBeHidden();
  const both = group(page, /^Also in the companion’s/);
  await expect(both).toBeVisible();
  await both.getByRole('button', { name: 'Keep only everywhere' }).click();
  await expect(both).toBeHidden();
  expect(asked).toEqual([
    { scope: 'slack', text: 'Use threads.\nnever promise a deadline.' },
    { scope: 'slack', text: 'Use threads.' },
  ]);
});

test('settings: each row says its values in one line and opens its page; nothing saves until Save (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  const saved = await capture(page, 'scout', 'settings');
  await page.goto('/companions/scout/settings');
  await settled(page);
  const row = page.getByRole('link', { name: /Pull request reviews/ });
  await expect(row).toContainText('4 at a time');
  await row.click();
  await expect(page).toHaveURL(/\/settings\/reviews$/);
  await settled(page);
  await page
    .getByRole('main')
    .getByRole('button', { name: /QA screenshots repository/ })
    .click();
  const picker = page.getByRole('dialog', { name: /QA screenshots repository/ });
  await picker.getByRole('searchbox').fill('qa');
  await picker.getByRole('button', { name: 'example/qa-evidence' }).click();
  await page.waitForTimeout(300);
  expect(saved).toEqual([]);
  await page.getByRole('button', { name: 'Save changes' }).click();
  await expect
    .poll(() => saved)
    .toEqual([expect.objectContaining({ key: 'qa_evidence_repo', value: 'example/qa-evidence' })]);
});

test('the Reviews switch on the companion page saves at once and is not a settings field (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  const saved = await capture(page, 'scout', 'settings');
  await page.goto('/companions/scout');
  await settled(page);
  const reviews = group(page, 'Reviews').getByRole('switch', { name: 'Reviews for others' });
  await expect(reviews).toBeChecked();
  await reviews.click();
  await expect.poll(() => saved).toEqual([{ key: 'reviews', value: false }]);
  await expect(reviews).not.toBeChecked();
  await expect(page.getByRole('main')).toContainText('You can still start reviews yourself');
  await page.goto('/companions/scout/settings/reviews');
  await settled(page);
  await expect(page.getByRole('main').getByRole('switch', { name: 'Reviews for others' })).toHaveCount(0);
});

test('connection: a secret can be set, never read back (intercepted) @one-theme', async ({ page }) => {
  await guard(page);
  const sent = await capture(page, 'scout', 'secret');
  await page.goto('/companions/scout/settings/connection');
  await settled(page);
  // its chat apps' tokens are its channels'; here GitHub's and its notes
  await group(page, /^GitHub/)
    .getByRole('button', { name: /^App ID/ })
    .click();
  const sheet = page.getByRole('dialog', { name: 'App ID' });
  const field = sheet.getByRole('textbox', { name: 'App ID' });
  await expect(field).toHaveValue('');
  await field.fill('123456');
  await sheet.getByRole('button', { name: 'Save', exact: true }).click();
  await expect.poll(() => sent).toEqual([expect.objectContaining({ file: 'github-app-id.txt', value: '123456' })]);
});

test('diagnostics: its health and log, which copies @one-theme', async ({ page }) => {
  await guard(page);
  await page.goto('/companions/scout/settings/diagnostics');
  await settled(page);
  await expect(group(page, 'Health')).toContainText(/Slack\s*Connected · example/);
  await expect(page.getByRole('main')).toContainText('scout: connected to Slack');
  await expect(group(page, /^Log/).getByRole('button', { name: 'Copy the log' })).toBeVisible();
});

test('restart asks first and goes nowhere in tests (intercepted) @one-theme', async ({ page }) => {
  await guard(page);
  const sent = await capture(page, 'scout', 'restart');
  await page.goto('/companions/scout');
  await settled(page);
  await page.getByRole('navigation', { name: 'Open' }).getByRole('button', { name: 'Restart' }).click();
  const confirm = page.getByRole('alertdialog', { name: /^Restart Scout\?/ });
  await confirm.getByRole('button', { name: 'Cancel' }).click();
  await expect(confirm).toBeHidden();
  expect(sent).toEqual([]);
  await page.getByRole('navigation', { name: 'Open' }).getByRole('button', { name: 'Restart' }).click();
  await page.getByRole('alertdialog').getByRole('button', { name: 'Restart' }).click();
  await expect.poll(() => sent.length).toBe(1);
});

test('a companion channel page: how it listens, and a test message (intercepted) @one-theme', async ({ page }) => {
  await guard(page);
  const sent = await capture(page, 'scout', 'test');
  await page.goto('/companions/scout/settings/channels');
  await settled(page);
  await group(page, 'Chat apps')
    .getByRole('link', { name: /^Slack/ })
    .click();
  await expect(page).toHaveURL(/\/companions\/scout\/channels\/slack$/);
  await settled(page);
  await page.getByRole('main').getByRole('button', { name: 'Test', exact: true }).click();
  await expect.poll(() => sent).toEqual([{ app: 'slack' }]);
});
