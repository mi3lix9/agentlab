// What the sync keeps of a Linear issue beyond its text: the state by its type (Duplicate and Canceled closed), the
// assignee (a member, the key's own user as its owner, or Linear's person shown read-only), PRs and links, relations
// both ways (an end only Linear has kept as a reference), the parent, comments' threads and reactions, Linear's
// history; Linear's identifier as the key; and the re-sync of every linked issue, which changes nothing twice.
import { describe, expect, test } from 'bun:test';
import { eq } from 'drizzle-orm';
import { commentsOf, reactionsOf } from '#tests/backend/support/docket/legacy/comments.ts';
import {
  addLink,
  editIssue,
  historyOf,
  issueView,
  relate,
  saveLink,
  unrelate,
} from '#tests/backend/support/docket/legacy/issues.ts';
import { history, issueLinear, issues, relations } from '#backend/src/features/issues/index.ts';
import { REPAIR_VERSION } from '#backend/src/features/linear/index.ts';
import { OMAR, SARA, person } from '#tests/backend/support/docket/helpers.ts';
import {
  JORDAN,
  ME,
  OMAR_L,
  boardOf,
  changeInLinear,
  connected,
  findLinear,
  pull,
  push,
  repair,
  setKey,
  setSettings,
  setup,
} from '#tests/backend/support/docket/linear-fake.ts';

// A board synced with Linear whose statuses are still Docket's own (as the live board's were).
async function plain() {
  const s = await setup();
  await setKey(s.w.ctx, s.deps, person(SARA), s.board, 'lin_api_good');
  await setSettings(s.w.ctx, s.deps, person(SARA), s.board, { on: true, team: 'LIN', label: '', comments: true });
  return s;
}

function statusOf(s: Awaited<ReturnType<typeof setup>>, linearId: string) {
  const issue = s.w.ctx.issues.get(findLinear(s.w, linearId));
  return s.w.ctx.boards.status(s.board, issue.status);
}

describe('states by their type', () => {
  test('each Linear state type lands in a status of its type; Duplicate and Canceled are closed', async () => {
    const s = await plain();
    const cases = [
      ['triage', 'backlog'],
      ['backlog', 'backlog'],
      ['unstarted', 'unstarted'],
      ['started', 'started'],
      ['completed', 'completed'],
      ['canceled', 'canceled'],
      ['duplicate', 'canceled'],
    ] as const;
    const made = cases.map(([type]) => s.linear.add({ stateId: `s-${type}-x`, stateType: type, labels: [] }));
    await pull(s.w.ctx, s.deps, s.board);
    cases.forEach(([, want], n) => {
      expect(statusOf(s, made[n]?.id ?? '')?.type).toBe(want);
    });
    const dup = await issueView(s.w.ctx, person(SARA), findLinear(s.w, made[6]?.id ?? ''));
    expect(dup.issue).toMatchObject({ closed: true });
    expect(statusOf(s, made[6]?.id ?? '')?.name).toBe('Canceled'); // the live bug: it was Backlog
  });

  test('“Use Linear’s workflow” makes a Duplicate status; a duplicate goes there and says what it duplicates', async () => {
    const s = await connected('');
    const original = s.linear.add({ title: 'Align the toast', stateId: 's-done', stateType: 'completed' });
    const dup = s.linear.add({ title: 'Redesign the toast', stateId: 's-duplicate', stateType: 'duplicate' });
    s.linear.relate(dup.id, original.id, 'duplicate');
    await pull(s.w.ctx, s.deps, s.board);
    expect(statusOf(s, dup.id)).toMatchObject({ name: 'Duplicate', type: 'canceled' });
    const view = await issueView(s.w.ctx, person(SARA), findLinear(s.w, dup.id));
    expect(view.issue).toMatchObject({ closed: true, duplicateOf: original.identifier, identifier: dup.identifier });
    expect(view.relations).toMatchObject([{ type: 'duplicate', identifier: original.identifier, closed: true }]);
    const back = await issueView(s.w.ctx, person(SARA), findLinear(s.w, original.id));
    expect(back.relations).toMatchObject([{ type: 'duplicated_by', identifier: dup.identifier }]);
  });
});

