// `agentctl channel` changes as they land in state/channels.json, and the stacks each one applies.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { writeFileSync } from 'node:fs';
import * as config from '#tests/agentctl/support/config.ts';
import { Util } from '#agentctl/src/core/util.ts';
import type { Apply } from '#agentctl/src/features/apply/command.ts';
import { ChannelsCommand } from '#agentctl/src/features/channels/command.ts';
import type { Channels } from '#agentctl/src/features/channels/service.ts';
import { CompanionsArchiveService } from '#agentctl/src/features/companions/index.ts';
import { channels, type StacksDeploy } from '#agentctl/src/features/stacks/index.ts';
import { BASE, quiet, tempDir } from '#tests/agentctl/support/helpers.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';

const SARA = config.person('sara@example.com');
const leafy = {
  companion: 'leafy',
  name: 'Leafy at home',
  default: true,
  triggers: [],
  access: ['U_FRIEND'],
  hooks: 'http://companion-leafy:8792',
  bare_ids: true,
};

let tmp: string;
let done: () => void;
let path: string;
let applied: (ReadonlySet<string> | null)[];

beforeEach(() => {
  [tmp, done] = tempDir();
  quiet();
  path = `${tmp}/cluster.toml`;
  writeFileSync(
    path,
    BASE.replace('data = "/srv/agentlab"', `data = "${tmp}"`) +
      '\n[[companions]]\nname = "leafy"\nagent = "sara"\n' +
      '\n[[companions]]\nname = "sage"\nagent = "sara"\ndisplay_name = "Sage"\n' +
      '\n[[companions]]\nname = "otto"\nagent = "omar"\n',
  );
  config.saveChannels(tmp, {
    channels: [
      { id: 'home-slack', app: 'slack', owner: SARA, label: 'Slack', attach: [leafy] },
      { id: 'home-whatsapp', app: 'whatsapp', owner: SARA, label: 'WhatsApp', attach: [] },
      { id: 'empty-telegram', app: 'telegram', owner: SARA, label: 'Telegram', attach: [] },
    ],
  });
  applied = [];
  asked = [];
  base = '';
});

afterEach(() => {
  done();
  quiet();
});

// The command over the real config files, with root, an apply that records which stacks it was asked for, and no host
const applying: Partial<Apply> = {
  apply: (_cfg, _path, _dry, _stack, _build, only) =>
    Effect.sync(() => {
      applied.push(only ?? null);
      return { changed_files: [], companion_templates: {}, conversions: [] };
    }),
};
// the person's channels service: where it answers ('' when it is down), and what it was asked to do
let base = '';
let asked: string[] = [];
const serving: Partial<Channels> = {
  serviceBase: () => Effect.succeed(base),
  drop: (_cfg, c) =>
    Effect.sync(() => {
      asked.push(`drop ${c.id}`);
    }),
  control: (_cfg, c, _base, event) =>
    Effect.sync(() => {
      asked.push(`${event} ${c.id}`);
      return 'connected';
    }),
};
const deploying: Partial<StacksDeploy> = {
  remove: (_cfg, stack) =>
    Effect.sync(() => {
      asked.push(`remove ${stack}`);
    }),
  removeNetwork: (name) =>
    Effect.sync(() => {
      asked.push(`remove network ${name}`);
    }),
};
const util = utilWith({ needRoot: () => Effect.void });
const command = ChannelsCommand.make(
  util,
  config.Config.make(Util.make()),
  applying as Apply,
  deploying as StacksDeploy,
  serving as Channels,
  CompanionsArchiveService.make(util),
);
const channelops = {
  add: (...a: Parameters<typeof command.add>) => Effect.runPromise(command.add(...a)),
  remove: (...a: Parameters<typeof command.remove>) => Effect.runPromise(command.remove(...a)),
  attach: (...a: Parameters<typeof command.attach>) => Effect.runPromise(command.attach(...a)),
  detach: (...a: Parameters<typeof command.detach>) => Effect.runPromise(command.detach(...a)),
  move: (...a: Parameters<typeof command.move>) => Effect.runPromise(command.move(...a)),
  rename: (...a: Parameters<typeof command.rename>) => Effect.runPromise(command.rename(...a)),
  control: (...a: Parameters<typeof command.control>) => Effect.runPromise(command.control(...a)),
  list: (...a: Parameters<typeof command.list>) => Effect.runPromise(command.list(...a)),
};

