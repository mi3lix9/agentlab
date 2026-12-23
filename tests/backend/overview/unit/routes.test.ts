// The hub's routes and the jobs they hand the host and the companions (hub/tests/test_hub.py Routes): unknown things
// are 404, agents' pages come from their Accounts app, and every change goes out as a checked job, never a file.
import { beforeEach, describe, expect, test } from 'bun:test';
import { generateKeyPairSync } from 'node:crypto';
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import type { Nudge } from '@agentlab/core/accounts';
import { readApproval } from '@agentlab/platform/auth/approval';
import { HOUR_MS } from '@agentlab/platform/utils/time';
import type { Payload } from '@agentlab/t3/db';
import * as actions from '#backend/src/features/companions/utils/actions.ts';
import * as deploys from '#backend/src/features/deploys/utils/actions.ts';
import { addT3 } from '#tests/backend/support/hub/t3db.ts';
import { overview } from '#backend/src/features/overview/index.ts';
import { accessSetup } from '#backend/src/features/deploys/index.ts';
import {
  editCluster,
  get,
  post,
  proved,
  refusal,
  t3Db,
  testHub,
  viewAs,
  type Answer,
  type TestHub,
} from '#tests/backend/support/hub/harness.ts';

type Json = Record<string, unknown>;
// thread payloads as T3 writes them: started by the owner, or by a tool (a companion's)
const PAYLOADS = JSON.parse(
  readFileSync(join(import.meta.dir, '..', '..', 'support', 'hub', 'fixtures', 't3-payloads.json'), 'utf8'),
) as Record<'user' | 'mcp', Payload>;
const ADMIN = proved('admin@example.com');
const SARA = proved('sara@example.com');

let t: TestHub;
beforeEach(() => {
  t = testHub();
  t.up.usage.at = Date.now(); // the host watcher's last look is recent
});

const local = (): ReturnType<typeof viewAs> => viewAs(t);
const act = (name: string, what: string, b: Json = {}): Promise<string> =>
  actions.companion(t.hub, local().ctx, name, what, b);
const manage = (what: string, b: Json): Promise<string> => deploys.manage(t.hub, local().ctx, what, b);

function said(a: Answer): unknown {
  const body = a.json as { message?: unknown; error?: unknown };
  return a.status === 200 ? body.message : body.error;
}