describe('assignees', () => {
  test('the key’s user is its owner, a member by email, anyone else Linear’s person, read-only; it follows Linear', async () => {
    const s = await plain();
    const mine = s.linear.add({ assignee: ME });
    const omars = s.linear.add({ assignee: OMAR_L });
    const jordans = s.linear.add({ assignee: JORDAN });
    const nobody = s.linear.add();
    await pull(s.w.ctx, s.deps, s.board);
    const card = async (id: string) => (await issueView(s.w.ctx, person(SARA), findLinear(s.w, id))).issue;
    expect(await card(mine.id)).toMatchObject({
      assignee: { kind: 'person', email: SARA },
      linearAssignee: null,
      mine: true,
    });
    expect(await card(omars.id)).toMatchObject({ assignee: { kind: 'person', email: OMAR }, mine: false });
    expect(await card(jordans.id)).toMatchObject({
      assignee: null,
      assigneeName: 'Jordan',
      linearAssignee: { name: 'Jordan', avatar: 'https://a/b.png' },
      mine: false,
    });
    expect(await card(nobody.id)).toMatchObject({ assignee: null, linearAssignee: null, assigneeName: '' });
    changeInLinear(s.linear, jordans.id, { assignee: ME });
    changeInLinear(s.linear, mine.id, { assignee: null });
    await pull(s.w.ctx, s.deps, s.board);
    expect(await card(jordans.id)).toMatchObject({ assignee: { kind: 'person', email: SARA }, linearAssignee: null });
    expect(await card(mine.id)).toMatchObject({ assignee: null });
    expect(s.w.jobs.notified.filter((n) => n.kind === 'assigned')).toEqual([]); // a mirrored team's: no news to send
  });

  test('an agent of the person Linear names keeps the issue; Docket’s assignee goes to Linear as that person', async () => {
    const s = await plain();
    const remote = s.linear.add({ assignee: null });
    await pull(s.w.ctx, s.deps, s.board);
    const id = findLinear(s.w, remote.id);
    await editIssue(s.w.ctx, person(SARA), id, { assignee: { kind: 'agent', agent: 'sara' } });
    await push(s.w.ctx, s.deps, s.board, id);
    expect(s.linear.issues.get(remote.id)?.assignee).toEqual(ME);
    changeInLinear(s.linear, remote.id, { title: 'Renamed' });
    await pull(s.w.ctx, s.deps, s.board);
    expect(s.w.ctx.issues.get(id).assignee).toEqual({ kind: 'agent', agent: 'sara' });
  });
});

describe('links and pull requests', () => {
  test('a GitHub attachment is the issue’s PR; one added here goes to Linear, one Linear dropped goes here too', async () => {
    const s = await plain();
    const url = 'https://github.com/acme/app/pull/5463';
    const remote = s.linear.add({
      attachments: [
        { id: 'a-1', url, title: 'fix(toast): align it', pr: { repo: 'acme/app', number: 5463, state: 'merged' } },
      ],
    });
    await pull(s.w.ctx, s.deps, s.board);
    const id = findLinear(s.w, remote.id);
    const view = await issueView(s.w.ctx, person(SARA), id);
    expect(view.issue.pr).toEqual({ repo: 'acme/app', number: 5463, url });
    expect(view.links).toMatchObject([{ url, title: 'fix(toast): align it', pr: { state: 'merged' }, linear: true }]);
    await addLink(s.w.ctx, person(SARA), id, 'https://example.com/spec', 'Spec');
    await push(s.w.ctx, s.deps, s.board, id);
    expect(s.linear.issues.get(remote.id)?.attachments.map((a) => a.url)).toEqual([url, 'https://example.com/spec']);
    changeInLinear(s.linear, remote.id, { attachments: [] });
    await pull(s.w.ctx, s.deps, s.board);
    expect((await issueView(s.w.ctx, person(SARA), id)).links).toEqual([]);
  });
});

