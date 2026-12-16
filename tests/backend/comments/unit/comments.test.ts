// Comments, reactions, @mentions and the inbox: threads one level deep, only one's own comments edited or deleted,
// reactions toggled per person, people mentioned told (or invited), companions mentioned run on the writer's own agent,
// and the hub hearing counts and identifiers only.
import { describe, expect, test } from 'bun:test';
import { excerptOf } from '#backend/src/features/inbox/index.ts';
import {
  dismissNotice,
  docketInbox as inbox,
  docketNeeds as needs,
  markNotice,
  readInbox,
} from '#tests/backend/support/docket/inbox.ts';
import { DocketError } from '#tests/backend/support/docket/legacy/run.ts';
import { setGrant, setMember } from '#tests/backend/support/docket/legacy/boards.ts';
import {
  comment,
  commentsOf,
  deleteComment,
  editComment,
  react,
  resolveThread,
} from '#tests/backend/support/docket/legacy/comments.ts';
import { createIssue, moveIssue } from '#tests/backend/support/docket/legacy/issues.ts';
import { mentionReport, mentionsOf } from '#tests/backend/support/docket/legacy/mentions.ts';
import { retrying, unreached } from '#tests/backend/support/docket/calls.ts';
import { ADA, OMAR, SARA, agentWho, person, refused, teamBoard, world } from '#tests/backend/support/docket/helpers.ts';

async function setup() {
  const w = world();
  const board = await teamBoard(w);
  w.ctx.companions.setCompanions(
    'sara',
    ['search_issues', 'get_issue', 'comment'],
    [{ handle: 'reviewer', displayName: 'Reviewer', tools: ['get_issue', 'comment'], bot: '' }],
  );
  w.ctx.companions.setCompanions(
    'omar',
    [],
    [{ handle: 'reviewer', displayName: 'Rex', tools: ['comment'], bot: 'slack' }],
  );
  const issue = await createIssue(w.ctx, person(SARA), board, { title: 'Login breaks' });
  w.jobs.notified.length = 0;
  return { w, board, issue };
}

describe('threads', () => {
  test('replies go one level deep, under the thread’s first comment', async () => {
    const { w, issue } = await setup();
    const first = await comment(w.ctx, person(SARA), issue.id, 'First');
    const reply = await comment(w.ctx, person(OMAR), issue.id, 'Reply', first.comment.id);
    const deeper = await comment(w.ctx, person(SARA), issue.id, 'Deeper', reply.comment.id);
    expect([reply.comment.parent, deeper.comment.parent]).toEqual([first.comment.id, first.comment.id]);
    await refused(comment(w.ctx, person(SARA), issue.id, '   '), 'Write something first.');
    await refused(comment(w.ctx, person(SARA), issue.id, 'x', 'nope'), 'No such thread.');
  });

  test('only a comment’s writer edits or deletes it; a deleted one stays while its thread has replies', async () => {
    const { w, issue } = await setup();
    const first = await comment(w.ctx, person(SARA), issue.id, 'First');
    const lone = await comment(w.ctx, person(SARA), issue.id, 'Alone');
    await comment(w.ctx, person(OMAR), issue.id, 'Reply', first.comment.id);
    await refused(editComment(w.ctx, person(OMAR), first.comment.id, 'Mine now'), 'only your own');
    await refused(deleteComment(w.ctx, person(OMAR), first.comment.id), 'only your own');
    await editComment(w.ctx, person(SARA), first.comment.id, 'First, edited');
    await deleteComment(w.ctx, person(SARA), first.comment.id);
    await deleteComment(w.ctx, person(SARA), lone.comment.id);
    const shown = commentsOf(w.ctx, issue.id);
    expect(shown.map((c) => [c.body, c.deleted])).toEqual([
      ['', true],
      ['Reply', false],
    ]);
    await refused(editComment(w.ctx, person(SARA), lone.comment.id, 'Back'), 'No such comment.');
  });

  test('a thread resolves from any of its comments, names who did, and a reply opens it again', async () => {
    const { w, issue } = await setup();
    const first = await comment(w.ctx, person(SARA), issue.id, 'First');
    const reply = await comment(w.ctx, person(OMAR), issue.id, 'Reply', first.comment.id);
    const thread = () => commentsOf(w.ctx, issue.id).find((c) => c.id === first.comment.id);
    expect((await resolveThread(w.ctx, person(OMAR), reply.comment.id, true)).row.id).toBe(first.comment.id);
    expect(thread()).toMatchObject({ resolved: w.ctx.now(), resolvedBy: 'Omar' });
    await resolveThread(w.ctx, person(SARA), first.comment.id, false);
    expect(thread()).toMatchObject({ resolved: 0, resolvedBy: '' });
    await resolveThread(w.ctx, person(SARA), first.comment.id, true);
    await comment(w.ctx, person(SARA), issue.id, 'One more thing', reply.comment.id);
    expect(thread()?.resolved).toBe(0);
    await refused(resolveThread(w.ctx, person(SARA), 'nope', true), 'No such comment.');
  });

  test('a viewer comments; an agent comments as itself or as its companion, named so', async () => {
    const { w, board, issue } = await setup();
    await setMember(w.ctx, person(SARA), board.id, ADA, 'viewer');
    await comment(w.ctx, person(ADA), issue.id, 'Seen');
    await setGrant(w.ctx, person(SARA), board.id, 'sara', 'read');
    await comment(w.ctx, agentWho('sara', SARA, 'reviewer'), issue.id, 'Looks fine');
    expect(commentsOf(w.ctx, issue.id).map((c) => c.authorName)).toEqual(['Ada', 'Reviewer']);
    await refused(comment(w.ctx, agentWho('omar', OMAR), issue.id, 'Hi'), 'No such issue.');
  });
});

