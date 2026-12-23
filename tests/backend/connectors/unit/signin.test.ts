// The keeper of the connectors' OAuth sign-ins on a fake clock, temporary token files and a fake pool: how often each
// connector is looked at, when its token is renewed, what a refusal and a network failure do, and what is on the
// schedule when a connector is added, signed out or removed.
import { afterEach, describe, expect, test } from 'bun:test';
import { createHash } from 'node:crypto';
import { mkdirSync, rmSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { HOUR_MS, MINUTE_MS } from '@agentlab/platform/utils/time';
import {
  backoffOf,
  dueAt,
  intervalOf,
  McpError,
  REFRESH_STUCK_MS,
  RENEW_LEAD_MS,
  RENEW_WINDOW_MS,
  SigninKeeper,
  type SigninJobs,
  type SigninRow,
  type SigninState,
  type SigninStore,
  type Tokens,
} from '#backend/src/features/connectors/index.ts';
import { testCtx } from '#tests/support/accounts/agent.ts';

const NOW = 1_800_000_000_000;
const urlOf = (name: string) => `https://mcp.${name}.example.com/mcp`;
const homes: string[] = [];

afterEach(() => {
  for (const home of homes.splice(0)) rmSync(home, { recursive: true, force: true });
});

type Outcome = 'ok' | 'auth' | 'down';

// One keeper over the rows in a map, a schedule it records and a pool that answers as `outcome` says.
function rig() {
  const ctx = Object.assign(testCtx(), { clock: NOW });
  ctx.now = () => ctx.clock;
  homes.push(ctx.env.home);
  const rows = new Map<string, SigninRow>();
  const store: SigninStore = {
    get: (server) => rows.get(server),
    save: (values) => {
      rows.set(values.server, values);
    },
    all: () => [...rows.values()],
  };
  const scheduled = new Map<string, number>();
  const timed = new Map<string, number>(); // each connector's one timed check (its renewal)
  const jobs: SigninJobs = {
    every: (server, everyMs) => {
      scheduled.set(server, everyMs);
      return Promise.resolve();
    },
    at: (server, atMs) => {
      timed.set(server, atMs);
      return Promise.resolve();
    },
    unschedule: (server) => {
      scheduled.delete(server);
      timed.delete(server);
      return Promise.resolve();
    },
    scheduled: () => Promise.resolve([...scheduled.keys()]),
  };
  const calls: { server: string; keepMs: number }[] = [];
  const pool = { outcome: 'ok' as Outcome, onCall: () => {} };
  const mtimes = new Map<string, number>();
  const keeper = SigninKeeper.make({
    ctx,
    store,
    jobs,
    mtimeMs: (file) => mtimes.get(file) ?? 0,
    mcp: {
      tools: (server, keepMs = 0) => {
        calls.push({ server, keepMs });
        pool.onCall();
        if (pool.outcome === 'auth') return Promise.reject(new McpError('auth', `${server} needs a new sign-in`));
        if (pool.outcome === 'down') return Promise.reject(new McpError('down', `${server} did not answer: timeout`));
        return Promise.resolve([]);
      },
    },
  });
  const told: [string, SigninState][] = [];
  keeper.onChange((server, state) => {
    told.push([server, state]);
  });
  const stored = (connectors: Record<string, unknown>) => {
    mkdirSync(join(ctx.paths.mcpStore, '..'), { recursive: true });
    writeFileSync(ctx.paths.mcpStore, JSON.stringify(connectors));
  };
  const tokenFile = (name: string) =>
    join(ctx.paths.mcpAuth, 'mcp-remote-v1', `${createHash('md5').update(urlOf(name)).digest('hex')}_tokens.json`);
  // a sign-in as mcp-remote writes it, at `at` (the file's own time)
  const signIn = (name: string, body: Record<string, unknown>, at = ctx.clock) => {
    const file = tokenFile(name);
    mkdirSync(join(file, '..'), { recursive: true });
    writeFileSync(file, JSON.stringify({ access_token: 'x'.repeat(12), ...body }));
    mtimes.set(file, at);
  };
  const signOut = (name: string) => {
    rmSync(tokenFile(name), { force: true });
  };
  return { ctx, keeper, rows, scheduled, timed, calls, pool, told, stored, signIn, signOut };
}

const shared = (...names: string[]) => Object.fromEntries(names.map((n) => [n, { url: urlOf(n), shared: true }]));
const sec = (s: number) => s * 1000;

describe('how often a connector is looked at', () => {
  test('a third of its token’s lifetime, from a minute to half an hour; unknown: five minutes', () => {
    const every = (seconds: number) => intervalOf(sec(seconds));
    expect([30, 300, 3600, 86_100, 2_588_347, 0].map(every)).toEqual([
      MINUTE_MS,
      100_000,
      20 * MINUTE_MS,
      30 * MINUTE_MS,
      30 * MINUTE_MS,
      5 * MINUTE_MS,
    ]);
  });

  test('a failed look is repeated after a longer wait each time, never past half an hour', () => {
    expect([0, 1, 2].map((failures) => backoffOf(100_000, failures))).toEqual([100_000, 200_000, 300_000]);
    expect(backoffOf(20 * MINUTE_MS, 5)).toBe(30 * MINUTE_MS);
  });

  test('a token is due for renewal inside the minute in which mcp-remote renews it, or past its expiry', () => {
    const t = (expiresAt: number, lifetimeMs: number): Tokens => ({ expiresAt, lifetimeMs, writtenAt: 0 });
    expect(dueAt(t(NOW + RENEW_WINDOW_MS + 1, HOUR_MS), NOW)).toBe(false);
    expect(dueAt(t(NOW + RENEW_LEAD_MS, HOUR_MS), NOW)).toBe(true);
    expect(dueAt(t(NOW - 1, HOUR_MS), NOW)).toBe(true);
    expect(dueAt(t(NOW + 29 * MINUTE_MS, 0), NOW)).toBe(false);
  });
});

describe('reading mcp-remote’s sign-in file', () => {
  test('expires_at in ms or in seconds, and expires_in added to the file’s time when there is no expires_at', () => {
    const { keeper, stored, signIn } = rig();
    stored(shared('ms', 'seconds', 'inonly', 'bare'));
    signIn('ms', { expires_in: 3600, expires_at: NOW + HOUR_MS });
    signIn('seconds', { expires_at: (NOW + 2 * HOUR_MS) / 1000 }, NOW);
    signIn('inonly', { expires_in: 300 }, NOW - 60_000);
    signIn('bare', {});
    expect(['ms', 'seconds', 'inonly', 'bare'].map((name) => keeper.tokens(name))).toEqual([
      { expiresAt: NOW + HOUR_MS, lifetimeMs: HOUR_MS, writtenAt: NOW },
      { expiresAt: NOW + 2 * HOUR_MS, lifetimeMs: 2 * HOUR_MS, writtenAt: NOW }, // issued when the file was written
      { expiresAt: NOW - 60_000 + 300_000, lifetimeMs: 300_000, writtenAt: NOW - 60_000 },
      { expiresAt: 0, lifetimeMs: 0, writtenAt: NOW },
    ]);
  });

  test('a token connector, a connector never signed in and one that is not there have no expiry', () => {
    const { keeper, stored } = rig();
    stored({ ...shared('cold'), laptop: { url: urlOf('laptop'), header: 'Bearer x' } });
    const none = { expiresAt: 0, lifetimeMs: 0, writtenAt: 0 };
    expect([keeper.tokens('cold'), keeper.tokens('laptop'), keeper.tokens('gone')]).toEqual([none, none, none]);
  });
});

describe('what is on the schedule', () => {
  test('every shared connector that is signed in, each by its token’s lifetime; no other', async () => {
    const { keeper, scheduled, stored, signIn } = rig();
    stored({
      ...shared('axiom', 'linear', 'sentry', 'cold'),
      laptop: { url: urlOf('laptop'), header: 'Bearer x' },
    });
    signIn('axiom', { expires_in: 300, expires_at: NOW + sec(300) });
    signIn('linear', { expires_in: 86_100, expires_at: NOW + sec(86_100) });
    signIn('sentry', { expires_in: 2_588_347, expires_at: NOW + sec(2_588_347) });
    await keeper.sync();
    expect([...scheduled]).toEqual([
      ['axiom', 100_000],
      ['linear', 30 * MINUTE_MS],
      ['sentry', 30 * MINUTE_MS],
    ]);
  });

  test('a connector signed in later is added by the next sync; one removed is taken off', async () => {
    const { keeper, scheduled, stored, signIn } = rig();
    stored(shared('axiom', 'cranl'));
    signIn('axiom', { expires_in: 300, expires_at: NOW + sec(300) });
    await keeper.sync();
    expect([...scheduled.keys()]).toEqual(['axiom']);
    signIn('cranl', { expires_in: 3600, expires_at: NOW + HOUR_MS });
    await keeper.sync();
    expect([...scheduled]).toEqual([
      ['axiom', 100_000],
      ['cranl', 20 * MINUTE_MS],
    ]);
    await keeper.check('axiom'); // it has a row of its own now
    stored(shared('cranl')); // axiom is removed from the page
    await keeper.sync();
    expect([...scheduled.keys()]).toEqual(['cranl']);
    stored({});
    await keeper.sync();
    expect(scheduled.size).toBe(0);
  });

  test('a signed-in connector whose sign-in file vanished is still looked at, so the refusal is found', async () => {
    const { keeper, scheduled, stored, signIn, signOut } = rig();
    stored(shared('axiom'));
    signIn('axiom', { expires_in: 300, expires_at: NOW + sec(300) });
    await keeper.check('axiom');
    signOut('axiom'); // gone while the keeper was not looking
    await keeper.sync();
    expect([...scheduled.keys()]).toEqual(['axiom']);
    expect(await keeper.check('axiom')).toBe('needs_signin');
  });

  test('a check of a connector that is no longer there takes it off the schedule and keeps no state', async () => {
    const { keeper, scheduled, rows, stored, signIn } = rig();
    stored(shared('axiom'));
    signIn('axiom', { expires_in: 300, expires_at: NOW + sec(300) });
    await keeper.check('axiom');
    expect([...scheduled.keys()]).toEqual(['axiom']);
    stored({});
    expect(await keeper.check('axiom')).toBe('not_connected');
    expect([...scheduled.keys(), rows.get('axiom')?.state]).toEqual(['not_connected']);
  });

  test('a token connector has no schedule of its own (a watch asks when it needs one)', async () => {
    const { keeper, scheduled, stored } = rig();
    stored({ laptop: { url: urlOf('laptop'), header: 'Bearer x' } });
    expect(await keeper.check('laptop')).toBe('ok');
    expect(scheduled.size).toBe(0);
  });
});

describe('renewing a token', () => {
  test('at the check timed just before its expiry, through the pool, and mcp-remote’s new expiry is read back', async () => {
    const { ctx, keeper, calls, pool, scheduled, timed, stored, signIn } = rig();
    stored(shared('cranl'));
    signIn('cranl', { expires_in: 3600, expires_at: NOW + 50 * MINUTE_MS });
    expect(await keeper.check('cranl')).toBe('ok'); // connected, 50 minutes left: nothing to renew yet
    expect(calls).toEqual([]);
    expect(timed.get('cranl')).toBe(NOW + 50 * MINUTE_MS - RENEW_LEAD_MS);
    ctx.clock += 25 * MINUTE_MS; // a periodic check halfway: mcp-remote would not renew yet, so it is not asked
    expect(await keeper.check('cranl')).toBe('ok');
    expect(calls).toEqual([]);
    ctx.clock = NOW + 50 * MINUTE_MS - RENEW_LEAD_MS; // the timed check
    pool.onCall = () => {
      signIn('cranl', { expires_in: 3600, expires_at: ctx.clock + HOUR_MS }); // mcp-remote renewed it on the way
    };
    expect(await keeper.check('cranl')).toBe('ok');
    expect(calls).toEqual([{ server: 'cranl', keepMs: 0 }]);
    expect(keeper.snapshot('cranl').context).toMatchObject({ expiresAt: ctx.clock + HOUR_MS, failures: 0 });
    expect(scheduled.get('cranl')).toBe(20 * MINUTE_MS);
    expect(timed.get('cranl')).toBe(ctx.clock + HOUR_MS - RENEW_LEAD_MS); // the next renewal is timed again
    // a fresh token is left alone
    expect(await keeper.check('cranl')).toBe('ok');
    expect(calls.length).toBe(1);
  });

  test('a renewal that leaves the old token in the file failed', async () => {
    const { ctx, keeper, calls, stored, signIn } = rig();
    stored(shared('linear'));
    signIn('linear', { expires_in: 86_100, expires_at: NOW + RENEW_LEAD_MS });
    expect(await keeper.check('linear')).toBe('ok'); // due at once; the pool answers but nothing was renewed
    expect(calls.length).toBe(1);
    expect(keeper.snapshot('linear').context).toMatchObject({ failures: 1 });
    expect(ctx.clock).toBe(NOW);
  });

  test('a short-lived token keeps its pooled process open until the check after next', async () => {
    const { keeper, calls, stored, signIn } = rig();
    stored(shared('axiom'));
    signIn('axiom', { expires_in: 300, expires_at: NOW + sec(30) });
    await keeper.check('axiom'); // connected, and 30 s left: renewed at once
    expect(calls).toEqual([{ server: 'axiom', keepMs: 200_000 }]);
  });

  test('a renewal that never came back (a crash mid-way) lapses to expired and is tried again', async () => {
    const { ctx, keeper, rows, calls, stored, signIn } = rig();
    stored(shared('cranl'));
    signIn('cranl', { expires_in: 3600, expires_at: NOW + 50 * MINUTE_MS });
    await keeper.check('cranl');
    const row = rows.get('cranl');
    if (!row) throw new Error('no row');
    rows.set('cranl', { ...row, state: 'refreshing', updated: ctx.clock }); // the process went down in the middle
    ctx.clock += REFRESH_STUCK_MS + 1;
    signIn('cranl', { expires_in: 3600, expires_at: ctx.clock + 30 * MINUTE_MS });
    // not due (half of the hour is left): only the lapse shows
    expect(await keeper.check('cranl')).toBe('expired');
    expect(calls).toEqual([]);
  });
});

describe('a refusal', () => {
  test('mcp-remote asking for a browser sign-in needs the owner; the schedule stays, and a new sign-in puts it right', async () => {
    const { ctx, keeper, calls, pool, scheduled, told, stored, signIn } = rig();
    stored(shared('cranl'));
    signIn('cranl', { expires_in: 3600, expires_at: NOW + sec(20) });
    expect(await keeper.check('cranl')).toBe('ok'); // connected, and due at once: 20 s left
    expect(calls.length).toBe(1);
    pool.outcome = 'auth';
    ctx.clock += MINUTE_MS;
    expect(await keeper.check('cranl')).toBe('needs_signin');
    expect(keeper.snapshot('cranl').context.why).toBe('cranl needs a new sign-in');
    expect(told).toEqual([
      ['cranl', 'ok'],
      ['cranl', 'needs_signin'],
    ]);
    expect(scheduled.has('cranl')).toBe(true); // it goes on looking: the owner may sign in from anywhere
    // the same old file is not a new sign-in, and asks the pool nothing
    pool.outcome = 'ok';
    ctx.clock += MINUTE_MS;
    expect(await keeper.check('cranl')).toBe('needs_signin');
    expect(calls.length).toBe(2);
    // a sign-in written after the refusal
    signIn('cranl', { expires_in: 3600, expires_at: ctx.clock + HOUR_MS }, ctx.clock + 1);
    expect(await keeper.check('cranl')).toBe('ok');
    expect(told.at(-1)).toEqual(['cranl', 'ok']);
    expect(keeper.snapshot('cranl').context.why).toBe('');
  });

  test('a sign-in file that is gone after it was there is a refusal; one that never was is only not connected', async () => {
    const { keeper, told, stored, signIn, signOut } = rig();
    stored(shared('cranl', 'cold'));
    signIn('cranl', { expires_in: 3600, expires_at: NOW + HOUR_MS });
    await keeper.check('cranl');
    signOut('cranl'); // mcp-remote deletes it when the server refuses the renewal
    expect(await keeper.check('cranl')).toBe('needs_signin');
    expect(await keeper.check('cold')).toBe('not_connected');
    expect(told).toEqual([
      ['cranl', 'ok'],
      ['cranl', 'needs_signin'],
    ]);
  });

  test('a refusal a watch’s check found is the same state, told once', async () => {
    const { keeper, told, stored, signIn } = rig();
    stored(shared('cranl'));
    signIn('cranl', { expires_in: 3600, expires_at: NOW + HOUR_MS });
    await keeper.check('cranl');
    await keeper.refused('cranl', 'cranl needs a new sign-in');
    await keeper.refused('cranl', 'cranl needs a new sign-in');
    expect([keeper.state('cranl'), told.filter(([, s]) => s === 'needs_signin').length]).toEqual(['needs_signin', 1]);
  });

  test('a token connector that answers again is signed in again, with no expiry to read', async () => {
    const { keeper, pool, stored } = rig();
    stored({ laptop: { url: urlOf('laptop'), header: 'Bearer x' } });
    await keeper.check('laptop');
    await keeper.refused('laptop', 'turned down');
    expect(keeper.state('laptop')).toBe('needs_signin');
    pool.outcome = 'down';
    expect(await keeper.check('laptop')).toBe('needs_signin');
    pool.outcome = 'ok';
    expect(await keeper.check('laptop')).toBe('ok');
  });
});

describe('a network failure', () => {
  test('changes nothing for two checks, is waited out longer each time, and the third past expiry is expired; one success is ok', async () => {
    const { ctx, keeper, pool, scheduled, told, stored, signIn } = rig();
    stored(shared('axiom'));
    signIn('axiom', { expires_in: 300, expires_at: NOW + sec(200) });
    await keeper.check('axiom'); // connected, 200 s of 300 left
    pool.outcome = 'down';
    ctx.clock += sec(150); // 50 s left: due
    expect(await keeper.check('axiom')).toBe('ok');
    expect([keeper.snapshot('axiom').context.failures, scheduled.get('axiom')]).toEqual([1, 200_000]);
    ctx.clock += sec(100); // past expiry now, but only the second failure
    expect(await keeper.check('axiom')).toBe('ok');
    expect([keeper.snapshot('axiom').context.failures, scheduled.get('axiom')]).toEqual([2, 300_000]);
    expect(told).toEqual([['axiom', 'ok']]); // nothing was told yet
    ctx.clock += sec(100);
    expect(await keeper.check('axiom')).toBe('expired');
    expect(told.at(-1)).toEqual(['axiom', 'expired']);
    // it comes back: mcp-remote renews the token, the count and the wait start over
    pool.outcome = 'ok';
    pool.onCall = () => {
      signIn('axiom', { expires_in: 300, expires_at: ctx.clock + sec(300) });
    };
    ctx.clock += sec(100);
    expect(await keeper.check('axiom')).toBe('ok');
    expect([keeper.snapshot('axiom').context.failures, scheduled.get('axiom')]).toEqual([0, 100_000]);
    expect(told.at(-1)).toEqual(['axiom', 'ok']);
  });

  test('a token that fails to renew more than three times in a row is still ok while it has not run out', async () => {
    const { ctx, keeper, pool, stored, signIn } = rig();
    stored(shared('linear'));
    signIn('linear', { expires_in: 86_100, expires_at: NOW + sec(50) });
    pool.outcome = 'down';
    for (let i = 0; i < 4; i++) {
      expect(await keeper.check('linear')).toBe('ok');
      ctx.clock += sec(5);
    }
    expect(keeper.snapshot('linear').context.failures).toBe(4);
  });
});
