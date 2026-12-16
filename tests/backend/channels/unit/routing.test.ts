// Routing: a bot channel's one companion takes everything; on a shared channel the thread's owner, then a trigger word
// or name, then the default for a message to the channel itself, else nobody; collisions (and a second companion or a
// trigger on a bot channel) refused when attachments are applied; and hooks that take a concern over, or fail and
// leave it to the default.
import { describe, expect, test } from 'bun:test';
import { collision, type Attachment, type Channel, type HookAnswer, type HookAsk } from '@agentlab/core/channels';
import type { AnswerOf, AskOf, Hooks } from '#backend/src/features/channels/utils/hooks.ts';
import { NO_HOOKS } from '#backend/src/features/channels/utils/hooks.ts';
import { addressed, route, type Incoming, type RouteInput } from '#backend/src/features/channels/utils/routing.ts';
import { invalid } from '#backend/src/features/channels/utils/invalid.ts';

const OWNER = 'U_OWNER';

function attach(companion: string, more: Partial<Attachment> = {}): Attachment {
  const name = companion[0]?.toUpperCase() + companion.slice(1);
  return { companion, name, default: false, triggers: [], access: [], hooks: null, ...more };
}

// A channel on the owner's own account (WhatsApp), which companions share through trigger words.
function channel(...attachments: Attachment[]): Channel {
  return { id: 'home-whatsapp', app: 'whatsapp', owner: 'sam', label: 'Home', attach: attachments };
}

// A channel signed in as its own bot (Slack): one companion, no trigger words.
function botChannel(...attachments: Attachment[]): Channel {
  return { id: 'home-slack', app: 'slack', owner: 'sam', label: 'Home', attach: attachments };
}

function msg(text: string, more: Partial<Incoming> = {}): Incoming {
  return {
    channel: 'C_TEAM',
    ts: '100.1',
    thread: null,
    user: OWNER,
    text,
    raw_text: text,
    files: [],
    mentioned: false,
    dm: false,
    bot: false,
    native: null,
    ...more,
  };
}

function input(c: Channel, m: Incoming, threads: Record<string, string> = {}): RouteInput {
  return { channel: c, message: m, owner: OWNER, threadOwner: (t) => threads[t] ?? null };
}

// Hooks that answer from a table by companion base URL; a missing answer is "not there".
const LEAFY = 'http://leafy:8790';

function hooksFrom(answers: Record<string, Partial<Record<HookAsk['hook'], HookAnswer>>>): Hooks & { asked: string[] } {
  const asked: string[] = [];
  return {
    asked,
    ask<H extends HookAsk['hook']>(base: string | null, ask: AskOf<H>): Promise<AnswerOf<H> | null> {
      if (!base) return Promise.resolve(null);
      asked.push(`${base}:${ask.hook}`);
      return Promise.resolve((answers[base]?.[ask.hook] as AnswerOf<H> | undefined) ?? null);
    },
  };
}

describe("a channel's only companion hears everything, as in its own stack", () => {
  const c = channel(attach('leafy', { default: true }));

  test('addressed or not, in a DM or a group, with its words as the app gave them', async () => {
    for (const m of [msg('/leafy what is on today'), msg('just chatting'), msg('hello', { dm: true })]) {
      const r = await route(NO_HOOKS, input(c, m));
      expect(r?.companion).toBe('leafy');
      expect(r?.why).toBe('only');
      expect(r?.message.text).toBe(m.text);
    }
  });

  test('a stranger reaches it too: whom it refuses is its own handling', async () => {
    expect((await route(NO_HOOKS, input(c, msg('/leafy hi', { user: 'U_STRANGER' }))))?.companion).toBe('leafy');
  });

  test('its own hooks still decide: canGiveWork refuses, onInbound drops', async () => {
    const own = channel(attach('leafy', { hooks: LEAFY }));
    const refuses = hooksFrom({ [LEAFY]: { canGiveWork: { hook: 'canGiveWork', allow: false } } });
    expect(await route(refuses, input(own, msg('hi')))).toBeNull();
    const drops = hooksFrom({ [LEAFY]: { onInbound: { hook: 'onInbound', message: null } } });
    expect(await route(drops, input(own, msg('hi')))).toBeNull();
  });

  test('its name addresses it on a shared channel, and a longer word is not its trigger', () => {
    expect(addressed(attach('leafy'), '@Leafy, look')).toBe('look');
    expect(addressed(attach('leafy'), '/leafyness is a word')).toBeNull();
  });
});