describe('relations', () => {
  test('blocks, related and duplicate come both ways; an end only Linear has is a read-only reference', async () => {
    const s = await plain();
    const a = s.linear.add({ title: 'A' });
    const b = s.linear.add({ title: 'B' });
    const outside = s.linear.add({ title: 'Elsewhere', archived: true }); // never on the board
    s.linear.relate(a.id, b.id, 'blocks');
    s.linear.relate(a.id, b.id, 'related');
    s.linear.relate(outside.id, a.id, 'blocks');
    await pull(s.w.ctx, s.deps, s.board);
    const va = await issueView(s.w.ctx, person(SARA), findLinear(s.w, a.id));
    expect(va.relations.map((r) => [r.type, r.identifier, r.issue !== ''])).toEqual([
      ['blocks', b.identifier, true],
      ['related', b.identifier, true],
      ['blocked_by', outside.identifier, false],
    ]);
    expect(va.issue.waitingOn).toEqual([outside.identifier]);
    const vb = await issueView(s.w.ctx, person(SARA), findLinear(s.w, b.id));
    expect(vb.issue.waitingOn).toEqual([a.identifier]);
    // removed in Linear: gone here too
    const blocks = s.linear.issues.get(a.id)?.relations.find((r) => r.type === 'blocks' && r.to.id === b.id)?.id ?? '';
    s.linear.deleteRelation(blocks);
    changeInLinear(s.linear, a.id, {});
    await pull(s.w.ctx, s.deps, s.board);
    expect((await issueView(s.w.ctx, person(SARA), findLinear(s.w, b.id))).issue.waitingOn).toEqual([]);
  });

  test('a relation made or removed here goes to Linear; one to an issue Linear lacks stays here', async () => {
    const s = await plain();
    const a = s.linear.add({ title: 'A' });
    const b = s.linear.add({ title: 'B' });
    await pull(s.w.ctx, s.deps, s.board);
    const [ia, ib] = [findLinear(s.w, a.id), findLinear(s.w, b.id)];
    await relate(s.w.ctx, person(SARA), ia, 'blocked_by', ib);
    await push(s.w.ctx, s.deps, s.board, ia);
    expect(s.linear.calls).toContain(`createRelation ${b.id} blocks ${a.id}`);
    const row = s.w.ctx.db.select().from(relations).all()[0];
    expect(row?.linearId).not.toBe('');
    await pull(s.w.ctx, s.deps, s.board); // Linear now lists it: still one
    expect(s.w.ctx.db.select().from(relations).all()).toHaveLength(1);
    await unrelate(s.w.ctx, person(SARA), ia, row?.id ?? '');
    expect((await issueView(s.w.ctx, person(SARA), ia)).relations).toEqual([]);
    await push(s.w.ctx, s.deps, s.board, ia);
    expect(s.linear.calls).toContain(`deleteRelation ${row?.linearId ?? ''}`);
    expect(s.w.ctx.db.select().from(relations).all()).toHaveLength(0);
  });

  test('the parent comes from Linear; one only Linear has is a reference', async () => {
    const s = await plain();
    const top = s.linear.add({ title: 'Top' });
    const kid = s.linear.add({ title: 'Kid', parent: s.linear.ref(top.id) });
    const orphan = s.linear.add({
      title: 'Orphan',
      parent: {
        id: 'lin-x',
        identifier: 'LIN-900',
        title: 'Far away',
        url: 'https://linear.app/x/LIN-900',
        state: 'Todo',
        type: 'unstarted',
      },
    });
    await pull(s.w.ctx, s.deps, s.board);
    expect(s.w.ctx.issues.get(findLinear(s.w, kid.id)).parent).toBe(findLinear(s.w, top.id));
    const view = await issueView(s.w.ctx, person(SARA), findLinear(s.w, orphan.id));
    expect(view.parentRef).toMatchObject({ issue: '', identifier: 'LIN-900', title: 'Far away' });
  });
});

describe('comments and history', () => {
  test('threads and reactions come from Linear; Linear’s history comes in once, at its own time', async () => {
    const s = await plain();
    const remote = s.linear.add({
      comments: [
        {
          id: 'lc-1',
          body: 'Top',
          createdAt: '2026-11-01T00:00:00Z',
          parentId: '',
          userName: 'Jordan',
          userEmail: JORDAN.email,
          reactions: [{ emoji: '+1', name: 'Kim', email: 'kim@x' }],
          resolvedAt: '',
          resolvedByName: '',
          resolvedByEmail: '',
        },
        {
          id: 'lc-2',
          body: 'Reply',
          createdAt: '2026-11-02T00:00:00Z',
          parentId: 'lc-1',
          userName: 'Sara in Linear',
          userEmail: ME.email,
          reactions: [],
          resolvedAt: '',
          resolvedByName: '',
          resolvedByEmail: '',
        },
      ],
      history: [
        {
          id: 'h-1#0',
          at: '2026-10-01T10:40:47.000Z',
          by: 'Jordan',
          kind: 'moved',
          from: 'Todo',
          to: 'Duplicate',
          detail: '',
        },
        {
          id: 'h-2#0',
          at: '2026-10-01T10:41:00.000Z',
          by: 'Jordan',
          kind: 'related',
          from: 'duplicate',
          to: 'LIN-5515',
          detail: '',
        },
      ],
    });
    await pull(s.w.ctx, s.deps, s.board);
    const id = findLinear(s.w, remote.id);
    const said = commentsOf(s.w.ctx, id);
    expect(said.map((c) => [c.body, c.authorName, c.parent === '' ? 'top' : 'reply'])).toEqual([
      ['Top', 'Jordan', 'top'],
      ['Reply', ME.name, 'reply'], // the key is hers: she goes by her name in Linear
    ]);
    expect(reactionsOf(s.w.ctx, said[0]?.id ?? '')).toEqual([{ emoji: '👍', people: ['Kim'], mine: false }]);
    changeInLinear(s.linear, remote.id, {});
    await pull(s.w.ctx, s.deps, s.board);
    const fromLinear = historyOf(s.w.ctx, id).filter((h) => h.by === 'Jordan');
    expect(fromLinear.map((h) => [h.kind, h.from, h.to, h.at])).toEqual([
      ['related', 'duplicate', 'LIN-5515', Date.parse('2026-10-01T10:41:00.000Z')],
      ['moved', 'Todo', 'Duplicate', Date.parse('2026-10-01T10:40:47.000Z')],
    ]);
  });
});

