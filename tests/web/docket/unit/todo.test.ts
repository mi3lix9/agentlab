import type { IssueCard as DocketCard, Status as DocketStatus } from '@agentlab/core/docket';
import { addDays, ymd } from '@/features/docket/utils/docket';
import {
  canHandOff,
  dueHint,
  handOff,
  handOffAll,
  isTodo,
  todoLine,
  todoSection,
  todoSections,
} from '@/features/docket/utils/todo';
import { timeOfDay } from '@/shared/utils/format';

const ME = { email: 'me@example.com', agents: ['mine'] };
const me = { kind: 'person' as const, email: ME.email };
const sam = { kind: 'person' as const, email: 'sam@example.com' };
const myAgent = { kind: 'agent' as const, agent: 'mine' };

const card = (over: Partial<DocketCard>): DocketCard => ({
  id: 'c1',
  board: 'b1',
  number: 1,
  identifier: 'ENG-1',
  title: 'Fix the login',
  status: 'ready',
  position: 1,
  priority: 0,
  labels: [],
  project: '',
  assignee: null,
  assigneeName: '',
  estimate: null,
  due: '',
  parent: '',
  children: [0, 0],
  comments: 0,
  blocked: false,
  waitingOn: [],
  closed: false,
  duplicateOf: '',
  cycle: null,
  milestone: null,
  links: 0,
  linearAssignee: null,
  mine: false,
  creator: me,
  stage: null,
  halt: null,
  resume: '',
  ask: null,
  pr: null,
  note: '',
  wait: null,
  ran: null,
  picked: '',
  waitsOn: '',
  linear: { key: '', url: '', synced: '' },
  archived: false,
  created: 0,
  updated: 0,
  entered: 0,
  ...over,
});

const status = (id: string, type: DocketStatus['type'], role: DocketStatus['role']): DocketStatus => ({
  id,
  name: id.charAt(0).toUpperCase() + id.slice(1),
  type,
  color: '#bec2c8',
  position: 0,
  role,
  linear: '',
});

const STATUSES = [
  status('backlog', 'backlog', 'backlog'),
  status('ready', 'unstarted', 'ready'),
  status('working', 'started', 'working'),
  status('review', 'started', 'review'),
  status('done', 'completed', 'done'),
  status('canceled', 'canceled', 'canceled'),
];
const S = Object.fromEntries(STATUSES.map((s) => [s.id, s]));
const NOW = 1_800_000_000_000;
const TODAY = ymd(new Date(NOW));
const pr = { repo: 'example/app', number: 42, url: 'https://github.com/example/app/pull/42' };

