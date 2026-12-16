// The Docket MCP server as an agent's chats reach it over the link: Linear's tool set over Docket. A chat lists and
// calls only the tools its grants turn on (a companion's, or the agent's own chats' set), every tool runs with the
// agent's scope, get_issue gives the whole issue in one call, and merging, archiving and stopping are never tools.
import { describe, expect, test } from 'bun:test';
import { TOOLS, type Tool } from '@agentlab/core/docket-model';
import { Context, Effect } from 'effect';
import {
  DocketMcpMcp,
  DocketMcpService,
  INSTRUCTIONS,
  catalogue,
  type DocketMcpApi,
} from '#backend/src/features/docket-mcp/index.ts';
import {
  setGrant,
  setLabels,
  setMember,
  setPipeline,
  setProjects,
} from '#tests/backend/support/docket/legacy/boards.ts';
import { comment, react } from '#tests/backend/support/docket/legacy/comments.ts';
import {
  addLink,
  createIssue,
  editIssue,
  historyOf,
  moveIssue,
  relate,
} from '#tests/backend/support/docket/legacy/issues.ts';
import type { BoardRow } from '#backend/src/features/boards/index.ts';
import { runOf } from '#tests/backend/support/docket/runs.ts';
import { connected, boardOf } from '#tests/backend/support/docket/linear-fake.ts';
import { OMAR, SARA, agentWho, person, teamBoard, world, type World } from '#tests/backend/support/docket/helpers.ts';

type Message = Record<string, unknown>;

const mcpOf = (w: World): DocketMcpApi => Context.get(w.services, DocketMcpService);
const defsOf = (w: World) => Context.get(w.services, DocketMcpMcp).defs;

class Chat {
  private id = 0;
  private readonly mcp: DocketMcpApi;
  private readonly who: ReturnType<typeof agentWho>;
  private readonly thread: string;

  constructor(mcp: DocketMcpApi, who: ReturnType<typeof agentWho>, thread: string) {
    this.mcp = mcp;
    this.who = who;
    this.thread = thread;
  }

  async ask(method: string, params: Message = {}): Promise<Message> {
    const answer = await Effect.runPromise(
      this.mcp.handle(this.who, this.thread, { jsonrpc: '2.0', id: ++this.id, method, params }),
    );
    if (!answer) throw new Error('no answer');
    return answer;
  }

  async open(): Promise<Message> {
    const hello = await this.ask('initialize', {
      protocolVersion: '2025-06-18',
      capabilities: {},
      clientInfo: { name: 'test', version: '1' },
    });
    await Effect.runPromise(
      this.mcp.handle(this.who, this.thread, { jsonrpc: '2.0', method: 'notifications/initialized' }),
    );
    return hello;
  }

  async listed(): Promise<{ name: string; annotations: { readOnlyHint: boolean } }[]> {
    const answer = await this.ask('tools/list');
    return (answer['result'] as { tools: { name: string; annotations: { readOnlyHint: boolean } }[] }).tools;
  }

  async tools(): Promise<string[]> {
    return (await this.listed()).map((t) => t.name);
  }

  // A tool's text and whether it was an error.
  async call(name: string, args: Message = {}): Promise<{ text: string; error: boolean; json: Message }> {
    const answer = await this.ask('tools/call', { name, arguments: args });
    const result = answer['result'] as { content: { text: string }[]; isError?: boolean } | undefined;
    if (!result) throw new Error(`${name}: ${JSON.stringify(answer['error'])}`);
    const text = result.content[0]?.text ?? '';
    let json: Message = {};
    try {
      json = JSON.parse(text) as Message;
    } catch {
      json = {};
    }
    return { text, error: result.isError === true, json };
  }

  // A tool that must work: its JSON.
  async ok(name: string, args: Message = {}): Promise<Message> {
    const out = await this.call(name, args);
    if (out.error) throw new Error(`${name} failed: ${out.text}`);
    return out.json;
  }
}

const EVERYTHING: Tool[] = [...TOOLS];
const READS = [
  'list_issues',
  'list_my_issues',
  'get_issue',
  'list_comments',
  'get_issue_history',
  'get_branch_name',
  'list_boards',
  'list_statuses',
  'list_labels',
  'list_projects',
  'list_cycles',
  'list_members',
];

async function setup(own: Tool[] = EVERYTHING, rex: Tool[] = ['get_issue', 'comment']) {
  const w = world();
  const board = await teamBoard(w);
  w.ctx.companions.setCompanions('omar', own, [{ handle: 'reviewer', displayName: 'Rex', tools: rex, bot: '' }]);
  await setGrant(w.ctx, person(OMAR), board.id, 'omar', 'work');
  const mcp = mcpOf(w);
  const chat = new Chat(mcp, agentWho('omar', OMAR), 't-own');
  await chat.open();
  return { w, board, mcp, chat };
}

// The agent's grant on ENG taken away: only what is assigned to it reaches it.
async function removeGrant(w: World): Promise<void> {
  await setGrant(w.ctx, person(OMAR), 'ENG', 'omar', 'none');
}

function statusId(w: World, board: string, name: string): string {
  return w.ctx.boards.statuses(board).find((s) => s.name === name)?.id ?? '';
}

function idOf(w: World, ref: string): string {
  return w.ctx.issues.find(ref)?.id ?? '';
}

function keys(list: unknown): string[] {
  return (list as { identifier: string }[]).map((i) => i.identifier);
}

