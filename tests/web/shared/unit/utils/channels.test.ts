import type { MyChannel } from '@agentlab/core/hub-system';
import {
  accessOf,
  accountOf,
  byApp,
  channelDetail,
  attachLine,
  canPause,
  canResume,
  lifeLine,
  lifePill,
  missingSecrets,
  peopleOn,
  showsLinking,
  triggersOf,
} from '@/shared/utils/channels';
import { triggerProblem } from '@agentlab/core/channel-rules';

test('a state reads as a pill; no state is the service not answering', () => {
  expect(lifePill('live')).toEqual(['Live', 'ok']);
  expect(lifePill('pairing')).toEqual(['Needs you', 'warn']);
  expect(lifePill(null)).toEqual(['No answer', 'idle']);
});

test('the detail comes first, else the reason', () => {
  expect(lifeLine({ detail: 'waiting for the QR code', reason: 'banned' })).toBe('waiting for the QR code');
  expect(lifeLine({ detail: '', reason: 'token_revoked' })).toBe('token_revoked');
  expect(lifeLine({ detail: '', reason: null })).toBe('');
});

test('pause and resume only where they mean something', () => {
  expect(canPause('live')).toBe(true);
  expect(canPause('failed')).toBe(true);
  expect(canPause('paused')).toBe(false);
  expect(canPause(null)).toBe(false);
  expect(canResume('paused')).toBe(true);
  expect(canResume('live')).toBe(false);
});

test('a device channel shows its linking until it is linked, or while a code comes', () => {
  const device = { pairing: 'device' } as const;
  expect(showsLinking({ state: 'pairing', link: null }, device)).toBe(true);
  expect(showsLinking({ state: 'live', link: null }, device)).toBe(false);
  expect(showsLinking({ state: 'live', link: { state: 'qr', qr: 'x' } }, device)).toBe(true);
  expect(showsLinking({ state: 'pairing', link: null }, { pairing: 'bot' })).toBe(false);
  expect(showsLinking({ state: 'pairing', link: null }, undefined)).toBe(false);
});

test('counts the required secrets not set', () => {
  const s = (required: boolean, set: boolean) => ({ file: 'f', label: 'l', how: '', required, set });
  expect(missingSecrets({ secrets: [s(true, false), s(false, false), s(true, true)] })).toBe(1);
});

test('triggers take their / and come once each', () => {
  expect(triggersOf('helper, /h  /Helper')).toEqual(['/helper', '/h']);
  expect(triggersOf('  ')).toEqual([]);
});

test('triggers are refused as the channels service would', () => {
  expect(triggerProblem(['/a', '/b', '/my-bot', '/café'])).toBe('');
  expect(triggerProblem(['/a', '/b', '/c', '/d', '/e', '/f'])).toBe('Five trigger words at most.');
  expect(triggerProblem(['/my-bot', '/ليفي', '/a_b'])).toBe('');
  expect(triggerProblem(['/no.dot'])).toBe('/no.dot: a trigger is a / and up to 30 letters, digits, - or _.');
  expect(triggerProblem(['/two words'])).toBe('/two words: a trigger is a / and up to 30 letters, digits, - or _.');
});

test('access ids split on commas, spaces and lines', () => {
  expect(accessOf('U1, U2\nU3 U1')).toEqual(['U1', 'U2', 'U3']);
});

test('how a companion is called on a channel', () => {
  expect(attachLine({ default: true, words: ['/helper', '@Helper'] })).toBe('Default · /helper · @Helper');
  expect(attachLine({ default: false, words: [] })).toBe('');
});

test('a bot holds one companion, your own account several; an app the registry lost reads as a bot', () => {
  expect(accountOf({ account: 'bot' })).toBe('bot');
  expect(accountOf({ account: 'self' })).toBe('self');
  expect(accountOf(undefined)).toBe('bot');
});

const channel = (id: string, app: string, over: Partial<MyChannel> = {}): MyChannel => ({
  id,
  app,
  label: id,
  state: 'live',
  reason: null,
  retries: 0,
  detail: '',
  link: null,
  attach: [],
  shared: false,
  takesMore: true,
  secrets: [],
  ...over,
});

test('a row says the tokens to set, else what is wrong, else who listens', () => {
  const s = { file: 'f', label: 'l', how: '', required: true, set: false };
  const leafy = {
    companion: 'leafy',
    display: 'Leafy',
    name: 'Leafy',
    default: true,
    triggers: [],
    words: [],
    access: [],
  };
  expect(channelDetail(channel('a', 'slack', { secrets: [s, { ...s, file: 'g' }] }))).toBe('2 tokens to set');
  expect(channelDetail(channel('a', 'slack', { state: 'failed', reason: 'token_revoked' }))).toBe('token_revoked');
  expect(channelDetail(channel('a', 'slack', { attach: [leafy] }))).toBe('Leafy');
  expect(channelDetail(channel('a', 'slack'))).toBe('No companion');
});

test('channels group by app in the registry order, an app it lost last', () => {
  const app = (id: string) => ({
    id,
    name: id.toUpperCase(),
    icon: '',
    about: '',
    pairing: 'bot' as const,
    account: 'bot' as const,
    secrets: [],
  });
  const groups = byApp({
    apps: [app('slack'), app('whatsapp')],
    mine: [channel('fam', 'whatsapp'), channel('gone', 'irc'), channel('work', 'slack'), channel('team', 'slack')],
  });
  expect(groups.map((g) => [g.name, g.channels.map((c) => c.id)])).toEqual([
    ['SLACK', ['work', 'team']],
    ['WHATSAPP', ['fam']],
    ['irc', ['gone']],
  ]);
});

test('the people to pick are those its people settings list on that app, once each', () => {
  const field = (key: string, options: { value: string; label: string }[], app_of: Record<string, string>) => ({
    key,
    label: key,
    type: 'people' as const,
    value: [],
    options,
    app_of,
  });
  const settings = [
    field(
      'allowed',
      [
        { value: 'U1', label: 'Mona Haddad' },
        { value: '+491701', label: 'Jamie Rivera' },
      ],
      { U1: 'slack', '+491701': 'whatsapp' },
    ),
    field(
      'reviewers',
      [
        { value: 'U1', label: 'Mona Haddad' },
        { value: 'U2', label: 'Sam Lee' },
      ],
      {},
    ),
    { key: 'mode', label: 'Mode', type: 'choice' as const, value: 'a', options: [{ value: 'x', label: 'X' }] },
  ];
  expect(peopleOn({ settings }, 'slack').map((p) => p.label)).toEqual(['Mona Haddad', 'Sam Lee']);
  expect(peopleOn({ settings }, 'whatsapp').map((p) => p.label)).toEqual(['Jamie Rivera', 'Mona Haddad', 'Sam Lee']);
  expect(peopleOn(undefined, 'slack')).toEqual([]);
});
