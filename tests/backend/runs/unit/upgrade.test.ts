// Runs saved before the Effect core (runs.db rows in the old shape) load, report what they can be resumed to, and
// resume to their real step after the upgrade: the shape below is a stopped live run's, its texts made up.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import type { Stage } from '@agentlab/core/docket-model';
import { stageOf, stuckOf, type SavedRun } from '#backend/src/features/runs/machine.ts';
import type { StoredFacts } from '#backend/src/features/runs/utils/facts.ts';
import { chats, handovers } from '#tests/support/accounts/tables.ts';
import { tick } from '#backend/src/features/runs/utils/reconcile.ts';
import { reportResumables, startRun } from '#backend/src/features/runs/utils/owner-events.ts';
import { dispatch, loudLog, quietLog, World } from '#tests/support/accounts/world.ts';

const worlds: World[] = [];
beforeAll(quietLog);
afterAll(loudLog);
afterEach(async () => {
  for (const w of worlds.splice(0)) await w.close();
});

async function world(): Promise<World> {
  const w = await World.open();
  worlds.push(w);
  return w;
}

const OLD = 'old1';
const PLAN_CHAT = 'mcp:plan-chat';

// A run stopped in review before the upgrade: no `handed`, `turns`, `reports` or `owed` in its facts, an old
// `send` record, and a context without hold, send-back or reminder counts. Its row is written as the old version wrote
// it, past the table's checks of what is written (reading it is what is tested).
function oldRun(w: World, over: { stage?: Stage; saved?: Partial<SavedRun>; facts?: StoredFacts } = {}): void {
  const issue = dispatch({ runId: OLD }).issue;
  const row = {
    dispatch: {
      runId: OLD,
      issue,
      hints: { comments: [], links: [] },
      settings: { repo: 'app', plans: 'risky', merge: 'ask', rounds: 3 },
      resume: true,
    },
    saved: {
      stage: over.stage ?? 'stopped',
      halt: 'halted',
      context: {
        halts: 2,
        checks: 0,
        haltWhy: "T3 shows the chat's run settled (status cancelled)",
        settings: { repo: 'app', plans: 'risky', merge: 'ask', rounds: 3 },
        attempt: 1,
        rounds: 0,
        blockedFrom: null,
        verdict: '',
        risky: true,
      },
      ...over.saved,
    },
    facts: {
      project: 'app',
      picked: '',
      approved: true,
      send: { key: 'work-a1', message: 'Go: the plan is approved.', what: 'go-ahead', at: 1000, state: 'sent' },
      reviewBy: 'companion',
      pr: { repo: 'acme/app', number: 12, url: 'https://github.com/acme/app/pull/12' },
      branch: 'docket/age-1-fix-login',
      plan: ['Read the redirect', 'Fix it', 'Test it'],
      risk: 'normal',
      reasons: ['touches auth'],
      touches: ['app/login.py'],
      review: null,
      ci: '',
      note: '',
      ended: 'stopped by person:owner@example.com',
      seq: 41,
      activeMs: 1000,
      wait: '',
      worktree: '/workspace/worktrees/app/AGE-1',
      ...over.facts,
    },
  };
  w.deps.db.$client
    .query('insert into runs (run_id, dispatch, saved, facts, updated_ms) values (?, ?, ?, ?, ?)')
    .run(OLD, JSON.stringify(row.dispatch), JSON.stringify(row.saved), JSON.stringify(row.facts), 10_000); // saved after the chat's last turn (ended at 2)
  w.deps.db.insert(chats).values({ threadId: PLAN_CHAT, purpose: 'work', runId: OLD, createdMs: 500 }).run();
  w.deps.db
    .insert(handovers)
    .values({
      id: `${OLD}-a1-r0-review`,
      runId: OLD,
      kind: 'review',
      repo: 'acme/app',
      number: 12,
      state: 'refused',
      problem: 'the review ended without publishing',
      createdMs: 1000,
    })
    .run();
}

// T3 still has the plan chat: its last turn finished long ago.
function planChat(w: World): void {
  w.t3.chats.push({
    thread: PLAN_CHAT,
    key: '',
    project: '/workspace/app',
    title: 'AGE-1 Fix login',
    message: 'plan it',
    model: false,
    tree: { branch: 'docket/age-1-fix-login' },
    runs: [{ id: 'old-r', status: 'completed', requested: 1, ended: 2, continuation: false, byOwner: false }],
    gone: '',
  });
}

describe('a run from before the upgrade', () => {
  test('loads as it was: stopped, halted, its plan, PR and chat kept, its report count carried on', async () => {
    const w = await world();
    oldRun(w);
    const run = w.loaded(OLD);
    expect(run && stageOf(run.snapshot)).toBe('stopped');
    expect(run?.facts.plan).toHaveLength(3);
    expect(run?.facts.reports).toBe(41); // the next report's seq follows the old ones
    expect(run?.facts.handed).toBe('complete'); // its PR was taken in its time
  });

  test('reports on connect that it can review again, and Resume reviews again in the chat of its plan', async () => {
    const w = await world();
    oldRun(w);
    planChat(w);
    await w.do('resumables', reportResumables());
    await w.settle();
    expect(w.link.last(OLD)).toMatchObject({ stage: 'stopped', resumable: 'review', seq: 42 });

    await w.do('start', startRun(dispatch({ runId: 'run2', resume: true })));
    await w.look();
    expect(w.stage('run2')).toBe('reviewing');
    expect(w.facts('run2')).toMatchObject({ approved: true, handed: 'complete' });
    expect(w.chats('run2')).toMatchObject({ work: PLAN_CHAT, plan: '' });
    expect(w.chats(OLD).work).toBe(''); // run2 went back to it
    expect(w.t3.sent(PLAN_CHAT)).toEqual([]); // no go-ahead: the work is done
    expect(w.t3.chats.map((c) => c.thread)).toEqual([PLAN_CHAT, 't2']); // only its review chat is new
  });

  test('one stopped before its PR resumes back to work in the same chat', async () => {
    const w = await world();
    oldRun(w, { facts: { pr: null, reviewBy: 'agent' } });
    planChat(w);
    await w.do('resumables', reportResumables());
    await w.settle();
    expect(w.link.last(OLD)?.resumable).toBe('approved');
    await w.do('start', startRun(dispatch({ runId: 'run2', resume: true })));
    await w.look();
    expect(w.stage('run2')).toBe('working');
    expect(w.t3.chats).toHaveLength(1);
    expect(w.t3.sent(PLAN_CHAT)).toHaveLength(1); // the go-ahead, once
  });

  test('one held before holds were kept, because its owner stopped the chat, stays held for its owner', async () => {
    const w = await world();
    oldRun(w, {
      stage: 'working',
      saved: { stage: 'working', halt: undefined, stuck: true },
      facts: { note: 'the owner stopped the chat', pr: null, ended: '' },
    });
    planChat(w);
    await w.do('tick', tick(OLD));
    const run = w.loaded(OLD);
    expect(run && stuckOf(run.snapshot)).toBe(true);
    expect(run?.snapshot.context.hold).toBe('owner');
    await w.later('10 minutes');
    expect(w.t3.sent(PLAN_CHAT)).toEqual([]); // nothing by itself: an owner's stop is final
  });
});
