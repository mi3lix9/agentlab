// A companion as the hub shows and sets it (hub/tests/test_hub.py's companion tests in Screens, and CompanionDb): its
// chat apps and their states, home and paused apps, notices, rules, instructions, features, settings, cases and tasks.
import { CHANNEL_STATES } from '@agentlab/core/channel-rules';
import {
  DECISION_KINDS,
  DECISION_STATES,
  FILE_STATES,
  ITEM_KINDS,
  ITEM_STATES,
  PHASES,
  ROUTE_BY,
} from '@agentlab/core/companion-model';
import * as policy from '@agentlab/core/policy';
import { person } from '@agentlab/platform/cluster';
import { DOWN_AFTER_MS, type ChannelStatus } from '@agentlab/core/channels';
import * as hc from '@agentlab/core/hub-companions';
import { beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { Database } from 'bun:sqlite';
import { events } from '@agentlab/platform/companion/tables';
import { drizzle } from 'drizzle-orm/bun-sqlite';
import { Effect } from 'effect';
import { existsSync, mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import * as actions from '#backend/src/features/companions/utils/actions.ts';
import { addBusyTasks, olderCompanionDb, rowsOf } from '#tests/backend/support/hub/companion-db.ts';
import { storedSettings } from '#tests/backend/support/hub/companion-settings.ts';
import { TASK_KINDS, TASK_OUTCOMES, TASKS_SHOWN } from '#backend/src/features/companions/utils/companion-db.ts';
import { agent, agents, apps } from '#backend/src/features/agents/index.ts';
import { reviews } from '#backend/src/features/reviews/index.ts';
import { schema } from '#backend/src/features/tasks/index.ts';
import {
  companionRouting,
  companionRoutingTry,
  deleteRule,
  moveRule,
  saveRule,
  setInstructions,
  setNotice,
} from '#backend/src/features/routing-rules/index.ts';
import { overview } from '#backend/src/features/overview/index.ts';
import {
  companionCases,
  companionPage,
  companionSecrets,
  companionTask,
  faces,
  LEDGER_SHOWN,
  OUTCOMES,
} from '#backend/src/features/companions/utils/screens.ts';
import { checked, type Companion } from '#backend/src/features/companions/utils/view.ts';
import { channelsOf, COMPANION, iso, NOW, OMAR, PYTHON } from '#tests/backend/support/hub/fixtures.ts';
import { HOUR_MS } from '@agentlab/platform/utils/time';
import {
  editCluster,
  get,
  proved,
  refusal,
  testHub,
  viewAs,
  type TestHub,
} from '#tests/backend/support/hub/harness.ts';

type Json = Record<string, unknown>;
const ADMIN = proved('admin@example.com');
const ADMIN_EMAIL = 'admin@example.com';
const SETTINGS_TABLE = JSON.parse(readFileSync(join(PYTHON, 'settings_table.json'), 'utf8')) as {
  fields: { key: string }[];
  rows: { key: string; value: unknown; hub: unknown }[];
  file: { values: Record<string, unknown>; text: string };
};

// the companion page's key paths (a list's items under '[]'), as the web app's types read them
const CONVERSATION = ['app', 'at', 'avatar', 'files', 'kind', 'link', 'side', 'state', 'text', 'ts', 'where', 'who'];
const ITEM = ['action', 'at', 'details', 'history', 'kind', 'label', 'note', 'private', 'seq', 'state', 'text', 'to'];
const TASK = [
  'app',
  'approvedBy',
  'capabilities',
  'capabilities.copyAgain',
  'capabilities.copyAgain.ok',
  'capabilities.copyAgain.reason',
  'capabilities.stop',
  'capabilities.stop.ok',
  'capabilities.stop.reason',
  'caseLink',
  'clearing',
  'conversation',
  'copied',
  'did',
  'endedAt',
  'id',
  'items',
  'kind',
  'needs_you',
  'outcome',
  'party',
  'phase',
  'poll',
  'requester',
  'resumesAt',
  'route',
  'route.by',
  'route.project',
  'route.why',
  'slack',
  'source',
  'startedAt',
  'startedBy',
  'status',
  'summary',
  't3',
  'thread',
  'title',
  'via',
  'view',
  'view.kind',
  'view.phase',
  'waiting',
  'where',
];
const POLL = [
  'channel',
  'closed',
  'closes',
  'id',
  'link',
  'multiple',
  'open',
  'options',
  'options.[].label',
  'options.[].voters',
  'options.[].voters.[].avatar',
  'options.[].voters.[].name',
  'options.[].votes',
  'question',
  'task',
];
const FINDING = ['body', 'excerpt', 'lane', 'line', 'link', 'path', 'severity', 'start_line', 'title'];
const REVIEW = [
  'at',
  'counts',
  'counts.blocking',
  'counts.findings',
  'counts.open',
  'counts.open_blocking',
  'counts.qa',
  'detail',
  'detail.findings',
  ...FINDING.map((k) => `detail.findings.[].${k}`),
  'detail.qa',
  'detail.qa.text',
  'detail.qa.url',
  'detail.qa.verdict',
  'detail.review_url',
  'head',
  'outcome',
  'plan',
  'plan.advised',
  'plan.complexity',
  'plan.guard',
  'plan.lanes',
  'plan.models',
  'plan.reviewer',
  'plan.risk',
  'plan.sized',
  'run',
  'run.done',
  'run.n',
  'run.of',
  'slack',
  'status',
  't3',
  'task',
];
const PULL = [
  'additions',
  'author',
  'avatar',
  'ci',
  'created',
  'deletions',
  'draft',
  'head',
  'id',
  'labels',
  'labels.[].color',
  'labels.[].name',
  'number',
  'outcome',
  'repo',
  'review',
  ...REVIEW.map((k) => `review.${k}`),
  'title',
  'updated',
  'url',
];
const GITHUB = ['github', ...['accounts', 'at', 'bot', 'error', 'ready', 'repos'].map((k) => `github.${k}`)];
const PAGE_SHAPE: Record<string, string[]> = {
  tasks: [
    ...TASK.map((k) => `[].${k}`),
    ...CONVERSATION.map((k) => `[].conversation.[].${k}`),
    ...ITEM.map((k) => `[].items.[].${k}`),
  ].sort(),
  polls: POLL.map((k) => `[].${k}`),
  pulls: [...GITHUB, 'items', ...PULL.map((k) => `items.[].${k}`), 'me'].sort(),
  decisions: ['at', 'body', 'change', 'id', 'kind', 'no', 'result', 'state', 'task', 'title', 'who', 'yes'].map(
    (k) => `[].${k}`,
  ),
  health: ['agentUp', 'channels', 'connected', 'down', 'people', 'workspace'],
};

let t: TestHub;
beforeEach(() => {
  t = testHub();
});

const local = (): ReturnType<typeof viewAs> => viewAs(t);
const page = (name: string, email = ''): Json => companionPage(viewAs(t, email), name);
// A companion's action as its route runs it: the routing rules' own, or the generic ones.
const act = (name: string, what: string, b: Json): Promise<string> => {
  const { ctx } = local();
  switch (what) {
    case 'notice':
      return Promise.resolve().then(() => setNotice(t.hub, ctx, name, b));
    case 'rule':
      return Promise.resolve().then(() => saveRule(t.hub, ctx, name, b));
    case 'rule-delete':
      return Promise.resolve().then(() => deleteRule(t.hub, name, b));
    case 'rule-move':
      return Promise.resolve().then(() => moveRule(t.hub, name, b));
    case 'instructions':
      return Promise.resolve().then(() => setInstructions(t.hub, ctx, name, b));
    default:
      return actions.companion(t.hub, ctx, name, what, b);
  }
};
const folder = (name: string): string => t.hub.companions.folder(name);

// cluster.json with the Slack companion scout and the Telegram companion helper on one agent, admin; `more` puts
// some of them on channels of other apps.
function bothOnAdmin(more: Record<string, string[]> = {}): void {
  const apps: Record<string, string[]> = { scout: ['slack'], helper: ['telegram'], ...more };
  editCluster(t, (conf) => {
    conf['companions'] = (conf['companions'] as Json[]).map((c) => ({ ...c, agent: 'admin' }));
    conf['channels'] = Object.entries(apps).flatMap(([name, list]) => channelsOf(name, person(ADMIN_EMAIL), list));
  });
  // the channels service has them attached, each companion's first app home
  const homed = new Set<string>();
  t.up.channelSettings[person(ADMIN_EMAIL)] = t.hub.cluster().channels.flatMap((ch) =>
    ch.attach.map((a) => {
      const home = !homed.has(a.companion);
      homed.add(a.companion);
      return { channel: ch.id, companion: a.companion, app: ch.app, home, paused: false, features: {} };
    }),
  );
}

// what the channels service keeps for a companion: [app, home, paused] of each attachment
const kept = (name: string): unknown[] =>
  (t.up.channelSettings[person(ADMIN_EMAIL)] ?? [])
    .filter((s) => s.companion === name)
    .map((s) => [s.app, s.home, s.paused]);

describe('chat apps', () => {
  test("the chat apps come from the config, and each one's link from the heartbeat", async () => {
    expect([page('scout')['app'], page('helper')['app']]).toEqual(['slack', 'telegram']);
    const tile = ((await overview(local())) as { tiles: { companions: Json } }).tiles.companions;
    expect(tile['apps']).toEqual(['Slack', 'Telegram']);
    expect(tile['appIds']).toEqual(['slack', 'telegram']); // their icons
    expect(page('helper')['apps']).toEqual([
      {
        id: 'telegram',
        name: 'Telegram',
        connected: true,
        state: 'unconfigured', // its token is missing, so it is not configured
        detail: 'missing telegram-bot-token.txt',
        since: null,
        link: '',
        home: true,
        paused: false,
        features: [], // its bot hasn't said what Telegram can do there yet
      },
    ]);
    expect(await act('helper', 'ask', { text: 'hi' })).toContain('your Telegram chat with it');
    expect(await act('scout', 'ask', { text: 'hi' })).toContain('your Slack DM');
  });

  test('one companion on two apps shows each, and its own secrets only', async () => {
    bothOnAdmin({ scout: ['slack', 'telegram'] });
    await t.hub.settings.refreshStates();
    expect(apps(t.hub.cluster(), 'scout')).toEqual(['slack', 'telegram']);
    const [slack, telegram] = page('scout')['apps'] as Json[];
    expect([slack?.['id'], slack?.['state'], slack?.['link']]).toEqual(['slack', 'live', 'https://example.slack.com/']);
    // just attached: the bot hasn't said yet, and its channel's secrets aren't there
    expect([telegram?.['connected'], telegram?.['state']]).toEqual([null, 'unconfigured']);
    const groups = Object.fromEntries<unknown>(
      (companionSecrets(t.hub, 'scout') as { items: Json[] }).items.map((s) => [String(s['file']), s['group']]),
    );
    expect(groups).toEqual({
      'github-app-id.txt': 'github',
      'github-app-key.pem': 'github',
      'work-tools.md': 'notes',
    });
    // work from the hub for a Telegram group is followed in Telegram, whatever the home app
    const hb = join(folder('scout'), 'heartbeat.json');
    const beat = JSON.parse(readFileSync(hb, 'utf8')) as { channels: Json[] };
    beat.channels.push({ id: '-100777', name: 'Team', member: true, app: 'telegram' });
    beat.channels.push({ id: 'C_OLD', name: 'old', member: true }); // a heartbeat from before 'app'
    writeFileSync(hb, JSON.stringify(beat));
    expect(await act('scout', 'ask', { text: 'hi', channel: '-100777' })).toContain('your Telegram chat with it');
    expect(await act('scout', 'ask', { text: 'hi', channel: 'C1' })).toContain('your Slack DM');
    expect(await act('scout', 'ask', { text: 'hi', channel: 'C_OLD' })).toContain('your Slack DM');
  });

  test("a channel's state is the channels service's, else what the heartbeat, runner and secrets say", async () => {
    const admin = person(ADMIN_EMAIL);
    const states = (beat: Json, runner: Json, name = 'scout'): [unknown, unknown][] =>
      t.hub.companions.appLinks(name, beat as never, runner as never).map((a) => [a.state, a.detail]);
    const asks = async (state: ChannelStatus['state'] | null, more: Partial<ChannelStatus> = {}): Promise<void> => {
      const [live] = t.up.channelStatuses[admin] ?? [];
      t.up.channelStatuses[admin] = live && state ? [{ ...live, state, detail: '', reason: null, ...more }] : [];
      await t.hub.settings.refreshStates();
    };
    const fresh = { at: Date.now(), connected: true };
    const running = { state: 'running' };
    const missing = t.hub.secrets.missingRequired.bind(t.hub.secrets);
    t.hub.secrets.missingRequired = () => [];
    await asks('pairing', { detail: 'scan the code' });
    expect(states(fresh, running)).toEqual([['pairing', 'scan the code']]);
    await asks('failed', { detail: '', reason: 'token_revoked' });
    expect(states(fresh, running)).toEqual([['failed', 'token_revoked']]);
    // an offline channel the service has not shown down yet is connecting until its grace ends, then down since then
    const until = Date.now() + DOWN_AFTER_MS;
    const sinceOf = (): unknown => t.hub.companions.appLinks('scout', fresh, running as never)[0]?.since;
    for (const state of ['offline', 'failed', 'removing', 'removed'] as const) {
      await asks(state, { sinceMs: until - DOWN_AFTER_MS, graceUntilMs: until });
      expect(states(fresh, running)).toEqual([['connecting', '']]);
      expect(sinceOf()).toBe(until - DOWN_AFTER_MS);
      await asks(state, { sinceMs: until - 2 * DOWN_AFTER_MS, graceUntilMs: until - DOWN_AFTER_MS });
      expect(states(fresh, running)).toEqual([[state, '']]);
      expect(sinceOf()).toBe(until - DOWN_AFTER_MS);
    }
    await asks('connecting');
    expect(states(fresh, running)).toEqual([['connecting', '']]);
    // the service has not said yet: the heartbeat's connections, as before
    await asks(null);
    expect(states({ ...fresh, connections: { slack: true } }, running)).toEqual([['live', '']]);
    expect(states({ ...fresh, connections: { slack: false } }, running)).toEqual([['offline', '']]);
    expect(states(fresh, running)).toEqual([['connecting', '']]);
    // a stopped companion's last word is stale: down, with the runner's reason
    await asks('live');
    expect(states({ at: Date.now() - HOUR_MS }, { state: 'failed', error: 'boom' })).toEqual([['offline', 'boom']]);
    t.hub.secrets.missingRequired = missing;
    expect(states(fresh, running, 'helper')).toEqual([['unconfigured', 'missing telegram-bot-token.txt']]);
  });

  test('the home is the first app until the owner picks another', async () => {
    const db = join(folder('scout'), 'config.db');
    const homes = (): unknown[] => (page('scout')['apps'] as Json[]).filter((a) => a['home']).map((a) => a['id']);
    bothOnAdmin({ scout: ['slack', 'telegram'] });
    expect([homes(), existsSync(db)]).toEqual([['slack'], false]); // read without making config.db
    expect(await act('scout', 'home', { app: 'telegram' })).toContain('Telegram is home');
    expect(homes()).toEqual(['telegram']);
    for (const refused of ['whatsapp', '']) await refusal(act('scout', 'home', { app: refused }));
    expect(kept('scout')).toEqual([
      ['slack', false, false],
      ['telegram', true, false],
    ]);
    bothOnAdmin(); // telegram taken off: the first app is home again
    expect(t.hub.companions.settingsOf('scout')).toEqual({ home: 'slack', paused: [] });
    expect(existsSync(db)).toBe(false); // the hub keeps none of it in config.db now
  });

  test('pausing a channel restarts the companion, and never takes the home or the last', async () => {
    bothOnAdmin({ scout: ['slack', 'telegram'] });
    expect(await refusal(act('scout', 'pause', { app: 'slack' }))).toContain('home');
    expect(await act('scout', 'pause', { app: 'telegram' })).toContain('Telegram is paused');
    expect(t.up.restarted).toEqual(['companion-scout']);
    const telegram = (page('scout')['apps'] as Json[])[1];
    expect([telegram?.['paused'], telegram?.['state'], telegram?.['since']]).toEqual([true, 'paused', null]);
    // once the service says paused, the page keeps since from when it was paused
    const admin = person(ADMIN_EMAIL);
    const channel = t.hub
      .cluster()
      .channels.find((c) => c.app === 'telegram' && c.attach.some((a) => a.companion === 'scout'));
    const [live] = t.up.channelStatuses[admin] ?? [];
    if (!live || !channel) throw new Error('no channel to pause');
    const pausedAt = Date.now() - HOUR_MS;
    t.up.channelStatuses[admin] = [
      live,
      { ...live, id: channel.id, app: 'telegram', state: 'paused', sinceMs: pausedAt, attached: ['scout'] },
    ];
    await t.hub.settings.refreshStates();
    const stamped = (page('scout')['apps'] as Json[])[1];
    expect([stamped?.['state'], stamped?.['since']]).toEqual(['paused', pausedAt]);
    t.up.channelStatuses[admin] = [live];
    await t.hub.settings.refreshStates();
    expect(await refusal(act('scout', 'home', { app: 'telegram' }))).toContain('paused');
    expect(kept('scout')).toEqual([
      ['slack', true, false],
      ['telegram', false, true],
    ]);
    expect(await act('scout', 'pause', { app: 'telegram', paused: false })).toContain('Telegram is on again');
    expect(t.hub.companions.settingsOf('scout').paused).toEqual([]);
    // a home no longer among its apps: pausing the one app left is still refused
    bothOnAdmin({ scout: ['slack'] });
    await refusal(act('scout', 'pause', { app: 'slack' }));
  });

  test('each kind of notice goes where the owner sends it', async () => {
    const db = join(folder('scout'), 'config.db');
    bothOnAdmin({ scout: ['slack', 'telegram'] });
    const routing = companionRouting(local(), 'scout') as {
      notices: Record<string, string>;
      apps: unknown;
      home: unknown;
    };
    expect(new Set(Object.values(routing.notices))).toEqual(new Set(['origin'])); // nothing set: where it started
    expect([routing.apps, routing.home, existsSync(db)]).toEqual([['slack', 'telegram'], 'slack', false]);
    expect(await act('scout', 'notice', { kind: 'approval', dest: 'telegram' })).toContain(
      'approval notices go to Telegram',
    );
    await act('scout', 'notice', { kind: 'review', dest: 'home' });
    for (const bad of [{ kind: 'digest', dest: 'home' }, { kind: 'question', dest: 'whatsapp' }, {}]) {
      await refusal(act('scout', 'notice', bad));
    }
    const notices = (companionRouting(local(), 'scout') as { notices: Record<string, string> }).notices;
    expect([notices['approval'], notices['review'], notices['question']]).toEqual(['telegram', 'home', 'origin']);
    expect(rowsOf(db, 'select kind, dest, by from notice_prefs order by kind')).toEqual([
      ['approval', 'telegram', 'local'],
      ['review', 'home', 'local'],
    ]);
    bothOnAdmin(); // telegram taken off: its notices go where the work started again, as the bot reads them
    expect((companionRouting(local(), 'scout') as { notices: Record<string, string> }).notices['approval']).toBe(
      'origin',
    );
  });

  test('rules are saved, checked, ordered and dry-run as the bot decides', async () => {
    const reviews = { match: { work: ['review'], came_in_on: 'slack' }, action: { do: 'notify', to: 'telegram' } };
    bothOnAdmin({ scout: ['slack', 'telegram'] });
    expect(await act('scout', 'rule', { ...reviews, note: 'Reviews from Slack' })).toContain('Rule added');
    await act('scout', 'rule', { match: {}, action: { do: 'approval' } });
    for (const [bad, why] of [
      [{ match: { came_in_on: 'whatsapp' }, action: { do: 'approval' } }, 'does not run'],
      [{ match: {}, action: { do: 'shout' } }, 'then must be'],
      [{ match: {}, action: { do: 'post' } }, 'a post needs a channel'],
      [{ match: {}, action: { do: 'instructions', text: 'x'.repeat(4001) } }, 'longer than 4000'],
    ] as const) {
      expect(await refusal(act('scout', 'rule', bad))).toContain(why);
    }
    const rules = (): Json[] => (companionRouting(local(), 'scout') as { rules: Json[] }).rules;
    const [first = {}, second = {}] = rules();
    expect([first['note'], second['action'], second['position']]).toEqual([
      'Reviews from Slack',
      { do: 'approval' },
      1,
    ]);
    await act('scout', 'rule-move', { id: second['id'], up: true });
    expect(rules().map((r) => r['id'])).toEqual([second['id'], first['id']]);
    await act('scout', 'rule', { ...first, enabled: false }); // saved again, by its id
    expect(rules()[1]?.['enabled']).toBe(false);
    await act('scout', 'rule', { ...first, enabled: true });
    const real = t.hub.companions.companion.bind(t.hub.companions); // the screens' own read, under each live()
    const live = (ids: string[]): void => {
      spyOn(t.hub.companions, 'companion').mockImplementation((name: string, detail?: boolean): Companion => ({
        ...real(name, detail),
        apps: ids.map((id) => ({ id, state: 'live' }) as Companion['apps'][number]),
      }));
    };
    live(['slack', 'telegram']);
    const example = { kind: 'review', origin: 'slack', work: 'review' };
    let tried = companionRoutingTry(local(), 'scout', example);
    const where = { to: 'telegram', origin: false, why: 'rule "Reviews from Slack"' };
    expect(tried).toEqual({
      ...where,
      notices: Object.fromEntries(policy.KINDS.map((k) => [k, where])),
      first: { notify: first['id'], instructions: null, approval: second['id'], post: null },
    });
    tried = companionRoutingTry(local(), 'scout', { ...example, work: 'task' });
    expect([tried['to'], tried['origin'], tried['why']]).toEqual(['slack', true, 'kind review']);
    expect((tried['notices'] as Record<string, Json>)['question']?.['why']).toBe('kind question');
    // an unsaved rule: tried in place of its saved self, or after the others with no id yet
    tried = companionRoutingTry(local(), 'scout', { ...example, rule: { ...first, enabled: false } });
    expect([tried['to'], (tried['first'] as Json)['notify']]).toEqual(['slack', null]);
    const fresh = { match: { work: ['task'] }, action: { do: 'notify', to: 'telegram' } };
    tried = companionRoutingTry(local(), 'scout', { ...example, kind: 'failed', work: 'task', rule: fresh });
    expect([tried['to'], (tried['first'] as Json)['notify'], tried['why']]).toEqual(['telegram', '', 'rule 3']);
    expect(() =>
      companionRoutingTry(local(), 'scout', { kind: 'failed', rule: { match: {}, action: { do: 'post' } } }),
    ).toThrow('a post needs a channel');
    live(['slack']); // Telegram down
    expect(companionRoutingTry(local(), 'scout', example)['why']).toBe('fallback: telegram is not reachable');
    await act('scout', 'rule-delete', { id: second['id'] });
    const left = rules();
    expect(left.map((r) => [r['id'], r['position']])).toEqual([[first['id'], 0]]);
    bothOnAdmin(); // telegram taken off: the bot leaves the rule out, and the hub says why
    const routing = companionRouting(local(), 'scout') as { rules: Json[]; broken: Json[] };
    expect(routing.rules).toEqual([]);
    expect(String(routing.broken[0]?.['why'])).toContain('notices go home or to an app it runs');
  });

  test("instructions are the companion's and each app's", async () => {
    bothOnAdmin({ scout: ['slack', 'telegram'] });
    const config = t.hub.rules;
    const dir = t.hub.companions.folder('scout');
    expect(config.instructions(dir, ['slack', 'telegram'])).toEqual({ companion: '', slack: '', telegram: '' });
    await act('scout', 'instructions', { scope: 'companion', text: ' Be brief. ' });
    await act('scout', 'instructions', { scope: 'telegram', text: 'Answer in German.' });
    expect(await refusal(act('scout', 'instructions', { scope: 'whatsapp', text: 'x' }))).toContain('not on that app');
    expect(await refusal(act('scout', 'instructions', { scope: 'slack', text: 'x'.repeat(4001) }))).toContain('4000');
    expect(config.instructions(dir, ['slack', 'telegram'])).toEqual({
      companion: 'Be brief.',
      slack: '',
      telegram: 'Answer in German.',
    });
  });

  test("a channel's features are the ones its transport offers, and the owner turns them on or off", async () => {
    const admin = person(ADMIN_EMAIL);
    bothOnAdmin();
    const [live] = t.up.channelStatuses[admin] ?? [];
    if (live) t.up.channelStatuses[admin] = [{ ...live, features: ['errands'] }];
    await t.hub.settings.refreshStates();
    const errands = (): unknown => (page('scout')['apps'] as Json[])[0]?.['features'];
    const [shown] = errands() as Json[];
    expect([shown?.['key'], shown?.['value']]).toEqual(['errands', true]); // its default until the owner says
    expect(await act('scout', 'feature', { app: 'slack', key: 'errands', value: false })).toContain(
      'Errands from your own conversations: off',
    );
    expect(await refusal(act('scout', 'feature', { app: 'slack', key: 'topics', value: true }))).toContain(
      'no such feature',
    );
    expect(await refusal(act('scout', 'feature', { app: 'slack', key: 'errands', value: 'yes' }))).toContain(
      'on or off',
    );
    const [after] = errands() as Json[];
    expect(after?.['value']).toBe(false);
    expect(t.up.channelSettings[admin]?.[0]?.features).toEqual({ errands: false }); // the service keeps it
    expect(existsSync(join(folder('scout'), 'config.db'))).toBe(false); // the hub keeps none of it
  });

  test("an older config.db's feature values go to the channels service once, then the table is dropped", async () => {
    const admin = person(ADMIN_EMAIL);
    bothOnAdmin();
    mkdirSync(folder('scout'), { recursive: true });
    const old = new Database(join(folder('scout'), 'config.db'), { create: true });
    old.run('create table channel_features (app text, feature text, value text, by text, updated real)');
    old.run(
      `insert into channel_features values ('slack', 'errands', 'false', 'local', 1), ('slack', 'topics', null, 'local', 1),
        ('slack', 'team_groups', '"Team"', 'local', 1)`,
    );
    old.close();
    const config = t.hub.rules;
    const dir = t.hub.companions.folder('scout');
    expect(config.legacyFeatures(dir)?.length).toBe(3);
    // the service already has the owner's newer value of one
    const [first] = t.up.channelSettings[admin] ?? [];
    if (first) first.features = { team_groups: 'Mine' };
    await t.hub.settings.refresh();
    expect(config.legacyFeatures(dir)).toBeNull();
    expect(existsSync(join(folder('scout'), '.pre-channels-features', 'config.db'))).toBe(true);
    expect(t.up.channelSettings[admin]?.[0]?.features).toEqual({ team_groups: 'Mine', errands: false });
    expect(t.hub.settings.features('scout', 'slack')).toEqual({ team_groups: 'Mine', errands: false });
    await t.hub.settings.refresh(); // nothing left to hand over
    expect(t.up.channelsAsked.filter((c) => c.path.endsWith('/setting'))).toHaveLength(1);
  });

  test("an older config.db's feature value the channels service refuses is let go with the table", async () => {
    bothOnAdmin();
    mkdirSync(folder('scout'), { recursive: true });
    const old = new Database(join(folder('scout'), 'config.db'), { create: true });
    old.run('create table channel_features (app text, feature text, value text, by text, updated real)');
    old.run("insert into channel_features values ('slack', 'errands', 'false', 'local', 1)");
    old.close();
    t.up.channelSettings = {}; // nothing attached there: the service refuses the setting
    await t.hub.settings.refresh();
    expect(t.hub.rules.legacyFeatures(t.hub.companions.folder('scout'))).toBeNull();
  });

  test('a new config is seeded with the first app', () => {
    expect(t.hub.companions.settingsOf('helper')).toEqual({ home: 'telegram', paused: [] });
  });

  test("an older config.db's home and paused rows go to the channels service once, then the table is dropped", async () => {
    bothOnAdmin({ scout: ['slack', 'telegram'] });
    mkdirSync(folder('scout'), { recursive: true });
    const old = new Database(join(folder('scout'), 'config.db'), { create: true });
    old.run(
      'create table channel_settings (app text primary key, home integer, paused integer, by text, updated real)',
    );
    old.run("insert into channel_settings values ('slack', 1, 0, 'local', 1), ('telegram', 0, 1, 'local', 1)");
    old.close();
    const config = t.hub.rules;
    const dir = t.hub.companions.folder('scout');
    expect(config.legacySettings(dir)?.length).toBeGreaterThan(0);
    await t.hub.settings.refresh();
    expect(config.legacySettings(dir)).toBeNull();
    expect(existsSync(join(folder('scout'), '.pre-channels-v2', 'config.db'))).toBe(true);
    expect(kept('scout')).toEqual([
      ['slack', true, false],
      ['telegram', false, true],
    ]);
    expect(t.hub.companions.settingsOf('scout')).toEqual({ home: 'slack', paused: ['telegram'] });
    await t.hub.settings.refresh(); // nothing left to hand over
    expect(t.up.channelsAsked.filter((c) => c.path.endsWith('/setting'))).toHaveLength(2); // home, then paused
  });

  test('a Slack and a Telegram companion on one agent, side by side', async () => {
    const fields = [
      {
        key: 'mode',
        label: 'Mode',
        type: 'choice',
        options: [
          { value: 'tag', label: 'Restricted' },
          { value: 'auto', label: 'Send on its own' },
          { value: 'owner', label: 'Dry run' },
        ],
        default: 'tag',
      },
    ];
    for (const n of ['scout', 'helper']) writeFileSync(join(folder(n), 'settings-schema.json'), JSON.stringify(fields));
    bothOnAdmin();
    const pair = (list: Json[]): string[][] =>
      list.map((c) => [String(c['name']), String(c['app'])]).sort((a, b) => (a[0] ?? '').localeCompare(b[0] ?? ''));
    expect(pair(((await agent(local(), 'admin')) as { companions: Json[] }).companions)).toEqual([
      ['helper', 'telegram'],
      ['scout', 'slack'],
    ]);
    const card = ((await agents(local())) as { agents: Json[] }).agents.find((a) => a['name'] === 'admin');
    expect(pair(card?.['companions'] as Json[])).toEqual([
      ['helper', 'telegram'],
      ['scout', 'slack'],
    ]);
    const tile = ((await overview(local())) as { tiles: { companions: Json } }).tiles.companions;
    expect([tile['total'], tile['apps']]).toEqual([2, ['Slack', 'Telegram']]);
    // each one's own wording and settings choices
    expect([page('scout')['app'], page('helper')['app']]).toEqual(['slack', 'telegram']);
    const options = (name: string): unknown[] =>
      (t.hub.companions.settings(name)[0]?.[0].options ?? []).map((o) => o.value);
    expect(options('scout')).toEqual(['tag', 'auto', 'owner']);
    expect(options('helper')).toEqual(['tag', 'auto']);
    const items = (name: string): Map<unknown, Json> =>
      new Map((companionSecrets(t.hub, name) as { items: Json[] }).items.map((s) => [s['file'], s]));
    // their chat apps' secrets are their channels': neither has any of its own
    expect(new Set(items('scout').keys())).toEqual(new Set(items('helper').keys()));
    expect(items('scout').has('bot-token.txt')).toBe(false);
    expect(await act('scout', 'ask', { text: 'hi' })).toContain('your Slack DM');
    expect(await act('helper', 'ask', { text: 'hi' })).toContain('your Telegram chat with it');
    await refusal(act('helper', 'secret', { file: 'app-token.txt', value: 'xapp-example' }));
  });

  test('Telegram drops Slack-only modes and takes numeric people', async () => {
    const schema = join(folder('helper'), 'settings-schema.json');
    const modes = [
      { value: 'tag', label: 'Restricted' },
      { value: 'team', label: 'Team' },
      { value: 'owner', label: 'Dry run' },
    ];
    const fields: Json[] = [
      { key: 'mode', label: 'Mode', type: 'choice', options: modes, default: 'tag' },
      { key: 'access', label: 'People', type: 'people', default: [] },
      {
        key: 'review_requests',
        label: 'Who can ask',
        type: 'choice',
        options: [
          { value: 'team', label: 'Everyone' },
          { value: 'access', label: 'Listed' },
          { value: 'off', label: 'Only you' },
        ],
        default: 'team',
      },
      { key: 'github_people', label: 'GitHub people', type: 'links', default: [] },
    ];
    writeFileSync(schema, JSON.stringify(fields));
    const c = t.hub.companions;
    expect(c.settings('helper').map(([f]) => f.key)).toEqual(['access', 'review_requests', 'github_people']);
    const asks = c.settings('helper')[1]?.[0];
    expect([asks?.options?.map((o) => o.value), asks?.default]).toEqual([['access', 'off'], 'access']);
    const set = (key: string, value: unknown) => Effect.runPromise(c.setSetting('helper', key, value));
    expect(await refusal(set('review_requests', 'team'))).toContain('Not one of the options');
    expect(await refusal(set('mode', 'team'))).toContain('Unknown setting');
    await set('access', ['123456789']);
    expect((await set('github_people', [{ github: 'octo', slack: '123456789' }])).key).toBe('github_people');
    expect(await refusal(set('github_people', [{ github: 'octo', slack: '12 34' }]))).toContain('a Telegram person');
    modes.push({ value: 'auto', label: 'Send on its own' });
    writeFileSync(schema, JSON.stringify(fields));
    expect(c.settings('helper')[0]?.[0].options?.map((o) => o.value)).toEqual(['tag', 'auto']);
  });

  test('the people setting offers the workspace and takes ids', async () => {
    const field = (page('scout')['settings'] as Json[]).find((f) => f['key'] === 'access') ?? {};
    expect((field['options'] as unknown[])[0]).toEqual({ value: 'U0ALI', label: 'Ali', avatar: '' });
    expect(field['when']).toEqual({ mode: ['review'] });
    await Effect.runPromise(t.hub.companions.setSetting('scout', 'access', ['U0ALI', 'U0ALI']));
    const saved = new Map(t.hub.companions.settings('scout').map(([f, v]) => [f.key, v]));
    expect(saved.get('access')).toEqual(['U0ALI']); // the same person twice is kept once
    expect(await refusal(Effect.runPromise(t.hub.companions.setSetting('scout', 'access', 'U0ALI')))).toBeTruthy();
  });

  test('the settings rule table: any refused entry refuses the value', () => {
    const fields = new Map(SETTINGS_TABLE.fields.map((f) => [f.key, f]));
    for (const row of SETTINGS_TABLE.rows) {
      const field = fields.get(row.key) as Parameters<typeof checked>[0];
      if (row.hub === null) expect(() => checked(field, row.value)).toThrow();
      else expect([row.value, checked(field, row.value)]).toEqual([row.value, row.hub]);
    }
  });

  test('the companion keeps what the hub sets in its settings table, and writes no settings.json', async () => {
    writeFileSync(join(folder(COMPANION), 'settings-schema.json'), JSON.stringify(SETTINGS_TABLE.fields));
    for (const [key, value] of Object.entries(SETTINGS_TABLE.file.values)) {
      await Effect.runPromise(t.hub.companions.setSetting(COMPANION, key, value));
    }
    expect(storedSettings(folder(COMPANION))).toEqual(SETTINGS_TABLE.file.values);
    expect(existsSync(join(folder(COMPANION), 'settings.json'))).toBe(false);
  });

  test('a companion that is not reachable refuses the change, and nothing is written', async () => {
    writeFileSync(join(folder(COMPANION), 'settings-schema.json'), JSON.stringify(SETTINGS_TABLE.fields));
    t.up.down.add(`companion:${COMPANION}`);
    expect(await refusal(Effect.runPromise(t.hub.companions.setSetting(COMPANION, 'org', 'Acme')))).toContain(
      'not reachable',
    );
  });

  test('GitHub people are checked pairs, one per login', () => {
    const field = { key: 'github_people', type: 'links' } as Parameters<typeof checked>[0];
    const pairs = [
      { github: 'Mi3lix9', slack: 'U1' },
      { github: 'mi3lix9', slack: 'U2' },
    ];
    expect(checked(field, pairs)).toEqual([{ github: 'mi3lix9', slack: 'U2' }]);
    for (const bad of [[{ github: 'a b', slack: 'U1' }], [{ github: 'ok', slack: '' }], 'x']) {
      expect(() => checked(field, bad)).toThrow();
    }
  });

  test('the template update state comes from agentctl', () => {
    const update = page('scout')['templateUpdate'] as Json;
    expect([update['state'], update['from'], update['to']]).toEqual(['conflict', 'a1b2c3d', 'e4f5a6b']);
    expect(String(update['detail'])).toContain('bot/prompts.py');
    expect(page('helper')['templateUpdate']).toEqual({});
  });
});

describe('cases and tasks', () => {
  const tasksOf = (): Map<unknown, Json> => new Map((page('scout')['tasks'] as Json[]).map((x) => [x['id'], x]));

  test('each case carries its party, phase and ledger', () => {
    const all = tasksOf();
    const sara = all.get('t2') ?? {};
    expect([sara['party'], sara['phase']]).toEqual(['colleague', 'waiting_owner']);
    expect(String(sara['caseLink'])).toStartWith('https://');
    const items = sara['items'] as Json[];
    expect(items.map((i) => i['seq'])).toEqual([1, 2, 3, 4, 5, 6, 7, 8, 9]);
    const first = items[0] ?? {};
    const waiting = items.at(-1) ?? {};
    expect([first['kind'], first['state'], first['label']]).toEqual(['in', 'received', 'Sara']);
    expect([waiting['kind'], waiting['state']]).toEqual(['approval', 'awaiting_owner']);
    expect((waiting['history'] as unknown[][]).map((h) => h[0])).toEqual(['received', 'awaiting_owner']);
    expect([...all.values()].every((x) => (x['items'] as Json[]).every((i) => !('by' in i)))).toBe(true); // no ids
    expect([all.get('t3')?.['party'], all.get('t4')?.['party'], all.get('t4')?.['items']]).toEqual([
      'errand',
      'owner',
      [],
    ]);
  });

  test('each task says where its chat started, and why', () => {
    const all = tasksOf();
    expect(all.get('t2')?.['route']).toEqual({
      project: '/workspace/app/apps/api',
      by: 'named',
      why: 'the ask names "api"',
    });
    expect(all.get('t3')?.['route']).toBeNull(); // a companion too old to say
    for (const x of all.values()) for (const k of ['project', 'routeBy', 'routeWhy']) expect(k in x).toBe(false);
  });

  test("an errand keeps where each message went, and the page has the chat apps' pictures", () => {
    const c = page('scout');
    const errand = (companionTask(local(), 'scout', 't3')?.['items'] ?? []) as Json[];
    // the thread with Omar, the errand's own thread in the owner's DM, and T3 stay apart (lib/companion.ts lineOf)
    expect(errand.slice(2).map((i) => [i['kind'], i['to'] ?? ''])).toEqual([
      ['final', 'thread'],
      ['in', ''],
      ['final', 'thread'],
      ['final', 't3'],
    ]);
    const pictures = c['faces'] as Json;
    expect(pictures['people']).toEqual({ Omar: OMAR }); // the heartbeat's people with a picture
    expect([pictures['companion'], pictures['owner']]).toEqual(['', '']); // no saved line has one
    const lines = [
      { who: 'Scout', kind: 'companion', avatar: 'https://a/new.png' },
      { who: 'Sara', kind: 'person', avatar: 'https://a/sara.png' },
      { who: 'You', kind: 'owner', avatar: 'https://a/me.png' },
    ];
    const old = [{ who: 'Scout', kind: 'companion', avatar: 'https://a/old.png' }];
    expect(faces([], [{ conversation: lines }, { conversation: old }])).toEqual({
      people: { Sara: 'https://a/sara.png' },
      companion: 'https://a/new.png',
      owner: 'https://a/me.png',
    });
  });

  test('pulls and polls', () => {
    const c = page('scout');
    const pulls = c['pulls'] as { items: Json[]; me: unknown };
    expect(pulls.items[0]?.['id']).toBe('example/app#12');
    expect(pulls.me).toBe('example-admin');
    expect((c['polls'] as Json[])[0]?.['question']).toBe('Lunch on Thursday?');
  });

  test('cases are counted in the database, and paged', () => {
    const cases = companionCases(local(), 'scout', 'all', 2) as { counts: unknown; total: number; cases: Json[] };
    expect(cases.counts).toEqual({ you: 2, open: 2, all: 3 }); // t1, t2 wait on you; t3 is a done errand
    expect([cases.total, cases.cases.length]).toEqual([3, 2]);
    expect(cases.cases.every((c) => ['colleague', 'errand'].includes(String(c['party'])))).toBe(true);
    const you = companionCases(local(), 'scout', 'you', 25) as { cases: Json[] };
    expect(you.cases.map((c) => c['id'])).toEqual(['t2', 't1']);
    expect(page('scout')['caseCounts']).toEqual(cases.counts);
  });

  test("the companion page's shape", () => {
    // every key path, a list's items under '[]'
    const paths = (value: unknown, at = ''): Set<string> => {
      const out = new Set<string>();
      if (Array.isArray(value)) for (const v of value) for (const p of paths(v, `${at}[].`)) out.add(p);
      else if (value && typeof value === 'object') {
        for (const [k, v] of Object.entries(value)) {
          out.add(at + k);
          for (const p of paths(v, `${at}${k}.`)) out.add(p);
        }
      }
      return out;
    };
    const mine = page(COMPANION, 'admin@example.com'); // scout's owner: its decisions are on the page
    const shown = Object.fromEntries(
      ['tasks', 'polls', 'pulls', 'decisions', 'health'].map((k) => [k, [...paths(mine[k])].sort()]),
    );
    expect(shown).toEqual(PAGE_SHAPE);
  });

  test("the web app's unions are the contracts' literals, which are the owners' lists", () => {
    const literals: [string, readonly string[], readonly string[]][] = [
      ['Phase', hc.Phase.options, PHASES],
      ['ItemState', hc.ItemState.options, ITEM_STATES],
      ['RouteBy', hc.RouteBy.options, ROUTE_BY],
      ['PullOutcome', hc.PullOutcome.options, OUTCOMES],
      ['Decision.kind', hc.Decision.shape.kind.options, DECISION_KINDS],
      ['Decision.state', hc.Decision.shape.state.options, DECISION_STATES],
      ['CaseItem.kind', hc.CaseItem.shape.kind.options, ITEM_KINDS],
      ['Attachment.state', hc.Attachment.shape.state.options, FILE_STATES],
      ['ChannelState', hc.ChannelState.options, CHANNEL_STATES],
      ['NoticeKind', hc.NoticeKind.options, policy.KINDS],
      ['Work', hc.Work.options, policy.WORKS],
      ['TaskKindFilter', hc.TaskKindFilter.options, TASK_KINDS],
      ['TaskOutcome', hc.TaskOutcome.options, TASK_OUTCOMES],
    ];
    for (const [name, contract, owner] of literals) {
      expect([name, new Set(contract)]).toEqual([name, new Set(owner)]);
    }
  });

  test('a busy page carries older closed tasks brief', () => {
    const size = (x: unknown): number => JSON.stringify(x).length;
    expect(size(page(COMPANION))).toBeLessThan(150_000); // polled every 5 s
    const db = join(folder(COMPANION), 'companion.db');
    const busy = addBusyTasks(db, TASKS_SHOWN - 4, NOW, iso); // the page's whole window, the fixture's 4 at its end
    const busyPage = page(COMPANION);
    const listed = busyPage['tasks'] as Json[];
    const whole = listed.map((x) => companionTask(local(), COMPANION, String(x['id'])));
    expect(size(busyPage)).toBeLessThan(size({ ...busyPage, tasks: whole }) / 3); // 0.65 MB of 3 MB
    const all = new Map(listed.map((x) => [x['id'], x]));
    expect(all.size).toBe(TASKS_SHOWN);
    const newest = all.get(busy[LEDGER_SHOWN - 1]) ?? {};
    const old = all.get(busy[LEDGER_SHOWN]) ?? {};
    expect([
      (newest['items'] as unknown[]).length,
      (newest['conversation'] as unknown[]).length,
      'brief' in newest,
    ]).toEqual([10, 10, false]);
    expect([old['conversation'], (old['items'] as Json[]).map((i) => i['seq']), old['brief']]).toEqual([
      [],
      [10],
      true,
    ]);
    // open ones stay whole however old: t1 waits on you, t2 is working; t3 and t4 are done
    expect(['t1', 't2', 't3', 't4'].map((x) => all.get(x)?.['brief'] ?? false)).toEqual([false, false, true, true]);
    expect((all.get('t2')?.['items'] as unknown[] | undefined)?.length).toBe(9);
  });

  test("the task route has a brief task's whole ledger", async () => {
    const busy = addBusyTasks(join(folder(COMPANION), 'companion.db'), TASKS_SHOWN - 4, NOW, iso);
    const listed = new Map((page(COMPANION, 'admin@example.com')['tasks'] as Json[]).map((x) => [x['id'], x]));
    const last = busy.at(-1) ?? '';
    // its id URL-encoded, as the web app sends it ('C0BUSY:295.5')
    const whole = (await get(t, `/api/companions/${COMPANION}/tasks/${encodeURIComponent(last)}`, ADMIN)).json as Json;
    expect([
      (whole['items'] as unknown[]).length,
      (whole['conversation'] as unknown[]).length,
      'brief' in whole,
    ]).toEqual([10, 10, false]);
    const brief: Json = { ...whole, conversation: [], items: (whole['items'] as unknown[]).slice(-1), brief: true };
    expect(brief).toEqual(listed.get(last) ?? {});
    expect((await get(t, `/api/companions/${COMPANION}/tasks/t1`, ADMIN)).json).toEqual(listed.get('t1')); // its poll
    expect((await get(t, `/api/companions/${COMPANION}/tasks/no-such-task`, ADMIN)).status).toBe(404);
  });

  describe('a review on its case screen', () => {
    const FIRST = 'C0REV:1.0:review-a-1';
    const AGAIN = 'C0REV:2.0:review-a-1';
    const REQUEST = 'review-a-1-100';
    // two reviews of example-org/app#71 (the second asks again), one of another PR, and one from before the trace
    function seed(): void {
      const client = new Database(join(folder(COMPANION), 'companion.db'));
      const db = drizzle({ client });
      try {
        const at = NOW * 1000;
        const task = (id: string, title: string, status: 'done' | 'working', n: number) =>
          db
            .insert(schema.tasks)
            .values({
              id,
              title,
              kind: 'review',
              status,
              party: 'owner',
              phase: 'answered',
              updatedMs: at,
              createdMs: at + n,
            })
            .run();
        task(FIRST, 'Review app#71', 'done', 1);
        task(AGAIN, 'Review app#71 again', 'working', 2);
        task('C0REV:3.0:review-b-1', 'Review api#9', 'done', 3);
        task('C0REV:4.0:review-old-1', 'Review app#12', 'done', 4);
        const row = (taskId: string, repo: string, number: number, over: Record<string, unknown> = {}) =>
          db
            .insert(reviews)
            .values({ taskId, reviewId: `${repo}#${number}`, repo, number, ...over })
            .run();
        row(FIRST, 'example-org/app', 71, {
          requestId: REQUEST,
          via: 'chat',
          published: 'abc',
          publish: { ok: true, url: 'https://example.test/r/1', comments: 1, moved: 0, problems: [] },
        });
        row(AGAIN, 'example-org/app', 71, { via: 'hub', rereviewOf: FIRST });
        row('C0REV:3.0:review-b-1', 'example-org/api', 9);
        row('C0REV:4.0:review-old-1', 'example-org/app', 12, { published: 'def' });
        const step = (
          key: string,
          n: number,
          kind: string,
          title: string,
          step: string,
          over: Record<string, unknown> = {},
          ok = true,
        ) =>
          db
            .insert(events)
            .values({
              at: at + n,
              kind,
              title,
              task: key,
              to: 'system',
              detail: JSON.stringify({ step, ...over }),
              ok,
            })
            .run();
        step(REQUEST, 1, 'trace', 'Asked for', 'requested');
        step(REQUEST, 2, 'trace', 'Checked it could start', 'gated', { outcome: 'taken in turn' });
        step(FIRST, 3, 'trace', 'Review started', 'started');
        step(FIRST, 4, 'trace', 'Posted on GitHub', 'posted', { link: 'https://example.test/r/1' });
        step(FIRST, 5, 'trace', 'Finished', 'done');
        // an ask for the same PR the gate turned down is recorded on its newest review, and read back on its case screen
        step(FIRST, 7, 'trace', 'Sara asked for a review', 'requested');
        step(FIRST, 8, 'trace', 'Refused: it was already reviewed at this commit', 'gated', {}, false);
        // an older event of the review before the trace
        db.insert(events)
          .values({
            at: at + 6,
            kind: 'started',
            title: 'Review app#12',
            task: 'C0REV:4.0:review-old-1',
            detail: 'x',
            ok: true,
          })
          .run();
      } finally {
        client.close();
      }
    }
    const taskOf = async (id: string): Promise<Json> =>
      (await get(t, `/api/companions/${COMPANION}/tasks/${encodeURIComponent(id)}`, ADMIN)).json as Json;
    const traceOf = async (id: string): Promise<Json[]> => ((await taskOf(id))['trace'] ?? []) as Json[];

    test('the case screen carries the review trace, its request included, and links a re-review both ways', async () => {
      seed();
      const first = await traceOf(FIRST);
      expect(first.map((l) => [l['step'], l['recorded']])).toEqual([
        ['requested', true],
        ['gated', true],
        ['later', true], // the re-review was asked for at its time, between the first review's steps
        ['started', true],
        ['handed', false], // recorded nowhere: the placeholder says so
        ['posted', true],
        ['done', true],
        ['requested', true], // a refused ask for the PR, recorded on its newest review
        ['gated', true],
      ]);
      expect(first.find((l) => l['step'] === 'later')).toMatchObject({
        to: AGAIN,
        outcome: 'in progress',
        title: 'Asked again: a later review',
      });
      expect(first.at(-1)).toMatchObject({ ok: false, title: 'Refused: it was already reviewed at this commit' });
      expect(first.find((l) => l['step'] === 'posted')?.['link']).toBe('https://example.test/r/1');
      const again = await traceOf(AGAIN);
      // the link to the first review carries when it was asked for and how it ended, and reads before this review's steps
      expect(again[0]).toMatchObject({ step: 'earlier', to: FIRST, outcome: 'approved' });
      expect(again[0]?.['at']).toBe(NOW * 1000 + 1);
    });

    test('a review from before the trace says what it has, and a task that is no review has no trace', async () => {
      seed();
      const old = await traceOf('C0REV:4.0:review-old-1');
      expect(old.map((l) => [l['step'], l['recorded']])).toEqual([
        ['requested', false],
        ['gated', false],
        ['started', true],
        ['handed', false],
        ['posted', false],
        ['done', false],
      ]);
      expect('trace' in (await taskOf('t3'))).toBe(false);
    });

    test('search finds a review by owner/repo#N, repo#N or the PR address, and History narrows by it', async () => {
      seed();
      const db = t.hub.companions.db(COMPANION);
      const ids = (words: string): string[] =>
        db
          .find(words, 10)
          .map((x) => x.id)
          .sort();
      const both = [AGAIN, FIRST].sort();
      expect(ids('example-org/app#71')).toEqual(both);
      expect(ids('app#71')).toEqual(both);
      expect(ids('https://github.com/example-org/app/pull/71')).toEqual(both);
      expect(ids('https://github.com/example-org/app/pull/71/files')).toEqual(both);
      expect(ids('example-org/api#9')).toEqual(['C0REV:3.0:review-b-1']);
      expect(ids('app#9')).toEqual([]);
      const history = async (q: string): Promise<Json> =>
        (await get(t, `/api/companions/${COMPANION}/tasks?q=${encodeURIComponent(q)}`, ADMIN)).json as Json;
      const found = await history('example-org/app#71');
      expect([found['total'], (found['tasks'] as Json[]).map((x) => String(x['id'])).toSorted()]).toEqual([2, both]);
      expect((found['counts'] as Json)['kind']).toMatchObject({ all: 2, review: 2 });
      expect((await history('nothing like it'))['total']).toBe(0);
    });
  });

  test('task history counts every task and pages them', async () => {
    const busy = addBusyTasks(join(folder(COMPANION), 'companion.db'), TASKS_SHOWN + 20, NOW, iso);
    const everyone = busy.length + 4; // and the fixture's own
    const history = async (q = ''): Promise<Json> =>
      (await get(t, `/api/companions/${COMPANION}/tasks${q}`, ADMIN)).json as Json;
    const first = await history();
    expect(first['counts']).toEqual({
      kind: { all: everyone, task: everyone - 2, review: 1, errand: 1 },
      outcome: { any: everyone, done: everyone - 2, failed: 0, working: 2 }, // t1 waits, t2 works
      who: [
        { name: '', count: everyone - 3 },
        { name: 'Omar', count: 1 },
        { name: 'Sara', count: 2 },
      ],
    });
    const listed = first['tasks'] as Json[];
    expect([first['total'], first['page'], listed.map((x) => x['id'])]).toEqual([everyone, 0, busy.slice(0, 12)]);
    expect(listed.every((x) => x['brief'] === true && (x['items'] as unknown[]).length === 0)).toBe(true);
    // the last page ends with the fixture's own, the oldest; asked past it, it is the last page
    const last = await history('?page=1000&limit=25');
    expect(last['page']).toBe(Math.floor((everyone - 1) / 25));
    expect((last['tasks'] as Json[]).map((x) => x['id']).slice(-4)).toEqual(['t2', 't1', 't4', 't3']);
    // the filters narrow the list and each other's counts; who asked is counted over every task
    const sara = await history('?who=%40Sara&outcome=working');
    expect([(sara['tasks'] as Json[]).map((x) => x['id']), sara['total']]).toEqual([['t2', 't1'], 2]);
    const counts = sara['counts'] as Json;
    expect(counts['kind']).toEqual({ all: 2, task: 2, review: 0, errand: 0 });
    expect(counts['outcome']).toEqual({ any: 2, done: 0, failed: 0, working: 2 });
    expect(counts['who']).toEqual((first['counts'] as Json)['who']);
    expect(((await history('?who=me&kind=review'))['tasks'] as Json[]).map((x) => x['id'])).toEqual(['t4']);
    // History's own count of its tasks: all of them, not the page's window
    expect(page(COMPANION)['taskCount']).toBe(everyone);
    // and the agent page's companion row counts them the same way
    const row = ((await agent(local(), 'admin')) as { companions: Json[] }).companions.find(
      (c) => c['name'] === COMPANION,
    );
    expect(row?.['tasks']).toBe(everyone);
  });

  test('an older heartbeat reads what it has', () => {
    const helper = page('helper'); // its heartbeat has no mode, channels, people, github or agent_up
    expect(helper['health']).toEqual({
      connected: true,
      down: [],
      workspace: '',
      channels: 0,
      people: 0,
      agentUp: null,
    });
    expect('pulls' in helper).toBe(false);
    expect(t.hub.companions.channels('helper')).toBeUndefined();
  });

  test("a database the companion hasn't brought up to date yet reads as empty, never fails", () => {
    olderCompanionDb(join(t.env.companions, 'old', 'companion.db'));
    const board = t.hub.companions.db('old').board(true);
    expect([board.tasks, board.events, board.polls, board.pulls]).toEqual([[], [], [], []]);
  });
});