describe('reactions', () => {
  test('toggle per person and show who reacted', async () => {
    const { w, issue } = await setup();
    const said = await comment(w.ctx, person(SARA), issue.id, 'Ship it?');
    react(w.ctx, person(OMAR), said.comment.id, '👍');
    react(w.ctx, person(SARA), said.comment.id, '👍');
    react(w.ctx, person(SARA), said.comment.id, '🎉');
    react(w.ctx, person(SARA), said.comment.id, '🎉');
    expect(commentsOf(w.ctx, issue.id)[0]?.reactions).toEqual([{ emoji: '👍', people: ['Omar', 'Sara'], mine: false }]);
    expect(commentsOf(w.ctx, issue.id, `person:${OMAR}`)[0]?.reactions[0]?.mine).toBe(true);
    expect(() => react(w.ctx, agentWho('sara', SARA), said.comment.id, '🦄')).toThrow('An emoji is one of');
    expect(() => react(w.ctx, person(OMAR), said.comment.id, '🦄')).toThrow('An emoji is one of');
  });
});

describe('a comment sent again', () => {
  test('with its client id is the same comment, and nobody hears of it twice', async () => {
    const { w, issue } = await setup();
    const first = await comment(w.ctx, person(SARA), issue.id, 'Hey @omar', '', 'client-0001');
    const again = await comment(w.ctx, person(SARA), issue.id, 'Hey @omar', '', 'client-0001');
    expect(again.comment.id).toBe(first.comment.id);
    expect(commentsOf(w.ctx, issue.id)).toHaveLength(1);
    expect(w.jobs.notified.filter((n) => n.kind === 'mention')).toHaveLength(1);
    await refused(comment(w.ctx, person(OMAR), issue.id, 'Mine', '', 'client-0001'), 'That comment exists.');
  });
});

