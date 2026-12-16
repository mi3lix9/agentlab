import type {
  Board as DocketBoard,
  BoardSummary as DocketBoardSummary,
  IssueCard as DocketCard,
  Status as DocketStatus,
} from '@agentlab/core/docket';
import { isDocketFile } from '@/shared/utils/markdown';
import {
  shownFileUrl,
  withOlder,
  homeBoard,
  addDays,
  ageIn,
  beforeIn,
  bulkShown,
  haltLine,
  haltWhy,
  RESUME_LABEL,
  runHeld,
  runLabel,
  runNote,
  waitLine,
  labelChange,
  MINE,
  sameFilters,
  savedFilters,
  sharedLabels,
  stopsRuns,
  targetsOf,
  viewFilters,
  columnCards,
  dueState,
  filtersOn,
  findCard,
  groupCards,
  historyLine,
  insertMention,
  matches,
  matchMentions,
  headerCounts,
  headerLine,
  mentionables,
  mentionQuery,
  moveCard,
  movedIn,
  nextWeek,
  NO_FILTERS,
  orderStatuses,
  placeOf,
  RELATION_LABEL,
  stageTone,
  statusMark,
  stepFocus,
  stepOf,
} from '@/features/docket/utils/docket';
import { clock, upcoming } from '@/shared/utils/format';

const ME = { email: 'casey@example.com', agents: ['admin'] };
const casey = { kind: 'person' as const, email: ME.email };
const sam = { kind: 'person' as const, email: 'sam@example.com' };

