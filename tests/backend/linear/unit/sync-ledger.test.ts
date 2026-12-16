// An issue's sync state as a machine (ok, pending, error; a push settles only the change it read) and the ledger of what
// Docket pushed, which echo detection reads.
import { describe, expect, test } from 'bun:test';
import { moveSync } from '#backend/src/features/linear/machine.ts';
import { goAsync } from '#tests/backend/support/docket/legacy/run.ts';
import { linearPushes } from '#backend/src/features/issues/index.ts';
import { SARA, person, teamBoard, world } from '#tests/backend/support/docket/helpers.ts';
import { storeOf } from '#tests/backend/support/docket/linear-fake.ts';

describe('the sync machine', () => {
  test('a change makes it pending with a new revision; only the push that read the latest revision settles it', () => {
    const first = moveSync('ok', { rev: 0, note: '' }, { type: 'changed' });
    expect(first).toEqual({ state: 'pending', rev: 1, note: '' });
    const second = moveSync(first.state, first, { type: 'changed' }); // an edit during the push
    expect(second.rev).toBe(2);
    const stale = moveSync(second.state, second, { type: 'pushed', rev: 1 });
    expect(stale.state).toBe('pending');
    expect(moveSync(second.state, second, { type: 'failed', rev: 1, note: 'late' }).state).toBe('pending');
    expect(moveSync(second.state, second, { type: 'pushed', rev: 2 }).state).toBe('ok');
  });

  test('a failed push is error with its note; a pull or a new change takes it out', () => {
    const failed = moveSync('pending', { rev: 3, note: '' }, { type: 'failed', rev: 3, note: 'Rate limited' });
    expect(failed).toEqual({ state: 'error', rev: 3, note: 'Rate limited' });
    expect(moveSync('error', failed, { type: 'pulled' }).state).toBe('ok');
    expect(moveSync('error', failed, { type: 'changed' })).toMatchObject({ state: 'pending', rev: 4, note: '' });
    expect(moveSync('ok', { rev: 3, note: '' }, { type: 'pushed', rev: 3 }).state).toBe('ok');
  });
});

describe('the ledger of what Docket pushed', () => {
  async function issueOf() {
    const w = world();
    const board = await teamBoard(w);
    const issue = await goAsync(w.ctx.services.issueEdit.createIssue(person(SARA), board, { title: 'Ledger' }));
    return { w, issue, issues: w.ctx.issues };
  }

  test('an edit during a push keeps the issue pending for its own push', async () => {
    const { w, issue, issues } = await issueOf();
    issues.markPending(issue.id);
    const read = issues.revisionOf(issue.id);
    issues.markPending(issue.id); // an edit while the push is on its way
    const store = storeOf(w.ctx);
    store.endPush(issue.id, read, { ok: true });
    expect(issues.get(issue.id).linearSync.state).toBe('pending');
    store.endPush(issue.id, issues.revisionOf(issue.id), { ok: true });
    expect(issues.get(issue.id).linearSync.state).toBe('ok');
  });

  test('a change no newer than the last value pushed is ours; a newer one is not; each field has its own', async () => {
    const { issue, issues } = await issueOf();
    issues.saveLink(issue.id, { linearId: 'lin-1' });
    issues.recordPush(issue.id, 'state', { value: 's-review', pushedMs: 10, remoteUpdatedMs: 1_000 });
    expect(issues.isOurs(issue.id, 'state', 1_000)).toBe(true);
    expect(issues.isOurs(issue.id, 'state', 900)).toBe(true);
    expect(issues.isOurs(issue.id, 'state', 1_001)).toBe(false);
    expect(issues.isOurs(issue.id, 'assignee', 1)).toBe(false);
    issues.recordPush(issue.id, 'state', { value: 's-done', pushedMs: 20, remoteUpdatedMs: 2_000 });
    expect(issues.lastPush(issue.id, 'state')?.value).toBe('s-done');
  });

  test('the ledger keeps the last ten pushes of a field, and goes with its issue', async () => {
    const { w, issue, issues } = await issueOf();
    issues.saveLink(issue.id, { linearId: 'lin-1' });
    for (let n = 1; n <= 12; n++) {
      issues.recordPush(issue.id, 'state', { value: `s-${n}`, pushedMs: n, remoteUpdatedMs: n * 10 });
    }
    expect(w.ctx.db.select().from(linearPushes).all()).toHaveLength(10);
    expect(issues.lastPush(issue.id, 'state')?.value).toBe('s-12');
  });
});