describe('mentions of people', () => {
  test('someone on the board is told (an inbox notice and a notify job, no text); their own mention is not', async () => {
    const { w, issue } = await setup();
    await comment(w.ctx, person(SARA), issue.id, 'Hey @omar and @sara, look');
    expect(w.jobs.notified).toMatchObject([{ person: OMAR, kind: 'mention', issue: 'ENG-1', board: 'ENG' }]);
    expect(Object.keys(w.jobs.notified[0] ?? {}).sort()).toEqual(['board', 'issue', 'kind', 'notice', 'person']);
    const box = inbox(w.ctx, OMAR);
    expect(box.items.map((n) => n.kind)).toEqual(['mention', 'invite']); // invite: he was added to ENG
    expect(box.items[0]).toMatchObject({ issue: 'ENG-1', kind: 'mention', by: 'Sara', read: false });
  });

  test('someone not on a team board becomes an invitation its owners answer', async () => {
    const { w, issue } = await setup();
    await comment(w.ctx, person(OMAR), issue.id, '@ada can you look?');
    expect(w.jobs.notified.map((n) => [n.person, n.kind])).toEqual([
      [SARA, 'invite'],
      [SARA, 'reply'], // she follows her issue
    ]);
    expect(inbox(w.ctx, ADA).unread).toBe(0);
  });

  test('followers hear of replies; reading the issue clears its notices only', async () => {
    const { w, board, issue } = await setup();
    const other = await createIssue(w.ctx, person(OMAR), board, { title: 'Other' });
    await comment(w.ctx, person(OMAR), issue.id, 'A note'); // sara follows her own issue
    await comment(w.ctx, person(SARA), other.id, 'A note too'); // omar follows his
    await comment(w.ctx, person(OMAR), other.id, '@sara here');
    expect(inbox(w.ctx, SARA).items.map((n) => [n.issue, n.kind])).toEqual([
      ['ENG-2', 'mention'],
      ['ENG-1', 'reply'],
    ]);
    expect(readInbox(w.ctx, SARA, issue.id)).toBe(1);
    expect(inbox(w.ctx, SARA).unread).toBe(1);
    expect(await needs(w.ctx, SARA)).toMatchObject({ unread: 1, asks: [], failed: [] });
    expect(readInbox(w.ctx, SARA)).toBe(1);
    expect(await needs(w.ctx, SARA)).toMatchObject({ unread: 0 });
  });

  test('Needs you gets each notice whole: the issue, who and what they wrote; one is read, unread or dismissed', async () => {
    const { w, issue } = await setup();
    const said = '## Look\n\n@sara can you check **Safari** on [iOS](https://example.com)?\n\n```\ncode\n```';
    await comment(w.ctx, person(OMAR), issue.id, said);
    const [n] = (await needs(w.ctx, SARA)).notices;
    expect(n).toMatchObject({
      issue: 'ENG-1',
      title: issue.title,
      kind: 'mention',
      actor: { kind: 'person', name: 'Omar', agent: '', companion: '' },
      excerpt: 'Look @sara can you check Safari on iOS?',
      read: false,
    });
    expect(n?.comment).not.toBe('');
    const id = n?.id ?? 0;
    expect(markNotice(w.ctx, SARA, id, true)).toBe(true);
    expect((await needs(w.ctx, SARA)).notices[0]?.read).toBe(true);
    expect(markNotice(w.ctx, SARA, id, false)).toBe(true);
    expect((await needs(w.ctx, SARA)).unread).toBe(1);
    expect(markNotice(w.ctx, OMAR, id, true)).toBe(false); // not his
    expect(dismissNotice(w.ctx, OMAR, id)).toBe(false);
    expect(dismissNotice(w.ctx, SARA, id)).toBe(true);
    expect((await needs(w.ctx, SARA)).notices).toEqual([]);
  });

  test('a long comment is cut to its first words', () => {
    expect(excerptOf('word '.repeat(80))).toHaveLength(160);
    expect(excerptOf('word '.repeat(80)).endsWith('…')).toBe(true);
  });

  test('followers hear when an issue is done or canceled, never the one who moved it', async () => {
    const { w, board, issue } = await setup();
    const statuses = w.ctx.boards.statuses(board.id);
    const type = (t: string) => statuses.find((s) => s.type === t)?.id ?? '';
    await comment(w.ctx, person(OMAR), issue.id, 'On it'); // omar follows now, sara made it
    w.jobs.notified.length = 0;
    await moveIssue(w.ctx, person(OMAR), issue.id, type('started'));
    expect(w.jobs.notified).toEqual([]);
    await moveIssue(w.ctx, person(OMAR), issue.id, type('completed'));
    await moveIssue(w.ctx, person(SARA), issue.id, type('canceled'));
    await moveIssue(w.ctx, person(SARA), issue.id, type('canceled')); // already canceled: nothing new
    expect(w.jobs.notified.map((n) => [n.person, n.kind, n.issue])).toEqual([
      [SARA, 'status', 'ENG-1'],
      [OMAR, 'status', 'ENG-1'],
    ]);
    expect(inbox(w.ctx, SARA).items[0]).toMatchObject({ kind: 'status', canceled: false, by: 'Omar' });
    expect(inbox(w.ctx, OMAR).items[0]).toMatchObject({ kind: 'status', canceled: true, by: 'Sara' });
  });
});