describe('keys', () => {
  test('a synced issue shows Linear’s identifier; its Docket key still finds it', async () => {
    const s = await plain();
    const remote = s.linear.add();
    await pull(s.w.ctx, s.deps, s.board);
    const issue = s.w.ctx.issues.get(findLinear(s.w, remote.id));
    expect((await issueView(s.w.ctx, person(SARA), issue.id)).issue.identifier).toBe(remote.identifier);
    expect(s.w.ctx.issues.find(remote.identifier)?.id).toBe(issue.id);
    expect(s.w.ctx.issues.find(`ENG-${issue.number}`)?.id).toBe(issue.id);
  });
});

describe('importing once', () => {
  test('pulls, also at once, never make a second issue of one Linear issue; the database refuses one too', async () => {
    const s = await plain();
    for (let n = 0; n < 5; n++) s.linear.add();
    await Promise.all([pull(s.w.ctx, s.deps, s.board), pull(s.w.ctx, s.deps, s.board)]);
    const board = boardOf(s.w, s.board);
    s.w.ctx.boards.saveLinear(board, { ...board.linear, cursor: 0 });
    await pull(s.w.ctx, s.deps, s.board); // everything again, from the start
    expect(s.w.ctx.db.select().from(issues).all()).toHaveLength(5);
    const links = s.w.ctx.db.select().from(issueLinear).all();
    expect(new Set(links.map((r) => r.linearId)).size).toBe(5);
  });
});

describe('the re-sync of every linked issue', () => {
  test('corrects what an older sync left (a duplicate in Backlog, no assignee, no PR), then changes nothing', async () => {
    const s = await plain();
    const original = s.linear.add({
      title: 'Align',
      stateId: 's-done',
      stateType: 'completed',
      updatedAt: '2026-11-01T00:00:00Z',
    });
    const dup = s.linear.add({ title: 'Redesign', stateId: 's-duplicate', stateType: 'duplicate', assignee: JORDAN });
    s.linear.relate(dup.id, original.id, 'duplicate');
    await pull(s.w.ctx, s.deps, s.board);
    // as the old sync left it: in Backlog, nobody on it, no relation, no links
    const id = findLinear(s.w, dup.id);
    const backlog = s.w.ctx.boards.statuses(s.board).find((x) => x.role === 'backlog')?.id ?? '';
    s.w.ctx.db.update(issues).set({ status: backlog }).where(eq(issues.id, id)).run();
    saveLink(s.w.ctx, id, { linearAssignee: null });
    s.w.ctx.db.delete(relations).run();
    const before = s.w.ctx.db.select().from(issues).all().length;
    const first = await repair(s.w.ctx, s.deps, s.board);
    expect(first).toEqual({ total: 2, changed: 2 }); // the duplicate, and the original that lost its relation
    expect(statusOf(s, dup.id)?.type).toBe('canceled');
    const view = await issueView(s.w.ctx, person(SARA), id);
    expect(view.issue).toMatchObject({
      linearAssignee: { name: 'Jordan' },
      duplicateOf: original.identifier,
      closed: true,
    });
    expect(boardOf(s.w, s.board).linear.repair).toMatchObject({ state: 'done', done: 2, total: 2, changed: 2 });
    const historyCount = s.w.ctx.db.select().from(history).all().length;
    expect(await repair(s.w.ctx, s.deps, s.board)).toEqual({ total: 2, changed: 0 });
    expect(s.w.ctx.db.select().from(issues).all()).toHaveLength(before);
    expect(s.w.ctx.db.select().from(relations).all()).toHaveLength(1);
    expect(s.w.ctx.db.select().from(history).all()).toHaveLength(historyCount);
    expect(boardOf(s.w, s.board).linear.repaired).toBe(REPAIR_VERSION);
    expect(s.linear.calls).toEqual([]); // it only reads Linear
  });
});