const channel = (id: string) => config.load(path).channels.find((c) => c.id === id);
const refused = (p: Promise<unknown>): Promise<string> =>
  p.then(
    () => '',
    (error: unknown) => (error as Error).message,
  );

describe('channel move', () => {
  test("swaps a bot channel's one companion in one change, keeping its default and access", async () => {
    expect(await channelops.move(path, 'home-slack', 'sage')).toEqual({
      channel: 'home-slack',
      from: 'leafy',
      companion: 'sage',
    });
    expect(channel('home-slack')?.attach).toEqual([
      {
        companion: 'sage',
        name: 'Sage',
        default: true,
        triggers: [],
        access: ['U_FRIEND'],
        hooks: 'http://companion-sage:8792',
        bare_ids: false,
      },
    ]);
    expect(applied).toEqual([
      new Set([`agentlab-channels-${SARA}`, 'agentlab-companion-leafy', 'agentlab-companion-sage']),
    ]);
  });

  test("a shared or empty channel, the same companion, someone else's or none is refused, and nothing changes", async () => {
    expect(await refused(channelops.move(path, 'home-whatsapp', 'sage'))).toMatch(/attach and detach/);
    expect(await refused(channelops.move(path, 'empty-telegram', 'sage'))).toMatch(/no companion is on/);
    expect(await refused(channelops.move(path, 'home-slack', 'leafy'))).toMatch(/already/);
    expect(await refused(channelops.move(path, 'home-slack', 'otto'))).toMatch(/someone else/);
    expect(await refused(channelops.move(path, 'home-slack', 'ghost'))).toMatch(/no companion ghost/);
    expect(await refused(channelops.move(path, 'nowhere', 'sage'))).toMatch(/no channel/);
    expect(channel('home-slack')?.attach).toEqual([leafy]);
    expect(applied).toEqual([]);
  });
});

describe('channel rename', () => {
  test('names it, trimmed, and applies only its channels stack; the same name applies nothing', async () => {
    expect(await channelops.rename(path, 'home-whatsapp', ' Family WhatsApp ')).toEqual({
      channel: 'home-whatsapp',
      label: 'Family WhatsApp',
    });
    expect(channel('home-whatsapp')?.label).toBe('Family WhatsApp');
    expect(channel('home-whatsapp')?.attach).toEqual([]);
    expect(applied).toEqual([new Set([`agentlab-channels-${SARA}`])]);
    await channelops.rename(path, 'home-whatsapp', 'Family WhatsApp');
    expect(applied).toHaveLength(1);
  });

  test('an empty, long or odd name, or one of their other channels, is refused', async () => {
    expect(await refused(channelops.rename(path, 'home-slack', ''))).toMatch(/1-40/);
    expect(await refused(channelops.rename(path, 'home-slack', 'x'.repeat(41)))).toMatch(/1-40/);
    expect(await refused(channelops.rename(path, 'home-slack', '--yes'))).toMatch(/1-40/);
    expect(await refused(channelops.rename(path, 'home-slack', 'whatsapp'))).toMatch(/already \(home-whatsapp\)/);
    expect(channel('home-slack')?.label).toBe('Slack');
    expect(applied).toEqual([]);
  });
});