describe('mentions of companions', () => {
  test('a person’s @companion is their own, runs on their own agent with the issue, once granted', async () => {
    const { w, board, issue } = await setup();
    await refused(
      comment(w.ctx, person(SARA), issue.id, '@reviewer please check'),
      'Reviewer can’t see this board yet.',
    );
    await setGrant(w.ctx, person(SARA), board.id, 'sara', 'read');
    const out = await comment(w.ctx, person(SARA), issue.id, '@reviewer please check');
    expect(out.asked).toEqual(['Reviewer']);
    const [call] = w.jobs.calls('runMention');
    expect(call).toMatchObject({ agent: 'sara', issue: issue.id });
    expect(call?.call === 'runMention' && call.input).toMatchObject({
      companion: 'reviewer',
      root: out.comment.id,
      issue: { identifier: 'ENG-1', title: 'Login breaks', url: 'https://hub.example.com/docket/ENG-1' },
      comment: { body: '@reviewer please check', by: { kind: 'person', email: SARA }, byName: 'Sara' },
    });
    expect(mentionsOf(w.ctx, issue.id).map((m) => [m.agent, m.companion, m.state])).toEqual([
      ['sara', 'reviewer', 'queued'],
    ]);
  });

  test('a mention of an agent with no grant offers one tap: as much as the writer’s role allows', async () => {
    const { w, board, issue } = await setup();
    const offerOf = async (email: string, body: string): Promise<unknown> => {
      const error = await comment(w.ctx, person(email), issue.id, body).then(
        () => undefined,
        (e: unknown) => e,
      );
      expect(error).toBeInstanceOf(DocketError);
      return error instanceof DocketError ? error.offer : undefined;
    };
    expect(await offerOf(SARA, '@reviewer please check')).toEqual({
      kind: 'grant',
      board: board.id,
      key: 'ENG',
      agent: 'sara',
      name: 'Reviewer',
      level: 'work',
    });
    await setMember(w.ctx, person(SARA), board.id, OMAR, 'viewer');
    expect(await offerOf(OMAR, '@agent look')).toMatchObject({ agent: 'omar', name: 'omar', level: 'read' });
    expect(commentsOf(w.ctx, issue.id)).toEqual([]); // refused: nothing saved
  });

  test('a teammate’s @reviewer is never yours: omar’s mention runs omar’s', async () => {
    const { w, board, issue } = await setup();
    await setGrant(w.ctx, person(OMAR), board.id, 'omar', 'read');
    await comment(w.ctx, person(OMAR), issue.id, '@reviewer?');
    expect(w.jobs.calls('runMention').map((d) => d.agent)).toEqual(['omar']);
  });

  test('@agent (or the agent’s id) asks the writer’s agent itself', async () => {
    const { w, board, issue } = await setup();
    await setGrant(w.ctx, person(SARA), board.id, 'sara', 'read');
    await comment(w.ctx, person(SARA), issue.id, '@agent what do you think?');
    await comment(w.ctx, person(SARA), issue.id, 'And @sara?'); // her handle: a person, herself, so nothing
    expect(w.jobs.calls('runMention').map((d) => (d.call === 'runMention' ? d.input.companion : '-'))).toEqual([
      undefined,
    ]);
  });

  test('a reply in the companion’s thread goes on with it; agents’ mentions never start runs', async () => {
    const { w, board, issue } = await setup();
    await setGrant(w.ctx, person(SARA), board.id, 'sara', 'read');
    const asked = await comment(w.ctx, person(SARA), issue.id, '@reviewer check');
    await comment(w.ctx, agentWho('sara', SARA, 'reviewer'), issue.id, 'Checked. @sara see', asked.comment.id);
    await comment(w.ctx, person(SARA), issue.id, 'Thanks, and the tests?', asked.comment.id);
    const runs = w.jobs.calls('runMention');
    expect(runs).toHaveLength(2);
    expect(runs[1]?.call === 'runMention' && runs[1].input).toMatchObject({
      companion: 'reviewer',
      root: asked.comment.id,
    });
    expect(inbox(w.ctx, SARA).items.map((n) => n.kind)).toEqual(['mention']); // the companion mentioned her
  });

  test('at most three companions per comment', async () => {
    const { w, board, issue } = await setup();
    w.ctx.companions.setCompanions(
      'sara',
      [],
      ['a1', 'a2', 'a3', 'a4'].map((h) => ({ handle: h, displayName: h, tools: [], bot: '' })),
    );
    await setGrant(w.ctx, person(SARA), board.id, 'sara', 'read');
    const out = await comment(w.ctx, person(SARA), issue.id, '@a1 @a2 @a3 @a4');
    expect(out.asked).toEqual(['a1', 'a2', 'a3']);
  });

  test('the agent’s report: started, then answered with the companion’s reply, and the asker hears of it', async () => {
    const { w, board, issue } = await setup();
    await setGrant(w.ctx, person(SARA), board.id, 'sara', 'read');
    const asked = await comment(w.ctx, person(SARA), issue.id, '@reviewer check');
    const [m] = mentionsOf(w.ctx, issue.id);
    await refused(mentionReport(w.ctx, 'omar', { mentionId: m?.id ?? '', state: 'started' }), 'No mention run');
    await mentionReport(w.ctx, 'sara', { mentionId: m?.id ?? '', state: 'started', thread: 't-1' });
    w.tick();
    const reply = await comment(w.ctx, agentWho('sara', SARA, 'reviewer'), issue.id, 'All good', asked.comment.id);
    w.jobs.notified.length = 0;
    await mentionReport(w.ctx, 'sara', { mentionId: m?.id ?? '', state: 'answered' });
    expect(mentionsOf(w.ctx, issue.id)[0]).toMatchObject({ state: 'answered', thread: 't-1' });
    expect(inbox(w.ctx, SARA).items[0]).toMatchObject({ kind: 'reply', by: 'Reviewer', comment: reply.comment.id });
    await mentionReport(w.ctx, 'sara', { mentionId: m?.id ?? '', state: 'failed', reason: 'late' }); // sent again
    expect(mentionsOf(w.ctx, issue.id)[0]?.state).toBe('answered');
  });

  test('a numbered report that was seen already changes nothing, and a retry starts the numbers again', async () => {
    const { w, board, issue } = await setup();
    await setGrant(w.ctx, person(SARA), board.id, 'sara', 'read');
    await comment(w.ctx, person(SARA), issue.id, '@reviewer check');
    const call = w.jobs.calls('runMention')[0];
    if (!call) throw new Error('no mention call');
    const [m] = mentionsOf(w.ctx, issue.id);
    const id = m?.id ?? '';
    await mentionReport(w.ctx, 'sara', { mentionId: id, seq: 1, state: 'started', thread: 't-1' });
    await mentionReport(w.ctx, 'sara', { mentionId: id, seq: 1, state: 'started', thread: 't-2' }); // sent again
    expect(mentionsOf(w.ctx, issue.id)[0]).toMatchObject({ state: 'started', thread: 't-1' });
    await mentionReport(w.ctx, 'sara', { mentionId: id, seq: 2, state: 'failed', reason: 'usage limit' });
    await retrying(w.ctx, call);
    await mentionReport(w.ctx, 'sara', { mentionId: id, seq: 1, state: 'started', thread: 't-3' });
    expect(mentionsOf(w.ctx, issue.id)[0]).toMatchObject({ state: 'started', thread: 't-3' });
  });

  test('a run that failed says so in the thread, in the companion’s name', async () => {
    const { w, board, issue } = await setup();
    await setGrant(w.ctx, person(SARA), board.id, 'sara', 'read');
    await comment(w.ctx, person(SARA), issue.id, '@reviewer check');
    const [m] = mentionsOf(w.ctx, issue.id);
    await mentionReport(w.ctx, 'sara', { mentionId: m?.id ?? '', state: 'failed', reason: 'usage limit' });
    const last = commentsOf(w.ctx, issue.id).at(-1);
    expect([last?.authorName, last?.body]).toEqual(['Reviewer', '_I could not answer: usage limit._']);
    expect(mentionsOf(w.ctx, issue.id)[0]).toMatchObject({ state: 'failed', reason: 'usage limit' });
  });

  test('a mention its agent never took fails in the thread; a retry asks again', async () => {
    const { w, board, issue } = await setup();
    await setGrant(w.ctx, person(SARA), board.id, 'sara', 'read');
    await comment(w.ctx, person(SARA), issue.id, '@reviewer check');
    const call = w.jobs.calls('runMention')[0];
    if (!call) throw new Error('no mention call');
    await unreached(w.ctx, call, 'sara isn’t reachable right now');
    expect(mentionsOf(w.ctx, issue.id)[0]).toMatchObject({ state: 'failed', reason: 'sara isn’t reachable right now' });
    expect(commentsOf(w.ctx, issue.id).at(-1)?.body).toBe('_I could not answer: sara isn’t reachable right now._');
    await retrying(w.ctx, call);
    expect(mentionsOf(w.ctx, issue.id)[0]?.state).toBe('queued');
  });
});