// ENG-1 whole: assigned to omar's agent, blocked by ENG-2, related to ENG-4, duplicated by ENG-3, two sub-issues (one
// done), a PR, a thread with a reply and a reaction, a cycle and a milestone from Linear.
async function picture(w: World, row: BoardRow) {
  setProjects(w.ctx, person(SARA), row.id, [{ name: 'App', repo: 'acme/app' }]);
  setLabels(w.ctx, person(SARA), row.id, [
    { name: 'web', color: '#5e6ad2' },
    { name: 'api', color: '#0f783c' },
  ]);
  const sara = person(SARA);
  const board = row;
  const app = w.ctx.boards.projects(row.id)[0]?.id ?? '';
  const main = await createIssue(w.ctx, sara, row, {
    title: 'Ship the login page',
    body: 'Email and password, then the *magic link*.',
    priority: 2,
    labels: ['web'],
    project: app,
    estimate: 3,
    due: '2026-06-05',
    assignee: { kind: 'agent', agent: 'omar' },
  });
  w.tick();
  const api = await createIssue(w.ctx, sara, row, { title: 'Design the login API', labels: ['api'], priority: 1 });
  w.tick();
  const old = await createIssue(w.ctx, sara, row, { title: 'Old login ticket' });
  w.tick();
  const docs = await createIssue(w.ctx, sara, row, { title: 'Document sign-in' });
  w.tick();
  const form = await createIssue(w.ctx, sara, row, { title: 'Build the form', parent: main.id });
  w.tick();
  const errors = await createIssue(w.ctx, sara, row, { title: 'Show the errors', parent: main.id });
  await editIssue(w.ctx, sara, docs.id, { assignee: null }); // a person's new issue is theirs until changed
  await relate(w.ctx, sara, api.id, 'blocks', main.id);
  await relate(w.ctx, sara, old.id, 'duplicate', main.id);
  await relate(w.ctx, sara, main.id, 'related', docs.id);
  await moveIssue(w.ctx, sara, form.id, statusId(w, board.id, 'Done'));
  await moveIssue(w.ctx, sara, old.id, statusId(w, board.id, 'Canceled'));
  await addLink(w.ctx, sara, main.id, 'https://github.com/acme/app/pull/7', '');
  w.tick();
  const { comment: first } = await comment(w.ctx, sara, main.id, 'Which provider sends the magic link?');
  w.tick();
  await comment(w.ctx, agentWho('omar', OMAR), main.id, 'Postmark, as the signup mail does.', first.id);
  react(w.ctx, sara, first.id, '👍');
  w.ctx.issues.save(main.id, {
    cycle: { id: 'c12', number: 12, name: '', starts: '2026-05-25', ends: '2026-06-07' },
    milestone: { id: 'm1', name: 'Beta' },
  });
  return { main, api, old, docs, form, errors, first };
}

describe('which tools a chat gets', () => {
  test('a companion’s chat lists and calls only what its grants turn on', async () => {
    const { w, board, mcp } = await setup();
    const issue = await createIssue(w.ctx, person(SARA), board, { title: 'Review me' });
    const chat = new Chat(mcp, agentWho('omar', OMAR, 'reviewer'), 't-rex');
    await chat.open();
    expect(await chat.tools()).toEqual([
      'get_issue',
      'list_comments',
      'get_issue_history',
      'get_branch_name',
      'create_comment',
      'resolve_thread',
    ]);
    expect(await chat.ok('get_issue', { issue: 'ENG-1' })).toMatchObject({
      identifier: 'ENG-1',
      title: 'Review me',
      url: 'https://hub.example.com/docket/ENG-1',
    });
    expect((await chat.call('create_comment', { issue: 'ENG-1', body: 'Looks right' })).error).toBe(false);
    for (const [name, args] of [
      ['update_issue', { issue: 'ENG-1', title: 'Renamed' }],
      ['list_issues', {}],
      ['add_relation', { issue: 'ENG-1', type: 'related', to: 'ENG-1' }],
      ['start_work', { issue: 'ENG-1' }],
    ] as const) {
      expect(await chat.call(name, args)).toMatchObject({
        error: true,
        text: `MCP error -32602: Tool ${name} disabled`,
      });
    }
    expect(w.ctx.issues.get(issue.id).title).toBe('Review me');
  });

  test('the agent’s own chats get the owner’s set, and a change shows on the next message', async () => {
    const { w, mcp, chat } = await setup(['search_issues', 'get_issue', 'comment', 'update_issue', 'start_work']);
    expect(await chat.tools()).toEqual([
      'list_issues',
      'list_my_issues',
      'get_issue',
      'list_comments',
      'get_issue_history',
      'get_branch_name',
      'update_issue',
      'add_link',
      'remove_link',
      'create_comment',
      'resolve_thread',
      'start_work',
    ]);
    w.ctx.companions.setCompanions('omar', ['search_issues'], []);
    expect(await chat.tools()).toEqual(['list_issues', 'list_my_issues']);
    expect(await chat.call('get_issue', { issue: 'ENG-1' })).toMatchObject({ error: true });
    const gone = new Chat(mcp, agentWho('omar', OMAR, 'reviewer'), 't-rex');
    await gone.open();
    expect(await gone.tools()).toEqual([]); // a removed companion keeps nothing
  });

  test('an agent that never sent its sets gets the read tools only, each marked read-only', async () => {
    const { mcp } = await setup();
    const chat = new Chat(mcp, agentWho('sara', SARA), 't-1');
    await chat.open();
    const listed = await chat.listed();
    expect(listed.map((t) => t.name)).toEqual(READS);
    for (const t of listed) expect(t.annotations.readOnlyHint).toBe(true);
  });

  test('every tool needs a grant; a write is never read-only, and nothing merges, archives, deletes or stops', async () => {
    const { w, chat } = await setup();
    const DEFS = defsOf(w);
    const listed = await chat.listed();
    expect(listed.map((t) => t.name)).toEqual(Object.keys(DEFS));
    for (const t of listed) {
      expect(t.name).not.toMatch(/merge|archive|delete|stop|decide/);
      expect(t.annotations.readOnlyHint).toBe(READS.includes(t.name));
    }
    for (const def of Object.values(DEFS)) expect(def.needs.length).toBeGreaterThan(0);
  });

  test('the hub’s catalogue is the grants, each naming the tools it turns on', async () => {
    const { w } = await setup();
    const DEFS = defsOf(w);
    expect(catalogue().map((t) => t.name)).toEqual([...TOOLS]);
    expect(
      catalogue()
        .filter((t) => !t.writes)
        .map((t) => t.name),
    ).toEqual(['search_issues', 'get_issue', 'board_info']);
    const named = catalogue()
      .map((t) => t.description)
      .join(' ');
    for (const tool of Object.keys(DEFS)) expect(named).toContain(tool);
  });

  test('update_issue changes the status only with move_issue, and the fields only with update_issue', async () => {
    const { w, board, chat } = await setup(['get_issue', 'move_issue']);
    await createIssue(w.ctx, person(SARA), board, { title: 'Move me' });
    expect(await chat.tools()).toContain('update_issue');
    const moved = await chat.ok('update_issue', { issue: 'ENG-1', status: 'Ready' });
    expect(moved).toMatchObject({ status: 'Ready', status_type: 'unstarted' });
    const renamed = await chat.call('update_issue', { issue: 'ENG-1', title: 'Renamed' });
    expect(renamed.error).toBe(true);
    expect(renamed.text).toContain('(update_issue)');
    w.ctx.companions.setCompanions('omar', ['get_issue', 'update_issue'], []);
    const blocked = await chat.call('update_issue', { issue: 'ENG-1', status: 'Backlog', title: 'Both' });
    expect(blocked.error).toBe(true);
    expect(blocked.text).toContain('(move_issue)');
    expect(w.ctx.issues.get(idOf(w, 'ENG-1')).title).toBe('Move me'); // nothing changed when part was refused
  });

  test('the instructions say how issues read and what never starts', async () => {
    const { mcp } = await setup();
    const hello = await new Chat(mcp, agentWho('omar', OMAR), 't-hi').open();
    const said = (hello['result'] as { instructions: string }).instructions;
    expect(said).toBe(INSTRUCTIONS);
    expect(said).toContain('closed: never start');
    expect(said).toContain('blocked by an open issue');
    expect(said).toContain('get_issue returns the whole issue');
  });
});