describe('channel add', () => {
  test('adds it for the person, with its app named, and applies only their channels stack', async () => {
    expect(await channelops.add(path, 'sara-telegram', 'telegram', 'sara')).toEqual({
      channel: 'sara-telegram',
      app: 'telegram',
      owner: SARA,
    });
    expect(channel('sara-telegram')).toMatchObject({ app: 'telegram', owner: SARA, label: 'Telegram', attach: [] });
    expect(applied).toEqual([new Set([`agentlab-channels-${SARA}`])]);
  });

  test('a bad id, a taken one, an unknown app or a stranger is refused, and nothing changes', async () => {
    expect(await refused(channelops.add(path, 'X', 'telegram', 'sara'))).toMatch(/channel id is 2-41/);
    expect(await refused(channelops.add(path, 'home-slack', 'slack', 'sara'))).toMatch(/exists already/);
    expect(await refused(channelops.add(path, 'new-one', 'fax', 'sara'))).toMatch(/no chat app/);
    expect(await refused(channelops.add(path, 'new-one', 'slack', 'nobody@example.com'))).toMatch(/owns none/);
    expect(applied).toEqual([]);
  });
});

describe('channel attach and detach', () => {
  const options = { name: '', default: false, triggers: [], access: [] };

  test('attaching puts the companion on the channel under its own name and applies both stacks; detaching undoes it', async () => {
    await channelops.attach(path, 'home-whatsapp', 'sage', { ...options, triggers: ['/sage'] });
    expect(channel('home-whatsapp')?.attach).toEqual([
      {
        companion: 'sage',
        name: 'Sage',
        default: false,
        triggers: ['/sage'],
        access: [],
        hooks: 'http://companion-sage:8792',
        bare_ids: false,
      },
    ]);
    expect(applied).toEqual([new Set([`agentlab-channels-${SARA}`, 'agentlab-companion-sage'])]);
    await channelops.detach(path, 'home-whatsapp', 'sage');
    expect(channel('home-whatsapp')?.attach).toEqual([]);
    expect(await refused(channelops.detach(path, 'home-whatsapp', 'sage'))).toMatch(/is not attached/);
  });

  test("someone else's companion or a missing one is refused", async () => {
    expect(await refused(channelops.attach(path, 'home-slack', 'otto', options))).toMatch(/someone else/);
    expect(await refused(channelops.attach(path, 'home-slack', 'ghost', options))).toMatch(/no companion ghost/);
    expect(await refused(channelops.attach(path, 'nowhere', 'sage', options))).toMatch(/no channel/);
  });
});

describe('channel remove', () => {
  test("asks the person's running service to drop it first, then applies and removes their stack with their last channel", async () => {
    base = 'http://10.0.0.2:8800';
    // no companions either, or their person keeps a stack
    writeFileSync(path, BASE.replace('data = "/srv/agentlab"', `data = "${tmp}"`));
    config.saveChannels(tmp, {
      channels: [{ id: 'only-slack', app: 'slack', owner: SARA, label: 'Slack', attach: [] }],
    });
    expect(await channelops.remove(path, 'only-slack')).toEqual({ channel: 'only-slack' });
    expect(asked).toEqual([
      'drop only-slack',
      `remove agentlab-channels-${SARA}`,
      `remove network ${channels.networkOf(SARA)}`,
    ]);
    expect(channel('only-slack')).toBeUndefined();
  });

  test('with a service that is down it just removes the channel and keeps their stack for the others', async () => {
    await channelops.remove(path, 'empty-telegram');
    expect(asked).toEqual([]);
    expect(channel('empty-telegram')).toBeUndefined();
    expect(channel('home-slack')).toBeDefined();
  });
});

describe('channel pause, resume and restart', () => {
  test("go through the person's service, which must be running", async () => {
    expect(await refused(channelops.control(path, 'home-slack', 'PAUSE'))).toMatch(/channels service is not running/);
    base = 'http://10.0.0.2:8800';
    expect(await channelops.control(path, 'home-slack', 'RESTART')).toEqual({
      channel: 'home-slack',
      state: 'connected',
    });
    expect(asked).toEqual(['RESTART home-slack']);
    expect(applied).toEqual([]);
  });
});

describe('channel list', () => {
  test('says each channel with its companions, or that there are none', async () => {
    const out = await channelops.list(path);
    expect(out.channels.map((c) => c.id)).toEqual(['home-slack', 'home-whatsapp', 'empty-telegram']);
    config.saveChannels(tmp, { channels: [] });
    expect((await channelops.list(path)).channels).toEqual([]);
  });
});
