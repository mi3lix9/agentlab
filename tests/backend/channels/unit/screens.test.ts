// The Channels page and its actions: a person's channels are theirs alone (an admin sees others' app and state only),
// changes go out as host jobs, the service is asked with the person's control key, and an attachment whose trigger
// collides with another's is refused before any job.
import { person } from '@agentlab/platform/cluster';
import type { ChannelStatus } from '@agentlab/core/channels';
import { beforeEach, describe, expect, test } from 'bun:test';
import { mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import {
  channelAct,
  channelAdd,
  channelsPage,
  listensOn,
  newId,
  peopleAct,
  peoplePage,
} from '#backend/src/features/channels/utils/screens.ts';
import { companionPage } from '#backend/src/features/companions/utils/screens.ts';
import {
  editCluster,
  post,
  proved,
  refusal,
  testHub,
  useMode,
  viewAs,
  type TestHub,
} from '#tests/backend/support/hub/harness.ts';
import { OTHER } from '#tests/backend/support/hub/fixtures.ts';

type Json = Record<string, unknown>;
const SARA = 'sara@example.com';
const ADMIN = 'admin@example.com';
const SARA_P = person(SARA);
const ADMIN_P = person(ADMIN);
const KEY = 'control-key-of-sara';

const attach = (companion: string, name: string, extra: Json = {}): Json => ({
  companion,
  name,
  default: true,
  triggers: [],
  access: [],
  hooks: `http://companion-${companion}:8792`,
  bare_ids: false,
  ...extra,
});

const status = (id: string, app: ChannelStatus['app'], state: ChannelStatus['state']): ChannelStatus => ({
  id,
  app,
  state,
  reason: null,
  retries: 0,
  attached: [],
  detail: '',
  link: null,
  sinceMs: 0,
  graceUntilMs: 0,
  workspace: '',
  features: [],
});

let t: TestHub;
beforeEach(() => {
  t = testHub();
  t.up.usage.at = Date.now();
  editCluster(t, (conf) => {
    conf['companions'] = [...(conf['companions'] as Json[]), { name: 'quill', display_name: 'Quill', agent: 'lab' }];
    conf['channels'] = [
      { id: 'sara-telegram', app: 'telegram', owner: SARA_P, label: 'Telegram', attach: [attach(OTHER, 'Helper')] },
      { id: 'sara-whatsapp', app: 'whatsapp', owner: SARA_P, label: 'WhatsApp', attach: [] },
      { id: 'admin-slack', app: 'slack', owner: ADMIN_P, label: 'Work Slack', attach: [attach('scout', 'Scout')] },
    ];
  });
  const keys = join(t.env.secrets, 'channels-keys', SARA_P);
  mkdirSync(keys, { recursive: true });
  writeFileSync(join(keys, 'control.key'), `${KEY}\n`);
  t.up.channelStatuses[SARA_P] = [
    status('sara-telegram', 'telegram', 'live'),
    { ...status('sara-whatsapp', 'whatsapp', 'pairing'), detail: 'waiting for the QR code to be scanned' },
  ];
  t.up.channelStatuses[ADMIN_P] = [{ ...status('admin-slack', 'slack', 'failed'), reason: 'token_revoked' }];
});

const sara = (): ReturnType<typeof viewAs> => viewAs(t, SARA);
const admin = (): ReturnType<typeof viewAs> => viewAs(t, ADMIN);

describe('The Channels page', () => {
  test("a person sees their own channels with the service's state, their secrets and their companions", async () => {
    const page = await channelsPage(sara());
    expect(page['person']).toBe(SARA_P);
    expect(page['reachable']).toBe(true);
    const mine = page['mine'] as Json[];
    expect(mine.map((c) => [c['id'], c['state']])).toEqual([
      ['sara-telegram', 'live'],
      ['sara-whatsapp', 'pairing'],
    ]);
    expect(mine[1]?.['detail']).toBe('waiting for the QR code to be scanned');
    // a bot channel has no trigger words, and holds one companion; WhatsApp is the owner's own, shared through them
    expect((mine[0]?.['attach'] as Json[] | undefined)?.[0]).toMatchObject({ companion: OTHER, words: [] });
    expect(mine.map((c) => [c['shared'], c['takesMore']])).toEqual([
      [false, false],
      [true, true],
    ]);
    expect((mine[0]?.['secrets'] as Json[] | undefined)?.map((s) => [s['file'], s['required'], s['set']])).toEqual([
      ['telegram-owner.txt', true, false],
      ['telegram-bot-token.txt', true, false],
    ]);
    expect(mine[1]?.['secrets']).toEqual([]); // the bridge keys are agentctl's
    expect(page['companions']).toEqual([
      { name: OTHER, display: 'Helper' },
      { name: 'quill', display: 'Quill' },
    ]);
    expect(page['others']).toEqual([]);
    expect(t.up.channelsAsked.every((a) => a.person === SARA_P && a.key === KEY)).toBe(true);
  });

  test("an admin sees others' channels as app and state only", async () => {
    const page = await channelsPage(admin());
    expect(page['others']).toEqual([
      { id: 'sara-telegram', app: 'telegram', owner: SARA_P, state: 'live', reason: null },
      { id: 'sara-whatsapp', app: 'whatsapp', owner: SARA_P, state: 'pairing', reason: null },
    ]);
    expect((page['mine'] as Json[]).map((c) => [c['id'], c['state'], c['reason']])).toEqual([
      ['admin-slack', 'failed', 'token_revoked'],
    ]);
    expect(page['companions']).toEqual([{ name: 'scout', display: 'Scout' }]);
  });

  test('a service that does not answer shows no state, and says so', async () => {
    t.up.down.add(`channels:${SARA_P}`);
    const page = await channelsPage(sara());
    expect(page['reachable']).toBe(false);
    expect((page['mine'] as Json[]).map((c) => c['state'])).toEqual([null, null]);
  });

  test('every app the registry knows can be added, with the files it asks for', async () => {
    const apps = (await channelsPage(sara()))['apps'] as Json[];
    expect(apps.map((a) => a['id'])).toEqual(['slack', 'telegram', 'whatsapp', 'discord']);
    const slack = apps[0]?.['secrets'] as Json[];
    expect(slack.map((s) => [s['file'], s['required']])).toEqual([
      ['owner.txt', true],
      ['bot-token.txt', true],
      ['app-token.txt', true],
      ['user-token.txt', false],
    ]);
    expect(slack[1]?.['label']).toBe('Bot token (xoxb-)');
  });

  test("a companion lists the channels it listens on; another person's lists none", () => {
    const page = companionPage(sara(), OTHER);
    expect(page['listensOn']).toEqual([
      { id: 'sara-telegram', app: 'telegram', label: 'Telegram', name: 'Helper', default: true, words: [] },
    ]);
    expect(listensOn(sara(), 'scout')).toEqual([]);
  });
});

describe('Channel actions', () => {
  test('adding one is a host job for the person, its id made from its name', async () => {
    expect(await channelAdd(sara(), { app: 'slack', label: 'Side project' })).toContain('Adding Side project');
    expect(t.up.manageAsked).toEqual([
      { by: SARA, job: { op: 'channel.add', id: 'side-project', app: 'slack', owner: SARA, label: 'Side project' } },
    ]);
    expect(await refusal(channelAdd(sara(), { app: 'slack', label: 'telegram' }))).toContain('already');
    expect(await refusal(channelAdd(sara(), { app: 'irc', label: 'x' }))).toContain('Pick');
  });

  test('ids stay unique and valid', () => {
    expect(newId('Work', 'slack', new Set(['work', 'work-2']))).toBe('work-3');
    expect(newId('2nd team!', 'slack', new Set())).toBe('slack-2nd-team');
    expect(newId('Ärger', 'telegram', new Set())).toBe('arger');
    expect(newId('***', 'discord', new Set())).toBe('discord');
  });

  test("someone else's channel is refused, an admin's view included", async () => {
    for (const what of ['pause', 'remove', 'secret', 'attach', 'move', 'label'])
      expect(await refusal(channelAct(admin(), 'sara-telegram', what, {}))).toContain('Only the person');
    expect(t.up.manageAsked).toEqual([]);
    expect(t.up.channelsAsked).toEqual([]);
  });

  test('a secret is saved private to the service, and the channel reconnects with it', async () => {
    const said = await channelAct(sara(), 'sara-telegram', 'secret', {
      file: 'telegram-bot-token.txt',
      value: '1:abc',
    });
    expect(said).toContain('reconnects');
    const path = join(t.env.secrets, 'channels', 'sara-telegram', 'telegram-bot-token.txt');
    expect(readFileSync(path, 'utf8')).toBe('1:abc\n');
    expect(statSync(path).mode & 0o777).toBe(0o600);
    expect(t.up.channelsAsked.at(-1)).toMatchObject({ body: { channel: 'sara-telegram', event: 'RESTART' }, key: KEY });
    expect(
      await channelAct(sara(), 'sara-telegram', 'secret', { file: 'telegram-bot-token.txt', value: '1:abc' }),
    ).toBe('No change.');
    expect(
      await refusal(channelAct(sara(), 'sara-whatsapp', 'secret', { file: 'whatsapp-gowa.env', value: 'x' })),
    ).toContain('has no');
  });

  test('pause, resume and WhatsApp linking ask the service', async () => {
    expect(await channelAct(sara(), 'sara-telegram', 'pause', {})).toBe('Telegram is paused.');
    expect(await channelAct(sara(), 'sara-telegram', 'resume', {})).toBe('Telegram is connecting again.');
    expect(await channelAct(sara(), 'sara-whatsapp', 'whatsapp-link', { phone: '+49 170 1234567' })).toContain('code');
    expect(t.up.channelsAsked.slice(-3).map((a) => a.body)).toEqual([
      { channel: 'sara-telegram', event: 'PAUSE' },
      { channel: 'sara-telegram', event: 'RESUME' },
      { channel: 'sara-whatsapp', phone: '491701234567' },
    ]);
    expect(await refusal(channelAct(sara(), 'sara-telegram', 'whatsapp-link', {}))).toContain('not a WhatsApp');
  });

  test('attaching is a host job with the attachment as given', async () => {
    const said = await channelAct(sara(), 'sara-whatsapp', 'attach', {
      companion: 'quill',
      name: 'Quill',
      default: false,
      triggers: ['/quill', '/q'],
      access: ['491701234567@s.whatsapp.net'],
    });
    expect(said).toContain('Quill listens on WhatsApp');
    expect(t.up.manageAsked.at(-1)?.job).toEqual({
      op: 'channel.attach',
      id: 'sara-whatsapp',
      companion: 'quill',
      name: 'Quill',
      default: false,
      triggers: ['/quill', '/q'],
      access: ['491701234567@s.whatsapp.net'],
    });
  });

  test('a bot channel takes no second companion and no trigger word', async () => {
    expect(await refusal(channelAct(sara(), 'sara-telegram', 'attach', { companion: 'quill' }))).toBe(
      `Not saved: a Telegram channel signs in as its own bot, so it holds one companion (${OTHER}, quill).`,
    );
    expect(
      await refusal(channelAct(sara(), 'sara-telegram', 'attach', { companion: OTHER, triggers: ['/help'] })),
    ).toContain('has no trigger words');
    expect(t.up.manageAsked).toEqual([]);
  });

  test('a trigger, a name or a default that collides with another companion is refused inline, naming it', async () => {
    editCluster(t, (conf) => {
      for (const c of conf['channels'] as Json[])
        if (c['id'] === 'sara-whatsapp') c['attach'] = [attach(OTHER, 'Helper')];
    });
    const tryAttach = (b: Json): Promise<string> =>
      refusal(channelAct(sara(), 'sara-whatsapp', 'attach', { companion: 'quill', name: 'Quill', ...b }));
    expect(await tryAttach({ triggers: [`/${OTHER}`] })).toBe(
      `Not saved: /${OTHER} would address both ${OTHER} and quill.`,
    );
    expect(await tryAttach({ name: 'Helper' })).toBe(`Not saved: @Helper would address both ${OTHER} and quill.`);
    expect(await tryAttach({ default: true })).toBe('Not saved: a channel has at most one default companion.');
    expect(await tryAttach({ triggers: ['quill'] })).toContain('a trigger is a /');
    expect(t.up.manageAsked).toEqual([]);
  });

  test("only the person's own companion attaches", async () => {
    expect(await refusal(channelAct(sara(), 'sara-telegram', 'attach', { companion: 'scout' }))).toContain(
      'your own companions',
    );
    expect(t.up.manageAsked).toEqual([]);
  });

  test("an owner that isn't one of the app's user ids is refused before it is saved", async () => {
    expect(
      await refusal(channelAct(sara(), 'sara-telegram', 'secret', { file: 'telegram-owner.txt', value: '@sara' })),
    ).toBe("That isn't a Telegram user ID.");
    expect(
      await channelAct(sara(), 'sara-telegram', 'secret', { file: 'telegram-owner.txt', value: '12345' }),
    ).toContain('reconnects');
  });

  test('detaching and removing are host jobs', async () => {
    await channelAct(sara(), 'sara-telegram', 'detach', { companion: OTHER });
    await channelAct(sara(), 'sara-whatsapp', 'remove', {});
    expect(t.up.manageAsked.map((m) => m.job)).toEqual([
      { op: 'channel.detach', id: 'sara-telegram', companion: OTHER },
      { op: 'channel.remove', id: 'sara-whatsapp' },
    ]);
    expect(await refusal(channelAct(sara(), 'sara-whatsapp', 'detach', { companion: OTHER }))).toContain('is not on');
  });

  test("a bot channel moves to another of the person's companions in one host job", async () => {
    expect(await channelAct(sara(), 'sara-telegram', 'move', { companion: 'quill' })).toContain('moves to');
    expect(t.up.manageAsked.map((m) => m.job)).toEqual([
      { op: 'channel.move', id: 'sara-telegram', companion: 'quill' },
    ]);
  });

  test('a move to the same, a stranger’s or no companion, of a shared or empty channel, is refused', async () => {
    const move = (id: string, companion: string) => refusal(channelAct(sara(), id, 'move', { companion }));
    expect(await move('sara-telegram', OTHER)).toContain('already');
    expect(await move('sara-telegram', 'scout')).toContain('your own companions');
    expect(await move('sara-telegram', '')).toContain('your own companions');
    expect(await move('sara-whatsapp', 'quill')).toContain('is shared');
    editCluster(t, (conf) => {
      for (const c of conf['channels'] as Json[]) if (c['id'] === 'sara-telegram') c['attach'] = [];
    });
    expect(await move('sara-telegram', 'quill')).toContain('No companion');
    expect(t.up.manageAsked).toEqual([]);
  });

  test('renaming is a host job with the name trimmed', async () => {
    expect(await channelAct(sara(), 'sara-whatsapp', 'label', { label: '  Family WhatsApp ' })).toContain(
      'Family WhatsApp',
    );
    expect(t.up.manageAsked.map((m) => m.job)).toEqual([
      { op: 'channel.rename', id: 'sara-whatsapp', label: 'Family WhatsApp' },
    ]);
  });

  test('a name that is empty, too long, odd or already one of theirs is refused; the same name changes nothing', async () => {
    const rename = (label: string) => refusal(channelAct(sara(), 'sara-whatsapp', 'label', { label }));
    expect(await rename('')).toContain('40 at most');
    expect(await rename('x'.repeat(41))).toContain('40 at most');
    expect(await rename('-label')).toContain('40 at most');
    expect(await rename('telegram')).toContain('already');
    expect(await channelAct(sara(), 'sara-whatsapp', 'label', { label: 'WhatsApp' })).toBe('No change.');
    // another person's channel of that name is theirs alone
    expect(await channelAct(sara(), 'sara-whatsapp', 'label', { label: 'Work Slack' })).toContain('in a moment');
    expect(t.up.manageAsked.map((m) => m.job)).toEqual([
      { op: 'channel.rename', id: 'sara-whatsapp', label: 'Work Slack' },
    ]);
  });
});

describe('Two people', () => {
  const OMAR = 'omar@example.com';
  const omar = (): ReturnType<typeof viewAs> => viewAs(t, OMAR);
  beforeEach(() => {
    editCluster(t, (conf) => {
      const agents = conf['agents'] as Json[];
      const like = agents.find((a) => a['id'] === 'sara') ?? {};
      agents.push({
        ...like,
        id: 'omar',
        owner: OMAR,
        path: '/srv/agentlab/agents/omar',
        upstream: 'http://agent-omar',
      });
      conf['companions'] = [...(conf['companions'] as Json[]), { name: 'otto', display_name: 'Otto', agent: 'omar' }];
      conf['channels'] = [
        ...(conf['channels'] as Json[]),
        {
          id: 'omar-telegram',
          app: 'telegram',
          owner: person(OMAR),
          label: 'Telegram',
          attach: [attach('otto', 'Otto')],
        },
        { id: 'omar-whatsapp', app: 'whatsapp', owner: person(OMAR), label: 'Family', attach: [] },
      ];
    });
  });

  const EVERY = [
    'secret',
    'pause',
    'resume',
    'restart',
    'whatsapp-link',
    'remove',
    'attach',
    'detach',
    'move',
    'label',
  ];

  test("neither can change the other's channels in any way", async () => {
    for (const what of EVERY) {
      const b = { companion: OTHER, label: 'Mine now', file: 'telegram-owner.txt', value: '1' };
      expect(await refusal(channelAct(omar(), 'sara-telegram', what, b))).toContain('Only the person');
      expect(await refusal(channelAct(sara(), 'omar-telegram', what, { ...b, companion: 'otto' }))).toContain(
        'Only the person',
      );
    }
    expect(t.up.manageAsked).toEqual([]);
    expect(t.up.channelsAsked).toEqual([]);
  });

  test("neither can move, attach or detach the other's companion on their own channels", async () => {
    expect(await refusal(channelAct(omar(), 'omar-telegram', 'move', { companion: OTHER }))).toContain('your own');
    expect(await refusal(channelAct(omar(), 'omar-whatsapp', 'attach', { companion: OTHER }))).toContain('your own');
    expect(await refusal(channelAct(sara(), 'sara-telegram', 'move', { companion: 'otto' }))).toContain('your own');
    expect(await refusal(channelAct(sara(), 'sara-whatsapp', 'attach', { companion: 'otto' }))).toContain('your own');
    expect(await refusal(channelAct(omar(), 'omar-telegram', 'detach', { companion: OTHER }))).toContain('is not on');
    // an admin's own channel takes no other person's companion either
    expect(await refusal(channelAct(admin(), 'admin-slack', 'move', { companion: 'otto' }))).toContain('your own');
    expect(t.up.manageAsked).toEqual([]);
  });

  test("a name is unique among one's own channels only", async () => {
    await channelAct(sara(), 'sara-whatsapp', 'label', { label: 'Family' });
    expect(t.up.manageAsked.map((m) => m.job)).toEqual([
      { op: 'channel.rename', id: 'sara-whatsapp', label: 'Family' },
    ]);
  });

  test('POST /api/channels/:id/move and /label: the owner signed in only, an admin included', async () => {
    useMode(t, 'cloudflare-access');
    const as = (email: string, admin = '0') => proved(email, admin);
    expect((await post(t, '/api/channels/sara-telegram/move', { companion: 'quill' }, as(SARA))).status).toBe(200);
    expect((await post(t, '/api/channels/sara-whatsapp/label', { label: 'Family' }, as(SARA))).status).toBe(200);
    for (const [email, admin] of [
      [OMAR, '0'],
      [ADMIN, '1'],
    ] as const) {
      expect(
        (await post(t, '/api/channels/sara-telegram/move', { companion: 'quill' }, as(email, admin))).status,
      ).not.toBe(200);
      expect((await post(t, '/api/channels/sara-whatsapp/label', { label: 'Mine' }, as(email, admin))).status).not.toBe(
        200,
      );
    }
    expect((await post(t, '/api/channels/sara-telegram/move', { companion: 'quill' })).status).not.toBe(200);
    expect(t.up.manageAsked.map((m) => m.job)).toEqual([
      { op: 'channel.move', id: 'sara-telegram', companion: 'quill' },
      { op: 'channel.rename', id: 'sara-whatsapp', label: 'Family' },
    ]);
  });

  test("neither reads the other's channels, companions or listeners; their service is never asked", async () => {
    const page = await channelsPage(omar());
    expect((page['mine'] as Json[]).map((c) => c['id'])).toEqual(['omar-telegram', 'omar-whatsapp']);
    expect(page['others']).toEqual([]);
    expect(page['companions']).toEqual([{ name: 'otto', display: 'Otto' }]);
    expect(JSON.stringify(page)).not.toContain('sara');
    expect(t.up.channelsAsked.every((a) => a.person === person(OMAR))).toBe(true);
    expect(listensOn(omar(), OTHER)).toEqual([]);
    expect(listensOn(sara(), 'otto')).toEqual([]);
    const saras = await channelsPage(sara());
    expect(JSON.stringify(saras)).not.toContain('omar');
  });
});

describe('The People page', () => {
  const rami = { id: 'p0000000000a1', name: 'Rami Haddad', apps: [] };
  const lena = { id: 'p0000000000a2', name: 'Lena Park', apps: [] };
  beforeEach(() => {
    t.up.peopleLists[SARA_P] = {
      people: [rami, lena],
      found: [],
      suggestions: [{ key: `${rami.id}:${lena.id}`, a: rami, b: lena, reason: 'partial' }],
      ambiguous: 1,
    };
  });

  test('a person sees their own list, read from their own service with their own key', async () => {
    const page = await peoplePage(sara());
    expect(page.person).toBe(SARA_P);
    expect(page.reachable).toBe(true);
    expect(page.people.map((p) => p.name)).toEqual(['Rami Haddad', 'Lena Park']);
    expect(page.suggestions).toHaveLength(1);
    expect(page.ambiguous).toBe(1);
    const asked = t.up.channelsAsked.filter((a) => a.path === '/api/people');
    expect(asked.map((a) => [a.person, a.key])).toEqual([[SARA_P, KEY]]);
  });

  test("an admin gets their own list and nothing of anyone else's, and their service is the only one asked", async () => {
    const page = await peoplePage(admin());
    expect(page.person).toBe(ADMIN_P);
    expect(page.people).toEqual([]);
    expect(JSON.stringify(page)).not.toContain('Rami');
    expect(t.up.channelsAsked.every((a) => a.person === ADMIN_P)).toBe(true);
  });

  test('a service that does not answer is said, with nothing in the list', async () => {
    t.up.down.add(`channels:${SARA_P}`);
    const page = await peoplePage(sara());
    expect(page.people).toEqual([]);
    expect(page.reachable).toBe(false);
  });

  test('what the person does goes to their own service as given, and nothing else is accepted', async () => {
    expect(await peopleAct(sara(), { do: 'merge', a: rami.id, b: lena.id })).toBe('Done.');
    expect(await peopleAct(sara(), { do: 'unlink', channel: 'sara-whatsapp', id: '1@s.whatsapp.net' })).toBe('Done.');
    const asked = t.up.channelsAsked.filter((a) => a.path === '/api/people/act');
    expect(asked.map((a) => a.body)).toEqual([
      { do: 'merge', a: rami.id, b: lena.id },
      { do: 'unlink', channel: 'sara-whatsapp', id: '1@s.whatsapp.net' },
    ]);
    expect(await refusal(peopleAct(sara(), { do: 'delete-everything' }))).toContain('not a change');
    expect(await refusal(peopleAct(sara(), { do: 'merge', a: rami.id, b: 'x', extra: 1 }))).toContain('not a change');
  });

  test("an admin's changes go to their own service, never to another person's", async () => {
    expect(await peopleAct(admin(), { do: 'split', person: rami.id })).toBe('Done.');
    const asked = t.up.channelsAsked.filter((a) => a.path === '/api/people/act');
    expect(asked.map((a) => a.person)).toEqual([ADMIN_P]);
  });
});