describe("a bot channel's one companion takes what reaches the bot, without trigger words", () => {
  test('a mention, a DM or a reply reaches it with its text as given; nothing is matched as a trigger', async () => {
    const c = botChannel(attach('leafy'));
    for (const m of [
      msg('/sage hi', { mentioned: true }),
      msg('hello', { dm: true }),
      msg('and?', { thread: '9.0' }),
    ]) {
      const r = await route(NO_HOOKS, input(c, m, { '9.0': 'sage' }));
      expect([r?.companion, r?.why, r?.message.text]).toEqual(['leafy', 'only', m.text]);
    }
  });

  test('with nobody attached, nobody gets it', async () => {
    expect(await route(NO_HOOKS, input(botChannel(), msg('hi', { dm: true })))).toBeNull();
  });

  test('a second companion or a trigger word is refused when attachments are applied', () => {
    expect(collision('slack', [attach('leafy'), attach('sage')])).toBe(
      'a Slack channel signs in as its own bot, so it holds one companion (leafy, sage)',
    );
    expect(collision('telegram', [attach('leafy', { triggers: ['/leafy'] })])).toContain('has no trigger words');
    expect(collision('discord', [attach('leafy', { default: true })])).toBe('');
    expect(invalid([botChannel(attach('leafy'), attach('sage'))])).toContain('home-slack: a Slack channel');
  });
});

describe('a shared channel: two companions with their own triggers', () => {
  const c = channel(
    attach('leafy', { default: true, triggers: ['/leafy', '/l'] }),
    attach('sage', { triggers: ['/sage'], access: ['U_FRIEND'] }),
  );

  test('each trigger reaches its own companion, never both', async () => {
    expect((await route(NO_HOOKS, input(c, msg('/sage review this'))))?.companion).toBe('sage');
    expect((await route(NO_HOOKS, input(c, msg('/l review this'))))?.companion).toBe('leafy');
    expect((await route(NO_HOOKS, input(c, msg('/leafy review this'))))?.companion).toBe('leafy');
  });

  test("the thread's owner wins over a trigger for the other companion", async () => {
    const r = await route(NO_HOOKS, input(c, msg('/leafy you there?', { thread: '90.0' }), { '90.0': 'sage' }));
    expect(r?.companion).toBe('sage');
    expect(r?.why).toBe('thread');
  });

  test('a thread owned by a companion detached since then routes like a new message', async () => {
    const r = await route(NO_HOOKS, input(c, msg('/sage hi', { thread: '90.0' }), { '90.0': 'gone' }));
    expect(r?.companion).toBe('sage');
  });

  test('its trigger word is cut off what it gets; a word the app already cut stays cut', async () => {
    const r = await route(NO_HOOKS, input(c, msg('/sage what is on today')));
    expect(r?.message.text).toBe('what is on today');
    const cut = await route(NO_HOOKS, input(c, msg('what is on today', { raw_text: '/sage what is on today' })));
    expect(cut?.companion).toBe('sage');
    expect(cut?.message.text).toBe('what is on today');
  });

  test('a thread it owns needs no trigger', async () => {
    const r = await route(NO_HOOKS, input(c, msg('and then?', { thread: '90.0' }), { '90.0': 'sage' }));
    expect(r?.why).toBe('thread');
  });

  test('someone without access is not routed, however they address it', async () => {
    expect(await route(NO_HOOKS, input(c, msg('/sage hi', { user: 'U_STRANGER' })))).toBeNull();
  });

  test("each companion's access list is its own", async () => {
    expect((await route(NO_HOOKS, input(c, msg('/sage hi', { user: 'U_FRIEND' }))))?.companion).toBe('sage');
    expect(await route(NO_HOOKS, input(c, msg('/leafy hi', { user: 'U_FRIEND' })))).toBeNull();
  });

  test('unaddressed: the default in a DM, nobody in the group', async () => {
    expect((await route(NO_HOOKS, input(c, msg('hi', { dm: true }))))?.companion).toBe('leafy');
    expect(await route(NO_HOOKS, input(c, msg('hi')))).toBeNull();
  });

  test('with no default, a DM that addresses nobody goes nowhere', async () => {
    const none = channel(attach('leafy', { triggers: ['/leafy'] }), attach('sage', { triggers: ['/sage'] }));
    expect(await route(NO_HOOKS, input(none, msg('hi', { dm: true })))).toBeNull();
  });
});

