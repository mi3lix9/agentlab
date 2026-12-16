// The usage window pings: off by default, one job per provider instance however often it is reconciled, the next ping
// just after a known reset (else a window's length), a failed ping backing off, and the quick tier of each provider
// chosen by the tier logic. The step and its plan are pure over `Deps`; the jobs run on a real queue
// (AGENTLAB_TEST_QUEUE, which scripts/check.sh starts).
import { afterAll, afterEach, beforeAll, beforeEach, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import type { ConnectionOptions, Queue } from 'bullmq';
import type { PoolAccount } from '@agentlab/core/accounts';
import { add, connection, delayUntil, handle, obliterateAll, queueOf, workerOf } from '@agentlab/platform/queue';
import { HOUR_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import {
  AFTER_RESET_MS,
  AHEAD_MARGIN_MS,
  backoffMs,
  BACKOFF_MAX_MS,
  BACKOFF_MS,
  farAheadMs,
  isOn,
  jobId,
  nextPing,
  PING_PROMPT,
  reconcile,
  resetOf,
  rollingOf,
  SIGNED_OUT_LOOK_MS,
  step,
  turn,
  view,
  type Deps,
  type PingData,
  type Provider,
  usagePing,
} from '#backend/src/features/keepalive/index.ts';

const NOW = 1_800_000_000_000; // epoch ms
const WINDOW_MS = 5 * HOUR_MS;

const claude: Provider = { instance: 'claudeAgent', driver: 'claudeAgent', model: 'claude-haiku-5-5', level: 'low' };
const codex: Provider = { instance: 'codex', driver: 'codex', model: 'gpt-daybreak-red-latest', level: 'low' };
const unknown: Provider = {
  instance: 'antigravity',
  driver: 'antigravity',
  model: 'gemini-3.8-flash-low',
  level: undefined,
};

interface World {
  on: boolean;
  providers: Provider[];
  signedOut: Set<string>;
  resets: Record<string, number | null>; // epoch ms, by driver
  answer: { ok: boolean; text: string } | Error;
  called: { provider: Provider; prompt: string }[];
  warned: string[];
}

function world(): World {
  return {
    on: true,
    providers: [claude, codex, unknown],
    signedOut: new Set(),
    resets: {},
    answer: { ok: true, text: 'ok' },
    called: [],
    warned: [],
  };
}

function depsOf(w: World): Deps {
  return {
    now: () => NOW,
    enabled: () => w.on,
    save: (on) => {
      w.on = on;
    },
    providers: () => Promise.resolve(w.providers),
    signedIn: (driver) => Promise.resolve(!w.signedOut.has(driver)),
    resetAt: (driver) => Promise.resolve(w.resets[driver] ?? null),
    call: (provider, prompt) => {
      w.called.push({ provider, prompt });
      return w.answer instanceof Error ? Promise.reject(w.answer) : Promise.resolve(w.answer);
    },
    warn: (message) => {
      w.warned.push(message);
    },
  };
}

const fresh = (p: Provider): PingData => ({ instance: p.instance, last: null, tries: 0 });

describe('the plan', () => {
  test('a known reset still ahead: just after it; otherwise a window from now', () => {
    const now = NOW;
    expect(nextPing(now, now + SECOND_MS, WINDOW_MS)).toBe(now + SECOND_MS + AFTER_RESET_MS);
    expect(nextPing(now, null, WINDOW_MS)).toBe(now + WINDOW_MS);
    expect(nextPing(now, now - 10 * SECOND_MS, WINDOW_MS)).toBe(now + WINDOW_MS); // a stale reset says nothing
    expect(nextPing(now, now + 1500, WINDOW_MS)).toBe(now + 1500 + AFTER_RESET_MS); // not floored to the second
  });

  test('a pool window resetting in 2 h gives a next ping 2 h and 90 s away (the pool holds epoch ms)', () => {
    const account = (over: Partial<PoolAccount>): PoolAccount => ({
      name: 'a',
      provider: 'claude',
      disabled: false,
      current: false,
      problem: '',
      resting: '',
      windows: [{ label: '5 hours', used: 10, resetsAt: NOW + 2 * HOUR_MS }],
      ...over,
    });
    const reset = resetOf([account({})], 'claude', '5 hours', NOW);
    expect(reset).toBe(NOW + 2 * HOUR_MS);
    expect(nextPing(NOW, reset, WINDOW_MS) - NOW).toBe(2 * HOUR_MS + AFTER_RESET_MS);
    // the account requests go to counts first; a disabled one, one that needs a sign-in, another provider and a stale reset don't
    const windows = (resetsAt: number | null) => [{ label: '5 hours', used: 1, resetsAt }];
    const accounts = [
      account({ name: 'later', windows: windows(NOW + 4 * HOUR_MS) }),
      account({ name: 'current', current: true, windows: windows(NOW + 3 * HOUR_MS) }),
      account({ name: 'off', disabled: true, windows: windows(NOW + HOUR_MS) }),
      account({ name: 'broken', problem: 'Needs a new sign-in.', windows: windows(NOW + HOUR_MS) }),
      account({ name: 'codex', provider: 'codex', windows: windows(NOW + HOUR_MS) }),
    ];
    expect(resetOf(accounts, 'claude', '5 hours', NOW)).toBe(NOW + 3 * HOUR_MS);
    expect(resetOf([account({ windows: windows(NOW - HOUR_MS) })], 'claude', '5 hours', NOW)).toBeNull();
    expect(resetOf([account({ windows: windows(null) })], 'claude', '5 hours', NOW)).toBeNull();
    expect(resetOf([account({})], 'claude', 'Week', NOW)).toBeNull();
  });

  test('a ping further ahead than the longest window plus a margin is out of reach', () => {
    expect(farAheadMs()).toBe(WINDOW_MS + AHEAD_MARGIN_MS);
  });

  test('a failed ping backs off, doubling to a cap', () => {
    expect([1, 2, 3].map(backoffMs)).toEqual([BACKOFF_MS, 2 * BACKOFF_MS, 4 * BACKOFF_MS]);
    expect(backoffMs(50)).toBe(BACKOFF_MAX_MS);
  });

  test('providers are data: Claude and Codex have rows, any other gets the 5 hour default', () => {
    expect(rollingOf('claudeAgent').windowMs).toBe(WINDOW_MS);
    expect(rollingOf('codex').windowMs).toBe(WINDOW_MS);
    expect(rollingOf('antigravity')).toEqual({ flow: undefined, label: '5 hours', windowMs: WINDOW_MS });
  });
});

describe('a ping', () => {
  test.each([claude, codex, unknown])('$driver: pings with one short prompt, then again a window later', async (p) => {
    const w = world();
    const done = await step(depsOf(w), fresh(p));
    expect(w.called).toEqual([{ provider: p, prompt: PING_PROMPT }]);
    expect(done.data.last).toEqual({ at: NOW, ok: true, reason: null });
    expect(done.data.tries).toBe(0);
    expect(done.next).toBe(NOW + WINDOW_MS);
  });

  test('a reset time that is known: the next ping is just after it', async () => {
    const w = world();
    w.resets['claudeAgent'] = NOW + 3 * HOUR_MS;
    const done = await step(depsOf(w), fresh(claude));
    expect(done.next).toBe(NOW + 3 * HOUR_MS + AFTER_RESET_MS);
    // another provider's reset is not this one's
    expect((await step(depsOf(w), fresh(codex))).next).toBe(NOW + WINDOW_MS);
  });

  test('a failed ping is recorded and tried again after a backoff that grows, never at once', async () => {
    const w = world();
    w.answer = { ok: false, text: 'upstream said no' };
    const first = await step(depsOf(w), fresh(claude));
    expect(first.data.last).toEqual({ at: NOW, ok: false, reason: 'upstream said no' });
    expect(first.data.tries).toBe(1);
    expect(first.next).toBe(NOW + BACKOFF_MS);
    w.answer = new Error('spawn failed');
    const second = await step(depsOf(w), first.data);
    expect(second.data.tries).toBe(2);
    expect(second.data.last?.reason).toBe('spawn failed');
    expect(second.next).toBe(NOW + 2 * BACKOFF_MS);
    expect(w.warned).toHaveLength(2);
    w.answer = { ok: true, text: 'ok' };
    expect((await step(depsOf(w), second.data)).data.tries).toBe(0); // a good ping ends the streak
  });

  test('a provider that is not signed in is not pinged, and looked at again later', async () => {
    const w = world();
    w.signedOut.add('claudeAgent');
    const done = await step(depsOf(w), fresh(claude));
    expect(w.called).toEqual([]);
    expect(done.data.last).toBeNull();
    expect(done.next).toBe(NOW + SIGNED_OUT_LOOK_MS);
  });

  test('switched off, or a provider gone: nothing is pinged and the job ends', async () => {
    const w = world();
    w.on = false;
    expect((await step(depsOf(w), fresh(claude))).next).toBeNull();
    w.on = true;
    w.providers = [codex];
    expect((await step(depsOf(w), fresh(claude))).next).toBeNull();
    expect(w.called).toEqual([]);
  });
});

const socket = process.env['AGENTLAB_TEST_QUEUE'];

describe.skipIf(!socket)('the jobs, on a real queue', () => {
  let conn: ConnectionOptions;
  let queue: Queue;
  let dir = '';
  let file = '';

  beforeAll(() => {
    conn = { ...connection(socket), db: 12 }; // a database of its own
    queue = queueOf('agent', conn);
  });
  beforeEach(async () => {
    await obliterateAll(queue);
    dir = mkdtempSync(join(tmpdir(), 'keepalive-'));
    file = join(dir, 'settings.json');
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });
  afterAll(async () => {
    await obliterateAll(queue);
    await queue.close();
  });

  const jobs = async () => (await queue.getJobs()).filter((j) => j.name === 'usage-ping');

  test('off by default: the switch is off and nothing is scheduled', async () => {
    expect(isOn(file)).toBe(false);
    const w = world();
    w.on = isOn(file);
    await reconcile(queue, depsOf(w));
    expect(await jobs()).toHaveLength(0);
    expect((await view(queue, depsOf(w))).enabled).toBe(false);
  });

  test('on: one job per provider, however many times it is reconciled (a redeploy included)', async () => {
    turn(file, true);
    const w = world();
    w.on = isOn(file);
    for (let i = 0; i < 3; i++) await reconcile(queue, depsOf(w));
    const made = await jobs();
    expect(made.map((j) => j.id).toSorted((a, b) => String(a).localeCompare(String(b)))).toEqual([
      jobId('antigravity'),
      jobId('claudeAgent'),
      jobId('codex'),
    ]);
    expect(made.every((j) => (j.data as PingData).last === null)).toBe(true);
    // never pinged yet: the hub is told so, with the ping due now
    const shown = await view(queue, depsOf(w));
    expect(shown.providers.map((p) => [p.instance, p.last, p.signedIn])).toEqual([
      ['claudeAgent', null, true],
      ['codex', null, true],
      ['antigravity', null, true],
    ]);
  });

  test('a provider that is not signed in is shown as signed out', async () => {
    const w = world();
    w.providers = [claude];
    w.signedOut.add('claudeAgent');
    await reconcile(queue, depsOf(w));
    expect((await view(queue, depsOf(w))).providers[0]?.signedIn).toBe(false);
  });

  test('turning it off removes the jobs', async () => {
    const w = world();
    await reconcile(queue, depsOf(w));
    expect(await jobs()).toHaveLength(3);
    turn(file, false);
    w.on = isOn(file);
    await reconcile(queue, depsOf(w));
    expect(await jobs()).toHaveLength(0);
  });

  test('a ping delayed absurdly far ahead (a reset read in the wrong unit) is put back to ping now; a sane one stays', async () => {
    const w = world();
    w.providers = [claude, codex];
    const deps = { ...depsOf(w), now: () => Date.now() };
    const WEEK_MS = 7 * 24 * HOUR_MS;
    await add(
      queue,
      usagePing,
      { instance: claude.instance },
      { jobId: jobId(claude.instance), delay: 1000 * WEEK_MS },
    );
    await add(queue, usagePing, { instance: codex.instance }, { jobId: jobId(codex.instance), delay: 2 * HOUR_MS });
    const before = (await queue.getJob(jobId(codex.instance)))?.timestamp;
    await reconcile(queue, deps);
    const fixed = await queue.getJob(jobId(claude.instance));
    expect(await fixed?.getState()).toBe('waiting'); // pings now
    const shown = await view(queue, deps);
    expect(shown.providers[0]?.next).toBeLessThanOrEqual(Date.now()); // due now
    const kept = await queue.getJob(jobId(codex.instance));
    expect(await kept?.getState()).toBe('delayed');
    expect(kept?.timestamp).toBe(before);
  });

  test('a job pings, then delays itself to just after the reset, keeping what it did', async () => {
    const w = world();
    w.providers = [claude];
    w.resets['claudeAgent'] = NOW + 2 * HOUR_MS;
    const deps = depsOf(w);
    const worker = workerOf(
      'agent',
      [
        handle(usagePing, async (data, job) => {
          const done = await step(deps, data);
          await job.updateData(done.data);
          if (done.next !== null) await delayUntil(done.next, 'the next ping');
        }),
      ],
      conn,
      { concurrency: 1 },
    );
    try {
      await reconcile(queue, deps);
      let shown = await view(queue, deps);
      for (let i = 0; i < 100 && !shown.providers[0]?.last; i++) {
        await Bun.sleep(50);
        shown = await view(queue, deps);
      }
      expect(w.called).toHaveLength(1);
      expect(shown.providers[0]?.last).toEqual({ at: NOW, ok: true, reason: null });
      expect(shown.providers[0]?.next).toBe(NOW + 2 * HOUR_MS + AFTER_RESET_MS);
      await reconcile(queue, deps); // a redeploy: the delayed job stays the one job
      expect(await jobs()).toHaveLength(1);
    } finally {
      await worker.close();
    }
  });
});