describe('get_issue: the whole issue in one call', () => {
  test('status, people, relations grouped, sub-issues, links, comment threads and history', async () => {
    const { w, board, chat } = await setup();
    await picture(w, board);
    const issue = await chat.ok('get_issue', { issue: 'ENG-1' });
    expect(issue).toMatchObject({
      identifier: 'ENG-1',
      title: 'Ship the login page',
      description: 'Email and password, then the *magic link*.',
      status: 'Backlog',
      status_type: 'backlog',
      closed: false,
      priority: 'high',
      estimate: 3,
      due: '2026-06-05',
      labels: ['web'],
      assignee: { kind: 'agent', agent: 'omar', name: 'omar' },
      mine: true,
      board: { key: 'ENG', name: 'Engineering', kind: 'team' },
      project: { name: 'App', repo: 'acme/app', milestone: 'Beta' },
      cycle: { number: 12, starts: '2026-05-25', ends: '2026-06-07' },
      creator: 'Sara',
      waiting_on: ['ENG-2'],
      sub_issues: {
        progress: '1 of 2 closed',
        issues: [
          { identifier: 'ENG-5', title: 'Build the form', status: 'Done', closed: true },
          { identifier: 'ENG-6', title: 'Show the errors', status: 'Backlog', closed: false },
        ],
      },
      relations: {
        blocked_by: [{ identifier: 'ENG-2', title: 'Design the login API', status: 'Backlog', closed: false }],
        duplicated_by: [{ identifier: 'ENG-3', title: 'Old login ticket', status: 'Canceled', closed: true }],
        related: [{ identifier: 'ENG-4', title: 'Document sign-in', status: 'Backlog', closed: false }],
      },
      links: [{ title: 'acme/app#7', url: 'https://github.com/acme/app/pull/7', by: 'Sara' }],
      comments: 2,
      threads: [
        {
          author: 'Sara',
          body: 'Which provider sends the magic link?',
          reactions: { '👍': ['Sara'] },
          replies: [{ author: 'omar', body: 'Postmark, as the signup mail does.', yours: true }],
        },
      ],
    });
    expect(Object.keys(issue['relations'] as object).sort()).toEqual(['blocked_by', 'duplicated_by', 'related']);
    const history = issue['history'] as { by: string; what: string }[];
    expect(history.length).toBeGreaterThan(3);
    expect(history.map((h) => h.what)).toEqual([
      'linked acme/app#7 (https://github.com/acme/app/pull/7)',
      'marked it as related to ENG-4',
      'marked it as duplicated by ENG-3',
      'marked it as blocked by ENG-2',
      'created it in Backlog',
    ]);
    expect(JSON.stringify(issue)).not.toContain('@example.com'); // people by name, never by email
    const other = await chat.ok('get_issue', { issue: 'ENG-3' });
    expect(other).toMatchObject({
      closed: true,
      status_type: 'canceled',
      relations: { duplicate_of: [{ identifier: 'ENG-1' }] },
    });
    const blocker = await chat.ok('get_issue', { issue: 'ENG-2' });
    expect(blocker).toMatchObject({ relations: { blocks: [{ identifier: 'ENG-1' }] } });
    expect(blocker['waiting_on']).toBeUndefined();
  });

  test('the live run, and limits on threads and history', async () => {
    const { w, board, chat } = await setup();
    await setPipeline(w.ctx, person(SARA), board.id, { repo: 'acme/app' });
    await createIssue(w.ctx, person(OMAR), board, { title: 'Run me' });
    for (const n of [1, 2, 3]) {
      w.tick();
      await comment(w.ctx, person(SARA), idOf(w, 'ENG-1'), `Note ${n}`);
    }
    await chat.ok('start_work', { issue: 'ENG-1' });
    const issue = await chat.ok('get_issue', { issue: 'ENG-1', comments: 2, history: 2 });
    expect(issue).toMatchObject({ stage: 'queued', run: { agent: 'omar', stage: 'queued', attempt: 1 } });
    expect((issue['threads'] as { body: string }[]).map((t) => t.body)).toEqual(['Note 2', 'Note 3']);
    expect(issue['older_threads']).toBe(1);
    expect(issue['history']).toHaveLength(2);
    const older = await chat.ok('list_comments', { issue: 'ENG-1', limit: 2 });
    expect(older).toMatchObject({ next_cursor: '2' });
    const rest = await chat.ok('list_comments', { issue: 'ENG-1', limit: 2, cursor: '2' });
    expect((rest['threads'] as { body: string }[]).map((t) => t.body)).toEqual(['Note 1']);
    expect(rest['next_cursor']).toBeUndefined();
    const all = await chat.ok('get_issue_history', { issue: 'ENG-1' });
    expect((all['history'] as unknown[]).length).toBeGreaterThan(2);
  });

  test('an issue assigned to it on a board it was not given: what it may not read stays out', async () => {
    const { w, chat } = await setup();
    const ops = await teamBoard(w, 'OPS');
    const mine = await createIssue(w.ctx, person(SARA), ops, {
      title: 'Rotate the keys',
      assignee: { kind: 'agent', agent: 'omar' },
    });
    const hidden = await createIssue(w.ctx, person(SARA), ops, { title: 'Secret plan' });
    await relate(w.ctx, person(SARA), hidden.id, 'blocks', mine.id);
    await createIssue(w.ctx, person(SARA), ops, { title: 'Secret child', parent: mine.id });
    const issue = await chat.ok('get_issue', { issue: 'OPS-1' });
    expect(issue['relations']).toBeUndefined();
    expect(issue['sub_issues']).toBeUndefined();
    expect(issue['waiting_on']).toEqual(["1 issue you can't see"]);
    expect(JSON.stringify(issue)).not.toContain('Secret');
    expect(await chat.call('get_issue', { issue: 'OPS-2' })).toMatchObject({
      error: true,
      text: 'No issue OPS-2 that you can see.',
    });
    const start = await chat.call('start_work', { issue: 'OPS-1' });
    expect(start).toMatchObject({ error: true });
    expect(start.text).not.toContain('OPS-2');
  });

  test('a Linear assignee shows, read-only', async () => {
    const { w, board, chat } = await setup();
    const made = await createIssue(w.ctx, person(SARA), board, { title: 'From Linear' });
    w.ctx.issues.save(made.id, {
      assignee: null,
      linearAssignee: { id: 'lin-jordan', name: 'Jordan', email: 'jordan@elsewhere.com', avatar: '' },
    });
    const issue = await chat.ok('get_issue', { issue: 'ENG-1' });
    expect(issue['assignee']).toEqual({ kind: 'linear', name: 'Jordan', note: 'in Linear only, read-only' });
    expect(JSON.stringify(issue)).not.toContain('jordan@');
  });
});

