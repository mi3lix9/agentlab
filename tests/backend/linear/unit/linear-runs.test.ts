// A synced board's runs against Linear's moves: a pull or re-sync that read Linear before Docket's own move reached it
// must not undo the move (nor stop the run), and no move made in Linear stops a run: its owner is asked Stop or Keep.
import { describe, expect, test } from 'bun:test';
import type { Stage } from '@agentlab/core/docket-model';
import { and, eq } from 'drizzle-orm';
import { statuses } from '#backend/src/features/boards/index.ts';
import { setPipeline } from '#tests/backend/support/docket/legacy/boards.ts';
import { createIssue, historyOf, moveIssue } from '#tests/backend/support/docket/legacy/issues.ts';
import { history } from '#backend/src/features/issues/index.ts';
import { decide, report, runOf } from '#tests/backend/support/docket/runs.ts';
import { OMAR, SARA, person } from '#tests/backend/support/docket/helpers.ts';
import {
  OMAR_L,
  boardOf,
  changeInLinear,
  connected,
  pull,
  push,
  repair,
} from '#tests/backend/support/docket/linear-fake.ts';

// `review`: how the board has its Review status, as when it was made before Linear was connected (no link to a state).
async function running(review?: { name: string; linear: string }) {
  const s = await connected('');
  const { w, deps, linear, board } = s;
  await setPipeline(w.ctx, person(SARA), board, { repo: 'acme/app' });
  if (review) {
    w.ctx.db
      .update(statuses)
      .set(review)
      .where(and(eq(statuses.board, board), eq(statuses.role, 'review')))
      .run();
  }
  const role = (r: string) => w.ctx.boards.statuses(board).find((st) => st.role === r)?.id ?? '';
  const made = await createIssue(w.ctx, person(OMAR), boardOf(w, board), {
    title: 'Fix login',
    assignee: { kind: 'agent', agent: 'omar' },
  });
  await push(w.ctx, deps, board, made.id);
  await moveIssue(w.ctx, person(OMAR), made.id, role('ready'));
  const say = async (stage: Stage, extra = {}) => {
    w.tick();
    const runId = runOf(w.ctx, w.ctx.issues.get(made.id))?.id ?? '';
    await report(w.ctx, 'omar', { runId, stage, atMs: w.clock.now, detail: '', ...extra });
  };
  await say('planning');
  await say('working');
  await push(w.ctx, deps, board, made.id); // Linear has it in Working, moved by the key's user
  const lin = [...linear.issues.values()].find((i) => i.id === w.ctx.issues.get(made.id).linearId);
  if (!lin) throw new Error('not in Linear');
  linear.clock = w.clock.now - 5_000; // Linear's clock agrees with Docket's
  const pr = { repo: 'acme/app', number: 7, url: 'https://github.com/acme/app/pull/7', state: 'draft' };
  const pushes = w.jobs.pushed.length;
  await say('pr_open', { pr });
  expect(w.ctx.issues.get(made.id).status).toBe(role('review'));
  expect(w.jobs.pushed.length).toBe(pushes + 1); // the run's own move goes to Linear too
  return { ...s, issue: made.id, lin: lin.id, role };
}

function stage(s: Awaited<ReturnType<typeof running>>): Stage | undefined {
  return runOf(s.w.ctx, s.w.ctx.issues.get(s.issue))?.stage;
}

