import { expect, test, type APIRequestContext, type Browser, type Page } from '@playwright/test';
import {
  asksAll,
  fakeKeyboard,
  isPhone,
  keyboard,
  menuItem,
  sheetsSettled,
  shots,
  toast,
} from '#tests/web/support/e2e.ts';

// Docket over each hub's own real Docket service (tests/docket/support/instance.ts), seeded with: Engineering (ENG), the
// admin's team board with sara a member and agent admin working two issues (a plan and a merge wait on the admin, a
// call to it failed); Design (DES), sara's, where the admin is a viewer; and sara's private board. Each test puts the
// seed back first, so the clicks really change it. The page is the admin's; a context with sara's header is sara's.

const SARA = 'sara@example.com';

// Headless WebKit has no GPU here: it draws backdrop filters in software at about a frame a second, and every click
// waits on frames. iOS draws them on its GPU, and the WebKit tests check what the keyboard moves, not the frosting.
test.beforeEach(async ({ page, browserName }) => {
  if (browserName !== 'webkit') return;
  await page.addInitScript(() => {
    const sheet = new CSSStyleSheet();
    sheet.replaceSync(
      '*, ::before, ::after { -webkit-backdrop-filter: none !important; backdrop-filter: none !important; }',
    );
    document.adoptedStyleSheets = [...document.adoptedStyleSheets, sheet];
  });
});

// the hub's Docket answers 50 ports above it (apps/web/test.sh)
function docketOf(base: string): string {
  const url = new URL(base);
  url.port = String(Number(url.port) + 50);
  return url.origin;
}

async function reset(request: APIRequestContext, empty = false) {
  const said = await request.post(`${docketOf(test.info().project.use.baseURL ?? '')}/test/reset`, { data: { empty } });
  expect(said.ok()).toBe(true);
}

async function fresh(page: Page, empty = false, mine = false) {
  const errors: string[] = [];
  page.on('pageerror', (e) => errors.push(e.message));
  await reset(page.request, empty);
  if (!mine) await allIssues(page);
  return errors;
}

// the worker's other specs read this hub's Docket as seeded (Needs you, the menu): put back what a test changed
test.afterEach(({ request }) => reset(request));

// A board opens on the person's own issues (Assigned to me); these tests start from All, until a view is picked.
async function allIssues(page: Pick<Page, 'addInitScript'>) {
  await page.addInitScript(() => {
    for (const board of ['ENG', 'DES', 'NOTES', 'PO', 'MT'])
      if (!localStorage.getItem(`docket.saved-view.${board}`))
        localStorage.setItem(`docket.saved-view.${board}`, 'all');
  });
}

/** A board in a layout, or an issue's page. */
async function open(page: Page, layout?: 'To do' | 'Board' | 'List', path = '/docket/ENG') {
  await sheetsSettled(page);
  await page.goto(path);
  // the screen says Docket until the board or issue is in
  await expect(page.getByRole('main').getByRole('heading', { level: 1 })).not.toHaveText('Docket');
  if (layout) {
    const pick = page.getByRole('radiogroup', { name: 'Layout' }).getByRole('radio', { name: layout });
    await pick.click();
    await expect(pick).toBeChecked();
  }
}

// A page as sara: her own context, her sign-in header.
async function asSara(browser: Browser) {
  const context = await browser.newContext({
    extraHTTPHeaders: { 'X-Agentlab-User': SARA },
    viewport: { width: 1400, height: 1000 },
  });
  await allIssues(context);
  return { context, page: await context.newPage() };
}

const card = (page: Page, title: string) => page.getByRole('main').getByRole('button', { name: title, exact: true });
const column = (page: Page, name: string) =>
  page.getByRole('main').getByRole('region', { name: new RegExp(`^${name}\\b`) });
/** An issue property on a desktop's issue page: a row of the rail beside it. */
const property = (page: Page, name: string) =>
  page
    .getByRole('main')
    .getByRole('complementary', { name: 'Properties', exact: true })
    .getByRole('button', { name: new RegExp(`^${name}\\b`) });
/** A board's actions (Boards…, Members, Board settings) or an issue's (Copy link, Archive), first in the bar's More. */
const more = async (page: Page, item: string | RegExp) => {
  await page.getByRole('toolbar', { name: 'Actions' }).getByRole('button', { name: 'More', exact: true }).click();
  await menuItem(page, item).click();
};

test('the board: a column per status, a drag between columns with Undo; a failed call shows on its card @one-theme', async ({
  page,
}) => {
  const errors = await fresh(page);
  await open(page, 'Board');
  for (const name of ['Backlog', 'Ready', 'Working', 'Review', 'Done']) await expect(column(page, name)).toBeVisible();
  const from = await card(page, 'Dark mode for the settings page').boundingBox();
  const to = await column(page, 'Ready').boundingBox();
  if (!from || !to) throw new Error('board not drawn');
  await page.mouse.move(from.x + 20, from.y + 8);
  await page.mouse.down();
  for (const [x, y] of [
    [from.x + 30, from.y + 20],
    [to.x + to.width / 2, to.y + to.height - 40],
    [to.x + to.width / 2, to.y + to.height - 30],
  ] as const)
    await page.mouse.move(x, y, { steps: 8 });
  await page.mouse.up();
  await expect(
    column(page, 'Ready').getByRole('button', { name: 'Dark mode for the settings page', exact: true }),
  ).toBeVisible();
  await page.locator('[data-slot="toast"]').getByRole('button', { name: 'Undo' }).first().click();
  await expect(
    column(page, 'Backlog').getByRole('button', { name: 'Dark mode for the settings page', exact: true }),
  ).toBeVisible();
  await expect(
    column(page, 'Ready').getByText('Couldn’t start admin’s work: admin isn’t reachable right now'),
  ).toBeVisible();
  expect(errors).toEqual([]);
});

