// The watches controller: a companion starts watches as itself, takes only its own notices and relays only the owner's
// buttons on its own watches; a confirm, merge or undo goes through only with the owner's signed approval, wherever the
// request comes from (the published port included); the needs count.
import { afterEach, beforeEach, describe, expect, spyOn, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { eq } from 'drizzle-orm';
import Fastify, { type FastifyInstance } from 'fastify';
import { buttonOf, signApproval, type Signer } from '@agentlab/platform/auth/approval';
import { watchOwner } from '@agentlab/core/watch';
import { useContracts } from '@agentlab/platform/rpc/fastify';
import { watches, watchHits } from '#tests/support/accounts/tables.ts';
import { MIGRATIONS, type Db } from '#backend/src/core/database.ts';
import { openMigrated } from '#tests/support/migrated.ts';
import { testCtx } from '#tests/support/accounts/agent.ts';
import { keeperOf, watchesOf, watchPartsOf } from '#tests/support/accounts/layers.ts';
import type { WatchDeps } from '#backend/src/features/watches/utils/engine.ts';
import { freshFix, moveFix, type FixContext, type FixEvent } from '#backend/src/features/watches/fix.machine.ts';
import { planSeen } from '#backend/src/features/watches/utils/spec.ts';
import * as store from '#backend/src/features/watches/utils/store.ts';
import { freshWatch, moveWatch, restoreWatch } from '#backend/src/features/watches/watch.machine.ts';

let app: FastifyInstance;
let d: WatchDeps & { db: Db };
let close: () => void;
let dir: string;

const called = (companion: string) => ({ companion, app: 'slack', channel: 'D1', thread: '17.1' });

// the hub's and the owner's channels service's keys: their public halves where the agent's Accounts app reads them
const keys = (() => {
  const pair = () => {
    const k = generateKeyPairSync('ed25519');
    return {
      private: k.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString(),
      public: k.publicKey.export({ type: 'spki', format: 'pem' }).toString(),
    };
  };
  return { hub: pair(), chat: pair(), chats: pair() /* one the agent's chats made themselves */ };
})();
// a press of the button for this act as it shows now: the watch's plan, or the fix's reviewed commit
function signed(by: Signer, act: { id: string; action: string; hit?: string }, key = keys[by].private): string {
  const w = store.watchRow(d, act.id);
  const seen =
    act.action === 'confirm' && w
      ? planSeen(w.repo, w.plan.reads, w.asks, w.plan.tools)
      : (store.hitRow(d, act.hit ?? '')?.fixContext?.sha ?? '');
  return signApproval(key, by, buttonOf({ ...act, seen }));
}

const PUBLISHED_PEER = '192.168.192.11'; // a chat reaching the host's published Accounts port is seen from there

beforeEach(async () => {
  dir = mkdtempSync(join(tmpdir(), 'watch-routes-'));
  const ctx = testCtx();
  mkdirSync(ctx.env.approvers, { recursive: true });
  writeFileSync(join(ctx.env.approvers, 'hub.pub'), keys.hub.public);
  writeFileSync(join(ctx.env.approvers, 'chat.pub'), keys.chat.public);
  const opened = openMigrated(join(dir, 'runs.db'), MIGRATIONS.accounts);
  close = opened.close;
  const mcp = { tools: () => Promise.resolve([]), call: () => Promise.resolve({}), close: () => Promise.resolve() };
  d = {
    ctx,
    db: opened.db,
    ...watchPartsOf(opened.db, () => undefined),
    chats: {} as WatchDeps['chats'],
    t3: {} as WatchDeps['t3'],
    mcp,
    signin: keeperOf(
      opened.db,
      ctx,
      mcp,
      {
        every: () => Promise.resolve(),
        at: () => Promise.resolve(),
        unschedule: () => Promise.resolve(),
        scheduled: () => Promise.resolve([]),
      },
      () => 0,
    ),
    gh: () => Promise.resolve({ code: 1, out: 'no GitHub here' }),
    jobs: {
      add: () => Promise.resolve(),
      cancel: () => Promise.resolve(),
      every: () => Promise.resolve(),
      unschedule: () => Promise.resolve(),
      next: () => Promise.resolve(null),
    },
    workspace: { repos: () => Promise.resolve([]), files: () => Promise.resolve([]), about: () => '' },
    hasBot: () => true,
    pausedUntil: () => Promise.resolve(undefined),
    pollMs: 5,
    stopped: new AbortController().signal,
  };
  for (const [id, who] of [
    ['w-mine', 'sprout'],
    ['w-other', 'fern'],
  ] as const) {
    d.db
      .insert(watches)
      .values({
        id,
        repo: 'acme/api',
        number: 1,
        called: called(who),
        by: 'the owner',
        state: 'armed',
        context: freshWatch(4).context,
        created: 1,
        updated: 1,
      })
      .run();
    store.notify(d, id, 'started', `notice of ${id}`);
  }
  app = Fastify();
  useContracts(app);
  const { controller } = watchesOf(d.db, d);
  app.register((scope, _o, done) => {
    controller.bridge(scope, (req) => String(req.headers['x-caller'] ?? ''));
    done();
  });
  app.register((scope, _o, done) => {
    controller.owner(scope);
    done();
  });
  await app.ready();
});

afterEach(async () => {
  await app.close();
  close();
  rmSync(dir, { recursive: true, force: true });
  rmSync(d.ctx.env.home, { recursive: true, force: true });
});

const as = (who: string) => ({ 'x-caller': who, 'content-type': 'application/json' });
const act = (url: string, payload: Record<string, unknown>, headers: Record<string, string> = {}) =>
  app.inject({
    method: 'POST',
    url,
    headers: { 'content-type': 'application/json', ...headers },
    payload,
    remoteAddress: PUBLISHED_PEER,
  });

// a fix of the watch at the given state, its hit `<watch>/h`
function fixAt(watchId: string, events: FixEvent['type'][]): void {
  const fix = events.reduce((s, type) => {
    const e: FixEvent =
      type === 'verdict'
        ? { type, verdict: 'ours', summary: '' }
        : type === 'pr_opened'
          ? { type, pr: { repo: 'acme/api', number: 9, url: '' }, sha: 'h9' }
          : type === 'review_skipped'
            ? { type, why: '' }
            : type === 'merge'
              ? { type, by: 'the owner', approval: '' }
              : ({ type } as FixEvent);
    return moveFix(s, e);
  }, freshFix());
  d.db
    .insert(watchHits)
    .values({
      id: `${watchId}/h`,
      watchId,
      title: 'x',
      first: 1,
      last: 1,
      fixState: fix.value,
      fixContext: fix.context,
    })
    .run();
}
const MERGING: FixEvent['type'][] = ['verdict', 'pr_opened', 'review_skipped', 'offered', 'merge'];

describe('the watch bridge', () => {
  test('a companion starts a watch only as itself', async () => {
    const r = await app.inject({
      method: 'POST',
      url: '/api/watch/start',
      headers: as('fern'),
      payload: { pr: 'acme/api#2', called: called('sprout') },
    });
    expect([r.statusCode, r.json()]).toEqual([403, { error: 'a companion starts watches as itself' }]);
  });

  test('it takes its own notices only', async () => {
    const r = await app.inject({ method: 'GET', url: '/api/watch/notices', headers: as('sprout') });
    expect(r.json<{ items: { watch: string }[] }>().items.map((n) => n.watch)).toEqual(['w-mine']);
    const other = store.waitingNotices(d).find((n) => n.watchId === 'w-other');
    const taken = await app.inject({
      method: 'POST',
      url: '/api/watch/notices/taken',
      headers: as('sprout'),
      payload: { id: other?.id },
    });
    expect(taken.statusCode).toBe(403);
  });

  test('one companion at a time carries the notices of a watch asked from T3 or the hub, with its buttons', async () => {
    d.db.update(watches).set({ called: null }).where(eq(watches.id, 'w-other')).run();
    store.notify(d, 'w-other', 'started', 'from the hub');
    const seen = async (who: string) => {
      const r = await app.inject({ method: 'GET', url: '/api/watch/notices', headers: as(who) });
      return r.json<{ items: { text: string }[] }>().items.some((n) => n.text === 'from the hub');
    };
    expect([await seen('sprout'), await seen('leafy'), await seen('sprout')]).toEqual([true, false, true]);
    const now = d.ctx.now();
    const clock = spyOn(d.ctx, 'now').mockReturnValue(now + 6 * 60_000);
    expect([await seen('leafy'), await seen('sprout')]).toEqual([true, false]);
    clock.mockRestore();
    const stop = async (who: string) =>
      (await act('/api/watch/act', { id: 'w-other', action: 'stop' }, as(who))).statusCode;
    expect([await stop('sprout'), await stop('leafy')]).toEqual([403, 200]);
  });

  test("it relays the owner's buttons on its own watches, nothing else", async () => {
    const answer = await act('/api/watch/act', { id: 'w-mine', action: 'answer', text: 'x' }, as('sprout'));
    expect([answer.statusCode, answer.json()]).toEqual([403, { error: 'a companion relays buttons only' }]);
    expect((await act('/api/watch/act', { id: 'w-other', action: 'stop' }, as('sprout'))).statusCode).toBe(403);
    const stop = await act('/api/watch/act', { id: 'w-mine', action: 'stop', by: 'the owner in Slack' }, as('sprout'));
    expect([stop.statusCode, store.watchRow(d, 'w-mine')?.state]).toEqual([200, 'stopped']);
  });

  test("it relays the owner's signed Undo of a merge on its own watch, and no other companion's", async () => {
    for (const id of ['w-mine', 'w-other']) fixAt(id, MERGING);
    const undo = (id: string) => {
      const input = { id, action: 'undo', hit: `${id}/h` };
      return act('/api/watch/act', { ...input, approval: signed('chat', input) }, as('sprout'));
    };
    const other = await undo('w-other');
    const mine = await undo('w-mine');
    expect([other.statusCode, mine.statusCode, mine.json(), store.hitRow(d, 'w-mine/h')?.fixState]).toEqual([
      403,
      200,
      { message: 'Undone: nothing was merged.' },
      'waiting_owner',
    ]);
  });

  test('a watch started on the hub or in T3 is no companion’s to act on', async () => {
    d.db.update(watches).set({ called: null }).run();
    const stop = await act('/api/watch/act', { id: 'w-mine', action: 'stop' }, as('sprout'));
    expect([stop.statusCode, store.watchRow(d, 'w-mine')?.state]).toEqual([403, 'armed']);
  });
});

describe('a confirm, merge or undo needs the owner’s signed approval, from wherever it comes', () => {
  const ASK = { server: 'logs', tool: 'run_query', args: { q: 'deploys' } };
  // held on the owner's confirm: its checks read logs, and its release signal is a tool not marked read-only
  const waiting = (id: string) => {
    const asking = moveWatch(restoreWatch('validating', freshWatch(4).context), { type: 'validated', confirm: true });
    d.db
      .update(watches)
      .set({
        state: 'needs_you',
        context: asking.context,
        asks: [ASK],
        plan: { reads: ['logs'], watchFor: [], tools: { logs: ['query_logs'] } },
      })
      .where(eq(watches.id, id))
      .run();
  };
  const CONFIRM = { id: 'w-mine', action: 'confirm' };

  test('the published port with the Accounts key and no approval is refused (what the agent’s chat can reach)', async () => {
    waiting('w-mine');
    const r = await act('/api/watches/act', { ...CONFIRM, by: 'the owner' });
    expect([
      r.statusCode,
      r.json(),
      store.approvedTool(d, 'acme/api', ASK),
      store.approvedRead(d, 'acme/api', 'logs'),
    ]).toEqual([
      403,
      { error: 'Do that on the hub, or with its button in chat: it carries no approval.' },
      false,
      undefined,
    ]);
  });

  test('an approval the chats signed themselves, one for another act, one too old, and one used twice are refused', async () => {
    waiting('w-mine');
    const refusal = async (approval: string) =>
      (await act('/api/watches/act', { ...CONFIRM, approval })).json<{ error?: string }>().error ?? 'went through';
    const old = (() => {
      const real = Date.now;
      Date.now = () => real() - 3600_000;
      try {
        return signed('hub', CONFIRM);
      } finally {
        Date.now = real;
      }
    })();
    const good = signed('hub', CONFIRM);
    const refusals = [
      await refusal(signed('hub', CONFIRM, keys.chats.private)),
      await refusal(signed('hub', { id: 'w-other', action: 'confirm' })),
      await refusal(signed('hub', { ...CONFIRM, action: 'stop' })),
      await refusal(old),
      await refusal(good),
    ];
    waiting('w-mine'); // asking the same calls again: the same approval a second time
    expect([...refusals, await refusal(good)]).toEqual([
      'Do that on the hub, or with its button in chat: its approval is not signed by the hub or your chat.',
      'Do that on the hub, or with its button in chat: its approval is for something else.',
      'Do that on the hub, or with its button in chat: its approval is for something else.',
      'Do that on the hub, or with its button in chat: its approval ran out.',
      'went through',
      'Do that on the hub, or with its button in chat: its approval was used already.',
    ]);
  });

  test('the hub’s signed confirm approves exactly the plan it showed: the connector read and the call asked for', async () => {
    waiting('w-mine');
    const r = await act('/api/watches/act', { ...CONFIRM, by: 'the owner', approval: signed('hub', CONFIRM) });
    expect([r.statusCode, store.watchRow(d, 'w-mine')?.asks]).toEqual([200, []]);
    expect([store.approvedTool(d, 'acme/api', ASK), store.approvedRead(d, 'acme/api', 'logs')?.tools]).toEqual([
      true,
      ['query_logs'],
    ]);
    expect(store.approvedTool(d, 'acme/api', { ...ASK, args: { q: 'everything' } })).toBe(false);
    expect(store.approvedRead(d, 'acme/api', 'errors')).toBeUndefined();
    expect([store.approvedTool(d, 'acme/shop', ASK), store.approvedRead(d, 'acme/shop', 'logs')]).toEqual([
      false,
      undefined,
    ]);
  });

  test("a companion's confirm and merge go through with the owner's chat approval, not without", async () => {
    waiting('w-mine');
    expect((await act('/api/watch/act', CONFIRM, as('sprout'))).statusCode).toBe(403);
    const ok = await act('/api/watch/act', { ...CONFIRM, approval: signed('chat', CONFIRM) }, as('sprout'));
    expect(ok.statusCode).toBe(200);
    fixAt('w-other', ['verdict', 'pr_opened', 'review_skipped', 'offered']);
    d.db
      .update(watches)
      .set({ called: called('sprout') })
      .where(eq(watches.id, 'w-other'))
      .run();
    const merge = { id: 'w-other', action: 'merge', hit: 'w-other/h' };
    expect((await act('/api/watch/act', merge, as('sprout'))).statusCode).toBe(403);
    expect(store.hitRow(d, 'w-other/h')?.fixState).toBe('waiting_owner');
  });
});

describe('the needs count', () => {
  test('one per watch held on the owner for a need, one per fix waiting for their Merge, of every watch', async () => {
    const asking = moveWatch(restoreWatch('validating', freshWatch(4).context), { type: 'validated', confirm: true });
    d.db.update(watches).set({ state: 'needs_you', context: asking.context }).where(eq(watches.id, 'w-mine')).run();
    for (let i = 0; i < 40; i++)
      d.db
        .insert(watches)
        .values({
          id: `w-${i}`,
          repo: 'acme/api',
          number: 100 + i,
          called: null,
          by: 'the owner',
          state: 'armed',
          context: freshWatch(4).context,
          created: 100 + i, // newer than w-mine: past the first 30
          updated: 1,
        })
        .run();
    fixAt('w-other', ['verdict', 'pr_opened', 'review_skipped', 'offered']);
    const r = await app.inject({ method: 'GET', url: '/api/watches/needs' });
    expect(r.json()).toEqual({ asks: 2 });
  });
});

describe('the watch list', () => {
  // a fix saved before coveredBy, adopted, findings and releasedAt existed
  const oldShape = (): FixContext => {
    const { coveredBy: _c, adopted: _a, findings: _f, releasedAt: _r, ...old } = freshFix().context;
    return old as FixContext;
  };

  test('a hit row saved with an old fix context is read complete and the list still answers', async () => {
    d.db
      .insert(watchHits)
      .values({
        id: 'w-mine/h',
        watchId: 'w-mine',
        title: 'x',
        first: 1,
        last: 1,
        fixState: 'triage',
        fixContext: oldShape(),
      })
      .run();
    expect(store.hitRow(d, 'w-mine/h')?.fixContext).toMatchObject({
      coveredBy: '',
      adopted: null,
      findings: '',
      releasedAt: 0,
    });
    expect(store.hitsOf(d, 'w-mine')[0]?.fixContext?.adopted).toBeNull();
    const r = await app.inject({ method: 'GET', url: '/api/watches' });
    expect(r.statusCode).toBe(200);
    expect(watchOwner.list.output.safeParse(r.json()).success).toBe(true);
    expect(
      r
        .json<{ watches: { id: string }[] }>()
        .watches.map((w) => w.id)
        .sort(),
    ).toEqual(['w-mine', 'w-other']);
  });

  test('the list says each repository’s own watch window, for the hub’s start sheet to open on', async () => {
    const release = { kind: 'github-deployment' as const, environment: 'production' };
    store.keepConfig(d, 'acme/api', { release, hours: 12, learned: '', production: [] }, 'test');
    const r = await app.inject({ method: 'GET', url: '/api/watches' });
    expect(r.json<{ repoHours: Record<string, number> }>().repoHours).toEqual({ 'acme/api': 12 });
  });

  test('a watch whose view breaks the contract is logged with its issues and left out, the others answer', async () => {
    const logged = spyOn(d.ctx.log, 'error');
    d.db.update(watches).set({ number: 1.5 }).where(eq(watches.id, 'w-other')).run();
    const r = await app.inject({ method: 'GET', url: '/api/watches' });
    expect(r.statusCode).toBe(200);
    expect(r.json<{ watches: { id: string }[] }>().watches.map((w) => w.id)).toEqual(['w-mine']);
    expect(String(logged.mock.calls[0]?.[0])).toMatch(/w-other.*number/);
  });
});
