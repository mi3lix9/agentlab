import { describe, expect, test } from 'bun:test';
import type { WatchView } from '@agentlab/core/watch';
import { HOUR_MS } from '@agentlab/platform/utils/time';
import { Effect } from 'effect';
import { WatchesCli } from '#backend/src/features/watches/cli.ts';
import type { WatchCalls } from '#backend/src/features/watches/utils/command.ts';

const cli = Effect.runSync(Effect.service(WatchesCli).pipe(Effect.provide(WatchesCli.layer)));
const watch = (args: string[], api: WatchCalls, now?: number) => Effect.runPromise(cli.watch(args, now, api));
const main = (args: string[], api: WatchCalls, out: (t: string) => void, err: (t: string) => void) =>
  Effect.runPromise(cli.run(args, out, err, api));

const view = (id: string, state: WatchView['state'], number = 7): WatchView =>
  ({
    id,
    repo: 'acme/api',
    number,
    title: 'Faster checkout',
    state,
    need: null,
    releasedAt: 0,
    endsAt: 0,
    claims: [],
    verdict: '',
    checks: { thread: '', model: '', last: 0, count: 0, missed: 0, note: '' },
  }) as unknown as WatchView;

function fake(watches: WatchView[]): WatchCalls & { acted: unknown[]; started: unknown[] } {
  const acted: unknown[] = [];
  const started: unknown[] = [];
  const group = { running: [], thread: '', model: '', turns: 0, last: 0, next: null, covered: [] };
  return {
    acted,
    started,
    list: () => Promise.resolve({ watches, connectors: [], group, repoHours: {} }),
    start: (input) => {
      started.push(input);
      return Promise.resolve({ id: 'w9', repo: 'acme/api', number: 7, hours: input.hours ?? 4, again: false });
    },
    startMany: (input) => {
      started.push(input);
      const made = input.prs.map((pr, i) => ({
        id: `w${i}`,
        repo: 'acme/api',
        number: Number(/(\d+)$/.exec(pr)?.[1]),
        hours: input.hours ?? 4,
        again: false,
      }));
      return Promise.resolve({ batch: 'b1', started: made, left: [{ pr: 'acme/api#99', why: 'it was closed' }] });
    },
    act: (input) => {
      acted.push(input);
      return Promise.resolve({ message: 'Done.' });
    },
  };
}

describe('the watch command', () => {
  test('starts a watch as the owner in T3, hours optional', async () => {
    const api = fake([]);
    expect(await watch(['https://github.com/acme/api/pull/7', '3h'], api)).toContain('acme/api#7');
    expect(api.started).toEqual([{ pr: 'https://github.com/acme/api/pull/7', by: 'the owner in T3', hours: 3 }]);
  });

  test('several PRs start as one batch, the hours after them, and a PR left out is said', async () => {
    const api = fake([]);
    const said = await watch(['acme/api#7', 'acme/api#8', 'acme/web#9', '2'], api);
    expect(api.started).toEqual([{ prs: ['acme/api#7', 'acme/api#8', 'acme/web#9'], by: 'the owner in T3', hours: 2 }]);
    expect(said).toContain('acme/api#7, acme/api#8, acme/api#9');
    expect(said).toContain('left out: acme/api#99 (it was closed)');
  });

  test('names a watch by id or PR, the running one first', async () => {
    const api = fake([view('old', 'done'), view('now', 'watching')]);
    await watch(['stop', 'acme/api#7'], api);
    await watch(['extend', 'https://github.com/acme/api/pull/7', '2'], api);
    await watch(['answer', 'old', 'the', 'errors', 'board'], api);
    expect(api.acted).toEqual([
      { id: 'now', action: 'stop', by: 'the owner in T3' },
      { id: 'now', action: 'extend', hours: 2, by: 'the owner in T3' },
      { id: 'old', action: 'answer', text: 'the errors board', by: 'the owner in T3' },
    ]);
  });

  test('never allows a plan: that is the owner’s, on the hub or with a button in chat', async () => {
    const api = fake([view('now', 'needs_you')]);
    let err = '';
    expect(
      await main(
        ['confirm', 'acme/api#7'],
        api,
        () => {},
        (t) => (err = t),
      ),
    ).toBe(1);
    expect([err, api.acted]).toEqual([
      'watch: a watch’s plan is allowed by the owner, on the hub or with its button in chat\n',
      [],
    ]);
  });

  test('the list says each claim and, when done, the verdict', async () => {
    const done = {
      ...view('w1', 'done'),
      verdict: 'partly',
      claims: [
        { text: 'speeds up the board query', state: 'not_confirmed', detail: 'no real change: 420 ms → 415 ms' },
      ],
    } as unknown as WatchView;
    expect(await watch(['list'], fake([done]))).toBe(
      'w1  acme/api#7  done, partly verified  Faster checkout\n    speeds up the board query: not confirmed (no real change: 420 ms → 415 ms)',
    );
  });

  test('the list says how its checks went: how many, the model, the last and any missed', async () => {
    const on: WatchView = {
      ...view('w2', 'watching'),
      releasedAt: 1_000_000,
      endsAt: 1_000_000 + 4 * HOUR_MS,
      checks: {
        thread: 't',
        model: 'claude-haiku',
        last: 1_600_000,
        count: 3,
        missed: 1,
        note: 'the turn ran out of time',
        every: 900_000,
        runs: [],
      },
    };
    expect(await watch(['list'], fake([on]), 1_900_000)).toBe(
      'w2  acme/api#7  watching, released 15 min ago, until 1970-01-01T04:16:40.000Z  Faster checkout\n    checks: 3 on claude-haiku, last 5 min ago, 1 missed (the turn ran out of time)',
    );
  });

  test('says what went wrong and exits 1', async () => {
    let err = '';
    expect(
      await main(
        ['stop', 'acme/api#8'],
        fake([view('now', 'watching')]),
        () => {},
        (t) => (err = t),
      ),
    ).toBe(1);
    expect(err).toBe('watch: no watch acme/api#8 (watch list shows them)\n');
    expect(await watch(['list'], fake([]))).toBe('No watches yet.');
  });
});