describe('the To do ring and line', () => {
  it('spins while an agent works it, its line the run’s live step', () => {
    const c = card({ assignee: myAgent, status: 'working', stage: 'working', note: 'Checking 4 places · 6 people' });
    expect(todoLine(c, S.working, NOW)).toEqual({
      ring: 'working',
      lead: '',
      rest: 'Checking 4 places · 6 people',
      tone: '',
    });
    // no step reported yet: the stage, and its PR once there is one
    expect(todoLine(card({ stage: 'reviewing', pr }), S.review, NOW).rest).toBe('In review · PR #42');
  });

  it('says a queued run waits for its agent, and names the attempt only from a retry on', () => {
    const queued = card({ assignee: myAgent, assigneeName: 'Mine', stage: 'queued', note: 'attempt 1' });
    expect(todoLine(queued, S.ready, NOW)).toMatchObject({
      ring: 'working',
      rest: 'Queued · waiting for Mine to start it',
    });
    expect(todoLine({ ...queued, note: 'attempt 2' }, S.ready, NOW).rest).toBe('Queued · attempt 2');
    expect(todoLine({ ...queued, note: 'Mine already runs 2' }, S.ready, NOW).rest).toBe('Mine already runs 2');
  });

  it('says what holds a queued run, with when it starts, its ring still while it waits', () => {
    const queued = card({ assignee: myAgent, assigneeName: 'Mine', stage: 'queued', note: 'attempt 1' });
    const soon = NOW + 2 * 3_600_000;
    const usage = todoLine({ ...queued, wait: { why: 'usage', until: soon, ahead: 0 } }, S.working, NOW);
    expect(usage).toMatchObject({ ring: 'started', rest: `Waiting for usage · starts ${timeOfDay(soon)}` });
    const slot = todoLine({ ...queued, wait: { why: 'slot', until: 0, ahead: 2 } }, S.working, NOW);
    expect(slot).toMatchObject({ ring: 'started', rest: 'Waiting for a free slot · 2 runs ahead' });
    const away = todoLine({ ...queued, wait: { why: 'agent', until: 0, ahead: 0 } }, S.working, NOW);
    expect(away).toMatchObject({ ring: 'started', rest: 'Waiting for Mine to come back online' });
  });

  it('shows a queued run nothing holds as not started, with when it was queued', () => {
    const stuck = card({
      assignee: myAgent,
      stage: 'queued',
      note: 'attempt 1',
      waitsOn: 'stuck',
      ran: NOW - 12 * 60_000,
    });
    expect(todoLine(stuck, S.working, NOW)).toEqual({
      ring: 'stuck',
      lead: 'Hasn’t started',
      rest: 'queued 12 min ago',
      tone: 'bad',
    });
  });

  it('says how many start before one waiting in Ready for a free slot', () => {
    const handed = card({ assignee: myAgent, assigneeName: 'Mine', note: 'It starts when a run of its agent ends.' });
    expect(todoLine({ ...handed, wait: { why: 'slot', until: 0, ahead: 0 } }, S.ready, NOW)).toMatchObject({
      ring: 'started',
      rest: 'Waiting for a free slot · next in line',
    });
  });

  it('starts spinning once handed to an agent in Ready, or waits with the reason it was given', () => {
    const handed = card({ assignee: myAgent, assigneeName: 'Mine' });
    expect(todoLine(handed, S.ready, NOW)).toMatchObject({ ring: 'working', rest: 'Starting · Mine' });
    expect(todoLine({ ...handed, note: 'Mine already runs 2' }, S.ready, NOW)).toMatchObject({
      ring: 'started',
      rest: 'Mine already runs 2',
    });
  });

  it('says what it needs from the person, in amber', () => {
    const plan = card({
      waitsOn: 'you',
      stage: 'planning',
      ask: { kind: 'plan', text: '1. A', at: 1, to: ME.email, mergeAt: 0 },
    });
    expect(todoLine(plan, S.working, NOW)).toEqual({
      ring: 'you',
      lead: 'Needs you',
      rest: 'approve the plan',
      tone: 'warn',
    });
    const merge = card({
      waitsOn: 'you',
      stage: 'reviewing',
      pr,
      ask: { kind: 'merge', text: '', at: 1, to: '', mergeAt: 0 },
    });
    expect(todoLine(merge, S.review, NOW).rest).toBe('OK the merge · PR #42');
    const question = card({
      waitsOn: 'you',
      stage: 'working',
      ask: { kind: 'question', text: 'Which repo?\nmore', at: 1, to: '', mergeAt: 0 },
    });
    expect(todoLine(question, S.working, NOW).rest).toBe('Which repo?');
    const stalled = card({
      waitsOn: 'you',
      stage: 'working',
      ask: { kind: 'stalled', text: '', at: 1, to: '', mergeAt: 0 },
    });
    expect(todoLine(stalled, S.working, NOW).rest).toBe('its chat went quiet');
    expect(todoLine(card({ waitsOn: 'you', stage: 'merge_ok', pr }), S.review, NOW).rest).toBe(
      'merge it on GitHub · PR #42',
    );
  });

  it('marks a failed run or call in red', () => {
    expect(todoLine(card({ stage: 'failed', waitsOn: 'stuck', note: 'Tests failed' }), S.working, NOW)).toEqual({
      ring: 'stuck',
      lead: 'Failed',
      rest: 'Tests failed',
      tone: 'bad',
    });
    const stuck = card({ stage: 'stopping', waitsOn: 'stuck', halt: { state: 'stuck', why: 'denied' } });
    expect(todoLine(stuck, S.working, NOW)).toEqual({
      ring: 'stuck',
      lead: 'Stuck',
      rest: 'Still running in T3 — couldn’t stop it',
      tone: 'bad',
    });
    // never Stopped or Failed before T3 was seen to stop its chat
    const stopping = card({ stage: 'stopping', halt: { state: 'confirming', why: '' } });
    expect(todoLine(stopping, S.working, NOW)).toEqual({
      ring: 'working',
      lead: 'Stopping…',
      rest: 'Stop sent — waiting for T3 to confirm.',
      tone: '',
    });
    const failing = card({ stage: 'failed', waitsOn: 'stuck', halt: { state: 'requesting', why: '' } });
    expect(todoLine(failing, S.working, NOW)).toEqual({
      ring: 'stuck',
      lead: 'Failing…',
      rest: 'Sending T3 the stop…',
      tone: 'bad',
    });
    const job = { title: 'startRun on mine', failedReason: 'mine is not reachable', state: 'failed' as const };
    expect(todoLine(card({ assignee: myAgent }), S.ready, NOW, job)).toMatchObject({
      ring: 'stuck',
      rest: 'mine is not reachable',
    });
  });

  it('leads a closed issue with how it ended: merged with its PR, done, or canceled', () => {
    const entered = NOW - 3 * 3_600_000;
    expect(todoLine(card({ stage: 'merged', pr, entered }), S.done, NOW)).toEqual({
      ring: 'done',
      lead: 'Merged',
      rest: 'PR #42 · 3 h ago',
      tone: '',
    });
    expect(todoLine(card({ entered }), S.done, NOW)).toMatchObject({ ring: 'done', lead: 'Done', rest: '3 h ago' });
    expect(todoLine(card({ entered }), S.canceled, NOW)).toMatchObject({ ring: 'canceled', lead: 'Canceled' });
  });

  it('gives a plain row its due hint and identifier; a started one its status', () => {
    expect(todoLine(card({}), S.ready, NOW)).toEqual({ ring: 'open', lead: '', rest: 'ENG-1', tone: '' });
    expect(todoLine(card({ due: addDays(TODAY, 1) }), S.ready, NOW).rest).toBe('By tomorrow · ENG-1');
    expect(todoLine(card({ due: addDays(TODAY, -1) }), S.ready, NOW).tone).toBe('bad');
    expect(todoLine(card({ assignee: me }), S.working, NOW)).toMatchObject({
      ring: 'started',
      rest: 'Working · ENG-1',
    });
  });

  it('hints when it is due', () => {
    expect(dueHint('', TODAY)).toBe('');
    expect(dueHint(TODAY, TODAY)).toBe('Due today');
    expect(dueHint(addDays(TODAY, 1), TODAY)).toBe('By tomorrow');
    expect(dueHint(addDays(TODAY, 3), TODAY)).toMatch(/^By [A-Z][a-z]{2}$/);
    expect(dueHint(addDays(TODAY, 30), TODAY)).toMatch(/^By [A-Z][a-z]{2} \d{1,2}$/);
    expect(dueHint(addDays(TODAY, -2), TODAY)).toMatch(/^Overdue · /);
  });
});