describe('list_issues: Linear’s filters', () => {
  async function many() {
    const s = await setup();
    const { w, board } = s;
    const p = await picture(w, board);
    const ops = await teamBoard(w, 'OPS'); // never given to omar's agent
    await createIssue(w.ctx, person(SARA), ops, { title: 'Ship the secret' });
    await createIssue(w.ctx, person(SARA), board, {
      title: 'Sara’s own',
      assignee: { kind: 'person', email: SARA },
      priority: 4,
    });
    return { ...s, p };
  }

  const list = async (chat: Chat, args: Message, tool = 'list_issues') => keys((await chat.ok(tool, args))['issues']);

  test('open issues of its boards by default, newest first, never another board’s', async () => {
    const { chat } = await many();
    expect(await list(chat, {})).toEqual(['ENG-7', 'ENG-1', 'ENG-4', 'ENG-6', 'ENG-2']);
    expect(await list(chat, { query: 'ship' })).toEqual(['ENG-1']);
    expect(await list(chat, { query: 'magic link' })).toEqual(['ENG-1']);
  });

  test('closed, status by name or type, and blocked', async () => {
    const { chat } = await many();
    expect(await list(chat, { closed: true })).toEqual(['ENG-3', 'ENG-5']);
    expect(await list(chat, { status: 'Done' })).toEqual(['ENG-5']);
    expect(await list(chat, { status: 'canceled' })).toEqual(['ENG-3']);
    expect(await list(chat, { status: 'backlog', closed: false })).toEqual([
      'ENG-7',
      'ENG-1',
      'ENG-4',
      'ENG-6',
      'ENG-2',
    ]);
    expect(await list(chat, { blocked: true })).toEqual(['ENG-1']);
    expect(await list(chat, { blocked: false, query: 'login' })).toEqual(['ENG-2']);
  });

  test('assignee: me, a person, nobody, an agent; list_my_issues', async () => {
    const { chat } = await many();
    expect(await list(chat, { assignee: 'me' })).toEqual(['ENG-1']);
    expect(await list(chat, {}, 'list_my_issues')).toEqual(['ENG-1']);
    expect(await list(chat, { assignee: '@sara' })).toEqual(['ENG-7', 'ENG-6', 'ENG-2']);
    expect(await list(chat, { assignee: 'omar' })).toEqual(['ENG-1']);
    expect(await list(chat, { assignee: 'agents' })).toEqual(['ENG-1']);
    expect(await list(chat, { assignee: 'none' })).toEqual(['ENG-4']);
  });

  test('label, project, cycle, priority, parent and updated since', async () => {
    const { w, chat } = await many();
    expect(await list(chat, { label: 'API' })).toEqual(['ENG-2']);
    expect(await list(chat, { project: 'app' })).toEqual(['ENG-1']);
    expect(await list(chat, { cycle: 'current' })).toEqual(['ENG-1']);
    expect(await list(chat, { cycle: '12' })).toEqual(['ENG-1']);
    expect(await list(chat, { cycle: '11' })).toEqual([]);
    expect(await list(chat, { priority: 'urgent' })).toEqual(['ENG-2']);
    expect(await list(chat, { priority: 2 })).toEqual(['ENG-1']);
    expect(await list(chat, { parent: 'ENG-1', closed: false })).toEqual(['ENG-6']);
    w.tick(3 * 86_400_000);
    await chat.ok('update_issue', { issue: 'ENG-4', priority: 3 });
    expect(await list(chat, { updated_since: '-P1D' })).toEqual(['ENG-4']);
    expect(await list(chat, { updated_since: new Date(w.clock.now - 60_000).toISOString() })).toEqual(['ENG-4']);
    expect(await chat.call('list_issues', { updated_since: 'last week' })).toMatchObject({ error: true });
  });

  test('order, limit and cursor', async () => {
    const { chat } = await many();
    expect(await list(chat, { order_by: 'priority' })).toEqual(['ENG-2', 'ENG-1', 'ENG-7', 'ENG-4', 'ENG-6']);
    const first = await chat.ok('list_issues', { limit: 2 });
    expect(first).toMatchObject({ total: 5, next_cursor: '2' });
    expect(keys(first['issues'])).toEqual(['ENG-7', 'ENG-1']);
    const second = await chat.ok('list_issues', { limit: 2, cursor: '2' });
    expect(keys(second['issues'])).toEqual(['ENG-4', 'ENG-6']);
    const last = await chat.ok('list_issues', { limit: 2, cursor: '4' });
    expect(keys(last['issues'])).toEqual(['ENG-2']);
    expect(last['next_cursor']).toBeUndefined();
  });

  test('a listed issue reads in a line: status, priority, people, waiting on', async () => {
    const { chat } = await many();
    const [one] = (await chat.ok('list_issues', { query: 'ship' }))['issues'] as Message[];
    expect(one).toEqual({
      identifier: 'ENG-1',
      title: 'Ship the login page',
      board: 'ENG',
      status: 'Backlog',
      status_type: 'backlog',
      closed: false,
      priority: 'high',
      assignee: { kind: 'agent', agent: 'omar', name: 'omar' },
      mine: true,
      labels: ['web'],
      project: 'App',
      cycle: 'Cycle 12',
      estimate: 3,
      due: '2026-06-05',
      waiting_on: ['ENG-2'],
      updated: expect.any(String),
      url: 'https://hub.example.com/docket/ENG-1',
    });
  });
});