describe('Linear moves and a running run', () => {
  test('a re-sync that read Linear before Docket’s move reached it keeps the move and the run', async () => {
    const s = await running();
    // Linear's GitHub integration links the PR meanwhile: the issue is newer, its state (Working) is not
    changeInLinear(s.linear, s.lin, {
      attachments: [{ id: 'a-1', url: 'https://github.com/acme/app/pull/7', title: 'PR', pr: null }],
    });
    s.w.tick();
    await repair(s.w.ctx, s.deps, s.board);
    await pull(s.w.ctx, s.deps, s.board);
    expect(s.w.ctx.issues.get(s.issue).status).toBe(s.role('review'));
    expect(stage(s)).toBe('pr_open');
    expect(historyOf(s.w.ctx, s.issue).some((h) => h.kind === 'moved' && h.by === 'Linear')).toBe(false);
  });

  test('Docket’s own push still on its way echoes as the key’s user and is never taken over Docket’s move', async () => {
    const s = await running();
    // Linear shows a move by the key's user after Docket's, to a state Docket has since left: its own earlier push
    changeInLinear(s.linear, s.lin, {
      stateId: 's-doing',
      stateType: 'started',
      stateName: 'In Progress',
      stateChange: {
        at: new Date(s.w.clock.now + 1_000).toISOString(),
        person: { id: 'u-me', email: 'sara@work.example' },
      },
    });
    expect(s.w.ctx.issues.get(s.issue).linearSync.state).toBe('pending');
    await pull(s.w.ctx, s.deps, s.board);
    expect(s.w.ctx.issues.get(s.issue).status).toBe(s.role('review'));
    expect(stage(s)).toBe('pr_open');
  });

  test('a move Linear’s integration made later never stops the run: Docket’s status goes back to Linear', async () => {
    const s = await running();
    s.linear.clock = s.w.clock.now + 5_000;
    changeInLinear(s.linear, s.lin, {
      stateId: 's-doing',
      stateType: 'started',
      stateName: 'In Progress',
      stateChange: { at: new Date(s.w.clock.now + 5_000).toISOString(), person: null },
    });
    const pushes = s.w.jobs.pushed.length;
    await pull(s.w.ctx, s.deps, s.board);
    expect(s.w.ctx.issues.get(s.issue).status).toBe(s.role('review'));
    expect(stage(s)).toBe('pr_open');
    expect(historyOf(s.w.ctx, s.issue)[0]?.detail).toContain('Linear moved it on its own');
    expect(s.w.jobs.pushed.length).toBe(pushes + 1);
  });

  test('a person’s later move in Linear moves the card but never stops the run: its owner is asked, Stop or Keep', async () => {
    const s = await running();
    await push(s.w.ctx, s.deps, s.board, s.issue); // Docket's move reached Linear
    s.linear.clock = s.w.clock.now + 5_000;
    changeInLinear(s.linear, s.lin, {
      stateId: 's-doing',
      stateType: 'started',
      stateName: 'In Progress',
      stateChange: { at: new Date(s.w.clock.now + 5_000).toISOString(), person: { id: OMAR_L.id, email: OMAR } },
    });
    await pull(s.w.ctx, s.deps, s.board);
    expect(s.w.ctx.issues.get(s.issue).status).toBe(s.role('working'));
    expect(stage(s)).toBe('pr_open');
    const issue = s.w.ctx.issues.get(s.issue);
    const ask = runOf(s.w.ctx, issue)?.ask;
    expect(ask?.kind).toBe('stop');
    expect(ask?.text).toContain('in Linear');
    const rows = s.w.ctx.db.select().from(history).where(eq(history.issue, s.issue)).all();
    const moved = rows.findLast((h) => h.kind === 'moved' && h.to === 'In Progress');
    expect(moved?.cause).toBe('linear');
    // Keep: the question goes and the run goes on
    await decide(s.w.ctx, person(OMAR), issue, boardOf(s.w, s.board), false, '');
    expect(runOf(s.w.ctx, s.w.ctx.issues.get(s.issue))?.ask).toBeNull();
    expect(stage(s)).toBe('pr_open');
  });

  test('Stop on the question stops the run', async () => {
    const s = await running();
    await push(s.w.ctx, s.deps, s.board, s.issue);
    s.linear.clock = s.w.clock.now + 5_000;
    changeInLinear(s.linear, s.lin, {
      stateId: 's-doing',
      stateType: 'started',
      stateName: 'In Progress',
      stateChange: { at: new Date(s.w.clock.now + 5_000).toISOString(), person: { id: OMAR_L.id, email: OMAR } },
    });
    await pull(s.w.ctx, s.deps, s.board);
    const issue = s.w.ctx.issues.get(s.issue);
    await decide(s.w.ctx, person(OMAR), issue, boardOf(s.w, s.board), true, '');
    expect(stage(s)).toBe('stopping');
  });

  test('Docket’s own last push is the echo: the state it sent, read back later, is no move', async () => {
    const s = await running();
    await push(s.w.ctx, s.deps, s.board, s.issue); // Review sent, ledgered with Linear's time
    const sent = s.linear.issues.get(s.lin);
    // read back by a later pull, with a state change no newer than the push, by the key's user
    changeInLinear(s.linear, s.lin, {
      stateChange: { at: sent?.updatedAt ?? '', person: { id: 'u-me', email: 'sara@work.example' } },
    });
    s.linear.issues.set(s.lin, {
      ...(s.linear.issues.get(s.lin) as NonNullable<typeof sent>),
      updatedAt: sent?.updatedAt ?? '',
    });
    await pull(s.w.ctx, s.deps, s.board);
    expect(s.w.ctx.issues.get(s.issue).status).toBe(s.role('review'));
    expect(stage(s)).toBe('pr_open');
  });

  test('a Review that shares Working’s Linear state is pushed as it: read back, it is no move and no question', async () => {
    const s = await running({ name: 'Checking', linear: 's-doing' });
    await push(s.w.ctx, s.deps, s.board, s.issue); // sent as In Progress: nothing changes in Linear
    const sent = s.linear.issues.get(s.lin);
    expect(sent?.stateId).toBe('s-doing');
    // Linear's history entry for that state is the older one, made a moment after the issue's own time then
    changeInLinear(s.linear, s.lin, {
      stateChange: {
        at: new Date(Date.parse(sent?.updatedAt ?? '') + 50).toISOString(),
        person: { id: 'u-me', email: 'sara@work.example' },
      },
    });
    await pull(s.w.ctx, s.deps, s.board);
    expect(s.w.ctx.issues.get(s.issue).status).toBe(s.role('review'));
    expect(stage(s)).toBe('pr_open');
    expect(runOf(s.w.ctx, s.w.ctx.issues.get(s.issue))?.ask ?? null).toBeNull();
    expect(historyOf(s.w.ctx, s.issue).some((h) => h.kind === 'moved' && h.by === 'Linear')).toBe(false);
  });

  test('Linear’s In Review is Docket’s Review, where the run is: no move back, no question', async () => {
    const s = await running({ name: 'Review', linear: '' });
    await push(s.w.ctx, s.deps, s.board, s.issue);
    expect(s.linear.issues.get(s.lin)?.stateId).toBe('s-review'); // Review is pushed as In Review, not In Progress
    changeInLinear(s.linear, s.lin, {
      stateId: 's-review',
      stateType: 'started',
      stateName: 'In Review',
      stateChange: { at: new Date(s.w.clock.now + 5_000).toISOString(), person: null },
    });
    await pull(s.w.ctx, s.deps, s.board);
    expect(s.w.ctx.issues.get(s.issue).status).toBe(s.role('review'));
    expect(stage(s)).toBe('pr_open');
    expect(runOf(s.w.ctx, s.w.ctx.issues.get(s.issue))?.ask ?? null).toBeNull();
  });
});