describe('the To do sections', () => {
  it('puts each card in its section: Needs you over its status, a run In progress', () => {
    expect(todoSection(card({ waitsOn: 'you' }), S.working, false)).toBe('you');
    expect(todoSection(card({}), S.ready, true)).toBe('you');
    expect(todoSection(card({ stage: 'working' }), S.ready, false)).toBe('progress');
    expect(todoSection(card({ assignee: myAgent }), S.ready, false)).toBe('progress');
    expect(todoSection(card({}), S.ready, false)).toBe('todo');
    expect(todoSection(card({}), S.backlog, false)).toBe('backlog');
    expect(todoSection(card({ waitsOn: 'stuck' }), S.done, false)).toBe('done');
  });

  it('shows the person’s own, their agents’, no one’s and what waits on them; not someone else’s', () => {
    expect(isTodo(card({}), ME)).toBe(true);
    expect(isTodo(card({ assignee: myAgent }), ME)).toBe(true);
    expect(isTodo(card({ assignee: sam }), ME)).toBe(false);
    expect(isTodo(card({ assignee: { kind: 'agent', agent: 'other' }, waitsOn: 'you' }), ME)).toBe(true);
  });

  it('orders the sections, leaves out empty ones and Done past the last days', () => {
    const cards = [
      card({ id: 'later', status: 'backlog' }),
      card({ id: 'soon', status: 'ready', due: addDays(TODAY, 1) }),
      card({ id: 'plain', status: 'ready', priority: 1 }),
      card({ id: 'asks', status: 'working', waitsOn: 'you', stage: 'planning' }),
      card({ id: 'runs', status: 'working', stage: 'working', assignee: myAgent }),
      card({ id: 'old', status: 'done', entered: NOW - 30 * 86_400_000 }),
      card({ id: 'new', status: 'done', entered: NOW - 3_600_000 }),
      card({ id: 'sams', status: 'ready', assignee: sam }),
    ];
    const got = todoSections(cards, STATUSES, ME, new Set(), NOW);
    expect(got.map((s) => [s.key, s.cards.map((c) => c.id)])).toEqual([
      ['you', ['asks']],
      ['progress', ['runs']],
      ['todo', ['soon', 'plain']],
      ['backlog', ['later']],
      ['done', ['new']],
    ]);
    expect(got.map((s) => s.title)).toEqual(['Needs you', 'In progress', 'To do', 'Backlog', 'Done']);
    expect(got[1]?.status?.id).toBe('working');
  });
});