describe('reference tools', () => {
  test('boards, statuses, labels, projects, cycles and members', async () => {
    const { w, board, chat } = await setup();
    await picture(w, board);
    const boards = await chat.ok('list_boards');
    expect(boards).toMatchObject({
      you: 'omar',
      boards: [
        {
          key: 'ENG',
          name: 'Engineering',
          kind: 'team',
          you_may: 'read, comment, create, edit, move',
          sees: 'every issue',
          open: { open: 4 },
          pipeline: 'on: starts by itself',
          estimates: [1, 2, 3, 5, 8],
        },
      ],
      companions: [{ handle: '@reviewer', name: 'Rex' }],
    });
    const statuses = await chat.ok('list_statuses', { board: 'ENG' });
    expect(statuses).toMatchObject({ board: 'ENG' });
    expect(statuses['statuses']).toEqual([
      { name: 'Backlog', type: 'backlog', role: 'backlog', closed: false },
      { name: 'Ready', type: 'unstarted', role: 'ready', closed: false },
      { name: 'Working', type: 'started', role: 'working', closed: false },
      { name: 'Review', type: 'started', role: 'review', closed: false },
      { name: 'Done', type: 'completed', role: 'done', closed: true },
      { name: 'Canceled', type: 'canceled', role: 'canceled', closed: true },
    ]);
    expect(await chat.ok('list_labels')).toEqual({ boards: [{ board: 'ENG', labels: ['api', 'web'] }] });
    expect((await chat.ok('list_projects', { board: 'ENG' }))['projects']).toEqual([
      { name: 'App', repo: 'acme/app', milestones: ['Beta'], open: 1, closed: 0 },
    ]);
    expect((await chat.ok('list_cycles', { board: 'ENG' }))['cycles']).toEqual([
      { number: 12, starts: '2026-05-25', ends: '2026-06-07', current: true, open: 1, closed: 0 },
    ]);
    const members = (await chat.ok('list_members', { board: 'ENG' }))['members'] as Message[];
    expect(members).toContainEqual({ kind: 'person', name: 'Sara', handle: '@sara', role: 'owner' });
    expect(members).toContainEqual({ kind: 'person', name: 'Omar', handle: '@omar', role: 'member' });
    expect(members).toContainEqual({
      kind: 'agent',
      agent: 'omar',
      owner: 'Omar',
      companions: ['@reviewer (Rex)'],
      you: true,
    });
    expect(members).toContainEqual({ kind: 'agent', agent: 'sara', owner: 'Sara' });
    expect(JSON.stringify(members)).not.toContain('@example.com');
    expect(await chat.call('list_labels', { board: 'OPS' })).toMatchObject({ error: true });
  });
});

