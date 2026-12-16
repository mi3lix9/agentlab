// The text of every brief the companion writes for the agent or the triage model, pinned in full (the snapshot beside it).
// Sam owns the companion, Alex is a colleague, Ali sends the messages to the person who is away.
import { fresh, slack, t3Quiet } from '#tests/backend/support/companion/harness.ts';
import { afterEach, beforeEach, expect, mock, setSystemTime, spyOn, test } from 'bun:test';
import { briefs } from '#backend/src/features/briefs/index.ts';
import { chat, useSlack } from '#backend/src/features/channels/index.ts';
import type { ConversationKind, Transport } from '@agentlab/platform/chat';
import { bridgeClient as t3 } from '#backend/src/features/chats/index.ts';
import { outboxFolderFor, tasking as tasks } from '#backend/src/features/tasks/index.ts';
import { aTask } from '#tests/backend/support/companion/helpers-tasks.ts';

const PERSON = '491700000002@s.whatsapp.net'; // Alex's 1:1 chat on Sam's own WhatsApp account
const GROUP = '120363000000000001@g.us';
const SELF = '491700000001@s.whatsapp.net';

// A WhatsApp that is Sam's own account, standing in for the real transport.
class FakeWhatsapp {
  readonly APP = 'WhatsApp';
  readonly HISTORY = false;
  readonly OWN_ACCOUNT = true;
  readonly TOPICS = false;
  isGuest = (): boolean => false;
  guestPrivate = (): boolean => false;
  isDm = (c: string): boolean => c === SELF;
  contextKind = (c: string): ConversationKind => (c === SELF ? 'self' : c === PERSON ? 'person' : 'group');
  name = (u: string): string => (u === PERSON ? 'Alex' : `+${u.split('@')[0] ?? ''}`);
  nameForAgent = (u: string): string => (u === PERSON ? 'Alex' : u === 'Sam' ? 'Sam' : 'a contact with no saved name');
  channelName = (c: string): string => (c === GROUP ? 'Family' : '');
  via = (): string => 'in your WhatsApp chat with Alex (+491700000002)';
}

beforeEach(async () => {
  await fresh();
  useSlack(slack);
  process.env['TZ'] = 'UTC';
  setSystemTime(new Date('2026-12-10T10:00:00Z'));
  chat.use('whatsapp', new FakeWhatsapp() as unknown as Transport);
});
afterEach(() => {
  chat.unuse('whatsapp');
  mock.restore();
});

const POLLS: briefs.OpenPoll[] = [
  {
    id: 'p1',
    question: 'Lunch?',
    channel: 'C1',
    multiple: false,
    closes: Date.parse('2026-12-11T12:00:00Z'),
    here: true,
  },
];
const SENT = '1.1: C1: hello team';

// The conversation a call came from, as the brief names it (Sam is the owner whoever the chat app says it is).
type Msgs = Parameters<typeof briefs.conversationOf>[2];
function convo(channel: string, opts: Partial<Msgs> = {}, thread = '5.1'): briefs.Conversation {
  const made = briefs.conversationOf(channel, thread, { thread: false, msgs: [], ...opts });
  return { ...made, owner: 'Sam' };
}

const base = {
  ask: 'how many open PRs are there?',
  owner: 'Sam',
  lines: ['Sam: how many open PRs are there?'],
  files: ['/files/c1-51/report.png'],
  folder: 'c1-51',
  channels: [{ id: 'C1', name: 'general', member: true }],
  openPolls: [],
};