test('create an issue with C: a title, a description with a checklist, its properties as chips @one-theme', async ({
  page,
}) => {
  const errors = await fresh(page);
  await open(page, 'List');
  await page.keyboard.press('c');
  const dialog = page.getByRole('dialog', { name: 'New issue' });
  await expect(dialog.getByRole('button', { name: 'Board: Engineering' })).toBeVisible();
  await dialog.getByRole('textbox', { name: 'Title' }).fill('Write the upgrade guide');
  await dialog.getByRole('textbox', { name: 'Description' }).fill('Steps:\n- [ ] list the breaking changes');
  // every property is a chip, an unset one faint
  const chips = dialog.getByRole('group', { name: 'Properties', exact: true });
  await expect(chips.getByRole('button', { name: /^Due date/ })).toBeVisible();
  await chips.getByRole('button', { name: /^Priority/ }).click();
  await page.getByRole('dialog', { name: 'Priority' }).getByRole('button', { name: /^High/ }).click();
  await expect(chips.getByRole('button', { name: /High/ })).toBeVisible();
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(dialog).toBeHidden();
  await expect(toast(page, /ENG-\d+ created/).getByRole('button', { name: 'Undo' })).toBeVisible();
  await card(page, 'Write the upgrade guide').click();
  await expect(page).toHaveURL(/\/docket\/ENG-\d+$/);
  await expect(page.getByRole('textbox', { name: 'Title' })).toHaveValue('Write the upgrade guide');
  await expect(property(page, 'Priority')).toContainText('High');
  const task = page.getByRole('main').getByRole('group', { name: 'Description' }).getByRole('checkbox');
  await expect(task).not.toBeChecked();
  await task.click(); // a checklist box ticks in place and saves
  await expect(task).toBeChecked();
  expect(errors).toEqual([]);
});

test('edit an issue on its page: the title, the priority, a sub-issue @one-theme', async ({ page }) => {
  const errors = await fresh(page);
  await open(page, undefined, '/docket/ENG-8');
  const title = page.getByRole('textbox', { name: 'Title' });
  await title.fill('Search issues by their Linear key or title');
  await title.press('Enter');
  await property(page, 'Priority').click();
  await page
    .getByRole('dialog', { name: 'Priority' })
    .getByRole('button', { name: /^Urgent/ })
    .click();
  await expect(property(page, 'Priority')).toContainText('Urgent');
  const sub = page.getByRole('main').getByRole('textbox', { name: /sub-issue/i });
  await sub.fill('Index the keys');
  await sub.press('Enter');
  await expect(page.getByRole('main').getByText('Index the keys')).toBeVisible();
  await page.reload();
  await expect(page.getByRole('textbox', { name: 'Title' })).toHaveValue('Search issues by their Linear key or title');
  await expect(property(page, 'Priority')).toContainText('Urgent');
  expect(errors).toEqual([]);
});

test('comment and @mention: the teammate gets it on Docket @one-theme', async ({ page, browser }) => {
  const errors = await fresh(page);
  await open(page, undefined, '/docket/ENG-1');
  const box = page.getByRole('main').getByRole('textbox', { name: 'Comment' });
  await box.click();
  await box.pressSequentially('Can you try it on an iPad, @sa');
  await expect(page.getByRole('option', { name: /Sara/ }).first()).toBeVisible();
  await page.keyboard.press('Enter');
  await expect(box).toHaveValue(/@sara /);
  await box.pressSequentially('? Safari first.');
  await page.getByRole('main').getByRole('button', { name: 'Comment', exact: true }).click();
  const mine = page
    .getByRole('main')
    .getByRole('article', { name: 'Comment by You' })
    .filter({ hasText: 'try it on an iPad' });
  await expect(mine).toBeVisible();
  // sara: Needs you has the mention as its own row, with what was written
  const sara = await asSara(browser);
  await sara.page.goto('/');
  await sara.page.getByRole('radio', { name: 'Other' }).click();
  await expect(sara.page.getByText(/mentioned you: Can you try it on an iPad, @sara \? Safari first\./)).toBeVisible();
  await sara.context.close();
  expect(errors).toEqual([]);
});

test('decide a plan on its issue; a merge OK can be taken back within its 6 s @one-theme', async ({ page }) => {
  await fresh(page);
  await open(page, undefined, '/docket/ENG-4');
  const plan = page.getByRole('main').getByRole('region', { name: /^The plan waits for your OK/ });
  await plan.getByRole('button', { name: 'Approve the plan' }).click();
  await expect(plan).toBeHidden();
  await open(page, undefined, '/docket/ENG-5');
  const merge = () => page.getByRole('main').getByRole('region', { name: /^Ready to merge/ });
  await merge().getByRole('button', { name: 'Merge' }).click();
  await page.locator('[data-slot="toast"]').getByRole('button', { name: 'Undo' }).first().click();
  await expect(merge().getByRole('button', { name: 'Merge' })).toBeVisible();
});

test('taking a working issue off your agent asks "Stop the run?": Cancel keeps it, Stop goes ahead @one-theme', async ({
  page,
}) => {
  const errors = await fresh(page);
  const noAssignee = async () => {
    await page
      .getByRole('dialog', { name: 'Assignee' })
      .getByRole('button', { name: /^No assignee/ })
      .click();
    return page.getByRole('alertdialog', { name: 'Stop the run?' });
  };
  // on the issue's page: Cancel keeps the agent on it
  await open(page, undefined, '/docket/ENG-5');
  await property(page, 'Assignee').click();
  const asked = await noAssignee();
  await expect(asked).toContainText('taking it off stops its run');
  await asked.getByRole('button', { name: 'Cancel' }).click();
  await expect(asked).toBeHidden();
  await expect(property(page, 'Assignee')).toContainText('admin');
  // A on the board, over its card: asks too
  await open(page, 'List');
  await page.getByRole('main').getByText('Rate-limit the public API', { exact: true }).hover();
  await page.keyboard.press('a');
  await (await noAssignee()).getByRole('button', { name: 'Cancel' }).click();
  // the picked issues' Assignee: Stop takes the agent off and stops its run
  await page.getByRole('main').getByRole('checkbox', { name: 'Select “Rate-limit the public API”' }).check();
  await page.getByRole('main').getByRole('checkbox', { name: 'Select “Dark mode for the settings page”' }).check();
  await page.getByRole('toolbar', { name: '2 issues' }).getByRole('button', { name: 'Assignee' }).click();
  const both = await noAssignee();
  await both.getByRole('button', { name: 'Stop' }).click();
  await expect(both).toBeHidden();
  await open(page, undefined, '/docket/ENG-5');
  await expect(property(page, 'Assignee')).not.toContainText('admin');
  expect(errors).toEqual([]);
});