describe('writes', () => {
  test('update_issue sets every field, the status too', async () => {
    const { w, board, chat } = await setup();
    await picture(w, board);
    const out = await chat.ok('update_issue', {
      issue: 'ENG-4',
      title: 'Document sign-in and sign-out',
      description: 'Both flows.',
      priority: 'urgent',
      labels: ['web'],
      add_labels: ['api'],
      assignee: '@sara',
      estimate: 2,
      due: '2026-06-10',
      project: 'App',
      parent: 'ENG-1',
      status: 'Ready',
    });
    expect(out).toMatchObject({
      identifier: 'ENG-4',
      title: 'Document sign-in and sign-out',
      status: 'Ready',
      priority: 'urgent',
      labels: ['api', 'web'],
      assignee: { kind: 'person', name: 'Sara', handle: '@sara' },
      estimate: 2,
      due: '2026-06-10',
      project: 'App',
      parent: 'ENG-1',
    });
    expect(w.ctx.issues.get(idOf(w, 'ENG-4')).body).toBe('Both flows.');
    const said = (await chat.ok('get_issue_history', { issue: 'ENG-4' }))['history'] as { by: string; what: string }[];
    expect(said.filter((h) => h.by === 'omar').map((h) => h.what)).toEqual([
      'moved it from Backlog to Ready',
      'set the project to App',
      'set the parent to Ship the login page',
      'set the due date to 2026-06-10',
      'set the estimate to 2',
      'set the assignee to Sara',
      'set the labels to api, web',
      'set the priority to urgent',
      'changed the description',
      'changed the title from Document sign-in to Document sign-in and sign-out',
    ]);
    const cleared = await chat.ok('update_issue', { issue: 'ENG-4', assignee: '', parent: '', remove_labels: ['web'] });
    expect(cleared['assignee']).toBeUndefined();
    expect(cleared['parent']).toBeUndefined();
    expect(cleared['labels']).toEqual(['api']);
    expect(historyOf(w.ctx, idOf(w, 'ENG-4')).some((h) => h.by === 'omar' && h.kind === 'edited')).toBe(true);
    expect(await chat.call('update_issue', { issue: 'ENG-4', status: 'Nope' })).toMatchObject({ error: true });
    expect(await chat.call('update_issue', { issue: 'ENG-4', assignee: '@nobody' })).toMatchObject({ error: true });
    expect(await chat.call('update_issue', { issue: 'ENG-4' })).toMatchObject({
      error: true,
      text: 'Nothing to change.',
    });
  });

  test('add_relation and remove_relation by type, as Linear names them', async () => {
    const { w, board, chat } = await setup();
    for (const title of ['One', 'Two', 'Three', 'Four']) await createIssue(w.ctx, person(SARA), board, { title });
    await chat.ok('add_relation', { issue: 'ENG-1', type: 'blocked_by', to: 'ENG-2' });
    await chat.ok('add_relation', { issue: 'ENG-1', type: 'blocks', to: 'ENG-3' });
    await chat.ok('add_relation', { issue: 'ENG-1', type: 'duplicate_of', to: 'ENG-4' });
    await chat.ok('add_relation', { issue: 'ENG-2', type: 'duplicated_by', to: 'ENG-3' });
    await chat.ok('add_relation', { issue: 'ENG-2', type: 'related', to: 'ENG-4' });
    const one = await chat.ok('get_issue', { issue: 'ENG-1' });
    expect(one['relations']).toMatchObject({
      blocked_by: [{ identifier: 'ENG-2' }],
      blocks: [{ identifier: 'ENG-3' }],
      duplicate_of: [{ identifier: 'ENG-4' }],
    });
    expect((await chat.ok('get_issue', { issue: 'ENG-3' }))['relations']).toMatchObject({
      blocked_by: [{ identifier: 'ENG-1' }],
      duplicate_of: [{ identifier: 'ENG-2' }],
    });
    expect((await chat.ok('get_issue', { issue: 'ENG-4' }))['relations']).toMatchObject({
      duplicated_by: [{ identifier: 'ENG-1' }],
      related: [{ identifier: 'ENG-2' }],
    });
    expect(await chat.ok('remove_relation', { issue: 'ENG-1', type: 'blocked_by', to: 'ENG-2' })).toEqual({
      removed: ['blocked by ENG-2'],
    });
    expect(await chat.ok('remove_relation', { issue: 'ENG-4', to: 'ENG-1' })).toEqual({
      removed: ['duplicated by ENG-1'],
    });
    expect((await chat.ok('get_issue', { issue: 'ENG-1' }))['relations']).toEqual({ blocks: [expect.any(Object)] });
    expect(await chat.call('remove_relation', { issue: 'ENG-1', to: 'ENG-2' })).toMatchObject({ error: true });
  });

  test('links: a PR and a URL added, one removed by its URL', async () => {
    const { w, board, chat } = await setup();
    await createIssue(w.ctx, person(SARA), board, { title: 'Linked' });
    await chat.ok('add_link', { issue: 'ENG-1', url: 'https://github.com/acme/app/pull/9' });
    await chat.ok('add_link', { issue: 'ENG-1', url: 'https://docs.example.org/login', title: 'Spec' });
    const links = (await chat.ok('get_issue', { issue: 'ENG-1' }))['links'] as Message[];
    expect(new Set(links.map((l) => l['title']))).toEqual(new Set(['acme/app#9', 'Spec']));
    expect(links.find((l) => l['title'] === 'acme/app#9')?.['pr']).toContain('acme/app#9');
    await chat.ok('remove_link', { issue: 'ENG-1', link: 'https://docs.example.org/login' });
    expect(((await chat.ok('get_issue', { issue: 'ENG-1' }))['links'] as Message[]).map((l) => l['title'])).toEqual([
      'acme/app#9',
    ]);
    expect(await chat.call('remove_link', { issue: 'ENG-1', link: 'nope' })).toMatchObject({ error: true });
    expect(await chat.call('add_link', { issue: 'ENG-1', url: 'ftp://x' })).toMatchObject({ error: true });
  });

  test('create_comment starts a thread or replies in one; react toggles', async () => {
    const { w, board, chat } = await setup();
    await createIssue(w.ctx, person(SARA), board, { title: 'Talk' });
    const first = await chat.ok('create_comment', { issue: 'ENG-1', body: 'Starting on it.' });
    const reply = await chat.ok('create_comment', {
      issue: 'ENG-1',
      body: 'Done the first half.',
      reply_to: first['comment'],
    });
    expect(reply['thread']).toBe(first['comment']);
    await chat.ok('react', { comment: first['comment'], emoji: '🚀' });
    const threads = (await chat.ok('get_issue', { issue: 'ENG-1' }))['threads'] as Message[];
    expect(threads).toMatchObject([
      {
        id: first['comment'],
        author: 'omar',
        body: 'Starting on it.',
        yours: true,
        reactions: { '🚀': ['omar'] },
        replies: [{ body: 'Done the first half.' }],
      },
    ]);
  });

  test('resolve_thread folds a thread for get_issue, and opens it again', async () => {
    const { w, board, chat } = await setup();
    await createIssue(w.ctx, person(SARA), board, { title: 'Talk' });
    const first = await chat.ok('create_comment', { issue: 'ENG-1', body: 'Is the copy final?' });
    const reply = await chat.ok('create_comment', { issue: 'ENG-1', body: 'Yes.', reply_to: first['comment'] });
    expect(await chat.ok('resolve_thread', { comment: reply['comment'] })).toEqual({
      thread: first['comment'],
      resolved: true,
    });
    const threads = async () => (await chat.ok('get_issue', { issue: 'ENG-1' }))['threads'] as Message[];
    expect((await threads())[0]).toMatchObject({ resolved: { by: 'omar' } });
    await chat.ok('resolve_thread', { comment: first['comment'], resolved: false });
    expect((await threads())[0]?.['resolved']).toBeUndefined();
  });

  test('move_to_board: only to a board it works on', async () => {
    const { w, board, chat } = await setup();
    await createIssue(w.ctx, person(SARA), board, { title: 'Wrong board' });
    const ops = await teamBoard(w, 'OPS');
    expect(await chat.call('move_to_board', { issues: ['ENG-1'], board: 'OPS' })).toMatchObject({ error: true });
    expect(w.ctx.issues.find('ENG-1')?.board).toBe(board.id);
    await setGrant(w.ctx, person(OMAR), ops.id, 'omar', 'read');
    expect(await chat.call('move_to_board', { issues: ['ENG-1'], board: 'OPS' })).toMatchObject({ error: true });
    await setGrant(w.ctx, person(OMAR), ops.id, 'omar', 'work');
    expect(await chat.ok('move_to_board', { issues: ['ENG-1'], board: 'OPS' })).toEqual({
      results: [{ issue: 'ENG-1', moved: true, now: 'OPS-1' }],
    });
    expect(await chat.ok('get_issue', { issue: 'ENG-1' })).toMatchObject({ identifier: 'OPS-1' });
  });

  test('create_issue and create_sub_issue; the branch name', async () => {
    const { chat } = await setup();
    const made = await chat.ok('create_issue', {
      title: 'Write tests',
      priority: 2,
      labels: ['qa'],
      description: 'All of them.',
    });
    expect(made).toMatchObject({ identifier: 'ENG-1', status: 'Backlog', priority: 'high', labels: ['qa'] });
    const kid = await chat.ok('create_sub_issue', { parent: 'ENG-1', title: 'Unit tests' });
    expect(kid).toMatchObject({ identifier: 'ENG-2', parent: 'ENG-1' });
    expect(await chat.ok('get_branch_name', { issue: 'ENG-1' })).toEqual({ branch: 'omar/eng-1-write-tests' });
  });

  test('an issue it makes with no assignee is its owner’s; a named assignee, or none, wins', async () => {
    const { w, chat } = await setup();
    const mine = await chat.ok('create_issue', { title: 'Follow up' });
    expect(mine['assignee']).toMatchObject({ kind: 'person' });
    expect(w.ctx.issues.get(idOf(w, 'ENG-1')).assignee).toEqual({ kind: 'person', email: OMAR });
    const kid = await chat.ok('create_sub_issue', { parent: 'ENG-1', title: 'Part' });
    expect(kid['identifier']).toBe('ENG-2');
    expect(w.ctx.issues.get(idOf(w, 'ENG-2')).assignee).toEqual({ kind: 'person', email: OMAR });
    await chat.ok('create_issue', { title: 'For Sara', assignee: SARA.split('@')[0] });
    expect(w.ctx.issues.get(idOf(w, 'ENG-3')).assignee).toEqual({ kind: 'person', email: SARA });
    await chat.ok('create_issue', { title: 'For me', assignee: 'me' });
    expect(w.ctx.issues.get(idOf(w, 'ENG-4')).assignee).toEqual({ kind: 'agent', agent: 'omar' });
    await chat.ok('create_issue', { title: 'For no one', assignee: 'none' });
    expect(w.ctx.issues.get(idOf(w, 'ENG-5')).assignee).toBeNull();
  });

  test('on a Linear board it is made in Linear, as a person’s is, and not on one without', async () => {
    const plain = await setup();
    const docketOnly = await plain.chat.ok('create_issue', { title: 'Docket only' });
    expect(docketOnly['in_linear']).toMatch(/not synced/);
    expect(plain.w.ctx.issues.get(idOf(plain.w, 'ENG-1')).linearSync.state).toBe('');
    expect(plain.w.jobs.pushed).toEqual([]);

    const { w, board } = await connected();
    w.ctx.companions.setCompanions('omar', EVERYTHING, []);
    await setGrant(w.ctx, person(OMAR), board, 'omar', 'work');
    const chat = new Chat(mcpOf(w), agentWho('omar', OMAR), 't-linear');
    await chat.open();
    const made = await chat.ok('create_issue', { title: 'Follow up' });
    expect(made['in_linear']).toMatch(/made in Linear too/);
    const kid = await chat.ok('create_sub_issue', { parent: 'ENG-1', title: 'Part' });
    expect(kid['in_linear']).toMatch(/made in Linear too/);
    const theirs = await createIssue(w.ctx, person(SARA), boardOf(w, board), { title: 'Sara’s' });
    for (const ref of ['ENG-1', 'ENG-2', 'ENG-3']) {
      const id = idOf(w, ref);
      expect(w.ctx.issues.get(id).linearSync.state).toBe('pending');
      expect(w.jobs.pushed).toContainEqual({ board, issue: id });
    }
    expect(theirs.linearSync.state).toBe('pending');
  });

  describe('on a board only an assigned issue gives it', () => {
    const assigned = { kind: 'agent', agent: 'omar' } as const;

    test('create_issue adds to the board of an issue assigned to it, and list_boards says it may work there', async () => {
      const { w, chat } = await setup();
      await removeGrant(w);
      const ops = await teamBoard(w, 'OPS');
      await createIssue(w.ctx, person(SARA), ops, { title: 'Rotate the keys', assignee: assigned });
      const listed = (await chat.ok('list_boards'))['boards'] as { key: string; you_may: string }[];
      expect(listed.find((b) => b.key === 'OPS')?.you_may).toBe('read, comment, create, edit, move');
      expect(await chat.ok('create_issue', { title: 'Follow up' })).toMatchObject({ identifier: 'OPS-2' });
    });

    test('an owner who only reads the board gives it nothing to add to', async () => {
      const { w, chat } = await setup();
      await removeGrant(w);
      const ops = await teamBoard(w, 'OPS');
      await setMember(w.ctx, person(SARA), ops.id, OMAR, 'viewer');
      await createIssue(w.ctx, person(SARA), ops, { title: 'Rotate the keys', assignee: assigned });
      const listed = (await chat.ok('list_boards'))['boards'] as { key: string; you_may: string }[];
      expect(listed.find((b) => b.key === 'OPS')?.you_may).toBe('read, comment');
      expect(await chat.call('create_issue', { title: 'Follow up' })).toMatchObject({ error: true });
      expect(await chat.call('create_issue', { title: 'Follow up', board: 'OPS' })).toMatchObject({
        error: true,
        text: "You can't add issues to OPS: list_boards lists your boards.",
      });
    });

    test('with several boards it asks for the key', async () => {
      const { w, chat } = await setup();
      const ops = await teamBoard(w, 'OPS');
      await createIssue(w.ctx, person(SARA), ops, { title: 'Rotate the keys', assignee: assigned });
      expect(await chat.call('create_issue', { title: 'Follow up' })).toMatchObject({
        error: true,
        text: 'Say which board (its key): list_boards lists them.',
      });
      expect(await chat.ok('create_issue', { title: 'Follow up', board: 'OPS' })).toMatchObject({
        identifier: 'OPS-2',
      });
    });

    test('with no board it says where its owner gives one', async () => {
      const { w, chat } = await setup();
      await removeGrant(w);
      const refused = await chat.call('create_issue', { title: 'Follow up' });
      expect(refused.error).toBe(true);
      expect(refused.text).toContain('“Your agents here”');
    });
  });

  test('they change the board under the agent’s name, within its scope', async () => {
    const { w, chat } = await setup();
    const elsewhere = await teamBoard(w, 'OPS'); // sara's, never given to omar's agent
    await createIssue(w.ctx, person(SARA), elsewhere, { title: 'Secret' });
    await chat.ok('create_issue', { title: 'Write tests' });
    await chat.ok('update_issue', { issue: 'ENG-1', assignee: 'me' });
    expect(await chat.call('get_issue', { issue: 'OPS-1' })).toMatchObject({
      error: true,
      text: 'No issue OPS-1 that you can see.',
    });
    expect(await chat.call('update_issue', { issue: 'OPS-1', title: 'Mine now' })).toMatchObject({ error: true });
    expect(keys((await chat.ok('list_issues', { query: 'secret' }))['issues'])).toEqual([]);
    const issue = w.ctx.issues.get(idOf(w, 'ENG-1'));
    expect(historyOf(w.ctx, issue.id).some((h) => h.by === 'omar' && h.kind === 'edited')).toBe(true);
  });
});