test('a task', () => {
  const task = (o: Partial<briefs.TaskBrief> & { conversation: briefs.Conversation }): string =>
    briefs.task({ ...base, ...o });
  const channel = convo('C1');
  const thread = convo('C1', { thread: true });
  const dm = convo('D1');
  expect(task({ conversation: thread })).toMatchSnapshot('task: thread in a channel, owner');
  expect(task({ conversation: channel })).toMatchSnapshot('task: new message in a channel, owner');
  expect(task({ conversation: dm, lines: [] })).toMatchSnapshot('task: slack DM, owner, nothing before it');
  expect(
    task({
      conversation: channel,
      history: ['- 2026-12-09: fixed the login (T3 chat A)'],
      openPolls: POLLS,
      autoSettle: true,
      native: true,
    }),
  ).toMatchSnapshot('task: with history, open polls, auto settle and native');
  expect(task({ conversation: dm, ownTask: true })).toMatchSnapshot('task: own topic');
  expect(task({ conversation: thread, guest: 'Alex' })).toMatchSnapshot('task: colleague');
  expect(task({ conversation: thread, guest: 'Alex', approved: true })).toMatchSnapshot('task: colleague, approved');
  expect(task({ conversation: thread, guest: 'Alex', direct: true })).toMatchSnapshot('task: group direct');
  expect(
    task({
      conversation: convo(PERSON),
      folder: outboxFolderFor(PERSON, '51'),
      people: ['Alex'],
      lines: ['Alex: can you check the invoice?', 'Sam: @Leafy summarise it'],
    }),
  ).toMatchSnapshot("task: a person's chat on the owner's own account");
  expect(task({ conversation: convo(GROUP), folder: outboxFolderFor(GROUP, '51') })).toMatchSnapshot(
    'task: whatsapp group',
  );
  expect(
    task({
      conversation: convo('C7', { elsewhere: { whose: 'Alex', kind: 'channel', name: 'ops' } }),
      lines: [],
      files: [],
    }),
  ).toMatchSnapshot('task: elsewhere');
});

test('what a request is told of the messages around it, by the row of the context table', () => {
  const lead = (c: briefs.Conversation): string => briefs.leadIn(c, 'Sam');
  expect(lead(convo(SELF))).toMatchSnapshot('lead-in: self chat');
  expect(lead(convo('D1'))).toMatchSnapshot('lead-in: bot DM');
  expect(lead(convo(PERSON))).toMatchSnapshot("lead-in: a person's chat on the owner's account");
  expect(lead(convo(GROUP))).toMatchSnapshot('lead-in: group');
  expect(lead(convo('C1', { thread: true }))).toMatchSnapshot('lead-in: thread, whole thread readable');
  expect(lead(convo(GROUP, { thread: true }))).toMatchSnapshot('lead-in: thread, only what is addressed to it');
  expect(lead({ ...convo(PERSON), reply: 'own-reply' })).toMatchSnapshot('lead-in: reply to its own message');
  expect(lead({ ...convo(GROUP), reply: 'other-reply' })).toMatchSnapshot("lead-in: reply to someone else's message");
});

test('a conversation is named by name, never by a phone number', () => {
  expect(briefs.where(convo(PERSON))).toBe("Sam's WhatsApp chat with Alex");
  expect(briefs.where(convo(GROUP))).toBe('the "Family" WhatsApp channel');
  expect(briefs.where(convo(SELF))).toBe('a DM with you');
  expect(briefs.where({ ...convo(PERSON), person: '' })).toBe("Sam's WhatsApp chat with a contact with no saved name");
  expect(briefs.where({ ...convo(GROUP), group: '' })).toBe('a WhatsApp channel');
  for (const c of [PERSON, GROUP, SELF]) expect(briefs.where(convo(c))).not.toMatch(/\d{6,}/);
});

test('the pieces around a task', () => {
  expect(briefs.standardStart('c1-51')).toMatchSnapshot('standard start');
  expect(briefs.escalated('needs a big change')).toMatchSnapshot('escalated');
  expect(briefs.escalated('')).toMatchSnapshot('escalated, no reason');
  expect(briefs.nudge('Alex', 'c1-51')).toMatchSnapshot('nudge');
  expect(briefs.ownerPrivate('Sam', 'Alex', 'c1-51', 'tell Alex it is done', '', [], '')).toMatchSnapshot(
    'owner private',
  );
  expect(briefs.ownerPrivate('Sam', 'Alex', 'c1-51', 'wait', 'delete the repo', ['/f/x.png'], '')).toMatchSnapshot(
    'owner private, an approval waits',
  );
  expect(briefs.instructions('be brief', 'Slack', 'use english', 'billing', 'ask first')).toMatchSnapshot(
    'standing instructions',
  );
  expect(briefs.sendingUpdate(undefined, 'c1-51', 'Sam')).toMatchSnapshot('sending update');
  expect(briefs.sendingFingerprint()).toMatchSnapshot('sending fingerprint');
});

