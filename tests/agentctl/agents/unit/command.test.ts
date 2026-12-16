// `agentctl agent add | set | remove` over the real config files, with an apply that records what it was asked and no host.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { readFileSync, writeFileSync } from 'node:fs';
import * as config from '#tests/agentctl/support/config.ts';
import { Util } from '#agentctl/src/core/util.ts';
import { AgentsCommand } from '#agentctl/src/features/agents/command.ts';
import { limits } from '#agentctl/src/features/agents/utils/agents.ts';
import type { Apply } from '#agentctl/src/features/apply/command.ts';
import type { NetworkApi, NetworkSetup } from '#agentctl/src/features/network/index.ts';
import type { StacksDeploy } from '#agentctl/src/features/stacks/index.ts';
import { BASE, quiet, tempDir } from '#tests/agentctl/support/helpers.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';
import { disksWith } from '#tests/agentctl/support/storage.ts';

let tmp: string;
let done: () => void;
let path: string;
let applied: boolean[]; // the dry flag of each apply

beforeEach(() => {
  [tmp, done] = tempDir();
  path = `${tmp}/cluster.toml`;
  writeFileSync(path, BASE.replace('data = "/srv/agentlab"', `data = "${tmp}"`));
  applied = [];
  quiet();
});

afterEach(() => {
  done();
  quiet();
});

const applying: Partial<Apply> = {
  apply: (_cfg, _path, dry) =>
    Effect.sync(() => {
      applied.push(dry ?? false);
      return { changed_files: [], companion_templates: {}, conversions: [] };
    }),
};
// a stack removal that must not happen here
const deploying: Partial<StacksDeploy> = {
  remove: () => Effect.die('the stack was removed'),
  removeNetwork: () => Effect.die('the network was removed'),
};
const util = utilWith({ needRoot: () => Effect.void });
const agents = AgentsCommand.make(
  util,
  config.Config.make(Util.make()),
  applying as Apply,
  deploying as StacksDeploy,
  // no Cloudflare token here: its names are left alone
  { configured: () => Effect.succeed(false) } as unknown as NetworkApi,
  {} as NetworkSetup,
  disksWith(util),
);

describe('Limits', () => {
  test('memory as given in lower case, CPUs as a number, "default" drops either', () => {
    expect(limits('12G', '2')).toEqual({ memory: '12g', cpus: 2 });
    expect(limits('default', 'default')).toEqual({ memory: null, cpus: null });
    expect(limits()).toEqual({});
    expect(() => limits(null, 'many')).toThrow(/invalid literal for cpus: 'many'/);
  });
});

describe('agent add', () => {
  test('a dry run says what it would add and applies nothing for real', async () => {
    const out = await Effect.runPromise(agents.add(path, 'kim', 'Kim@Example.com', true));
    expect(out.conversions).toEqual([]);
    expect(applied).toEqual([true]);
    expect(readFileSync(path, 'utf8')).not.toContain('kim');
  });

  test('a real add writes the agent, with its owner in lower case and the limits asked for, then applies', async () => {
    await Effect.runPromise(agents.add(path, 'kim', 'Kim@Example.com', false, '12G', '2'));
    const cfg = config.load(path);
    const kim = config.agent(cfg, 'kim');
    expect([kim.owner, kim.memory, kim.cpus]).toEqual(['kim@example.com', '12g', 2]);
    expect(applied).toEqual([false]);
  });
});

describe('agent set', () => {
  test('changes memory or CPUs and applies; with neither it asks for one', async () => {
    await Effect.runPromise(agents.setLimits(path, 'sara', '10g', '3'));
    const sara = config.agent(config.load(path), 'sara');
    expect([sara.memory, sara.cpus]).toEqual(['10g', 3]);
    expect(applied).toEqual([false]);
    const error = await Effect.runPromise(Effect.flip(agents.setLimits(path, 'sara')));
    expect(error.message).toContain('nothing to change');
    expect(applied).toHaveLength(1);
  });

  test('a dry run changes nothing on disk', async () => {
    const before = readFileSync(path, 'utf8');
    await Effect.runPromise(agents.setLimits(path, 'sara', '10g', null, true));
    expect(readFileSync(path, 'utf8')).toBe(before);
    expect(applied).toEqual([true]);
  });
});

describe('agent remove', () => {
  test('a dry run lists what would go; without --yes or --keep-data it refuses', async () => {
    const out = await Effect.runPromise(agents.remove(path, 'omar', false, false, true));
    expect(out.plan[0]).toContain('remove the [[agents]] block for omar');
    expect(out.plan.some((line) => line.startsWith('DELETE '))).toBe(true);
    const refused = await Effect.runPromise(Effect.flip(agents.remove(path, 'omar')));
    expect(refused.message).toContain('re-run with --yes');
    expect(readFileSync(path, 'utf8')).toContain('id = "omar"');
    expect(applied).toEqual([]);
  });

  test('an agent with companions is refused', async () => {
    appendCompanion(path);
    const refused = await Effect.runPromise(Effect.flip(agents.remove(path, 'sara', true)));
    expect(refused.message).toContain('has companions (leafy)');
  });
});

function appendCompanion(file: string): void {
  writeFileSync(file, `${readFileSync(file, 'utf8')}\n[[companions]]\nname = "leafy"\nagent = "sara"\n`);
}
