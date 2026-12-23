import { expect, test, type Page } from '@playwright/test';
import { asksAll, group, guard, settled } from '#tests/web/support/e2e.ts';

// Channels: a person's chat-app accounts, each with the companions that answer on it. The channels service answers
// from a fixture here (route-mocked): listing, adding, renaming, moving and attaching.

const token = (label: string, set = false) => ({
  file: label.toLowerCase().replaceAll(' ', '_'),
  label,
  how: `Paste the ${label}.`,
  required: true,
  set,
});
const APPS = [
  {
    id: 'slack',
    name: 'Slack',
    icon: '',
    about: 'A Slack app',
    pairing: 'bot',
    account: 'bot',
    secrets: [token('Bot token'), token('App token')],
  },
  {
    id: 'telegram',
    name: 'Telegram',
    icon: '',
    about: 'A Telegram bot',
    pairing: 'bot',
    account: 'bot',
    secrets: [token('Bot token')],
  },
  {
    id: 'whatsapp',
    name: 'WhatsApp',
    icon: '',
    about: 'Your WhatsApp',
    pairing: 'device',
    account: 'self',
    secrets: [],
  },
];
const at = (companion: string, display: string, extra: object = {}) => ({
  companion,
  display,
  name: '',
  default: true,
  triggers: [],
  words: [`@${display}`],
  access: [],
  ...extra,
});
const channel = (id: string, app: string, label: string, state: string, attach: object[], secrets: object[] = []) => {
  // on the owner's own account several companions share it; a bot holds one
  const shared = APPS.find((a) => a.id === app)?.account === 'self';
  return {
    id,
    app,
    label,
    state,
    reason: null,
    retries: 0,
    detail: '',
    link: null,
    attach,
    shared,
    takesMore: shared || attach.length === 0,
    secrets,
  };
};
const MINE = [
  channel(
    'ch-work',
    'slack',
    'Work Slack',
    'live',
    [at('scout', 'Scout')],
    [token('Bot token', true), token('App token', true)],
  ),
  channel('ch-team', 'slack', 'Team Slack', 'unconfigured', [], [token('Bot token'), token('App token')]),
  channel('ch-family', 'whatsapp', 'Family WhatsApp', 'live', [
    at('scout', 'Scout', { triggers: ['/scout'], words: ['/scout'] }),
    at('helper', 'Helper', { default: false, triggers: ['/h'], words: ['/h'] }),
  ]),
];
const channelsPage = (mine: object[]) => ({
  person: 'admin@example.com',
  reachable: true,
  apps: APPS,
  mine,
  companions: [
    { name: 'scout', display: 'Scout' },
    { name: 'helper', display: 'Helper' },
  ],
  others: [],
});

/** The channels service, answering from `mine`; what the page asks it to do lands in the returned list. */
async function channels(page: Page, mine: object[] = MINE) {
  const asked: { path: string; body: Record<string, unknown> }[] = [];
  await asksAll(page);
  await page.route(/\/api\/channels(\/[\w-]+\/[\w-]+)?$/, (route) => {
    const path = new URL(route.request().url()).pathname;
    if (route.request().method() === 'GET') return route.fulfill({ json: channelsPage(mine) });
    asked.push({ path, body: route.request().postDataJSON() as Record<string, unknown> });
    return route.fulfill({ json: { ok: true, message: '(test) not sent' } });
  });
  return asked;
}

test('channels: grouped by app, a group folds and stays folded, each opens its page @one-theme', async ({ page }) => {
  await guard(page);
  await channels(page);
  await page.goto('/channels');
  await settled(page);
  const slack = group(page, /^Slack/);
  await expect(slack.getByRole('link', { name: /^Work Slack/ })).toContainText('Scout');
  await expect(slack.getByRole('link', { name: /^Team Slack/ })).toBeVisible();
  await expect(group(page, /^WhatsApp/).getByRole('link', { name: /^Family WhatsApp/ })).toBeVisible();
  await page
    .getByRole('main')
    .getByRole('button', { name: /^Slack/ })
    .click();
  await expect(slack.getByRole('link', { name: /^Work Slack/ })).toBeHidden();
  await page.reload();
  await settled(page);
  await expect(slack.getByRole('link', { name: /^Work Slack/ })).toBeHidden();
  await page
    .getByRole('main')
    .getByRole('button', { name: /^Slack/ })
    .click();
  await slack.getByRole('link', { name: /^Work Slack/ }).click();
  await expect(page).toHaveURL(/\/channels\/ch-work$/);
  await expect(page.getByRole('textbox', { name: 'Name' })).toHaveValue('Work Slack');
});