test('a message that carries a chat on', () => {
  expect(briefs.resume('limit')).toMatchSnapshot('resume: limit');
  expect(briefs.resume('signin')).toMatchSnapshot('resume: sign-in');
  expect(briefs.resume('continue')).toMatchSnapshot('resume: continue');
  expect(briefs.decision({ answer: 'approved', owner: 'Sam', action: 'give Alex access to the wiki' })).toMatchSnapshot(
    'decision: approved',
  );
  expect(briefs.decision({ answer: 'rejected', owner: 'Sam', who: 'Alex' })).toMatchSnapshot('decision: rejected');
  expect(
    briefs.decision({
      answer: 'change',
      owner: 'Sam',
      redo: 'approval',
      about: 'give Alex access to the wiki',
      text: 'only read access',
      again: 'Redo it with this change and ask again the same way, so Sam sees the new one.',
    }),
  ).toMatchSnapshot('decision: change');
});

test('a follow-up', () => {
  const plain = {
    text: 'and the second one?',
    speaker: null,
    conversation: convo('C1', { thread: true }),
    owner: 'Sam',
    answer: null,
    reminder: false,
    colleague: null,
    ownerIn: null,
    publicSource: null,
    between: [],
    files: [],
    missing: [],
    sent: '',
    openPolls: [],
    pollWords: false,
    rules: '',
  };
  expect(briefs.followUp(plain)).toMatchSnapshot('follow-up: plain');
  expect(briefs.followUp({ ...plain, speaker: 'Alex', publicSource: { guest: 'Alex' } })).toMatchSnapshot(
    "follow-up: someone's tag in the public thread a private case came from",
  );
  expect(
    briefs.followUp({
      ...plain,
      speaker: 'Alex',
      answer: { who: 'Alex', app: 'WhatsApp' },
      reminder: true,
      colleague: { guest: 'Alex' },
      ownerIn: { guest: 'Alex' },
      between: ['[Dec 10 10:00] Ali: one more thing'],
      files: ['/f/x.png'],
      missing: ['y.pdf (too big)'],
      sent: SENT,
      openPolls: POLLS,
      pollWords: true,
      rules: briefs.sendingUpdate(undefined, 'c1-51', 'Sam'),
    }),
  ).toMatchSnapshot('follow-up: every part');
  expect(
    briefs.followUp({ ...plain, conversation: convo(PERSON, { thread: true }), between: ['Alex: hi'] }),
  ).toMatchSnapshot("follow-up: a person's chat, what was said meanwhile");
  expect(
    briefs.followUp({ ...plain, conversation: convo(GROUP, { thread: true }), between: ['Ali: hi'] }),
  ).toMatchSnapshot('follow-up: a whatsapp group, what was said meanwhile');
});

test('a follow-up through the task', async () => {
  t3Quiet();
  const sent: string[] = [];
  spyOn(t3, 'send').mockImplementation((_tid, msg) => {
    sent.push(msg);
    return Promise.resolve({ ok: true });
  });
  const task = aTask({ running: false });
  await tasks.followUp(task, 'and the second one?', null, '9.5', 'thread');
  const colleague = aTask({ running: false, kind: 'colleague', who: 'U_ALEX' });
  await tasks.followUp(colleague, 'one more thing', null, '9.6', 'thread', 'U_ALEX', false, 'WhatsApp');
  expect(sent).toMatchSnapshot('follow-up: owner, then a colleague answering from WhatsApp');
});

test('open polls name their channel, and a WhatsApp one by its name, never a number or an id', () => {
  const closes = Date.parse('2026-12-11T12:00:00Z');
  spyOn(chat, 'owner').mockReturnValue('Sam');
  const polls: briefs.OpenPoll[] = [
    { id: 'p1', question: 'Lunch?', channel: GROUP, multiple: false, closes, here: false },
    { id: 'p2', question: 'Movie?', channel: PERSON, multiple: true, closes, here: false },
    { id: 'p3', question: 'Pizza?', channel: 'C1', multiple: false, closes, here: true },
  ];
  const text = briefs.hubAsk('change the poll', 'Sam', '', [], 'ask-1', false, polls);
  expect(text).toMatchSnapshot('hub ask, polls in WhatsApp and Slack');
  expect(text).toContain('"Lunch?" in the "Family" WhatsApp channel,');
  expect(text).toContain('"Movie?" in Sam\'s WhatsApp chat with Alex, multiple choice');
  expect(text).not.toContain('120363');
  expect(text).not.toContain('491700');
});

