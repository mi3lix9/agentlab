// What each person reaches (hub/tests/test_hub.py Scope): their own agents and companions whole, an admin others'
// health and counts but never their insides, and nobody else's anything.
import { beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, readFileSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { companionPage, companionSecrets } from '#backend/src/features/companions/utils/screens.ts';
import { COMPANION, OTHER } from '#tests/backend/support/hub/fixtures.ts';
import { get, post, proved, testHub, viewAs, type Answer, type TestHub } from '#tests/backend/support/hub/harness.ts';

const ADMIN = proved('admin@example.com');
const SARA = proved('sara@example.com');

let t: TestHub;
beforeEach(() => {
  t = testHub();
});

function said(a: Answer): unknown {
  const body = a.json as { ok?: boolean; message?: unknown; error?: unknown };
  return a.status === 200 ? body.message : body.error;
}

describe('approvals', () => {
  test("the owner answers their companion's approvals and nobody else's", async () => {
    const page = companionPage(viewAs(t, 'admin@example.com'), COMPANION) as {
      decisions: { id: string; state: string }[];
    };
    expect(page.decisions.map((d) => [d.id, d.state])).toContainEqual(['item|t2|4', 'waiting']);
    const decide = (body: object): Promise<Answer> => post(t, `/api/companions/${COMPANION}/decide`, body, ADMIN);
    const undo = (): Promise<Answer> => post(t, `/api/companions/${COMPANION}/undo`, { id: 'item|t2|4' }, ADMIN);
    const asked = t.background.asks;

    // a yes waits in the hub first: undone, it never reaches the companion
    expect(String(said(await decide({ id: 'item|t2|4', approve: true })))).toStartWith('Post it');
    expect(t.background.held.has(`${COMPANION}|item|t2|4`)).toBe(true);
    expect(said(await undo())).toBe('Undone: nothing was sent.');
    const late = await undo();
    expect([late.status, String(said(late))]).toEqual([400, 'Too late to undo: it has gone to the companion.']);
    expect(asked).toEqual([]);

    // a no goes at once, and replaces a yes still held
    await decide({ id: 'item|t2|4', approve: true });
    await decide({ id: 'item|t2|4', approve: false });
    expect(asked).toEqual([[COMPANION, { type: 'decide', decision: 'item|t2|4', approve: false }]]);
    expect(t.background.held.size).toBe(0);
    expect(String(said(await undo()))).toStartWith('Too late');
    asked.length = 0;

    // "change it": a line back to the companion, only where the decision takes one
    const change = (body: object): Promise<Answer> => post(t, `/api/companions/${COMPANION}/change`, body, ADMIN);
    await change({ id: 'item|t2|4', text: ' Say 09:40 UTC ' });
    expect(asked).toEqual([[COMPANION, { type: 'change', decision: 'item|t2|4', text: 'Say 09:40 UTC' }]]);
    asked.length = 0;
    expect(String(said(await change({ id: 'ask|C0REQ:7.1', text: 'Ask Omar which database' })))).toContain(
      'cannot take a change',
    );
    expect(String(said(await change({ id: 'item|t2|4', text: '  ' })))).toContain('what to change');
    // the hub answered that one already
    expect(String(said(await decide({ id: 'item|t3|2', approve: true })))).toContain('not waiting any more');
    expect(String(said(await decide({ id: 'item|t2|4', approve: 'yes' })))).toContain('yes or no');
    expect(asked).toEqual([]);

    // an admin sees sara's companion, but its approvals are sara's to decide: not listed, not answerable
    expect('decisions' in (companionPage(viewAs(t, 'admin@example.com'), OTHER) as object)).toBe(false);
    expect((await post(t, `/api/companions/${OTHER}/decide`, { id: 'x', approve: true }, ADMIN)).status).toBe(403);
  });
});

describe('phones', () => {
  test('everyone links their own iPhone and sees only their own pushes', async () => {
    t.hub.push.update('admin@example.com', { device_key: 'adminkey' });
    const page = (await get(t, '/api/notifications', SARA)).json as {
      person: string;
      settings: { deviceKey: string };
      agents: number;
    };
    expect([page.person, page.settings.deviceKey, page.agents]).toEqual(['sara@example.com', '', 2]);
    const made = await post(t, '/api/notify/key', { deviceKey: 'made-up' }, SARA);
    expect(String(said(made))).toContain("doesn't know that key");
    t.up.barkKeys.add('SaraKey');
    const linked = await post(t, '/api/notify/key', { deviceKey: 'https://bark.example.com/SaraKey/' }, SARA);
    expect(said(linked)).toBe('iPhone linked. A test push is on its way.'); // a pasted Bark URL works
    expect(t.up.barkPushes.at(-1)?.['device_key']).toBe('SaraKey'); // the test went to her phone
    expect(t.hub.push.settings('sara@example.com').device_key).toBe('SaraKey');
    expect(t.hub.push.settings('admin@example.com').device_key).toBe('adminkey'); // others' untouched
    const recent = ((await get(t, '/api/notifications', SARA)).json as { recent: { title: string }[] }).recent;
    expect(recent.map((r) => r.title)).toEqual(['Agents · Test · Sent from the hub']);
    expect(((await get(t, '/api/notifications', ADMIN)).json as { recent: unknown[] }).recent).toEqual([]);
    await post(t, '/api/notify/unlink', {}, SARA);
    expect(t.hub.push.settings('sara@example.com').device_key).toBe('');
  });
});

describe('screens and routes', () => {
  test('screens leave others out', async () => {
    const nav = (await get(t, '/api/nav', SARA)).json as {
      agents: { name: string; companions: { name: string }[] }[];
      system: { key: string }[];
      colors: unknown;
    };
    expect(nav.agents.map((a) => a.name)).toEqual(['sara', 'lab']);
    expect(nav.agents[0]?.companions.map((c) => c.name)).toEqual(['helper']);
    // her own jobs and phone
    expect(nav.system.map((s) => s.key)).toEqual(['jobs', 'storage', 'notifications', 'activity']);
    expect(nav.colors).toEqual({ sara: 'green' });
    const agents = (await get(t, '/api/agents', SARA)).json as { agents: { name: string }[] };
    expect(agents.agents.map((a) => a.name)).toEqual(['sara', 'lab']);
    const overview = (await get(t, '/api/overview', SARA)).json as { tiles: { diskLabel: string } };
    const storage = (await get(t, '/api/storage', SARA)).json as {
      people: { email: string; agents: string[] }[];
      manage: boolean;
    };
    const seen = JSON.stringify([overview, storage, nav]);
    for (const other of ['scout', 'Scout', 'agent-admin', 'agentlab-core', 'admin@example.com', '"admin"']) {
      expect([other, seen.includes(other)]).toEqual([other, false]);
    }
    expect(storage.people.map((p) => [p.email, p.agents])).toEqual([['sara@example.com', ['sara', 'lab']]]);
    expect(storage.manage).toBe(false);
    expect(overview.tiles.diskLabel).toBe('Your disk');
  });

  test("routes refuse others' things", async () => {
    const refused: ['GET' | 'POST', string][] = [
      ['GET', '/api/agents/admin'],
      ['GET', '/api/agents/admin/accounts'],
      ['GET', '/api/agents/admin/onboarding'],
      ['GET', '/api/agents/admin/devices'],
      ['GET', '/api/companions/scout'],
      ['GET', '/api/companions/scout/secrets'],
      ['GET', '/api/companions/scout/secrets/value'],
      ['GET', '/api/companions/scout/logs'],
      ['GET', '/api/companions/scout/tasks/t1'],
      ['GET', '/api/companions/scout/tasks'],
      ['GET', '/api/companions/scout/jobs'],
      ['GET', '/api/services'],
      ['GET', '/api/secrets'],
      ['GET', '/api/secrets/value'],
      ['GET', '/api/configs'],
      ['GET', '/api/display'],
      ['POST', '/api/agents/admin/accounts/act'],
      ['POST', '/api/agents/admin/pair'],
      ['POST', '/api/agents/admin/onboarding/finish'],
      ['POST', '/api/agents/admin/devices/revoke'],
      ['POST', '/api/companions/scout/restart'],
      ['POST', '/api/companions/scout/remove'],
      ['POST', '/api/companions/scout/secret'],
      ['POST', '/api/companions/scout/review'],
      ['POST', '/api/companions/scout/stop'],
      ['POST', '/api/companions/scout/jobs/retry'],
      ['POST', '/api/secrets/save'],
      ['POST', '/api/config/deploy'],
      ['POST', '/api/display/presenting'],
      ['POST', '/api/storage/cleanup'],
    ];
    for (const [method, path] of refused) {
      const a = method === 'GET' ? await get(t, path, SARA) : await post(t, path, {}, SARA);
      expect([path, a.status]).toEqual([path, 403]);
    }
    expect(t.up.acts).toEqual([]);
    expect(t.background.asks).toEqual([]);
  });

  test('an admin checks on others but never reaches inside', async () => {
    const allowed: ['GET' | 'POST', string][] = [
      ['GET', '/api/agents/sara'],
      ['GET', `/api/companions/${OTHER}`],
      ['POST', `/api/companions/${OTHER}/restart`],
      ['GET', '/api/agents/admin/devices'], // their own, as before
      ['POST', '/api/agents/admin/pair'],
      ['GET', `/api/companions/${COMPANION}/cases`],
      ['GET', `/api/companions/${COMPANION}/tasks/t1`],
      ['GET', `/api/companions/${COMPANION}/tasks`],
    ];
    for (const [method, path] of allowed) {
      const a = method === 'GET' ? await get(t, path, ADMIN) : await post(t, path, {}, ADMIN);
      expect([path, a.status]).toEqual([path, 200]);
    }
    const refused: ['GET' | 'POST', string][] = [
      ['GET', '/api/agents/sara/accounts'],
      ['GET', '/api/agents/sara/accounts/env-value'],
      ['GET', '/api/agents/sara/onboarding'],
      ['GET', '/api/agents/sara/devices'],
      ['GET', '/api/agents/sara/nudges'],
      ['GET', '/api/agents/sara/failed'],
      ['GET', '/api/agents/sara/paused'],
      ['GET', '/api/agents/sara/jobs'],
      ['POST', '/api/agents/sara/pair'],
      ['POST', '/api/agents/sara/devices/revoke'],
      ['POST', '/api/agents/sara/accounts/act'],
      ['POST', '/api/agents/sara/accounts/env/set'],
      ['POST', '/api/agents/sara/onboarding/finish'],
      ['POST', '/api/agents/sara/nudges/now'],
      ['POST', '/api/agents/sara/nudges/all'],
      ['POST', '/api/agents/sara/nudges/cancel'],
      ['POST', '/api/agents/sara/nudges/restore'],
      ['POST', '/api/agents/sara/jobs/retry'],
      ['GET', `/api/companions/${OTHER}/cases`],
      ['GET', `/api/companions/${OTHER}/tasks/t1`],
      ['GET', `/api/companions/${OTHER}/tasks`],
      ['GET', `/api/companions/${OTHER}/sent`],
      ['GET', `/api/companions/${OTHER}/secrets`],
      ['GET', `/api/companions/${OTHER}/secrets/value`],
      ['GET', `/api/companions/${OTHER}/logs`],
      ['GET', `/api/companions/${OTHER}/routing`],
      ['GET', `/api/companions/${OTHER}/instructions`],
      ['GET', `/api/companions/${OTHER}/jobs`],
      ['POST', `/api/companions/${OTHER}/settings`],
      ['POST', `/api/companions/${OTHER}/connect`],
      ['POST', `/api/companions/${OTHER}/ask`],
      ['POST', `/api/companions/${OTHER}/stop`],
      ['POST', `/api/companions/${OTHER}/secret`],
      ['POST', `/api/companions/${OTHER}/home`],
      ['POST', `/api/companions/${OTHER}/rule`],
      ['POST', `/api/companions/${OTHER}/jobs/dismiss`],
    ];
    for (const [method, path] of refused) {
      const a = method === 'GET' ? await get(t, path, ADMIN) : await post(t, path, {}, ADMIN);
      expect([path, a.status]).toEqual([path, 403]);
    }
    const page = (await get(t, `/api/companions/${OTHER}`, ADMIN)).json as Record<string, unknown>; // health, counts
    expect(page['mine']).toBe(false);
    expect([page['tasks'], page['events']]).toEqual([[], []]);
    for (const inside of ['sentCount', 'polls', 'pulls', 'settings', 'channels', 'decisions', 'faces']) {
      expect([inside, inside in page]).toEqual([inside, false]);
    }
    expect(((await get(t, `/api/companions/${COMPANION}`, ADMIN)).json as { mine: boolean }).mine).toBe(true);
  });

  test('other secrets are their own group, for admins only', async () => {
    const folder = mkdtempSync(join(tmpdir(), 'hub-extra-'));
    writeFileSync(join(folder, 'jellyfin-api-key.txt'), 'k1');
    writeFileSync(join(folder, 'map.json'), JSON.stringify({ 'jellyfin-api-key.txt': { label: 'Jellyfin API key' } }));
    const x = testHub({
      HUB_EXTRA_SECRETS: folder,
      HUB_EXTRA_SECRETS_MAP: join(folder, 'map.json'),
      HUB_EXTRA_SECRETS_LABEL: 'Homelab',
    });
    const items = new Map(
      (
        (await get(x, '/api/secrets', ADMIN)).json as { items: { name: string; group: string; label: string }[] }
      ).items.map((s) => [s.name, s]),
    );
    const extra = items.get('extra/jellyfin-api-key.txt');
    expect([extra?.group, extra?.label]).toEqual(['Homelab', 'Jellyfin API key']);
    expect(items.get('extra/map.json')?.group).toBe('Homelab');
    expect(x.hub.secrets.save('extra/jellyfin-api-key.txt', 'k2')).toBe(true);
    expect(readFileSync(join(folder, 'jellyfin-api-key.txt'), 'utf8')).toBe('k2');
    expect(x.hub.secrets.versions('extra/jellyfin-api-key.txt')).toHaveLength(1);
    expect(() => x.hub.secrets.save('extra/../jellyfin-api-key.txt', 'x')).toThrow();
    const gone = await post(x, '/api/secrets/delete', { name: 'extra/never-there.txt' }, ADMIN);
    expect([gone.status, gone.json]).toEqual([400, { ok: false, error: 'extra/never-there.txt does not exist.' }]);
    // another person's companion's and channel's secrets: not on an admin's Secrets page, nor opened or changed from it
    expect(items.has(`companions/${COMPANION}/github-app-key.pem`)).toBe(true);
    expect(items.has(`channels/${COMPANION}-slack/bot-token.txt`)).toBe(true);
    const others = [...items.keys()].filter(
      (n) => n.startsWith(`companions/${OTHER}/`) || n.startsWith(`channels/${OTHER}-`),
    );
    expect(others).toEqual([]);
    const theirs = `channels/${OTHER}-telegram/telegram-owner.txt`;
    expect((await get(x, `/api/secrets/value?name=${encodeURIComponent(theirs)}`, ADMIN)).status).toBe(403);
    expect((await get(x, `/api/secrets/versions?name=${encodeURIComponent(theirs)}`, ADMIN)).status).toBe(403);
    expect((await post(x, '/api/secrets/save', { name: theirs, value: 'x' }, ADMIN)).status).toBe(403);
    expect((await post(x, '/api/secrets/delete', { name: theirs }, ADMIN)).status).toBe(403);
    expect(readFileSync(join(x.root, 'secrets', theirs), 'utf8')).toBe('123456789\n');
    expect((await get(x, '/api/secrets', SARA)).status).toBe(403);
    expect((await post(x, '/api/secrets/save', {}, SARA)).status).toBe(403);
    const sneaky = await post(
      x,
      '/api/companions/helper/secret',
      { file: '../../extra/jellyfin-api-key.txt', value: 'x' },
      SARA,
    );
    expect(sneaky.status).toBe(400);
    expect(readFileSync(join(folder, 'jellyfin-api-key.txt'), 'utf8')).toBe('k2');
  });

  test('own things work', async () => {
    for (const path of [
      '/api/agents/sara',
      '/api/agents/lab',
      '/api/agents/sara/accounts',
      '/api/agents/lab/onboarding',
      '/api/storage',
      '/api/agents/sara/devices',
      '/api/companions/helper',
      '/api/companions/helper/secrets',
    ]) {
      expect([path, (await get(t, path, SARA)).status]).toEqual([path, 200]);
    }
    const listed = companionSecrets(t.hub, 'helper') as { items: Record<string, unknown>[] };
    const items = new Map(listed.items.map((s) => [String(s['file']), s]));
    // grouped by what they connect it to; the bridge key agentctl makes isn't the owner's to set, so not listed
    expect(items.get('github-app-key.pem')?.['group']).toBe('github');
    expect(items.get('github-app-key.pem')?.['set']).toBe(false);
    expect(items.has('agent-key.txt')).toBe(false);
    // a chat app's tokens are its channel's: on the Channels page, in Telegram's own wording
    for (const chat of ['telegram-owner.txt', 'telegram-bot-token.txt', 'bot-token.txt']) {
      expect([chat, items.has(chat)]).toEqual([chat, false]);
    }
    const mine = (
      (await get(t, '/api/channels', SARA)).json as { mine: { id: string; secrets: Record<string, unknown>[] }[] }
    ).mine;
    const telegram = new Map(
      (mine.find((c) => c.id === `${OTHER}-telegram`)?.secrets ?? []).map((s) => [String(s['file']), s]),
    );
    expect(telegram.get('telegram-owner.txt')?.['set']).toBe(true);
    expect(telegram.get('telegram-owner.txt')?.['label']).toBe('You (Telegram user ID)');
    expect(telegram.get('telegram-bot-token.txt')?.['set']).toBe(false);
    expect(String(telegram.get('telegram-bot-token.txt')?.['how'])).toContain('@BotFather');
    const slackOnly = await post(
      t,
      '/api/companions/helper/secret',
      { file: 'app-token.txt', value: 'xapp-example' },
      SARA,
    );
    expect(slackOnly.status).toBe(400);
  });

  test('onboarding and pairing', async () => {
    const onboarding = async (): Promise<boolean> =>
      ((await get(t, '/api/agents/sara/onboarding', SARA)).json as { done: boolean }).done;
    expect(await onboarding()).toBe(false);
    expect(said(await post(t, '/api/agents/sara/onboarding/finish', {}, SARA))).toBe('All set.');
    expect(await onboarding()).toBe(true);
    const link = said(await post(t, '/api/agents/sara/pair', { kind: 'browser', label: 'x', evil: 1 }, SARA)) as {
      url: string;
    };
    expect(link.url).toStartWith('https://agents.example.com/pair#token=');
    const app = said(await post(t, '/api/agents/sara/pair', { kind: 'app', label: 'iPhone' }, SARA)) as {
      available: boolean;
    };
    expect(app.available).toBe(false);
    // the host is the request's own, never what the body says
    await post(
      t,
      '/api/agents/sara/pair',
      { kind: 'browser', label: 'x', host: 'evil.com' },
      { ...SARA, host: 'homebox:7190' },
    );
    expect(t.up.pairBodies.at(-1)).toEqual({ kind: 'browser', label: 'x', host: 'homebox' });
  });

  test('an accounts action that is done says no word: the page reads a word as a refusal', async () => {
    const a = await post(t, '/api/agents/admin/accounts/act', { action: 'mcp-remove', p: 'sentry' }, ADMIN);
    expect(a.status).toBe(200);
    expect(said(a)).toBe('');
  });

  test('the agent proxy says the same for no answer, an error and a refusal', async () => {
    const unreachable = 'admin is not reachable right now.';
    // what each says when the agent doesn't answer, fails, and refuses
    const cases: ['GET' | 'POST', string, [string, string, string]][] = [
      ['GET', '/api/agents/admin/onboarding', [unreachable, unreachable, unreachable]],
      ['GET', '/api/agents/admin/nudges', [unreachable, unreachable, unreachable]],
      ['GET', '/api/agents/admin/accounts', [unreachable, unreachable, unreachable]],
      ['GET', '/api/agents/admin/accounts/env-value', ['Not available.', 'Not available.', 'Not available.']],
      ['POST', '/api/agents/admin/accounts/act', [unreachable, 'boom', 'nope']],
      ['POST', '/api/agents/admin/accounts/env/set', [unreachable, 'boom', 'nope']],
      ['POST', '/api/agents/admin/onboarding/finish', [unreachable, 'boom', 'nope']],
    ];
    const answers: (() => void)[] = [
      () => {
        t.up.down.add('admin');
      },
      () => {
        t.up.forced['admin'] = { status: 500, body: { error: 'boom' } };
      },
      () => {
        t.up.forced['admin'] = { status: 409, body: { error: 'nope' } };
      },
    ];
    for (const [method, path, wants] of cases) {
      for (const [n, answer] of answers.entries()) {
        t.up.down.clear();
        t.up.forced = {};
        answer();
        const a = method === 'GET' ? await get(t, path, ADMIN) : await post(t, path, { action: 'x' }, ADMIN);
        expect([path, n, a.status, said(a)]).toEqual([path, n, 400, wants[n]]);
      }
    }
  });

  test("a companion's secret and logs", async () => {
    const logs = (await get(t, '/api/companions/scout/logs', ADMIN)).json as { text: string };
    expect(logs.text).toContain('connected to Slack');
    await post(t, '/api/companions/scout/secret', { file: 'github-app-id.txt', value: '123456' }, ADMIN);
    expect(t.hub.secrets.value('companions/scout/github-app-id.txt')).toBe('123456');
    // a chat app's tokens are its channel's, set on the Channels page
    for (const file of ['../../coolify.token', 'random.txt', 'app-token.txt']) {
      const a = await post(t, '/api/companions/scout/secret', { file, value: 'x' }, ADMIN);
      expect([file, a.status]).toEqual([file, 400]);
    }
  });
});