test('a failed call to the agent says why on its issue, and Retry sends it again @one-theme', async ({ page }) => {
  await fresh(page);
  await open(page, undefined, '/docket/ENG-6');
  const main = page.getByRole('main');
  await expect(main.getByText('Couldn’t start admin’s work: admin isn’t reachable right now')).toBeVisible();
  await main.getByRole('button', { name: 'Retry' }).click();
  await expect(main.getByRole('button', { name: 'Retry' })).toHaveCount(0);
});

test('a queued run says what holds it; one nothing holds is stuck, in Needs you, and Try again calls its agent @one-theme', async ({
  page,
}) => {
  const errors = await fresh(page);
  const queue = async (data: Record<string, unknown>) => {
    expect(
      (await page.request.post(`${docketOf(test.info().project.use.baseURL ?? '')}/test/queue`, { data })).ok(),
    ).toBe(true);
  };
  await queue({ issue: 'ENG-2', wait: { why: 'usage', until: Date.now() + 3 * 3_600_000, ahead: 0 } });
  await open(page, undefined, '/docket/ENG-2');
  const main = page.getByRole('main');
  await expect(main.getByText(/^Waiting for usage · starts /)).toBeVisible();
  await expect(main.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  await queue({ issue: 'ENG-2', wait: { why: 'slot', until: 0, ahead: 2 } });
  await page.reload();
  await expect(main.getByText('Waiting for a free slot · 2 runs ahead')).toBeVisible();
  await queue({ issue: 'ENG-2', ago: 6 * 60_000 }); // its agent said nothing of it for 6 minutes
  await page.reload();
  await expect(main.getByText(/^Hasn’t started · queued \d+ min ago$/)).toBeVisible();
  await page.goto('/');
  await expect(page.getByRole('main').getByText('admin’s run hasn’t started: open it and try again')).toBeVisible();
  await open(page, undefined, '/docket/ENG-2');
  await main.getByRole('button', { name: 'Try again' }).click();
  await expect(toast(page, 'Tried again: its agent looks at it now.')).toBeVisible();
  await expect(main.getByRole('button', { name: 'Try again' })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('select in the list, then change them all from the floating bar @one-theme', async ({ page }) => {
  const errors = await fresh(page);
  await open(page, 'List');
  const main = page.getByRole('main');
  await main.getByRole('checkbox', { name: 'Select “Passkey: the sign-in sheet”' }).check();
  await main.getByRole('checkbox', { name: 'Select “Passkey: recovery codes”' }).check();
  const bar = page.getByRole('toolbar', { name: '2 issues' });
  await expect(bar).toBeVisible();
  await bar.getByRole('button', { name: 'Priority' }).click();
  await page
    .getByRole('dialog', { name: 'Priority' })
    .getByRole('button', { name: /^Urgent/ })
    .click();
  const rows = column(page, 'Backlog').getByRole('listitem');
  await expect(
    rows.filter({ hasText: 'Passkey: the sign-in sheet' }).getByRole('img', { name: 'Urgent priority' }),
  ).toBeVisible();
  await expect(
    rows.filter({ hasText: 'Passkey: recovery codes' }).getByRole('img', { name: 'Urgent priority' }),
  ).toBeVisible();
  await page.keyboard.press('Escape');
  await expect(bar).toBeHidden();
  expect(errors).toEqual([]);
});

test('a board opens on what is assigned to you, and keeps the view you pick', async ({ page }) => {
  await fresh(page, false, true);
  await open(page, 'Board');
  const view = page.getByRole('main').getByRole('button', { name: /^View:/ });
  await expect(view).toHaveAccessibleName('View: Assigned to me');
  await expect(card(page, 'Search issues by their Linear key')).toBeVisible();
  await expect(card(page, 'Passkey: the sign-in sheet')).toHaveCount(0); // sara's
  await view.click();
  await menuItem(page, /^All/, { role: 'menuitemradio' }).click();
  await expect(card(page, 'Passkey: the sign-in sheet')).toBeVisible();
  await page.reload();
  await expect(page.getByRole('main').getByRole('button', { name: /^View:/ })).toHaveAccessibleName('View: All');
});

test('an issue’s address opens its page, and Back returns to the board @one-theme', async ({ page }) => {
  await fresh(page);
  await open(page, 'List');
  await card(page, 'Retry failed webhook deliveries with backoff').click();
  await expect(page).toHaveURL(/\/docket\/ENG-4$/);
  await expect(page.getByRole('textbox', { name: 'Title' })).toHaveValue(
    'Retry failed webhook deliveries with backoff',
  );
  await page.goBack();
  await expect(page).toHaveURL(/\/docket\/ENG$/);
  await expect(card(page, 'Retry failed webhook deliveries with backoff')).toBeVisible();
  // a key in any case finds it
  await page.goto('/docket/eng-5');
  await expect(page.getByRole('textbox', { name: 'Title' })).toHaveValue('Rate-limit the public API');
});

test('"/" searches the board, in descriptions too @one-theme', async ({ page }) => {
  await fresh(page);
  await open(page, 'List');
  await page.keyboard.press('/');
  const search = page.getByRole('main').getByRole('searchbox', { name: 'Search issues' });
  await expect(search).toBeFocused();
  await search.fill('exponential backoff');
  await expect(card(page, 'Retry failed webhook deliveries with backoff')).toBeVisible();
  await expect(card(page, 'Passkey: the sign-in sheet')).toHaveCount(0);
});

test('a board you only read: it says so, and offers no new issue @one-theme', async ({ page }) => {
  const errors = await fresh(page);
  await open(page, undefined, '/docket/DES');
  await expect(page.getByRole('main').getByText('You can read this board')).toBeVisible();
  await expect(page.getByRole('toolbar', { name: 'Actions' }).getByRole('button', { name: 'New issue' })).toHaveCount(
    0,
  );
  expect(errors).toEqual([]);
});

test('a private board is its owner’s alone: an admin sees how much is on it, never what @one-theme', async ({
  page,
  browser,
}) => {
  await fresh(page);
  await open(page, 'List');
  await expect(page.getByRole('main').getByText('Sara’s private board')).toBeVisible();
  await expect(page.getByText('Sara’s notes')).toHaveCount(0);
  await page.goto('/docket/NOTES');
  await expect(page.getByText('No board NOTES for you')).toBeVisible();
  await page.goto('/docket/NOTES-1');
  await expect(page.getByText('Ask about the offsite dates')).toHaveCount(0);
  const sara = await asSara(browser);
  await sara.page.goto('/docket/NOTES');
  await expect(card(sara.page, 'Ask about the offsite dates')).toBeVisible();
  await sara.context.close();
});

test('no board yet: what a board is, and the ways to start one @one-theme', async ({ page }) => {
  const errors = await fresh(page, true);
  await page.goto('/docket');
  const main = page.getByRole('main');
  await expect(main.getByText('No boards yet')).toBeVisible();
  await expect(main.getByRole('button', { name: 'Import from Linear' })).toBeVisible();
  await main.getByRole('button', { name: 'New private board' }).click();
  const made = page.getByRole('dialog', { name: 'New board' });
  await made.getByRole('textbox', { name: 'Board name' }).fill('My things');
  await expect(made.getByRole('textbox', { name: 'Key' })).toHaveValue('MT');
  await made.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page).toHaveURL(/\/docket\/MT$/);
  await expect(main.getByText('No issues yet')).toBeVisible();
  expect(errors).toEqual([]);
});

test('a team board: made from Boards…, a person added as a viewer; they read it and can only comment @one-theme', async ({
  page,
  browser,
}) => {
  const errors = await fresh(page);
  await open(page, 'List');
  await more(page, 'Boards…');
  await page.getByRole('dialog', { name: 'Boards' }).getByRole('button', { name: 'New team board…' }).click();
  const made = page.getByRole('dialog', { name: 'New board' });
  await made.getByRole('textbox', { name: 'Board name' }).fill('Platform Ops');
  await expect(made.getByRole('textbox', { name: 'Key' })).toHaveValue('PO');
  await made.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(page).toHaveURL(/\/docket\/PO$/);
  await more(page, 'Members');
  await expect(page).toHaveURL(/\/docket\/PO\/settings\/members$/);
  await page.getByRole('main').getByRole('button', { name: 'Add a person' }).click();
  await page.getByRole('dialog').getByRole('button', { name: /^Sara/ }).click();
  const sara = page.getByRole('main').getByRole('listitem').filter({ hasText: 'Sara' });
  await expect(sara).toBeVisible();
  await sara.getByRole('button', { name: /^Role/ }).click();
  await menuItem(page, /^Viewer/, { role: 'menuitemradio' }).click();
  await expect(sara).toContainText('Viewer');
  await open(page, undefined, '/docket/PO');
  // the board itself, not only its name from the list of boards: its keys are on once it is in
  await expect(page.getByRole('main').getByText('No issues yet')).toBeVisible();
  await page.keyboard.press('c');
  await page.getByRole('dialog', { name: 'New issue' }).getByRole('textbox', { name: 'Title' }).fill('Rotate the keys');
  await page.getByRole('dialog', { name: 'New issue' }).getByRole('button', { name: 'Create', exact: true }).click();
  await expect(card(page, 'Rotate the keys')).toBeVisible();
  const them = await asSara(browser);
  await them.page.goto('/docket/PO-1');
  const main = them.page.getByRole('main');
  await expect(main.getByRole('heading', { level: 2, name: 'Rotate the keys' })).toBeVisible(); // read, not a field
  await expect(main.getByRole('textbox', { name: 'Title' })).toHaveCount(0);
  await main.getByRole('textbox', { name: 'Comment' }).fill('Which keys first?');
  await main.getByRole('button', { name: 'Comment', exact: true }).click();
  await expect(main.getByRole('article', { name: 'Comment by You' })).toBeVisible();
  await them.context.close();
  expect(errors).toEqual([]);
});

test('board settings: Board, Agents and Linear, each a page @one-theme', async ({ page }) => {
  const errors = await fresh(page);
  await open(page, 'List');
  await more(page, 'Board settings');
  await expect(page).toHaveURL(/\/docket\/ENG\/settings$/);
  const main = page.getByRole('main');
  for (const part of ['Board', 'Agents', 'Linear'])
    await expect(main.getByRole('link', { name: new RegExp(`^${part}`) }).first()).toBeVisible();
  await main
    .getByRole('link', { name: /^Agents/ })
    .first()
    .click();
  await expect(main.getByRole('radiogroup', { name: 'How much do agents do on their own?' })).toBeVisible();
  expect(errors).toEqual([]);
});

test('archive: Undo brings it back at once @one-theme', async ({ page }) => {
  await fresh(page);
  await open(page, undefined, '/docket/ENG-8');
  await more(page, 'Archive');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Archive' }).click();
  await expect(page).toHaveURL(/\/docket\/ENG$/);
  await toast(page, 'Archived ENG-8.').getByRole('button', { name: 'Undo' }).click();
  await expect(toast(page, 'ENG-8 is back.')).toBeVisible();
});

test('delete a board from its menu: it says what goes, and goes once its key is typed @one-theme', async ({ page }) => {
  const errors = await fresh(page);
  await open(page, 'List');
  await more(page, 'Delete board…');
  const asked = page.getByRole('dialog', { name: 'Delete ENG?' });
  await expect(asked.getByText(/So do its members, invitations and agents’ access\./)).toBeVisible();
  const go = asked.getByRole('button', { name: 'Delete', exact: true });
  await expect(go).toBeDisabled();
  await asked.getByRole('textbox', { name: 'Board key' }).fill('eng');
  await go.click();
  await expect(toast(page, 'Deleted Engineering.')).toBeVisible();
  await expect(page).not.toHaveURL(/\/docket\/ENG/);
  await page.goto('/docket/ENG');
  await expect(page.getByRole('main').getByText('No board ENG for you')).toBeVisible();
  expect(errors).toEqual([]);
});

test('archive a board from its menu; Archived boards… brings it back, its settings keep both @one-theme', async ({
  page,
  browser,
}) => {
  const errors = await fresh(page);
  await open(page, 'List');
  await more(page, 'Archive board…');
  await page.getByRole('alertdialog').getByRole('button', { name: 'Archive' }).click();
  await expect(toast(page, 'Board archived.')).toBeVisible();
  await more(page, 'Boards…');
  await page
    .getByRole('dialog', { name: 'Boards' })
    .getByRole('button', { name: /^Archived boards…/ })
    .click();
  const archived = page.getByRole('dialog', { name: 'Archived boards' });
  await archived.getByRole('button', { name: 'Engineering: actions' }).click();
  await page.getByRole('menuitem', { name: 'Restore' }).click();
  await expect(page).toHaveURL(/\/docket\/ENG$/);
  await expect(toast(page, 'Engineering is back.')).toBeVisible();
  await page.goto('/docket/ENG/settings/details');
  const advanced = page.getByRole('main').getByRole('list', { name: 'Advanced' });
  await expect(advanced.getByRole('button', { name: 'Archive board…' })).toBeVisible();
  await expect(advanced.getByRole('button', { name: 'Delete board…' })).toBeVisible();
  // a member has neither
  const them = await asSara(browser);
  await open(them.page, undefined, '/docket/ENG');
  await them.page.getByRole('toolbar', { name: 'Actions' }).getByRole('button', { name: 'More', exact: true }).click();
  await expect(them.page.getByRole('menuitem', { name: 'Board settings' })).toBeVisible();
  await expect(them.page.getByRole('menuitem', { name: /^(Archive|Delete) board…$/ })).toHaveCount(0);
  await them.context.close();
  expect(errors).toEqual([]);
});

for (const width of [390, 320])
  test(`a phone at ${width}: a new issue fills the screen with its chips on a bar, nothing sideways @phone @keyboard`, async ({
    page,
  }, info) => {
    test.skip(!isPhone(info));
    const errors = await fresh(page);
    await page.setViewportSize({ width, height: 700 });
    await open(page);
    await page.getByRole('toolbar', { name: 'Actions' }).getByRole('button', { name: 'New issue' }).tap();
    const dialog = page.getByRole('dialog', { name: 'New issue' });
    await expect(dialog.getByRole('textbox', { name: 'Title' })).toBeFocused();
    await expect(dialog.getByRole('button', { name: 'Board: Engineering' })).toBeVisible();
    // the chips scroll sideways in their row, over the formatting keys
    const dock = dialog.getByRole('group', { name: 'Properties and formatting' });
    await expect(
      dock.getByRole('group', { name: 'Properties', exact: true }).getByRole('button').first(),
    ).toBeVisible();
    await expect(dock.getByRole('toolbar', { name: 'Formatting' })).toBeVisible();
    // the tab bar steps aside while typing
    await expect(page.getByRole('navigation', { name: 'Places' })).toBeHidden();
    await expect.poll(async () => (await dialog.boundingBox())?.width ?? 0).toBeGreaterThan(width - 24);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    await dialog.getByRole('textbox', { name: 'Title' }).fill('From the phone');
    await dialog.getByRole('button', { name: 'Create', exact: true }).tap();
    await expect(dialog).toBeHidden();
    await expect(page.getByRole('navigation', { name: 'Places' })).toBeVisible();
    expect(errors).toEqual([]);
  });

// an 8×8 PNG, the file the upload tests attach
const PIXEL = {
  name: 'pixel.png',
  mimeType: 'image/png',
  buffer: Buffer.from(
    'iVBORw0KGgoAAAANSUhEUgAAAAgAAAAICAIAAABLbSncAAAAEUlEQVR4nGOIy7qEFTEMLQkA8BFmgbrTX8QAAAAASUVORK5CYII=',
    'base64',
  ),
};
const ATTACHED = /!\[pixel\.png\]\(\/api\/docket\/attachment\?id=[0-9a-f]{32}\)/;

test('attach an image to a comment: it uploads into the text and shows in the comment; a text file is refused @one-theme', async ({
  page,
}) => {
  const errors = await fresh(page);
  await open(page, undefined, '/docket/ENG-1');
  const main = page.getByRole('main');
  const box = main.getByRole('textbox', { name: 'Comment' });
  await box.fill('The sign-in sheet on an iPad:');
  const picker = main.locator('input[type="file"]');
  await picker.setInputFiles(PIXEL);
  await expect(box).toHaveValue(ATTACHED);
  await expect(main.getByRole('button', { name: 'Comment', exact: true })).toBeEnabled();
  await main.getByRole('button', { name: 'Comment', exact: true }).click();
  const image = main.getByRole('article', { name: 'Comment by You' }).getByRole('img', { name: 'pixel.png' });
  await expect(image).toBeVisible();
  // it loaded: the hub hands Docket's file on
  await expect.poll(() => image.evaluate((img: HTMLImageElement) => img.naturalWidth)).toBe(8);
  await picker.setInputFiles({ name: 'notes.txt', mimeType: 'text/plain', buffer: Buffer.from('not an image') });
  await expect(main.getByRole('alert')).toContainText('Couldn’t attach notes.txt: Only images');
  await expect(box).toHaveValue('');
  expect(errors).toEqual([]);
});

test('a new issue takes an image from its keyboard bar @one-theme', async ({ page }) => {
  const errors = await fresh(page);
  await open(page, 'List');
  await page.keyboard.press('c');
  const dialog = page.getByRole('dialog', { name: 'New issue' });
  await dialog.getByRole('textbox', { name: 'Title' }).fill('The login page on an iPad');
  const chooser = page.waitForEvent('filechooser');
  await dialog
    .getByRole('toolbar', { name: 'Formatting' })
    .getByRole('button', { name: 'Attach an image or a PDF' })
    .click();
  await (await chooser).setFiles(PIXEL);
  await expect(dialog.getByRole('textbox', { name: 'Description' })).toHaveValue(ATTACHED);
  await dialog.getByRole('button', { name: 'Create', exact: true }).click();
  await expect(dialog).toBeHidden();
  await card(page, 'The login page on an iPad').click();
  await expect(
    page.getByRole('main').getByRole('group', { name: 'Description' }).getByRole('img', { name: 'pixel.png' }),
  ).toBeVisible();
  expect(errors).toEqual([]);
});

test('a board shows two weeks of closed issues: the older ones page in, 50 at a time @one-theme', async ({ page }) => {
  const errors = await fresh(page);
  const made = await page.request.post(`${docketOf(test.info().project.use.baseURL ?? '')}/test/old-closed`, {
    data: { count: 60 },
  });
  expect(made.ok()).toBe(true);
  await open(page, 'List');
  const main = page.getByRole('main');
  const older = main.getByRole('listitem').filter({ hasText: '60 older closed issues' });
  await expect(older).toContainText('Closed over two weeks ago');
  await expect(main.getByText('Old closed issue 1', { exact: true })).toHaveCount(0);
  await older.getByRole('button', { name: 'Show 50' }).click();
  await expect(older).toContainText('50 shown, 10 more');
  await expect(card(page, 'Old closed issue 1')).toBeVisible();
  await expect(card(page, 'Old closed issue 51')).toHaveCount(0);
  await older.getByRole('button', { name: 'Show 10 more' }).click();
  await expect(older).toContainText('All shown');
  await expect(card(page, 'Old closed issue 60')).toBeVisible();
  // the status line counts the open ones only (the dot between its parts is drawn, not text)
  await expect(main.locator('header')).toContainText(/Team · 2 members\s*\d+ open · \d+ in progress/);
  expect(errors).toEqual([]);
});

test('older closed issues that fail to load say why and can be asked for again @one-theme', async ({ page }) => {
  await fresh(page);
  const made = await page.request.post(`${docketOf(test.info().project.use.baseURL ?? '')}/test/old-closed`, {
    data: { count: 3 },
  });
  expect(made.ok()).toBe(true);
  await page.route('**/api/docket/closed**', (r) =>
    r.fulfill({ status: 502, json: { error: 'Docket is not reachable right now.' } }),
  );
  await open(page, 'List');
  const older = page.getByRole('main').getByRole('listitem').filter({ hasText: '3 older closed issues' });
  await older.getByRole('button', { name: 'Show 3' }).click();
  await expect(
    page.locator('[data-slot="toast"]').filter({ hasText: 'Docket is not reachable right now.' }),
  ).toBeVisible();
  await page.unroute('**/api/docket/closed**');
  await older.getByRole('button', { name: 'Show 3' }).click();
  await expect(older).toContainText('All shown');
  await expect(card(page, 'Old closed issue 3')).toBeVisible();
});

test('a run whose chat went quiet asks its owner: Nudge or Stop @one-theme', async ({ page }) => {
  const errors = await fresh(page);
  const said = await page.request.post(`${docketOf(test.info().project.use.baseURL ?? '')}/test/report`, {
    data: {
      issue: 'ENG-5',
      stage: 'reviewing',
      detail: 'Review passed',
      ask: { kind: 'stalled', text: 'Its T3 chat showed nothing for 20 minutes.' },
    },
  });
  expect(said.ok()).toBe(true);
  await open(page, undefined, '/docket/ENG-5');
  const quiet = page.getByRole('main').getByRole('region', { name: /^Its chat went quiet/ });
  await expect(quiet.getByRole('button', { name: 'Stop' })).toBeVisible();
  await quiet.getByRole('button', { name: 'Nudge' }).click();
  await expect(toast(page, 'Nudged: it carries on.')).toBeVisible();
  expect(errors).toEqual([]);
});

// A failed run whose agent still holds its approved plan in a chat (review: its work handed over, its PR open), as its
// pipeline reports it.
async function failedWithPlan(page: Page, resumable: 'approved' | 'review' = 'approved') {
  const said = await page.request.post(`${docketOf(test.info().project.use.baseURL ?? '')}/test/report`, {
    data: { issue: 'ENG-5', stage: 'failed', detail: 'T3 did not take the go-ahead.', resumable },
  });
  expect(said.ok()).toBe(true);
}

const RESUME_ROW = 'admin’s run failed after its plan was approved';
const REVIEW_ROW = 'admin’s run failed with its PR in review';

test('a failed run its agent can resume is in Needs you, never all caught up, and Dismiss leaves it @one-theme', async ({
  page,
}) => {
  const errors = await fresh(page);
  await failedWithPlan(page);
  await page.goto('/');
  const row = page.getByRole('main').getByText(RESUME_ROW);
  await expect(row).toBeVisible();
  await expect(page.getByRole('main').getByText('All caught up')).toHaveCount(0);
  await page
    .getByRole('main')
    .getByRole('listitem')
    .filter({ hasText: RESUME_ROW })
    .getByRole('button', { name: 'Dismiss' })
    .click();
  await expect(row).toHaveCount(0);
  await open(page, undefined, '/docket/ENG-5');
  await expect(page.getByRole('main').getByRole('button', { name: 'Resume' })).toHaveCount(0);
  expect(errors).toEqual([]);
});

test('a failed run’s issue has Resume beside Start; Resume starts its new run and the item leaves Needs you @one-theme', async ({
  page,
}) => {
  const errors = await fresh(page);
  await failedWithPlan(page);
  await open(page, undefined, '/docket/ENG-5');
  const main = page.getByRole('main');
  await expect(main.getByRole('button', { name: 'Start now' })).toBeVisible();
  await main.getByRole('button', { name: 'Resume · back to work' }).click();
  await expect(toast(page, 'Resumed: back to work, in the chat that holds its plan.')).toBeVisible();
  await expect(main.getByRole('button', { name: 'Resume' })).toHaveCount(0);
  await page.goto('/');
  await expect(page.getByRole('main').getByText(RESUME_ROW)).toHaveCount(0);
  expect(errors).toEqual([]);
});

for (const phone of [false, true]) {
  test(`Resume in Needs you, on the issue and the empty Needs you, ${phone ? 'on a phone at 390 and 320 @phone' : 'at 1440'}`, async ({
    page,
  }, info) => {
    const errors = await fresh(page);
    await failedWithPlan(page);
    const theme = info.project.name.endsWith('dark') ? 'dark' : 'light';
    const widths = phone ? [390, 320] : [1440];
    for (const width of widths) {
      await page.setViewportSize({ width, height: phone ? 844 : 900 });
      await page.goto('/');
      await expect(page.getByRole('main').getByText(RESUME_ROW)).toBeVisible();
      await expect(page.getByRole('main').getByRole('button', { name: 'Resume' })).toBeVisible();
      if (shots) await page.screenshot({ path: `${shots}/needs-resume-${width}-${theme}.png`, fullPage: true });
      await open(page, undefined, '/docket/ENG-5');
      await expect(page.getByRole('main').getByRole('button', { name: 'Resume' })).toBeVisible();
      if (shots) await page.screenshot({ path: `${shots}/issue-resume-${width}-${theme}.png`, fullPage: true });
    }
    await asksAll(page);
    await page.route(/\/api\/overview$/, async (route) => {
      const res = await route.fetch();
      await route.fulfill({ response: res, json: { ...((await res.json()) as object), needs: [] } });
    });
    for (const width of widths) {
      await page.setViewportSize({ width, height: phone ? 844 : 900 });
      await page.goto('/');
      await expect(page.getByRole('main').getByText('No unread notifications')).toBeVisible();
      if (shots) await page.screenshot({ path: `${shots}/needs-empty-${width}-${theme}.png`, fullPage: true });
    }
    expect(errors).toEqual([]);
  });

  test(`Resume of a run whose PR was in review says review again, ${phone ? 'on a phone at 390 and 320 @phone' : 'at 1440'}`, async ({
    page,
  }, info) => {
    const errors = await fresh(page);
    await failedWithPlan(page, 'review');
    const theme = info.project.name.endsWith('dark') ? 'dark' : 'light';
    for (const width of phone ? [390, 320] : [1440]) {
      await page.setViewportSize({ width, height: phone ? 844 : 900 });
      await page.goto('/');
      await expect(page.getByRole('main').getByText(REVIEW_ROW)).toBeVisible();
      await expect(page.getByRole('main').getByRole('button', { name: 'Resume · review again' })).toBeVisible();
      if (shots) await page.screenshot({ path: `${shots}/needs-resume-review-${width}-${theme}.png`, fullPage: true });
      await open(page, undefined, '/docket/ENG-5');
      await expect(page.getByRole('main').getByRole('button', { name: 'Resume · review again' })).toBeVisible();
      if (shots) await page.screenshot({ path: `${shots}/issue-resume-review-${width}-${theme}.png`, fullPage: true });
    }
    expect(errors).toEqual([]);
  });
}

test('@mention a companion that can’t read the board: one tap gives it access and sends the comment @one-theme', async ({
  page,
}) => {
  const errors = await fresh(page);
  await open(page, undefined, '/docket/DES-1');
  const main = page.getByRole('main');
  const box = main.getByRole('textbox', { name: 'Comment' });
  await box.fill('@qa which sizes do we ship?');
  await main.getByRole('button', { name: 'Comment', exact: true }).click();
  const refused = toast(page, 'QA can’t see this board yet.');
  await expect(box).toHaveValue('@qa which sizes do we ship?');
  await refused.getByRole('button', { name: 'Give QA access' }).click();
  await expect(
    main.getByRole('article', { name: 'Comment by You' }).filter({ hasText: 'which sizes do we ship?' }),
  ).toBeVisible();
  await expect(box).toHaveValue('');
  expect(errors).toEqual([]);
});

for (const width of [390, 320])
  test(`a phone at ${width}: an issue’s comment box is pinned in the tab bar’s place, opens up and rides the keyboard @phone @keyboard`, async ({
    page,
  }, info) => {
    test.skip(!isPhone(info));
    const errors = await fresh(page);
    await fakeKeyboard(page);
    await page.setViewportSize({ width, height: 700 });
    await open(page, undefined, '/docket/ENG-1');
    const composer = page.getByRole('region', { name: 'Comment on the issue' });
    await expect(composer).toBeVisible();
    await expect(page.getByRole('navigation', { name: 'Places' })).toBeHidden();
    await expect
      .poll(async () => {
        const shut = await composer.boundingBox();
        return shut ? [shut.y + shut.height > 700 - 40, shut.height < 72] : null;
      })
      .toEqual([true, true]);
    const box = composer.getByRole('textbox', { name: 'Comment' });
    await box.tap();
    await keyboard(page, 300);
    // opened: the formatting keys show under it, its bottom on the keyboard
    const keys = composer.getByRole('toolbar', { name: 'Formatting' });
    await expect(keys.getByRole('button', { name: 'Attach an image or a PDF' })).toBeVisible();
    await expect
      .poll(async () =>
        Math.round(((await composer.boundingBox())?.y ?? 0) + ((await composer.boundingBox())?.height ?? 0)),
      )
      .toBe(700 - 300);
    expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
    // a key formats the text and leaves the keyboard up
    await keys.getByRole('button', { name: 'Checklist' }).tap();
    await expect(box).toHaveValue('- [ ] ');
    await expect(box).toBeFocused();
    await box.fill('Checked on an iPhone: fine.');
    await composer.getByRole('button', { name: 'Comment', exact: true }).tap();
    await expect(
      page
        .getByRole('main')
        .getByRole('article', { name: 'Comment by You' })
        .filter({ hasText: 'Checked on an iPhone' }),
    ).toBeVisible();
    // the keyboard down and the box left: it shuts back to one line in the tab bar's place
    await keyboard(page, 0);
    await page.getByRole('main').getByRole('heading', { name: 'Activity' }).tap();
    await expect(keys).toBeHidden();
    await expect.poll(async () => (await composer.boundingBox())?.height ?? 0).toBeLessThan(72);
    // leaving the issue brings the tab bar back
    await page.getByRole('button', { name: 'Back to Engineering' }).tap();
    await expect(page).toHaveURL(/\/docket\/ENG$/);
    await expect(page.getByRole('navigation', { name: 'Places' })).toBeVisible();
    expect(errors).toEqual([]);
  });

test('a desktop row hovered keeps its swipe actions out of sight: its own Agent chip and status mark stay in reach @one-theme', async ({
  page,
}) => {
  await fresh(page);
  // what a point in the middle of an element hits: the element itself, or what lies over it
  const onTop = (target: ReturnType<Page['locator']>) =>
    target.evaluate((el) => {
      const box = el.getBoundingClientRect();
      const hit = document.elementFromPoint(box.x + box.width / 2, box.y + box.height / 2);
      return !!hit && el.contains(hit);
    });
  const reached = (row: ReturnType<Page['locator']>) =>
    row.getByRole('group', { name: 'Actions' }).evaluate((el) => getComputedStyle(el).clipPath === 'none');
  await open(page, 'To do');
  // a row that waits on the person: its Answer stays under it
  const asking = page.getByRole('main').getByRole('list', { name: 'Needs you' }).getByRole('listitem').first();
  await asking.hover();
  expect(await reached(asking)).toBe(false);
  // Backlog holds one open issue not on an agent yet: its row offers the hand-off as a chip
  await page
    .getByRole('main')
    .getByRole('button', { name: /^Backlog \d/ })
    .click();
  const chip = page
    .getByRole('main')
    .getByRole('button', { name: /^Hand “/ })
    .first();
  const row = page
    .getByRole('main')
    .getByRole('listitem')
    .filter({ has: page.getByRole('button', { name: /^Hand “/ }) })
    .first();
  await row.hover();
  expect(await reached(row)).toBe(false);
  expect(await onTop(chip)).toBe(true);
  // a chip like the others: a gray fill, no outline of its own
  const look = await chip.evaluate((el) => {
    const s = getComputedStyle(el);
    return { fill: s.backgroundColor, border: s.borderTopStyle === 'none' || s.borderTopWidth === '0px' };
  });
  expect(look.fill).not.toBe('rgba(0, 0, 0, 0)');
  expect(look.border).toBe(true);

  await open(page, 'List');
  const mark = page
    .getByRole('main')
    .getByRole('button', { name: /^Status: / })
    .first();
  await expect(mark).toBeVisible();
  const listRow = page
    .getByRole('main')
    .getByRole('listitem')
    .filter({ has: page.getByRole('button', { name: /^Status: / }) })
    .first();
  await listRow.hover();
  expect(await reached(listRow)).toBe(false);
});

test('a phone’s To do: what is yours first, a tap opens an issue @phone', async ({ page }) => {
  await fresh(page, false, true);
  await open(page); // a phone opens on its To do
  await expect(page.getByRole('main').getByRole('region').first()).toHaveAccessibleName('Needs you');
  // a row's swipe actions wait under it until it is swiped
  await expect(page.getByRole('main').locator('[data-swipe-action]').first()).toBeAttached();
  for (const action of await page.getByRole('main').locator('[data-swipe-action]').all())
    await expect(action).toBeHidden();
  await card(page, 'Rate-limit the public API').click();
  await expect(page).toHaveURL(/\/docket\/ENG-5$/);
});

for (const phone of [false, true]) {
  test(`a question is answered in its card: the field is right there, Send sends the text, Skip declines, ${phone ? 'on a phone at 390 and 320 @phone @keyboard' : 'at 1440'}`, async ({
    page,
  }, info) => {
    const errors = await fresh(page);
    const theme = info.project.name.endsWith('dark') ? 'dark' : 'light';
    const said = await page.request.post(`${docketOf(test.info().project.use.baseURL ?? '')}/test/report`, {
      data: {
        issue: 'ENG-5',
        stage: 'reviewing',
        detail: 'Review passed',
        ask: {
          kind: 'question',
          text: 'There is no PR to report yet. Should I (a) let the runs finish and then open the draft PR (recommended), or (b) stop now and hand back without a PR? Opening a placeholder draft PR now would mean an empty or fake commit, so I will not do that.',
        },
      },
    });
    expect(said.ok()).toBe(true);
    for (const width of phone ? [390, 320] : [1440]) {
      await page.setViewportSize({ width, height: phone ? 844 : 900 });
      await open(page, undefined, '/docket/ENG-5');
      const asked = page.getByRole('main').getByRole('region', { name: /^A question for you/ });
      await expect(asked.getByText('Asks', { exact: true })).toBeVisible();
      await expect(asked.getByText('Goes out')).toHaveCount(0);
      await expect(asked.getByRole('button', { name: 'Change…' })).toHaveCount(0);
      const send = asked.getByRole('button', { name: 'Send' });
      await expect(send).toBeDisabled();
      if (shots) await page.screenshot({ path: `${shots}/question-${width}-${theme}.png`, fullPage: true });
      const field = asked.getByRole('textbox', { name: 'Your answer' });
      if (phone) await field.tap();
      await field.fill('(a), and post the numbers when the runs are done.');
      await expect(send).toBeEnabled();
      expect(await page.evaluate(() => document.documentElement.scrollWidth)).toBeLessThanOrEqual(width);
      if (shots) await page.screenshot({ path: `${shots}/question-typed-${width}-${theme}.png` });
    }
    await page
      .getByRole('main')
      .getByRole('region', { name: /^A question for you/ })
      .getByRole('button', { name: 'Send' })
      .click();
    await expect(page.getByRole('main').getByRole('region', { name: /^A question for you/ })).toBeHidden();
    expect(errors).toEqual([]);
  });
}