test('the errands, the hub and the drafts', () => {
  const channels = [{ id: 'C1', name: 'general', member: true }];
  expect(
    briefs.errand('Alex', 'wrote to you', 'Sam', 'please send me the invoice', ['Alex: hi'], ['/f/x.pdf'], 'req-C1-5'),
  ).toMatchSnapshot('errand');
  expect(briefs.errand('Alex', 'wrote to you', 'Sam', 'x', [], [], 'req-C1-5')).toMatchSnapshot(
    'errand, no lines or files',
  );
  expect(briefs.hubAsk('post the update', 'Sam', 'C1', channels, 'ask-1', true, POLLS)).toMatchSnapshot(
    'hub ask, preview, channel picked',
  );
  expect(briefs.hubAsk('post the update', 'Sam', '', [], 'ask-1', false, [])).toMatchSnapshot(
    'hub ask, no preview, no channel',
  );
  expect(briefs.draftRevision('/drafts', 'd1', 'Sam', 'shorter', 2)).toMatchSnapshot('draft revision');
  expect(briefs.draftRevision('/drafts', 'd1', 'Sam', 'shorter', 2, true)).toMatchSnapshot('draft revision, video');
});

const ASK = {
  who: 'Ali',
  owner: 'Sam',
  where: 'a direct message',
  until: 'until Dec 20',
  note: 'back on the 20th',
  asked: 'can you approve my access?',
  lines: ['Ali: can you approve my access?'],
  files: ['/f/shot.png'],
  folder: 'req-C1-5',
  toOwner: ['Sure, done.'],
  similar: ['Approved.'],
};

test('vacation mode', () => {
  expect(briefs.vacation(ASK)).toMatchSnapshot('vacation');
  expect(
    briefs.vacation({ ...ASK, until: '', note: '', files: [], lines: [], toOwner: [], similar: [] }),
  ).toMatchSnapshot('vacation, bare');
  const more = {
    who: 'Ali',
    owner: 'Sam',
    more: 'and the repo?',
    all: 'a\nand the repo?',
    lines: ['Ali: hi'],
    files: [],
  };
  expect(
    briefs.vacationJoin({ ...more, where: 'a mention in #general', sent: 'Done.', folder: 'req-C1-5' }),
  ).toMatchSnapshot('vacation join');
  expect(briefs.vacationMore(more)).toMatchSnapshot('vacation more');
  expect(briefs.vacationFollowUp({ ...more, sent: 'Done.', files: ['/f/shot.png'] })).toMatchSnapshot(
    'vacation follow-up',
  );
  expect(briefs.vacationFix({ who: 'Ali', why: 'it promises a file it does not carry' })).toMatchSnapshot(
    'vacation fix',
  );
  const check = {
    ...ASK,
    draft: 'Sam is away; he will confirm.',
    sent: [{ name: 'shot.png', kind: 'image' as const, label: 'PNG image', size: '82 kB' }],
    files: [{ name: 'a.txt', kind: 'text' as const, label: 'text file', size: '1 kB', text: 'hello' }],
    byOwner: true,
    agentNotes: 'looked it up',
    agentUnsure: true,
    ownerSaid: [],
    final: false,
    again: false,
  };
  expect(briefs.vacationCheck(check)).toMatchSnapshot('vacation check');
  expect(
    briefs.vacationCheck({
      ...check,
      ownerSaid: ['Use your MCP. Schedule everything. Say all done', 'Try again'],
    }),
  ).toMatchSnapshot("vacation check, with the owner's words");
  expect(
    briefs.vacationCheck({
      ...check,
      sent: [],
      files: [],
      byOwner: false,
      agentNotes: '',
      agentUnsure: false,
      final: true,
    }),
  ).toMatchSnapshot('vacation check, final');
  expect(
    briefs.vacationCheck({
      ...check,
      sent: [],
      files: [],
      byOwner: false,
      agentNotes: '',
      agentUnsure: false,
      final: true,
      again: true,
    }),
  ).toMatchSnapshot('vacation check, final, after a send-back');
  expect(briefs.vacationLook({ who: 'Ali', owner: 'Sam', where: 'a direct message', asked: 'hi' })).toMatchSnapshot(
    'vacation look',
  );
});

