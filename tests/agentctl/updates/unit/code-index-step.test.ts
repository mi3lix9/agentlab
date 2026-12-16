// agentctl update's code index step: one line, failed in red or a warning in amber, and the next step it leaves.
import { afterEach, describe, expect, test } from 'bun:test';
import type { CodeIndexHealth } from '@agentlab/core/accounts';
import { Effect } from 'effect';
import { Steps } from '#agentctl/src/core/steps.ts';
import { OUT } from '#agentctl/src/core/util.ts';
import * as codeindex from '#agentctl/src/features/code-index/utils/codeindex.ts';
import { ONE, quiet, resolve } from '#tests/agentctl/support/helpers.ts';
import { updatesWith } from '#tests/agentctl/support/update-parts.ts';

const HUB = 'https://hub.example.com';
const PIN = '0.12.1';

afterEach(() => {
  quiet();
});

function health(over: Partial<CodeIndexHealth> = {}): CodeIndexHealth {
  return {
    on: true,
    version: PIN,
    projects: 3,
    indexed: 3,
    building: 0,
    queued: 0,
    notIndexed: 0,
    paused: null,
    attention: null,
    ...over,
  };
}

function seen(over: Partial<codeindex.Seen> = {}): codeindex.Seen {
  return {
    id: 'code-index-sara',
    name: 'sara',
    version: `codebase-memory-mcp ${PIN}`,
    projects: true,
    index: health(),
    fixBinary: 'agentctl update --resume',
    ...over,
  };
}

describe('The code index step of an update', () => {
  test('update prints it as one step line: failed in red, a warning in amber', async () => {
    const cfg = resolve(ONE);
    const out: string[] = [];
    OUT.json = false;
    // what the survey found, as the update's step is told it
    const surveyed = (places: codeindex.Place[]) =>
      updatesWith({ index: { survey: () => Effect.succeed(places) } }).command;
    const command = surveyed([codeindex.judge(seen({ version: null }), PIN, HUB)]);
    const steps = Steps.make(true, { tty: false, write: (t) => out.push(t) });
    const r = await Effect.runPromise(command.codeIndex(cfg, steps));
    await Effect.runPromise(steps.done(''));
    // the step's time ends its line
    expect(out.join('')).toMatch(
      /✗ code index {11}0\/1 environments · 3 projects indexed · \d+(\.\d+)?m?s\n {2}! sara: no working/,
    );
    expect(
      await Effect.runPromise(command.nextSteps(cfg, { result: 'ok', ...(r ? { code_index: r } : {}) })),
    ).toContainEqual({
      what: `code index, sara: no working codebase-memory-mcp ${PIN}`,
      run: 'agentctl update --resume',
    });
    out.length = 0;
    const steps2 = Steps.make(true, { tty: false, write: (t) => out.push(t) });
    const warned = surveyed([codeindex.judge(seen({ index: health({ indexed: 2, notIndexed: 1 }) }), PIN, HUB)]);
    await Effect.runPromise(warned.codeIndex(cfg, steps2));
    await Effect.runPromise(steps2.done(''));
    expect(out[0]).toStartWith('! code index           1/1 environments · 2 projects indexed, 1 not indexed');
  });
});
