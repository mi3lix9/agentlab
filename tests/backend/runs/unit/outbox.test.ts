// What the service does with the agent's outbox: reports numbered by seq (one it has, or one a newer report overtook,
// changes nothing), times in epoch ms (an old agent's seconds read once), a plan's split into sub-issues made once, and
// a Resume that says where the run goes back to.
import { describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { toDocket } from '@agentlab/core/docket-link';
import type { Stage } from '@agentlab/core/docket-model';
import { setPipeline } from '#tests/backend/support/docket/legacy/boards.ts';
import { card, createIssue, split } from '#tests/backend/support/docket/legacy/issues.ts';
import { issues, relations } from '#backend/src/features/issues/index.ts';
import { report, resume, runOf } from '#tests/backend/support/docket/runs.ts';
import { OMAR, SARA, person, refused, teamBoard, world } from '#tests/backend/support/docket/helpers.ts';

const OMARS = { kind: 'agent', agent: 'omar' } as const;

async function running() {
  const w = world();
  const made = await teamBoard(w);
  const board = { ...made, pipeline: await setPipeline(w.ctx, person(SARA), made.id, { repo: 'acme/app' }) };
  const ready = w.ctx.boards.statuses(board.id).find((s) => s.role === 'ready')?.id ?? '';
  const issue = await createIssue(w.ctx, person(OMAR), board, { title: 'Fix login', assignee: OMARS, status: ready });
  const runId = runOf(w.ctx, w.ctx.issues.get(issue.id))?.id ?? '';
  const say = (seq: number, stage: Stage, extra = {}) =>
    report(w.ctx, 'omar', { runId, seq, stage, atMs: w.clock.now, detail: `#${seq}`, ...extra });
  return { w, board, issue, runId, say, run: () => runOf(w.ctx, w.ctx.issues.get(issue.id)) };
}

describe("the agent's outbox", () => {
  test('bug 9: reports that come out of order after a reconnect: an older seq changes nothing', async () => {
    const { say, run } = await running();
    await say(1, 'planning');
    await say(3, 'working');
    await say(2, 'planning'); // sent before 3, arrived after it
    expect(run()).toMatchObject({ stage: 'working', detail: '#3', seq: 3 });
    await say(3, 'working', { detail: 'again' }); // the same report sent again
    expect(run()?.detail).toBe('#3');
    await say(4, 'pr_open');
    expect(run()).toMatchObject({ stage: 'pr_open', seq: 4 });
  });

  test('a stop still going, said after the run was seen stopped, only moves the seq on', async () => {
    const { say, run } = await running();
    await say(1, 'planning');
    await say(2, 'stopping', { halt: { state: 'requesting', why: '' } });
    await say(4, 'stopped', { halt: { state: 'halted', why: 'settled' } });
    await say(5, 'stopping', { halt: { state: 'confirming', why: '' } });
    expect(run()).toMatchObject({ stage: 'stopped', seq: 5, halt: { state: 'halted' } });
  });

  test('bug 2: a halt is timed in epoch ms on both sides; an old agent’s seconds are read as ms once', async () => {
    const { w, say, run, runId } = await running();
    await say(1, 'planning');
    w.tick();
    await say(2, 'stopping', { halt: { state: 'requesting', why: '' } });
    expect(run()?.halt?.at).toBe(w.clock.now);
    const old = toDocket.report.input.parse({
      runId,
      stage: 'stopping',
      at: w.clock.now / 1000 + 5,
      halt: { state: 'confirming', why: '' },
      detail: '',
    });
    expect(old.atMs).toBe(w.clock.now + 5000);
    await report(w.ctx, 'omar', old);
    expect(run()?.halt).toMatchObject({ state: 'confirming', at: w.clock.now + 5000 });
    w.tick();
    await say(3, 'stopped', { halt: { state: 'halted', why: 'settled' } });
    expect(run()?.stage).toBe('stopped'); // never stuck on Stopping
  });

  test("bug 11: a plan's later parts become sub-issues of its issue once, each blocked by the part before", async () => {
    const { w, board, issue, runId } = await running();
    const parts = [
      { key: `${runId}-part-2`, title: 'The API', body: 'Part 2' },
      { key: `${runId}-part-3`, title: 'Its tests', body: 'Part 3' },
    ];
    const made = await split(w.ctx, 'omar', { runId, parts });
    expect(made.issues).toEqual(['ENG-2', 'ENG-3']);
    expect(await split(w.ctx, 'omar', { runId, parts })).toEqual(made); // the outbox sending it again
    const subs = w.ctx.db.select().from(issues).where(eq(issues.parent, issue.id)).all();
    expect(subs.map((s) => [s.title, s.part])).toEqual([
      ['The API', `${runId}-part-2`],
      ['Its tests', `${runId}-part-3`],
    ]);
    const [api = '', tests = ''] = subs.map((s) => s.id);
    const blocks = w.ctx.db.select().from(relations).where(eq(relations.type, 'blocks')).all();
    expect(blocks.map((r) => [r.issue, r.to])).toEqual([
      [issue.id, api],
      [api, tests],
    ]);
    expect(card(w.ctx, w.ctx.issues.get(tests), board, OMAR).waitingOn).toEqual(['ENG-2']);
    await refused(split(w.ctx, 'sara', { runId, parts }), 'No run');
  });

  test('Resume says where the run goes back to: its plan, its work, or its review', async () => {
    for (const [resumable, words] of [
      ['plan', 'back to the plan'],
      ['approved', 'back to work'],
      ['review', 'review again'],
    ] as const) {
      const { w, board, issue, say } = await running();
      await say(1, 'planning');
      await say(2, 'failed', { detail: 'it broke', resumable });
      expect(await resume(w.ctx, person(OMAR), w.ctx.issues.get(issue.id), board)).toBe(
        `Resumed: ${words}, in the chat that holds its plan.`,
      );
    }
  });
});