describe('collisions are refused when attachments are applied', () => {
  test('one trigger word for two companions', () => {
    const why = collision('whatsapp', [
      attach('leafy', { triggers: ['/ask'] }),
      attach('sage', { triggers: ['/Ask'] }),
    ]);
    expect(why).toContain('/Ask would address both leafy and sage');
  });

  test("a trigger that is another companion's default trigger or name", () => {
    expect(collision('whatsapp', [attach('leafy'), attach('sage', { triggers: ['/leafy'] })])).toContain(
      'both leafy and sage',
    );
    expect(collision('whatsapp', [attach('leafy'), attach('sage', { name: 'Leafy' })])).toContain(
      'both leafy and sage',
    );
  });

  test('two defaults, or one companion attached twice', () => {
    expect(collision('whatsapp', [attach('leafy', { default: true }), attach('sage', { default: true })])).toContain(
      'one default',
    );
    expect(collision('whatsapp', [attach('leafy'), attach('leafy')])).toContain('attached twice');
  });

  test('different triggers on one channel, and the same trigger on two channels, are fine', () => {
    expect(
      collision('whatsapp', [attach('leafy', { triggers: ['/leafy'] }), attach('sage', { triggers: ['/sage'] })]),
    ).toBe('');
    const a = channel(attach('leafy'));
    const b = { ...channel(attach('leafy')), id: 'work-slack' };
    expect(invalid([a, b])).toBe('');
  });

  test('the whole set is refused, naming the channel', () => {
    const bad = channel(attach('leafy', { triggers: ['/x'] }), attach('sage', { triggers: ['/x'] }));
    expect(invalid([bad])).toBe('home-whatsapp: /x would address both leafy and sage');
    expect(invalid([channel(), channel()])).toContain('listed twice');
  });
});

describe('hooks', () => {
  const SAGE = 'http://sage:8790';
  const c = channel(attach('leafy', { default: true, hooks: LEAFY }), attach('sage', { hooks: SAGE }));

  test('isTriggered takes over whether a message addresses a companion', async () => {
    const hooks = hooksFrom({ [SAGE]: { isTriggered: { hook: 'isTriggered', triggered: true } } });
    expect((await route(hooks, input(c, msg('can someone review this'))))?.companion).toBe('sage');
  });

  test('route may hand a message to another attached companion, or to nobody; an unattached name is ignored', async () => {
    const toSage = hooksFrom({ [LEAFY]: { route: { hook: 'route', companion: 'sage' } } });
    expect((await route(toSage, input(c, msg('/leafy hi'))))?.companion).toBe('sage');
    const nobody = hooksFrom({ [LEAFY]: { route: { hook: 'route', companion: '' } } });
    expect(await route(nobody, input(c, msg('/leafy hi')))).toBeNull();
    const stranger = hooksFrom({ [LEAFY]: { route: { hook: 'route', companion: 'mallory' } } });
    expect((await route(stranger, input(c, msg('/leafy hi'))))?.companion).toBe('leafy');
  });

  test('canGiveWork and onInbound decide for their own companion only', async () => {
    const allow = hooksFrom({ [SAGE]: { canGiveWork: { hook: 'canGiveWork', allow: true } } });
    expect((await route(allow, input(c, msg('/sage hi', { user: 'U_STRANGER' }))))?.companion).toBe('sage');
    expect(await route(allow, input(c, msg('/leafy hi', { user: 'U_STRANGER' })))).toBeNull();
    const drop = hooksFrom({ [SAGE]: { onInbound: { hook: 'onInbound', message: null } } });
    expect(await route(drop, input(c, msg('/sage hi')))).toBeNull();
  });

  test('hooks that do not answer leave every decision to the default', async () => {
    const silent = hooksFrom({});
    expect((await route(silent, input(c, msg('/sage hi'))))?.companion).toBe('sage');
    expect(silent.asked).toContain(`${SAGE}:canGiveWork`);
  });
});