const card = (over: Partial<DocketCard>): DocketCard => ({
  id: 'c1',
  board: 'b1',
  number: 1,
  identifier: 'ADM-1',
  title: 'Fix the login',
  status: 'ready',
  position: 1,
  priority: 0,
  labels: [],
  project: 'app',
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
  creator: casey,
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

const status = (
  id: string,
  type: DocketStatus['type'],
  position = 0,
  role: DocketStatus['role'] = null,
): DocketStatus => ({
  id,
  name: id.charAt(0).toUpperCase() + id.slice(1),
  type,
  color: '#bec2c8',
  position,
  role,
  linear: '',
});

const STATUSES = [
  status('done', 'completed', 0, 'done'),
  status('review', 'started', 1, 'review'),
  status('working', 'started', 0, 'working'),
  status('backlog', 'backlog', 0, 'backlog'),
  status('canceled', 'canceled', 0, 'canceled'),
  status('ready', 'unstarted', 0, 'ready'),
];

describe('docket', () => {
  it('opens the last board, else your private one, else one you can edit, never a read-only one first', () => {
    const counts = { open: 0, ready: 0, working: 0, review: 0, waiting: 0 };
    const board = (
      key: string,
      kind: DocketBoardSummary['kind'],
      role: DocketBoardSummary['role'],
    ): DocketBoardSummary => ({
      id: key,
      key,
      name: key,
      kind,
      role,
      counts,
      linear: false,
      members: 1,
    });
    const boards = [board('ART', 'team', 'viewer'), board('ENG', 'team', 'member'), board('ME', 'private', 'owner')];
    expect(homeBoard(boards, 'ENG')?.key).toBe('ENG');
    expect(homeBoard(boards, '')?.key).toBe('ME');
    expect(homeBoard(boards, 'GONE')?.key).toBe('ME');
    expect(homeBoard(boards.slice(0, 2), '')?.key).toBe('ENG');
    expect(homeBoard(boards.slice(0, 1), '')?.key).toBe('ART');
    expect(homeBoard([], '')).toBeUndefined();
  });

  it('orders statuses by type, then position, and marks each by its type', () => {
    expect(orderStatuses(STATUSES).map((s) => s.id)).toEqual([
      'backlog',
      'ready',
      'working',
      'review',
      'done',
      'canceled',
    ]);
    expect(statusMark(status('x', 'backlog'))).toEqual({ shape: 'dashed', fill: 0 });
    expect(statusMark(status('x', 'unstarted'))).toEqual({ shape: 'empty', fill: 0 });
    expect(statusMark(status('x', 'started', 0, 'working'))).toEqual({ shape: 'pie', fill: 0.5 });
    expect(statusMark(status('x', 'started', 0, 'review'))).toEqual({ shape: 'pie', fill: 0.75 });
    expect(statusMark(status('x', 'completed'))).toEqual({ shape: 'check', fill: 1 });
    expect(statusMark(status('x', 'canceled'))).toEqual({ shape: 'cross', fill: 1 });
  });

  it('moves a card between its new neighbours, or to the end, as the agent places it', () => {
    const board = [
      card({ id: 'a', position: 1 }),
      card({ id: 'b', position: 2 }),
      card({ id: 'c', position: 3 }),
      card({ id: 'w', status: 'working', position: 1, entered: 5 }),
    ];
    const ids = (cs: DocketCard[], s: string) => columnCards(cs, s).map((c) => c.id);
    expect(ids(moveCard(board, 'c', 'ready', 'a', 100), 'ready')).toEqual(['c', 'a', 'b']);
    expect(ids(moveCard(board, 'a', 'ready', 'c', 100), 'ready')).toEqual(['b', 'a', 'c']);
    expect(ids(moveCard(board, 'a', 'ready', null, 100), 'ready')).toEqual(['b', 'c', 'a']);
    const moved = moveCard(board, 'b', 'working', 'w', 100);
    expect(ids(moved, 'working')).toEqual(['b', 'w']);
    expect(moved.find((c) => c.id === 'b')?.entered).toBe(100); // a new status restarts its age
    expect(moveCard(board, 'a', 'ready', 'c', 100).find((c) => c.id === 'a')?.entered).toBe(0);
  });

  it('remembers where a card was, so a move can be undone', () => {
    const board = [card({ id: 'a', position: 1 }), card({ id: 'b', position: 2 })];
    expect(placeOf(board, 'a')).toEqual({ status: 'ready', before: 'b' });
    expect(placeOf(board, 'b')).toEqual({ status: 'ready', before: null });
    expect(placeOf(board, 'x')).toBeNull();
    expect(beforeIn(['b', 'a', 'c'], 'a')).toBe('c');
    expect(beforeIn(['b', 'a', 'c'], 'c')).toBeNull();
    expect(movedIn(['a', 'b', 'c', 'd'], ['a', 'c', 'd', 'b'])).toBe('b');
    expect(movedIn(['a', 'b'], ['a', 'b'])).toBeNull();
  });

  it('finds an issue by its id or its identifier, in any case', () => {
    const board = [card({ id: 'c7', identifier: 'ENG-12' })];
    expect(findCard(board, 'c7')?.id).toBe('c7');
    expect(findCard(board, 'eng-12')?.id).toBe('c7');
    expect(findCard(board, null)).toBeUndefined();
  });

  it('filters by status, priority, label, assignee, agent, who it waits on and words', () => {
    const c = card({
      labels: ['Backend'],
      priority: 2,
      waitsOn: 'you',
      identifier: 'ENG-12',
      linear: { key: 'LIN-4', url: '', synced: 'ok' },
      assignee: { kind: 'agent', agent: 'admin' },
    });
    const is = (f: Partial<typeof NO_FILTERS>, x = c) => matches(x, { ...NO_FILTERS, ...f }, ME);
    expect(is({})).toBe(true);
    expect(is({ agent: 'no' })).toBe(false);
    expect(is({ agent: 'yes', label: 'backend', priority: 2, waits: 'you', status: 'ready' })).toBe(true);
    expect(is({ status: 'done' })).toBe(false);
    expect(is({ assignee: 'agent:admin' })).toBe(true);
    expect(is({ assignee: 'mine' })).toBe(true); // the viewer's agent is theirs
    expect(is({ assignee: 'mine' }, card({ assignee: sam }))).toBe(false);
    expect(is({ assignee: 'none' })).toBe(false);
    expect(is({ assignee: 'none' }, card({}))).toBe(true);
    expect(is({ q: 'eng-12' })).toBe(true);
    expect(is({ q: 'lin-4' })).toBe(true); // its Linear key too
    expect(is({ q: 'backend' })).toBe(true); // a label matches the search
    expect(is({ q: 'logout' })).toBe(false);
    // Docket found the words in its description or comments
    expect(matches(c, { ...NO_FILTERS, q: 'logout' }, ME, new Set([c.id]))).toBe(true);
    expect(matches(c, { ...NO_FILTERS, q: 'logout', status: 'done' }, ME, new Set([c.id]))).toBe(false);
    expect(filtersOn({ ...NO_FILTERS, label: 'x', waits: 'stuck', q: 'words', priority: 0 })).toBe(3);
  });

  it('groups the list by status (open ones always, closed when they hold some), priority, assignee or label', () => {
    const board = [
      card({ id: 'u', priority: 1, position: 2, labels: ['ui', 'api'], assignee: sam, assigneeName: 'Sam' }),
      card({ id: 'n', priority: 0, position: 1, updated: 9, assignee: casey, assigneeName: 'Casey' }),
      card({ id: 'y', status: 'working', priority: 3, labels: ['api'] }),
      card({ id: 'd', status: 'done', due: '2026-12-01' }),
    ];
    const shape = (g: ReturnType<typeof groupCards>) => g.map((x) => [x.key, x.cards.map((c) => c.id)]);
    expect(shape(groupCards(board, 'status', 'manual', STATUSES, ME))).toEqual([
      ['backlog', []],
      ['ready', ['n', 'u']],
      ['working', ['y']],
      ['review', []],
      ['done', ['d']],
    ]);
    expect(shape(groupCards(board, 'status', 'priority', STATUSES, ME))[1]).toEqual(['ready', ['u', 'n']]);
    expect(shape(groupCards(board, 'priority', 'manual', STATUSES, ME))).toEqual([
      ['1', ['u']],
      ['3', ['y']],
      ['0', ['n', 'd']],
    ]);
    expect(groupCards(board, 'assignee', 'manual', STATUSES, ME).map((g) => g.label)).toEqual([
      'You',
      'Sam',
      'No assignee',
    ]);
    expect(shape(groupCards(board, 'label', 'manual', STATUSES, ME))).toEqual([
      ['api', ['u', 'y']],
      ['ui', ['u']],
      ['', ['n', 'd']],
    ]);
    expect(shape(groupCards(board, 'status', 'due', STATUSES, ME)).at(-1)).toEqual(['done', ['d']]);
  });

  it('reads a run: its step and its tone', () => {
    const pr = { repo: 'example/app', number: 3, url: '' };
    expect(stepOf(card({ stage: null }))).toBe(-1);
    expect(stepOf(card({ stage: 'plan_ok' }))).toBe(0);
    expect(stepOf(card({ stage: 'fixing' }))).toBe(3);
    expect(stepOf(card({ stage: 'merged' }))).toBe(5);
    expect(stepOf(card({ stage: 'failed', pr }))).toBe(3); // stopped where it was
    expect(stageTone(card({ stage: 'working' }))).toBe('info');
    expect(stageTone(card({ stage: 'plan_ok', waitsOn: 'you' }))).toBe('warn');
    expect(stageTone(card({ stage: 'failed', waitsOn: 'stuck' }))).toBe('bad');
    expect(haltLine(card({ stage: 'stopping', halt: { state: 'requesting', why: '' } }))).toBe('Sending T3 the stop…');
    expect(haltLine(card({ stage: 'stopping', halt: { state: 'confirming', why: '' } }))).toBe(
      'Stop sent — waiting for T3 to confirm.',
    );
    const again = { state: 'requesting' as const, why: 'T3 still shows running: the chat (status running)' };
    expect(haltLine(card({ stage: 'stopping', halt: again }))).toBe(
      'T3 still showed it running — sending another stop…',
    );
    expect(haltLine(card({ stage: 'stopping', halt: { state: 'stuck', why: 'denied' } }))).toBe(
      'T3 refused to stop it — stop it in T3 yourself.',
    );
    expect(haltWhy('the chat: runtime_mode_escalation_denied')).toBe('T3 refused: the chat runs in auto mode');
    expect(haltWhy('T3 did not answer in time')).toBe('T3 didn’t answer');
    expect(haltWhy('the stop did not reach omar: down')).toBe('The stop didn’t reach the agent');
    expect(haltLine(card({ stage: 'failed', halt: { state: 'halted', why: 'settled' } }))).toBe('');
    // Resume says where it goes: the plan, the work, or the review of a PR that was handed over whole
    expect(Object.values(RESUME_LABEL)).toEqual([
      'Resume · back to the plan',
      'Resume · back to work',
      'Resume · review again',
    ]);
    // never Stopped or Failed before T3 was seen to stop its chats
    expect(runLabel(card({ stage: 'stopping', halt: { state: 'requesting', why: '' } }))).toBe('Stopping…');
    expect(runLabel(card({ stage: 'stopping', halt: { state: 'confirming', why: '' } }))).toBe('Stopping…');
    expect(runLabel(card({ stage: 'stopping', halt: null }))).toBe('Stopping…');
    expect(runLabel(card({ stage: 'stopping', halt: { state: 'stuck', why: '' } }))).toBe(
      'Still running in T3 — couldn’t stop it',
    );
    expect(runLabel(card({ stage: 'failed', halt: { state: 'confirming', why: '' } }))).toBe('Failing…');
    expect(runLabel(card({ stage: 'failed', halt: { state: 'stuck', why: '' } }))).toBe(
      'Still running in T3 — couldn’t stop it',
    );
    expect(runLabel(card({ stage: 'stopped', halt: { state: 'halted', why: '' } }))).toBe('Stopped');
    expect(runLabel(card({ stage: 'failed', halt: null }))).toBe('Failed');
    expect(stageTone(card({ stage: 'stopping', halt: { state: 'confirming', why: '' } }))).toBe('info');
    expect(stageTone(card({ stage: 'stopping', halt: { state: 'stuck', why: '' } }))).toBe('bad');
    expect(stageTone(card({ stage: 'stopped', halt: { state: 'halted', why: '' } }))).toBe('idle');
    expect(ageIn(card({ entered: 0 }), 3 * 86_400_000 + 7_200_000)).toBe('3 d');
  });

  it('steps the keyboard focus through the cards, held at the ends', () => {
    expect(stepFocus(['a', 'b', 'c'], null, 1)).toBe('a');
    expect(stepFocus(['a', 'b', 'c'], 'a', 1)).toBe('b');
    expect(stepFocus(['a', 'b', 'c'], 'c', 1)).toBe('c');
    expect(stepFocus(['a', 'b', 'c'], 'a', -1)).toBe('a');
    expect(stepFocus([], 'a', 1)).toBeNull();
  });

  it('finds the @word at the caret and who it can name', () => {
    expect(mentionQuery('hey @q', 6)).toEqual({ start: 4, query: 'q' });
    expect(mentionQuery('@', 1)).toEqual({ start: 0, query: '' });
    expect(mentionQuery('mail a@b', 8)).toBeNull(); // an address, not a mention
    expect(mentionQuery('hey @qa now', 11)).toBeNull();
    const me = { email: ME.email, name: 'Casey', handle: 'casey' };
    const list = mentionables({
      members: [
        { ...me, role: 'owner' },
        { email: 'sam@example.com', name: 'Sam Lee', handle: 'sam', role: 'member' },
        { email: 'maya@example.com', name: 'Maya Quinn', handle: 'maya', role: 'viewer' },
      ],
      companions: [{ agent: 'admin', handle: 'qa', name: 'QA', tools: [], bot: '' }],
      me: { ...me, agents: ['admin'] },
    });
    expect(list.map((m) => m.handle)).toEqual(['casey', 'sam', 'maya', 'qa', 'admin']);
    expect(matchMentions(list, 'q').map((m) => m.handle)).toEqual(['qa', 'maya']); // a handle first, then a name's word
    expect(matchMentions(list, 'lee').map((m) => m.handle)).toEqual(['sam']);
    expect(matchMentions(list, '')).toHaveLength(5);
  });

  it('puts the picked @handle in place of the @word, with one space after', () => {
    expect(insertMention('ask @q', 4, 6, 'qa')).toEqual({ text: 'ask @qa ', caret: 8 });
    expect(insertMention('ask @q about it', 4, 6, 'qa')).toEqual({ text: 'ask @qa about it', caret: 8 });
  });

  it('names relations both ways, and dates: overdue, soon, next week', () => {
    expect(RELATION_LABEL.blocked_by).toBe('Blocked by');
    expect(RELATION_LABEL.duplicated_by).toBe('Duplicated by');
    expect(addDays('2026-12-30', 3)).toBe('2027-01-02');
    expect(dueState('2026-12-01', '2026-12-02')).toBe('overdue');
    expect(dueState('2026-12-04', '2026-12-02')).toBe('soon');
    expect(dueState('2026-12-09', '2026-12-02')).toBe('');
    expect(dueState('', '2026-12-02')).toBe('');
    expect(nextWeek('2026-12-02')).toBe('2026-12-07'); // a Wednesday: the Monday after
    expect(nextWeek('2026-12-07')).toBe('2026-12-14'); // a Monday: the next one
  });

  it('says each history line as a sentence, and leaves comments and reorders to the timeline', () => {
    const issue = (id: string) => (id === 'c2' ? 'ADM-2' : id);
    const line = (kind: string, over: Partial<{ by: string; from: string; to: string; detail: string }> = {}) =>
      historyLine({ at: 0, kind, by: 'Casey', from: '', to: '', detail: '', ...over }, issue, 'Casey')?.text;
    expect(line('moved', { from: 'Ready', to: 'Working' })).toBe('You moved it from Ready to Working');
    expect(line('moved', { by: 'Sam', from: 'Ready', to: 'Working' })).toBe('Sam moved it from Ready to Working');
    // a stop asked for, then the run's chats halting: each change says what the agent saw in T3
    expect(line('stage', { from: 'working', to: 'stopping', detail: 'stopped by its owner' })).toBe(
      'Stop asked: stopped by its owner',
    );
    expect(line('stage', { from: 'stopping', to: 'stopped' })).toBe('Stopped');
    expect(line('halt', { from: 'requesting', to: 'confirming' })).toBe('Sent T3 the stop for its chat');
    const settled = "T3 shows the chat's run settled (status interrupted)";
    expect(line('halt', { from: 'confirming', to: 'halted', detail: settled })).toBe(`Its T3 chat stopped: ${settled}`);
    expect(line('halt', { to: 'requesting', detail: 'T3 still shows running: the chat (status running)' })).toBe(
      'T3 still showed it running — sending another stop',
    );
    expect(line('halt', { to: 'stuck', detail: 'the chat: runtime_mode_escalation_denied' })).toBe(
      'Its T3 chat didn’t stop: T3 refused: the chat runs in auto mode — stop it in T3 yourself.',
    );
    expect(line('unreached', { detail: 'Your comment didn’t get through (omar isn’t reachable right now).' })).toBe(
      'Your comment didn’t get through (omar isn’t reachable right now).',
    );
    expect(line('edited', { by: 'linear', detail: 'priority', to: '2' })).toBe('Linear set the priority to High');
    expect(line('edited', { detail: 'body' })).toBe('You changed the description');
    expect(line('edited', { detail: 'parent', to: 'ADM-2' })).toBe('You put it under ADM-2');
    expect(line('edited', { detail: 'assignee', to: 'admin as QA' })).toBe('You assigned it to admin as QA');
    expect(line('related', { from: 'blocks', to: 'c2' })).toBe('You marked it as blocking ADM-2');
    expect(line('asked_companion', { detail: 'QA' })).toBe('You asked QA');
    expect(line('asked', { by: 'pipeline', detail: 'stalled: ' })).toBe('The agent asked to nudge or stop: ');
    expect(line('asked', { by: 'pipeline', detail: 'stalled' })).toBe('The agent asked to nudge or stop');
    expect(line('commented')).toBeUndefined();
    expect(line('reordered')).toBeUndefined();
  });

  it('acts on the selected cards, or else the one under the cursor', () => {
    expect(targetsOf(['a', 'b'], 'c')).toEqual(['a', 'b']);
    expect(targetsOf([], 'c')).toEqual(['c']);
    expect(targetsOf([], null)).toEqual([]);
  });

  it('shows a bulk edit at once: status to the end, priority, labels added and taken off, the agent', () => {
    const cards = [
      card({ id: 'a', status: 'ready', position: 1, labels: ['Bug', 'ux'] }),
      card({ id: 'b', status: 'ready', position: 2, labels: ['ux'] }),
      card({ id: 'c', status: 'working', position: 1 }),
    ];
    const moved = bulkShown(cards, ['a', 'b'], { status: 'working', priority: 1 }, 50);
    expect(columnCards(moved, 'working').map((c) => c.id)).toEqual(['c', 'a', 'b']);
    expect(moved.filter((c) => c.priority === 1).map((c) => c.id)).toEqual(['a', 'b']);
    expect(moved.find((c) => c.id === 'c')?.updated).toBe(0);
    const relabelled = bulkShown(cards, ['a', 'b'], { addLabels: ['Docs', 'UX'], removeLabels: ['bug'] }, 50);
    expect(relabelled.map((c) => c.labels)).toEqual([['ux', 'Docs'], ['ux', 'Docs'], []]);
    const qa = { kind: 'agent' as const, agent: 'admin', companion: 'qa' };
    expect(bulkShown(cards, ['c'], { assignee: qa }, 50).find((c) => c.id === 'c')?.assignee).toEqual(qa);
    expect(bulkShown(cards, ['a'], { archive: true }, 50).map((c) => c.id)).toEqual(['b', 'c']);
  });

  it('counts the header from what the groups show, and says the whole board when a filter narrows it', () => {
    const cards = [
      card({ id: 'a', status: 'working', assignee: casey }),
      card({ id: 'b', status: 'working', assignee: sam }),
      card({ id: 'c', status: 'ready', assignee: casey }),
      card({ id: 'd', status: 'ready', assignee: sam }),
      card({ id: 'e', status: 'done', closed: true, assignee: casey }),
      card({ id: 'f', status: 'canceled', closed: true, assignee: sam }),
    ];
    const all = headerCounts(cards, cards, STATUSES);
    expect(all).toEqual({ open: 4, total: 4, started: 2 });
    expect(headerLine(all)).toBe('4 open · 2 in progress');
    const mine = cards.filter((c) => matches(c, MINE, ME));
    const narrowed = headerCounts(cards, mine, STATUSES);
    expect(narrowed).toEqual({ open: 2, total: 4, started: 1 });
    expect(headerLine(narrowed)).toBe('2 of 4 open · 1 in progress');
    const searched = cards.filter((c) => matches(c, { ...NO_FILTERS, q: 'nothing' }, ME));
    expect(headerLine(headerCounts(cards, searched, STATUSES))).toBe('0 of 4 open · 0 in progress');
    // the open ones all load: closed ones paged in or left out never change the open counts
    expect(
      headerCounts(
        cards.filter((c) => !c.closed),
        cards.filter((c) => !c.closed),
        STATUSES,
      ),
    ).toEqual(all);
  });

  it('finds the labels every picked card has, and what a pick over them adds and takes off', () => {
    const cards = [card({ labels: ['Bug', 'ux'] }), card({ labels: ['UX', 'docs'] })];
    expect(sharedLabels(cards)).toEqual(['ux']);
    expect(sharedLabels([])).toEqual([]);
    expect(labelChange(['ux'], ['ux', 'Bug'])).toEqual({ addLabels: ['Bug'], removeLabels: [] });
    expect(labelChange(['ux', 'Bug'], ['Bug'])).toEqual({ addLabels: [], removeLabels: ['ux'] });
  });

  it('keeps a view’s filters: only those on are saved, and an older view’s label list still reads', () => {
    const f = { ...NO_FILTERS, priority: 2 as const, label: 'Bug', q: ' sign in ' };
    expect(savedFilters(f)).toEqual({ priority: 2, label: 'Bug', q: 'sign in' });
    expect(viewFilters(savedFilters(f))).toEqual({ ...f, q: 'sign in' });
    expect(viewFilters({ labels: ['Bug'] }).label).toBe('Bug');
    expect(viewFilters({ priority: 9, agent: 'maybe' })).toEqual(NO_FILTERS);
    expect(viewFilters(undefined)).toEqual(NO_FILTERS);
    expect(sameFilters(MINE, { ...NO_FILTERS, assignee: 'mine' })).toBe(true);
    expect(sameFilters(MINE, NO_FILTERS)).toBe(false);
  });

  it('pages older closed issues in after the board’s own, its own copy first and an archived one left off', () => {
    const d = { issues: [card({ id: 'a' }), card({ id: 'b', title: 'fresh' })] } as DocketBoard;
    expect(withOlder(d, [])).toBe(d);
    const shown = withOlder(d, [
      card({ id: 'b', title: 'stale' }),
      card({ id: 'c' }),
      card({ id: 'd', archived: true }),
    ]);
    expect(shown.issues.map((c) => c.id)).toEqual(['a', 'b', 'c']);
    expect(shown.issues.find((c) => c.id === 'b')?.title).toBe('fresh');
  });

  it('links a Linear upload through Docket’s file route, and only Docket’s files show as images', () => {
    const linear = 'https://uploads.linear.app/abc/def/shot.png';
    const shown = shownFileUrl('b1', linear);
    expect(shown).toBe(`/api/docket/file?board=b1&url=${encodeURIComponent(linear)}`);
    expect(isDocketFile(shown)).toBe(true);
    expect(isDocketFile('/api/docket/attachment?id=0123')).toBe(true);
    // anything else is left as it is: another host, a port, a user, plain http
    for (const other of [
      'https://example.com/a.png',
      'https://uploads.linear.app:8443/a.png',
      'https://me@uploads.linear.app/a.png',
      'http://uploads.linear.app/a.png',
      '/api/docket/attachment',
    ]) {
      expect(shownFileUrl('b1', other)).toBe(other);
      expect(isDocketFile(other)).toBe(false);
    }
  });

  it('a change stops a run only when it takes the viewer’s own agent off an issue it works on', () => {
    const mine = { kind: 'agent', agent: 'ada' } as const;
    const working = card({ id: 'a', stage: 'working', assignee: mine });
    const theirs = card({ id: 'b', stage: 'working', assignee: { kind: 'agent', agent: 'sam' } });
    const ended = card({ id: 'c', stage: 'merged', assignee: mine });
    const me = { agents: ['ada'] };
    expect(stopsRuns([working, theirs, ended], { assignee: null }, me).map((c) => c.id)).toEqual(['a']);
    expect(stopsRuns([working], { assignee: { kind: 'person', email: 'ada@example.com' } }, me)).toHaveLength(1);
    expect(stopsRuns([working], { assignee: mine }, me)).toEqual([]);
    expect(stopsRuns([working], { priority: 1 }, me)).toEqual([]);
  });
});

describe('a queued run, in words', () => {
  const NOW = new Date(2026, 11, 7, 12, 0).getTime();
  const queued = card({ assignee: { kind: 'agent', agent: 'netzero' }, stage: 'queued', note: 'attempt 1' });

  it('says it waits for usage with when it starts, and that it is starting once that passed', () => {
    const at = (until: number) => ({ ...queued, wait: { why: 'usage' as const, until, ahead: 0 } });
    const tomorrow = new Date(2026, 11, 8, 18, 0).getTime();
    expect(runNote(at(tomorrow), NOW)).toBe(`Waiting for usage · starts ${clock(tomorrow)}`);
    expect(runNote({ ...queued, wait: { why: 'usage', until: 0, ahead: 0 } }, NOW)).toBe(
      'Waiting for usage · starts when it resets',
    );
    expect(runNote(at(NOW - 60_000), NOW)).toBe('Starting · usage reset');
  });

  it('says a free slot with how many are ahead, and the agent coming back online', () => {
    expect(waitLine({ ...queued, wait: { why: 'slot', until: 0, ahead: 1 } }, NOW)).toBe(
      'Waiting for a free slot · 1 run ahead',
    );
    expect(waitLine({ ...queued, wait: { why: 'agent', until: 0, ahead: 0 } }, NOW)).toBe(
      'Waiting for netzero to come back online',
    );
  });

  it('says to try again one that is stuck, and who starts one just queued', () => {
    expect(runNote({ ...queued, waitsOn: 'stuck' }, NOW)).toBe('Hasn’t started · try again');
    expect(runNote(queued, NOW)).toBe('Queued · waiting for netzero to start it');
  });

  it('holds a waiting run still, a stuck one in red, and a running one only for a usage limit', () => {
    expect(runHeld({ ...queued, wait: { why: 'slot', until: 0, ahead: 0 } })).toBe('paused');
    expect(runHeld({ ...queued, waitsOn: 'stuck' })).toBe('stuck');
    expect(runHeld(queued)).toBeUndefined();
    expect(runHeld({ ...queued, stage: 'planning', wait: { why: 'slot', until: 0, ahead: 0 } })).toBeUndefined();
    expect(runHeld({ ...queued, stage: 'reviewing', wait: { why: 'usage', until: 0, ahead: 0 } })).toBe('paused');
  });

  it('says a running run’s chat is paused on the usage limit, with when it carries on, in the viewer’s time', () => {
    const reviewing = { ...queued, stage: 'reviewing' as const, note: 'round 1 fixed' };
    const at = (until: number) => ({ ...reviewing, wait: { why: 'usage' as const, until, ahead: 0 } });
    const later = NOW + 9 * 3_600_000;
    expect(runNote(at(later), NOW)).toBe(`Paused: usage limit, carries on at ${upcoming(later, NOW)}`);
    expect(runNote({ ...reviewing, wait: { why: 'usage', until: 0, ahead: 0 } }, NOW)).toBe(
      'Paused: usage limit, carries on when it resets',
    );
    expect(runNote(at(NOW - 60_000), NOW)).toBe('Paused: usage limit reset, carrying on');
    expect(runNote(reviewing, NOW)).toBe('round 1 fixed'); // the limit lifted: its own note again
  });
});