describe('routes', () => {
  test('an unknown agent or companion is 404', async () => {
    for (const path of ['/api/agents/nobody', '/api/agents/nobody/accounts', '/api/companions/nobody']) {
      expect([path, (await get(t, path, ADMIN)).status]).toEqual([path, 404]);
    }
  });

  test('the accounts page comes from the agent', async () => {
    const page = (await get(t, '/api/agents/admin/accounts', ADMIN)).json as Json;
    expect(page['agent']).toBe('admin');
    expect(String(page['browserUrl'])).toStartWith('https://agents.example.com/_agentlab/view/admin');
  });

  test("an agent's companions each carry their bot's chat apps, and none without a bot", async () => {
    const r = (await get(t, '/api/agents/admin/companions', ADMIN)).json as { companions: Json[] };
    expect(r.companions.map((c) => [c['handle'], c['apps']])).toEqual([
      ['scout', ['slack']],
      ['reviewer', []],
    ]);
  });

  test("an agent's scheduled nudges, and nudge now", async () => {
    const listed = ((await get(t, '/api/agents/admin/nudges', ADMIN)).json as { nudges: Json[] }).nudges;
    const nudges = new Map(listed.map((n) => [n['run'], n]));
    expect(Object.fromEntries([...nudges].map(([r, n]) => [String(r), n['state']]))).toEqual({
      r1: 'scheduled',
      r2: 'sent',
      r3: 'failed',
    });
    expect('link' in (nudges.get('r1') ?? {})).toBe(true);
    expect(said(await post(t, '/api/agents/admin/nudges/now', { run: 'r1', other: 'x' }, ADMIN))).toBe(
      'Said continue.',
    );
    expect((await post(t, '/api/agents/admin/nudges/now', { run: 'r1' }, ADMIN)).status).toBe(400); // already sent
  });

  test("an agent's failed chats, each with a link to it", async () => {
    const chats = ((await get(t, '/api/agents/admin/failed', ADMIN)).json as { chats: Json[] }).chats;
    expect(chats.map((c) => [c['title'], c['since']])).toEqual([['Bump dependencies', 'failed']]);
    expect('link' in (chats[0] ?? {})).toBe(true);
  });

  test("an agent's paused chats are its card's count, each with who continues it", async () => {
    const at = new Date(Date.now() - 300_000).toISOString();
    const chats: [string, string, Payload][] = [
      ['p-restart', 'r1', PAYLOADS.user], // its nudge is scheduled
      ['p-cancel', 'r4', PAYLOADS.user], // its nudge was cancelled: nobody continues it, so not paused
      ['p-mine', 'r9', PAYLOADS.user], // no nudge
      ['th2', 'r8', PAYLOADS.mcp], // Scout's task, no nudge: Scout continues it
    ];
    t.up.nudges['admin'] = {
      ...t.up.nudges['admin'],
      r1: { ...(t.up.nudges['admin']?.['r1'] as Nudge), state: 'scheduled' },
      r4: { ...(t.up.nudges['admin']?.['r1'] as Nudge), run: 'r4', state: 'cancelled' },
    };
    addT3(t3Db(t, 'admin'), {
      threads: chats.map(([id, , payload]) => ({ threadId: id, projectId: 'p', title: id, payload })),
      runs: chats.map(([id, run]) => ({
        runId: run,
        threadId: id,
        status: 'failed',
        requestedAt: at,
        completedAt: at,
      })),
      turnItems: chats.map(([id, run], n) => ({
        turnItemId: `limit-${n}`,
        threadId: id,
        ordinal: 1,
        type: 'error',
        payload: { runId: run, failure: { class: 'usage_limit', resetAt: '2030-01-01T14:05:00Z', message: 'Limit' } },
      })),
    });
    const listed = ((await get(t, '/api/agents/admin/paused', ADMIN)).json as { chats: Json[] }).chats;
    const by = Object.fromEntries(listed.map((c) => [String(c['thread']), [c['by'], c['companion']]]));
    expect(by).toEqual({ 'p-restart': ['restart', ''], 'p-mine': ['you', ''], th2: ['companion', 'Scout'] });
    const nudge = listed.find((c) => c['thread'] === 'p-restart')?.['nudge'] as Json | undefined;
    expect(nudge?.['state']).toBe('scheduled');
    expect('link' in (listed[0] ?? {})).toBe(true);
    expect(t.hub.t3.live('admin').limited).toBe(listed.length);
    t.up.down.add('admin'); // the Accounts app doesn't answer: who continues them is unknown
    const unknown = ((await get(t, '/api/agents/admin/paused', ADMIN)).json as { chats: Json[] }).chats;
    expect(unknown.map((c) => c['by'])).toEqual(['unknown', 'unknown', 'unknown']);
  });

  test('nudge all says continue to every open one, then has nothing left', async () => {
    expect(said(await post(t, '/api/agents/admin/nudges/all', {}, ADMIN))).toBe('Said continue to 2 chats.');
    expect((await post(t, '/api/agents/admin/nudges/all', {}, ADMIN)).status).toBe(400);
  });

  test('nudge all leaves settled chats alone and says so', async () => {
    t.up.settled.add('r3');
    expect(said(await post(t, '/api/agents/admin/nudges/all', {}, ADMIN))).toBe(
      'Said continue to 1 chat. Left 1 chat alone: settled.',
    );
    expect(t.up.nudges['admin']?.['r3']?.state).toBe('dropped');
    t.up.nudges['admin'] = { r4: { ...(t.up.nudges['admin']?.['r2'] as Nudge), run: 'r4', state: 'scheduled' } };
    t.up.settled.add('r4');
    expect(said(await post(t, '/api/agents/admin/nudges/all', {}, ADMIN))).toBe('Left 1 chat alone: settled.');
  });

  test("don't continue cancels an open nudge, undo schedules it again, and neither works twice", async () => {
    const state = () => t.up.nudges['admin']?.['r1']?.state;
    expect(said(await post(t, '/api/agents/admin/nudges/cancel', { run: 'r1' }, ADMIN))).toBe("It won't be continued.");
    expect(state()).toBe('cancelled');
    expect(said(await post(t, '/api/agents/admin/nudges/cancel', { run: 'r1' }, ADMIN))).toBe(
      'nothing is waiting to be nudged there',
    );
    expect(said(await post(t, '/api/agents/admin/nudges/now', { run: 'r1' }, ADMIN))).toBe(
      'nothing is waiting to be nudged there',
    );
    expect(said(await post(t, '/api/agents/admin/nudges/all', {}, ADMIN))).toBe('Said continue to 1 chat.'); // r3 only
    expect(state()).toBe('cancelled');
    expect(said(await post(t, '/api/agents/admin/nudges/restore', { run: 'r1' }, ADMIN))).toBe('Scheduled again.');
    expect(state()).toBe('scheduled');
    expect((await post(t, '/api/agents/admin/nudges/restore', { run: 'r1' }, ADMIN)).status).toBe(400);
    expect((await post(t, '/api/agents/admin/nudges/cancel', { run: 'r2' }, ADMIN)).status).toBe(400); // already sent
  });

  test("an agent's PR watches are its owner's: read, started and acted on as the owner on the hub", async () => {
    const list = (await get(t, '/api/agents/admin/watches', ADMIN)).json as {
      watches: { id: string; link: string; checks: { thread: string; link: string } }[];
    };
    expect(list.watches.length).toBeGreaterThan(5);
    // no T3 environment in a test hub: no link to make to its chat or its check chat
    expect([list.watches[0]?.link, list.watches[0]?.checks.thread, list.watches[0]?.checks.link]).toEqual([
      '',
      'check-thread-1',
      '',
    ]);
    expect((await get(t, '/api/agents/admin/watches', SARA)).status).toBe(403);
    const pr = 'https://github.com/acme/shop/pull/420';
    expect(
      said(await post(t, '/api/agents/admin/watches/start', { pr, hours: 3, called: { companion: 'x' } }, ADMIN)),
    ).toBe('Watching acme/shop#420 to production, then 3 h of checks.');
    expect(
      said(await post(t, '/api/agents/admin/watches/act', { id: 'w-watching', action: 'stop', by: 'me' }, ADMIN)),
    ).toBe('Stopped watching #400.');
    expect(said(await post(t, '/api/agents/admin/watches/act', { id: 'w-watching', action: 'explode' }, ADMIN))).toBe(
      'That is not something a watch does.',
    );
    expect(said(await post(t, '/api/agents/admin/watches/start', { pr: 'the PR' }, ADMIN))).toBe(
      'Give a pull request link or owner/repo#123.',
    );
    expect(t.up.acts.filter((a) => a.path.includes('watches'))).toEqual([
      { agent: 'admin', path: '/api/watches/start', body: { pr, hours: 3, by: 'the owner on the hub' } },
      {
        agent: 'admin',
        path: '/api/watches/act',
        body: { id: 'w-watching', action: 'stop', by: 'the owner on the hub' },
      },
      { agent: 'admin', path: '/api/watches/start', body: { pr: 'the PR', by: 'the owner on the hub' } },
    ]);
  });

  test('the owner’s Merge, Undo and Allow on the hub carry the hub’s signed approval of what the page showed; never the browser’s', async () => {
    const before = t.up.acts.length;
    const merge = { id: 'w-watching', action: 'merge', hit: 'h1', seen: 'c131', approval: 'forged' };
    // no key yet: the owner is told what to do, the log says it, and nothing unsigned reaches the agent
    expect(said(await post(t, '/api/agents/admin/watches/act', merge, ADMIN))).toBe(
      "Couldn't do that: approval key not installed: run agentctl update.",
    );
    expect(t.logged.join('\n')).toContain('approval key not installed: run agentctl update');
    expect(t.up.acts.length).toBe(before);
    const keys = generateKeyPairSync('ed25519');
    mkdirSync(dirname(t.env.approvalKey), { recursive: true });
    writeFileSync(t.env.approvalKey, keys.privateKey.export({ type: 'pkcs8', format: 'pem' }).toString());
    const pub = keys.publicKey.export({ type: 'spki', format: 'pem' }).toString();
    await post(t, '/api/agents/admin/watches/act', merge, ADMIN);
    await post(t, '/api/agents/admin/watches/act', { id: 'w-watching', action: 'stop' }, ADMIN);
    const [merged, stop] = t.up.acts.slice(before).map((a) => a.body as Record<string, unknown>);
    const approved = readApproval(String(merged?.['approval']), (by) => (by === 'hub' ? pub : ''));
    expect([approved?.by, approved?.action, approved?.value]).toEqual(['hub', 'watch_merge', 'w-watching|h1|c131']);
    expect(merged).not.toHaveProperty('seen');
    expect(stop).toEqual({ id: 'w-watching', action: 'stop', by: 'the owner on the hub' });
  });

  test('what a watch asks of its owner is in their needs-you, counted, and nobody else’s', async () => {
    const titles = async (email: string) =>
      (
        (await overview(viewAs(t, email))) as {
          needs: { title: string; detail: string; count: number; to: string | null }[];
        }
      ).needs.filter((n) => n.to === '/agents/admin#watches');
    const mine = await titles('admin@example.com');
    // a merge of a fix is the PR's own row: its title, and what the agent asks in its line
    expect(mine[0]?.detail).toBe('admin asks: merge acme/shop#415?');
    expect(mine.map((n) => [n.title, n.count])).toEqual([
      ['Gift card balance check at checkout', 1],
      ['Sign in to errors again', 1],
      ['Connect logs', 1],
      ['Allow #403’s watch?', 1],
      ['Tell me how you check #402 in production', 1],
      ['#401’s watch stopped on an error', 1],
      // three PRs started together: one Allow for the two that wait on it, counted once, and the one left out
      ['Allow 2 watches?', 1],
      ['Tell me how you check #434 in production', 1],
    ]);
    expect(await titles('sara@example.com')).toEqual([]);
    t.up.down.add('admin'); // an agent that doesn't answer: Home goes on without its watches
    t.hub.agents.forget('admin'); // its last answer is too old to show
    expect(await titles('admin@example.com')).toEqual([]);
  });

  test('a deploy is a job for the host', async () => {
    expect(await deploys.configDeploy(t.hub, local().ctx, { id: 'agentlab-agent-sara' })).toContain('Deploying');
    expect(t.up.manageAsked).toEqual([{ by: 'local', job: { op: 'stack.deploy', stack: 'agentlab-agent-sara' } }]);
    await refusal(deploys.configDeploy(t.hub, local().ctx, { id: '../etc' }));
  });

  test('removing a companion is a job for the host', async () => {
    await act('scout', 'remove');
    expect(t.up.manageAsked).toEqual([{ by: 'local', job: { op: 'companion.remove', companion: 'scout' } }]);
  });

  test('a channel search that misses asks the companion to read its channels again', async () => {
    expect(await act('scout', 'channels')).toContain('Refreshing');
    expect(t.background.asks).toContainEqual(['scout', { type: 'channels' }]);
  });

  test('"send me a test" asks the companion on one of its apps', async () => {
    expect(await act('scout', 'test', { app: 'slack' })).toContain('test message on Slack');
    expect(t.background.asks).toContainEqual(['scout', { type: 'test', app: 'slack' }]);
    await refusal(act('scout', 'test', { app: 'telegram' })); // not on it
  });

  test('restarting a companion finds its container', async () => {
    await act('scout', 'restart');
    expect(t.up.restarted).toEqual(['companion-scout']);
  });

  test('Manage agents queues checked jobs for the host', async () => {
    expect(await manage('add', { id: 'lina', email: 'Lina@Example.com', memory: '8g' })).toContain('Adding lina');
    expect(t.up.manageAsked).toEqual([
      { by: 'local', job: { op: 'agent.add', id: 'lina', email: 'lina@example.com', memory: '8g' } },
    ]);
    for (const [what, body] of [
      ['add', { id: 'sara', email: 'x@example.com' }], // taken
      ['add', { id: 'Bad Name', email: 'x@example.com' }],
      ['add', { id: 'gate', email: 'x@example.com' }], // the cluster's own service
      ['add', { id: 'ok', email: 'nope' }],
      ['resize', { id: 'sara', memory: 'lots' }],
      ['resize', { id: 'nobody', memory: '8g' }],
      ['remove', { id: 'sara', deleteData: true, confirm: 'wrong' }],
      ['remove', { id: 'admin' }], // has a companion
    ] as const) {
      await refusal(manage(what, body));
    }
    await manage('remove', { id: 'lab', deleteData: true, confirm: 'lab' });
    expect(t.up.manageAsked.at(-1)?.job).toEqual({ op: 'agent.remove', id: 'lab', deleteData: true });
    const sizes = await deploys.diskSizes(t.hub, local().ctx, { personSize: 'auto', hostReserve: '64g' });
    expect(sizes).toContain('Resizing disks');
    await refusal(deploys.diskSizes(t.hub, local().ctx, { personSize: 'huge' }));
  });

  test('nothing changes while the host watcher is not running', async () => {
    t.up.usage.at = Date.now() - HOUR_MS;
    t.hub.host.forget();
    expect(await refusal(manage('add', { id: 'lina', email: 'lina@example.com' }))).toContain('not running');
    expect(t.up.manageAsked).toEqual([]);
  });

  test('a published setup adds agents for its one person', async () => {
    editCluster(t, (conf) => {
      conf['agents'] = (conf['agents'] as Json[]).map((a) => ({
        ...a,
        owner: 'admin@example.com',
        publish: { t3: 7101 },
      }));
    });
    expect(accessSetup(local().ctx)['fixedOwner']).toBe('admin@example.com');
    expect(await refusal(manage('add', { id: 'other', email: 'someone@example.com' }))).toContain('one person');
    await manage('add', { id: 'research' });
    expect(t.up.manageAsked.at(-1)?.job).toMatchObject({ op: 'agent.add', id: 'research', email: 'admin@example.com' });
    expect(accessSetup(viewAs(testHub()).ctx)['fixedOwner']).toBe(''); // the example setup publishes nothing
  });

  test("Manage agents is an admin's alone", async () => {
    expect((await get(t, '/api/manage', SARA)).status).toBe(403);
    expect((await post(t, '/api/manage/add', {}, SARA)).status).toBe(403);
    expect(t.up.manageAsked).toEqual([]);
  });

  test('stacks are read-only', () => {
    expect(t.hub.stacks.list()[0]?.id).toBe('agentlab-agent-admin');
    expect(() => t.hub.stacks.read('../../cluster.json')).toThrow();
  });
});