describe('the hand-off to the person’s agent', () => {
  const d = {
    me: { ...ME, handle: 'me', name: 'Me' },
    statuses: STATUSES,
    assignable: [
      { assignee: me, name: 'Me', handle: 'me', owner: ME.email },
      { assignee: myAgent, name: 'Mine', handle: 'mine', owner: ME.email },
    ],
  };

  it('gives it to their agent, from Backlog into Ready so it starts', () => {
    expect(handOff(card({ status: 'ready' }), d)).toEqual({ assignee: myAgent });
    expect(handOff(card({ status: 'backlog' }), d)).toEqual({ assignee: myAgent, status: 'ready' });
    expect(handOff(card({ status: 'working' }), d)).toEqual({ assignee: myAgent });
  });

  it('hands several over in as few changes as it takes', () => {
    const cards = [
      card({ id: 'a', status: 'backlog' }),
      card({ id: 'b', status: 'ready' }),
      card({ id: 'c', status: 'backlog' }),
    ];
    expect(handOffAll(cards, d)).toEqual([
      { ids: ['a', 'c'], values: { assignee: myAgent, status: 'ready' } },
      { ids: ['b'], values: { assignee: myAgent } },
    ]);
  });

  it('is not there for someone with no agent on the board', () => {
    expect(handOff(card({}), { ...d, assignable: d.assignable.slice(0, 1) })).toBeNull();
    expect(handOff(card({}), { ...d, me: { ...d.me, agents: [] } })).toBeNull();
  });

  it('is offered on an open issue not on an agent yet', () => {
    expect(canHandOff(card({}), S.ready)).toBe(true);
    expect(canHandOff(card({ assignee: me }), S.backlog)).toBe(true);
    expect(canHandOff(card({ assignee: myAgent }), S.ready)).toBe(false);
    expect(canHandOff(card({}), S.done)).toBe(false);
  });
});