test('channels: none yet says how to add one @one-theme', async ({ page }) => {
  await guard(page);
  await channels(page, []);
  await page.goto('/channels');
  await settled(page);
  await expect(page.getByRole('main').getByText('No channels yet')).toBeVisible();
});

test('channels: add one from a sheet, the app picked and named (intercepted) @one-theme', async ({ page }) => {
  await guard(page);
  const asked = await channels(page);
  await page.goto('/channels');
  await settled(page);
  await page.getByRole('main').getByRole('button', { name: 'Add a channel' }).click();
  const sheet = page.getByRole('dialog', { name: 'Add a channel' });
  await sheet.getByRole('button', { name: /^Telegram/ }).click();
  await sheet.getByRole('textbox', { name: 'Name' }).fill('Family bot');
  await sheet.getByRole('button', { name: 'Add Telegram' }).click();
  await expect(sheet).toBeHidden();
  expect(asked).toEqual([{ path: '/api/channels', body: { app: 'telegram', label: 'Family bot' } }]);
});

test('a channel is renamed where its name shows: Enter saves, Escape puts it back (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  const asked = await channels(page);
  await page.goto('/channels/ch-work');
  await settled(page);
  const name = page.getByRole('textbox', { name: 'Name' });
  await name.fill('Old Slack');
  await name.press('Escape');
  await expect(name).toHaveValue('Work Slack');
  expect(asked).toEqual([]);
  await name.fill('Work Slack (old)');
  await name.press('Enter');
  await expect
    .poll(() => asked)
    .toEqual([{ path: '/api/channels/ch-work/label', body: { label: 'Work Slack (old)' } }]);
});

test('a channel moves to another companion after a confirm (intercepted) @one-theme', async ({ page }) => {
  await guard(page);
  const asked = await channels(page);
  await page.goto('/channels/ch-work');
  await settled(page);
  await page.getByRole('main').getByRole('button', { name: 'Connect to another companion…' }).click();
  await page
    .getByRole('dialog', { name: 'Connect to another companion' })
    .getByRole('button', { name: 'Helper' })
    .click();
  const confirm = page.getByRole('alertdialog', { name: 'Connect Work Slack to Helper?' });
  await expect(confirm).toContainText('instead of Scout');
  await confirm.getByRole('button', { name: 'Connect' }).click();
  await expect.poll(() => asked).toEqual([{ path: '/api/channels/ch-work/move', body: { companion: 'helper' } }]);
});

test('a companion on a channel: its name there and who may call it, saved together (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  const asked = await channels(page);
  await page.goto('/channels/ch-family');
  await settled(page);
  await page
    .getByRole('main')
    .getByRole('button', { name: /^Helper/ })
    .click();
  const sheet = page.getByRole('dialog', { name: 'Helper on Family WhatsApp' });
  await sheet.getByRole('textbox', { name: 'Name here' }).fill('Helper at home');
  expect(asked).toEqual([]);
  await sheet.getByRole('button', { name: 'Save', exact: true }).click();
  await expect
    .poll(() => asked)
    .toEqual([
      {
        path: '/api/channels/ch-family/attach',
        body: expect.objectContaining({ companion: 'helper', name: 'Helper at home', default: false }),
      },
    ]);
});

test('a channel waiting for its tokens says which, and a token is set in a sheet (intercepted) @one-theme', async ({
  page,
}) => {
  await guard(page);
  const asked = await channels(page);
  await page.goto('/channels/ch-team');
  await settled(page);
  await page
    .getByRole('main')
    .getByRole('button', { name: /^Bot token/ })
    .click();
  const sheet = page.getByRole('dialog', { name: /Bot token/ });
  await sheet.getByRole('textbox').first().fill('xoxb-example');
  await sheet.getByRole('button', { name: 'Save', exact: true }).click();
  await expect
    .poll(() => asked)
    .toEqual([{ path: '/api/channels/ch-team/secret', body: { file: 'bot_token', value: 'xoxb-example' } }]);
});
