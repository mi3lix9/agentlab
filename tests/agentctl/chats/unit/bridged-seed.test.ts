// The chats each companion started through the bridge before the agent's Accounts app kept them, handed to it once.
import { openCompanionDb } from '@agentlab/platform/companion';
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, statSync, writeFileSync } from 'node:fs';
import { BRIDGED_SEED } from '#agentctl/src/features/apply/utils/applied.ts';
import { Effect } from 'effect';
import { applyWith } from '#tests/agentctl/support/applysteps.ts';
import type { Cluster } from '#agentctl/src/core/config.ts';
import { AGENT_UID, Plan } from '#agentctl/src/core/util.ts';
import { BASE, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';

const { keys } = applyWith();
const bridgedSeeds = (cfg: Cluster): Promise<void> => Effect.runPromise(keys.bridgedSeeds(cfg, new Plan(false)));

let tmp: string;
let done: () => void;
let cfg: Cluster;

const COMPANIONS =
  '\n[[companions]]\nname = "leafy"\nagent = "sara"\n\n[[companions]]\nname = "sage"\nagent = "sara"\n' +
  '\n[[companions]]\nname = "bolt"\nagent = "omar"\n';

beforeEach(() => {
  [tmp, done] = tempDir();
  quiet();
  cfg = resolve(BASE.replace('data = "/srv/agentlab"', `data = "${tmp}"`) + COMPANIONS);
  for (const a of cfg.agents) mkdirSync(`${a.path}/home`, { recursive: true });
});

afterEach(() => {
  done();
});

const home = (i: number): string => `${cfg.agents[i]?.path}/home`;
const seedOf = (i: number): string => `${home(i)}/.agentlab/${BRIDGED_SEED}`;

// A companion.db as the companion keeps it: one row per task, '' while its chat hasn't started.
function companionDb(name: string, threads: string[], first = 0): void {
  mkdirSync(`${tmp}/companions/${name}`, { recursive: true });
  const { client } = openCompanionDb(`${tmp}/companions/${name}/companion.db`);
  try {
    threads.forEach((thread, i) =>
      client
        .query('insert into tasks (id, thread_id, created_ms, updated_ms) values (?, ?, 0, 0)')
        .run(`task-${first + i}`, thread),
    );
  } finally {
    client.close();
  }
}

describe("each agent's companions' chats from before", () => {
  test("each agent gets its own companions' chats, by companion, owned by the agent", async () => {
    companionDb('leafy', ['mcp:b', 'mcp:a', '', 'mcp:a']);
    companionDb('sage', []); // no chats: left out
    companionDb('bolt', ['mcp:c']);
    await bridgedSeeds(cfg);
    expect(JSON.parse(readFileSync(seedOf(0), 'utf8'))).toEqual({ leafy: ['mcp:a', 'mcp:b'] });
    expect(JSON.parse(readFileSync(seedOf(1), 'utf8'))).toEqual({ bolt: ['mcp:c'] });
    expect(statSync(seedOf(0)).uid).toBe(AGENT_UID);
  });

  test("nothing once the agent's Accounts app recorded that it took them, nor for a companion with no database", async () => {
    companionDb('leafy', ['mcp:a']);
    mkdirSync(`${home(0)}/.local/state/agent/accounts`, { recursive: true });
    const did = { grants: '2026-12-03T06:32:41.065Z', 'bridged-threads': '2026-12-06T00:00:00.000Z' };
    writeFileSync(`${home(0)}/.local/state/agent/accounts/.migrations.json`, JSON.stringify(did));
    await bridgedSeeds(cfg);
    expect(existsSync(seedOf(0))).toBe(false);
    expect(existsSync(seedOf(1))).toBe(false); // bolt never ran
  });

  test('a later run takes the chats started since', async () => {
    companionDb('leafy', ['mcp:a']);
    await bridgedSeeds(cfg);
    companionDb('leafy', ['mcp:z'], 9);
    await bridgedSeeds(cfg);
    expect(JSON.parse(readFileSync(seedOf(0), 'utf8'))).toEqual({ leafy: ['mcp:a', 'mcp:z'] });
  });
});