describe('start_work', () => {
  test('on its owner’s issue it assigns it to the agent and starts it; again is refused', async () => {
    const { w, board, chat } = await setup();
    await setPipeline(w.ctx, person(SARA), board.id, { repo: 'acme/app' });
    await createIssue(w.ctx, person(OMAR), board, { title: 'Pick me' });
    const out = await chat.ok('start_work', { issue: 'ENG-1' });
    expect(out).toMatchObject({ mine: true, pipeline: 'auto' });
    const working = w.ctx.boards.statuses(board.id).find((s) => s.role === 'working');
    const issue = w.ctx.issues.find('ENG-1');
    expect(issue?.status).toBe(working?.id ?? '');
    expect(runOf(w.ctx, w.ctx.issues.get(issue?.id ?? ''))?.stage).toBe('queued');
    const again = await chat.call('start_work', { issue: 'ENG-1' });
    expect(again).toMatchObject({ error: true, text: 'An agent is already working on it.' });
    const moving = await chat.call('update_issue', { issue: 'ENG-1', status: 'Backlog' });
    expect(moving).toMatchObject({ error: true, text: 'An agent is working on it: only its owner moves it now.' });
  });

  test('on someone else’s words, or on its own proposal, it waits for its owner’s OK of the text', async () => {
    const { w, board, chat } = await setup();
    await setPipeline(w.ctx, person(SARA), board.id, { repo: 'acme/app' });
    await createIssue(w.ctx, person(SARA), board, { title: 'Sara’s words' });
    await chat.call('start_work', { issue: 'ENG-1' });
    const ready = w.ctx.boards.statuses(board.id).find((s) => s.role === 'ready');
    const sarasIssue = w.ctx.issues.get(idOf(w, 'ENG-1'));
    expect(sarasIssue.status).toBe(ready?.id ?? '');
    expect(sarasIssue.start).toMatchObject({ state: 'ask', why: 'Sara wrote it: it runs on this text, as it is now.' });
    expect(w.jobs.calls('startRun')).toHaveLength(0);
    await chat.call('create_issue', { title: 'My own idea' });
    await chat.call('start_work', { issue: 'ENG-2' });
    expect(w.ctx.issues.get(idOf(w, 'ENG-2')).start).toMatchObject({
      state: 'ask',
      why: 'omar wrote it: it runs on this text, as it is now.',
    });
    expect(w.jobs.calls('startRun')).toHaveLength(0);
  });

  test('never on a closed issue, nor on one an open issue blocks', async () => {
    const { w, board, chat } = await setup();
    await setPipeline(w.ctx, person(SARA), board.id, { repo: 'acme/app' });
    const p = await picture(w, board);
    expect(await chat.call('start_work', { issue: 'ENG-1' })).toMatchObject({
      error: true,
      text: 'It waits on ENG-2: it starts once those are closed, not before.',
    });
    expect(await chat.call('start_work', { issue: 'ENG-5' })).toMatchObject({
      error: true,
      text: 'It is closed (done or canceled): a person reopens it.',
    });
    expect(w.ctx.issues.get(p.form.id).assignee).toEqual({ kind: 'person', email: SARA });
    await moveIssue(w.ctx, person(SARA), p.api.id, statusId(w, board.id, 'Done'));
    expect((await chat.call('start_work', { issue: 'ENG-1' })).error).toBe(false);
  });
});