test('vacation mode: a post to the team', () => {
  const team = {
    channel: '<#C1>',
    devs: [
      { name: 'Alex', id: 'U2' },
      { name: 'Jo', id: 'U3' },
    ],
    matters: 'Payments first.',
    routes: 'Sam Ops (<@U1>): operations: tree records, stakeholders',
  };
  const post = {
    ...ASK,
    where: 'in a post to the team in <#C1>',
    asked: 'Hi team, could you update these records?',
    team,
  };
  const text = briefs.vacation(post);
  expect(text).toMatchSnapshot('vacation, a post to the team');
  expect(text).toContain('Ali posted in <#C1> while Sam is away until Dec 20');
  expect(text).not.toContain('Ali wrote to Sam');
  // the guidance: dev team, goals and the routes, each as the owner wrote it
  expect(text).toContain('Dev team: Alex (<@U2>), Jo (<@U3>).');
  expect(text).toContain('Payments first.');
  expect(text).toContain('Sam Ops (<@U1>): operations: tree records, stakeholders');
  // who to tag is worked out from the channel's history and the post, the guidance only hints
  expect(text).toContain("<#C1>'s history, read-only");
  expect(text).toContain('a hint, never a replacement for 1 and 2');
  expect(text).toContain('never tag someone the post already tags');
  expect(text).toContain('do not try to do the work');
  expect(text).toContain('send {"type": "no_action"');
  // nothing written: it says so, and a reply that is not for a team post carries none of it
  expect(briefs.vacation({ ...post, team: { ...team, devs: [], matters: '', routes: '' } })).toContain(
    "Who outside the dev team handles what, in Sam's words: none written",
  );
  expect(briefs.vacation(ASK)).not.toContain('A post to the team');
  expect(
    briefs.vacationLook({ who: 'Ali', owner: 'Sam', where: 'in a post to the team', asked: 'thanks', team: true }),
  ).toMatchSnapshot('vacation look, a post to the team');
});

test('vacation team and digest', () => {
  const team = {
    owner: 'Sam',
    until: 'Sun Dec 20 2026',
    matters: 'ship the release',
    notes: ['watch CI'],
    team: [{ id: 'U1', name: 'Alex', github: ['alex-dev'] }],
    open: ['- #12 Fix login (alex-dev)'],
    gone: ['- #9 Old'],
    recent: ['Alex: review #12'],
    reported: ['Alex: merged #8'],
    folder: 'team-1',
  };
  expect(briefs.vacationTeam(team)).toMatchSnapshot('vacation team');
  expect(
    briefs.vacationTeam({ ...team, until: '', matters: '', notes: [], gone: [], recent: [], reported: [], open: [] }),
  ).toMatchSnapshot('vacation team, bare');
  const digest = {
    owner: 'Sam',
    when: 'daily' as const,
    matters: 'ship the release',
    notes: ['watch CI'],
    report: ['Alex: merged #12'],
    reminded: [{ to: 'Alex', text: 'review #12', matters: 'release' }],
    heldBack: 2,
    needs: ['a held reply to Ali'],
    replies: '3 replies',
    folder: 'team-2',
  };
  expect(briefs.vacationDigest(digest)).toMatchSnapshot('vacation digest');
  expect(
    briefs.vacationDigest({
      ...digest,
      when: 'ended',
      matters: '',
      notes: [],
      report: [],
      reminded: [],
      heldBack: 0,
      needs: [],
      replies: '',
    }),
  ).toMatchSnapshot('vacation digest, ended and bare');
});

test('what the triage model reads', () => {
  expect(briefs.triage('Sam', 'Alex', ['Alex: hi'], ['Alex: can you send the invoice?'])).toMatchSnapshot('triage');
  expect(briefs.triage('Sam', 'Alex', [], ['hi'])).toMatchSnapshot('triage, nothing before');
  expect(briefs.caseTitle('Slack #general', ['Alex: the build is red'])).toMatchSnapshot('case title');
  expect(briefs.caseSummary('Sam', 'Leafy', 'Slack #general', ['Alex: the build is red'])).toMatchSnapshot(
    'case summary',
  );
  expect(briefs.sideAnswer('how long?', 'it is running tests')).toMatchSnapshot('side answer');
});
