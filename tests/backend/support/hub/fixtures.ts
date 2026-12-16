// Example on-disk data for the hub's tests and throwaway instance, as the Python parts wrote it (hub/tests/fixtures.py
// ported): cluster.json, rendered compose files, secrets, two companions (one with a companion.db), T3 databases.
// What the host watcher saw comes from the fake host API (fake.ts), over the same NOW.
// Usage: bun tests/hub/support/fixtures.ts <folder> (wipes it first).
import { isChatApp } from '@agentlab/core/chat-apps';
import { person, type ClusterJson } from '@agentlab/platform/cluster';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import {
  ITEM_FIELDS,
  LINE_FIELDS,
  events,
  messages,
  POLL_FIELDS,
  PULL_FIELDS,
  toColumns,
  type LineData,
  type LineKind,
  type LineState,
} from '@agentlab/platform/companion';
import { mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { pollOptions, pollVoters, pollsTable } from '#backend/src/features/posts/index.ts';
import { pullLabels, pulls } from '#backend/src/features/reviews/index.ts';
import { schema } from '#backend/src/features/tasks/index.ts';
import { emptyCompanionDb } from './companion-db.ts';
import { writeChats, type Chat as T3Chat } from './t3db.ts';

const { decisions: decisionsTable, ledgerItems: ledgerItemsTable, tasks, thread } = schema;

export const PYTHON = join(import.meta.dir, 'fixtures', 'python');
export const AGENTS = ['admin', 'sara', 'lab'] as const;
export const OWNER: Record<string, string> = {
  admin: 'admin@example.com',
  sara: 'sara@example.com',
  lab: 'sara@example.com',
};
export const COMPANION = 'scout'; // admin's, on Slack; OTHER is sara's, on Telegram
export const OTHER = 'helper';
export const GB = 2 ** 30;
export const NOW = Date.now() / 1000; // epoch seconds: the golden's offsets count in it; what a file or table holds is epoch ms
const inMs = (seconds: number): number => Math.round(seconds * SECOND_MS);
// Omar's picture in the chat app (a heartbeat person's avatar URL), drawn offline
export const OMAR =
  "data:image/svg+xml,%3Csvg xmlns='http://www.w3.org/2000/svg' viewBox='0 0 8 8'%3E%3Crect width='8' height='8' fill='%230d9488'/%3E%3C/svg%3E";

type Json = Record<string, unknown>;

// agentctl's rendering of cluster.example.toml with what these tests need: sign-in off, per-person disks, a pair host,
// three agents and a companion on each app.
export function cluster(): ClusterJson {
  const example = JSON.parse(readFileSync(join(PYTHON, 'cluster.example.json'), 'utf8')) as ClusterJson;
  const template = example.agents.at(0);
  if (!template) throw new Error('cluster.example.json has no agent');
  return {
    ...example,
    pair_domain: '{id}-t3.example.com',
    auth: {
      ...example.auth,
      mode: 'none',
      ingress: 'loopback',
      cloudflare: { ...example.auth.cloudflare, team: 'example' },
    },
    agents: AGENTS.map((a, i) => ({
      ...template,
      id: a,
      owner: OWNER[a] ?? '',
      path: `/srv/agentlab/agents/${a}`,
      upstream: `http://agent-${a}`,
      hostname: `agent-${a}`,
      subnet: `10.207.${i + 1}.0/24`,
      pair_host: a === 'admin' ? `${a}-t3.example.com` : '',
      color: a === 'sara' ? 'green' : '',
    })),
    storage: { ...example.storage, mode: 'per-person', person_size: '60G' },
    hub: { ...example.hub, extra_stacks: ['media'] },
    companions: [
      { name: COMPANION, display_name: 'Scout', agent: 'admin' },
      { name: OTHER, display_name: 'Helper', agent: 'sara' },
    ],
    channels: [
      ...channelsOf(COMPANION, person(OWNER['admin'] ?? ''), ['slack']),
      ...channelsOf(OTHER, person(OWNER['sara'] ?? ''), ['telegram']),
    ],
  };
}

// A companion's chat apps: a channel of each app, owned by the person `owner`, with it attached by bare ids.
export function channelsOf(name: string, owner: string, apps: readonly string[]): ClusterJson['channels'] {
  return apps.filter(isChatApp).map((app) => ({
    id: `${name}-${app}`,
    app,
    owner,
    label: app,
    attach: [{ companion: name, name, default: true, triggers: [], access: [], hooks: null, bare_ids: true }],
  }));
}

function dump(path: string, data: unknown): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, JSON.stringify(data, null, 1));
}

function write(path: string, text: string): void {
  mkdirSync(dirname(path), { recursive: true });
  writeFileSync(path, text);
}

export function iso(t: number): string {
  return `${new Date(Math.trunc(t) * 1000).toISOString().slice(0, 19)}Z`;
}

function rendered(root: string): void {
  dump(join(root, 'cluster.json'), cluster());
  const stacks: Record<string, string> = { 'agentlab-core': 'edge' };
  for (const a of AGENTS) stacks[`agentlab-agent-${a}`] = 'agent';
  stacks[`agentlab-companion-${COMPANION}`] = 'companion';
  stacks[`agentlab-companion-${OTHER}`] = 'companion';
  for (const [sid, service] of Object.entries(stacks)) {
    write(
      join(root, 'rendered', 'compose', sid, 'docker-compose.yml'),
      '# Rendered by agentctl from /etc/agentlab/cluster.toml: edit that, then `agentctl apply`.\n' +
        `services:\n  ${service}:\n    image: agentlab/${service}:latest\n    restart: unless-stopped\n`,
    );
  }
}

function secrets(root: string): void {
  const files: Record<string, string> = {
    'coolify.token': 'example-token\n',
    'cloudflare-api.token': 'example-token\n',
    [`channels/${COMPANION}-slack/bot-token.txt`]: 'xoxb-example\n',
    [`channels/${COMPANION}-slack/owner.txt`]: 'U0EXAMPLE\n',
    [`channels/${OTHER}-telegram/telegram-owner.txt`]: '123456789\n',
    [`companions/${COMPANION}/github-app-key.pem`]: '-----BEGIN RSA PRIVATE KEY-----\nexample\n',
    'unmapped-note.txt': 'something\n',
  };
  for (const [name, text] of Object.entries(files)) write(join(root, 'secrets', name), text);
}

type Item = typeof ledgerItemsTable.$inferInsert;
type LedgerRow = [kind: Item['kind'], state: Item['state'], ago: number, data: Json];

// The companion's ledger: every message in and out of a task, with its state.
export function ledgerItems(): Item[] {
  const walk = (states: readonly string[], start: number): [string, number, string][] =>
    states.map((s, i) => [s, inMs(start + 5 * i), '']);
  // Sara's case: what she wrote, what went to her, the owner's private word, and what waits on them
  const t2: LedgerRow[] = [
    ['in', 'received', 290, { label: 'Sara', text: 'Can you summarise the incident thread for the postmortem?' }],
    [
      'message',
      'sent',
      240,
      { to: 'colleague', label: 'Sara', text: 'Here is the summary:\n- 09:12 alerts fired\n- 09:40 fixed' },
    ],
    [
      'final',
      'sent',
      235,
      { to: 'case', label: 'you', text: 'Sent Sara the summary. I did not read the on-call notes yet.' },
    ],
    ['in', 'received', 200, { label: 'Admin', private: true, text: 'Did you check the on-call notes too?' }],
    ['final', 'sent', 180, { to: 'case', label: 'you', text: 'Not yet: they add one more step at 09:31.' }],
    ['message', 'sent', 150, { to: 'colleague', label: 'Sara', text: 'One more step at 09:31, from on-call.' }],
    [
      'message',
      'refused',
      130,
      { to: '', text: 'Posted it.', note: '"to" is required: the person, "owner", "thread", or "#channel"' },
    ],
    [
      'approval',
      'replaced',
      120,
      {
        action: 'Post the summary in #general',
        note: 'replaced by a newer request: Post the summary in #incidents',
      },
    ],
    [
      'approval',
      'awaiting_owner',
      100,
      {
        action: 'Post the summary in #incidents',
        details: 'A new message in #incidents, from Leafy, for the postmortem.',
      },
    ],
  ];
  const t1: LedgerRow[] = [
    ['in', 'received', 900, { label: 'Sara', text: 'Draft the release notes for 2.4' }],
    ['approval', 'awaiting_owner', 600, { action: 'Publish the release notes draft to the docs site' }],
  ];
  // an errand: the requester's ask, the reply the owner sent on with Send
  const t3: LedgerRow[] = [
    ['in', 'received', 7200, { label: 'Omar', text: 'Can you book a room for the 10:00 sync?' }],
    ['message', 'sent', 7000, { to: 'requester', label: 'Omar', text: 'Booked: Room 2 at 10:00.' }],
    ['final', 'sent', 6990, { to: 'thread', text: 'Booked Room 2 and told Omar.' }],
    // what Omar never saw: the owner's word in the errand's own thread (their DM), its answer there, one in T3
    ['in', 'received', 6900, { label: 'Admin', text: 'Put it on my calendar too.' }],
    ['final', 'sent', 6880, { to: 'thread', text: 'Added the 10:00 sync to your calendar.' }],
    ['final', 'sent', 6850, { to: 't3', text: 'Room 2 seats 8 and has a screen.' }],
  ];
  const paths: Record<string, string[]> = {
    received: ['received'],
    sent: ['received', 'sent'],
    refused: ['received', 'refused'],
    replaced: ['received', 'awaiting_owner', 'replaced'],
    awaiting_owner: ['received', 'awaiting_owner'],
  };
  const rows: Item[] = [];
  for (const [task, list] of [
    ['t1', t1],
    ['t2', t2],
    ['t3', t3],
  ] as const) {
    list.forEach(([kind, state, ago, data], i) => {
      const at = NOW - ago;
      const history = walk(kind === 'final' ? ['sent'] : (paths[state] ?? []), at);
      rows.push({
        id: `${task}#${i + 1}`,
        taskId: task,
        seq: i + 1,
        kind,
        state,
        atMs: inMs(at),
        ...toColumns(ITEM_FIELDS, { ...data, history }),
        updatedMs: inMs(NOW),
      });
    });
  }
  return rows;
}

// t1's thread as it stands in Slack: Sara, another app streaming, Scout, an edit, a deletion.
export function threadLines(): (typeof thread.$inferInsert)[] {
  const said: [string, string, LineKind, string, LineState, string[], number][] = [
    ['1.1', 'Sara', 'person', 'Can you summarise the incident thread for the postmortem?', 'said', [], 280],
    ['1.2', 'Floos', 'app', 'Pulling the numbers for the outage window…', 'said', [], 270],
    ['1.3', 'Scout', 'companion', 'On it. I will post the summary here.', 'said', [], 260],
    ['1.4', 'Sara', 'person', 'Include the timeline too', 'edited', ['timeline.png'], 250],
    ['1.5', 'Floos', 'app', '', 'deleted', [], 240],
    ['2.1', 'You', 'owner', 'Keep it under a page, please', 'said', [], 230],
  ];
  // as the Python companion wrote them: no `markup` yet (the hub reads them as Markdown)
  const python = (data: Omit<LineData, 'markup'>): LineData => data as LineData;
  return said.map(([ts, who, kind, text, state, files, ago]) => ({
    id: `t1|${ts}`,
    task: 't1',
    at: inMs(NOW - ago),
    ...toColumns(
      LINE_FIELDS,
      python({
        ts,
        who,
        kind,
        avatar: '',
        app: 'slack',
        where: '#incidents',
        text,
        files,
        state,
        link: `https://example.slack.com/archives/C0INC/p${ts.replace('.', '')}`,
        side: ts.startsWith('2.') ? 'private' : 'thread',
      }),
    ),
    updated: inMs(NOW),
  }));
}

export function taskCards(slack: string): (typeof tasks.$inferInsert)[] {
  const caseLink = 'https://example.slack.com/archives/D0OWNER/p2';
  // a colleague's case has a copy in the owner's DM; an errand answers in the sender's own thread, so it has none
  const dmHead = { ch: 'D0OWNER', ts: '2.1', md: '📋 Sara' };
  const ownCase = JSON.stringify({ head: 'own', mode: 'private', copy: dmHead, private: { ch: 'D0OWNER', ts: '2.2' } });
  const errandCase = JSON.stringify({ head: 'errand', mode: 'private', copy: null, private: dmHead });
  // where each chat started and why; t3 is from a companion too old to say
  const route = { project: '/workspace/app/apps/api', routeBy: 'named', routeWhy: 'the ask names "api"' } as const;
  const common = { requester: 'Sara', chatLink: slack, source: 'slack', updatedMs: inMs(NOW) };
  const ms = (at: number) => Date.parse(iso(at));
  return [
    {
      ...common,
      ...route,
      id: 't1',
      title: 'Draft the release notes',
      summary: '- Sara asked for a postmortem summary of the incident thread\n- Nothing waits on you',
      copiedN: 3,
      copiedTotal: 5,
      kind: 'task',
      status: 'waiting',
      waiting: 'approval',
      createdMs: ms(NOW - 900),
      threadId: 'th1',
      party: 'colleague',
      phase: 'waiting_owner',
      caseLink,
      case: ownCase,
    },
    {
      ...common,
      ...route,
      id: 't2',
      title: 'Summarise the incident thread',
      kind: 'task',
      status: 'working',
      createdMs: ms(NOW - 300),
      threadId: 'th2',
      startedBy: 'Sara',
      via: 'in the requests channel #asks',
      approvedBy: 'Admin',
      party: 'colleague',
      phase: 'waiting_owner',
      caseLink,
      case: ownCase,
    },
    {
      ...common,
      requester: 'Omar',
      id: 't3',
      title: 'Book the meeting room',
      kind: 'errand',
      status: 'done',
      outcome: 'Booked.',
      createdMs: ms(NOW - 7200),
      endedMs: ms(NOW - 7000),
      party: 'errand',
      phase: 'answered',
      caseLink,
      case: errandCase,
    },
    {
      ...common,
      ...route,
      requester: '',
      chatLink: '',
      id: 't4',
      title: 'Review example/app#12',
      kind: 'review',
      status: 'done',
      outcome: 'Review posted on <https://github.com/example/app/pull/12#issuecomment-1|example/app#12> · 2 findings',
      createdMs: ms(NOW - 5000),
      endedMs: ms(NOW - 4000),
      threadId: 'th4',
      via: 'from the hub',
      party: 'owner',
      phase: 'answered',
    },
  ];
}

// What waits on the owner: a post for Sara's case, a request, and one the hub answered.
export function decisions(): (typeof decisionsTable.$inferInsert)[] {
  type Row = typeof decisionsTable.$inferInsert;
  const one = (id: string, kind: Row['kind'], state: Row['state'], at: number, fields: Partial<Row>): Row => ({
    id,
    kind,
    state,
    atMs: inMs(at),
    yes: 'Approve',
    no: 'Decline',
    ...fields,
  });
  return [
    one('item|t2|4', 'post', 'waiting', NOW - 100, {
      title: 'Post this?',
      body: '**To #incidents:**\n> Postmortem summary: alerts at 09:12, on-call step at 09:31, fixed at 09:40.',
      who: 'Sara',
      taskId: 't2',
      yes: 'Post it',
      no: "Don't post",
      change: true,
    }),
    one('ask|C0REQ:7.1', 'request', 'waiting', NOW - 60, {
      title: 'Omar asks',
      body: 'Can someone rotate the staging database password before Friday?',
      who: 'Omar',
    }),
    one('item|t3|2', 'reply', 'approved', NOW - 900, {
      title: 'Send to Omar?',
      who: 'Omar',
      taskId: 't3',
      result: 'Send: done.',
    }),
  ];
}

function companionDb(path: string): void {
  const slack = 'https://example.slack.com/archives/C0EXAMPLE/p1';
  const ev: [number, string, string, string | null, string | null, string, boolean][] = [
    [NOW - 7000, 'sent', 'Booked the meeting room', 't3', '#general', 'Room 2, 10:00', true],
    [NOW - 3000, 'files', 'Shared the report', 't2', 'Sara', 'report.pdf', true],
    [NOW - 2500, 'sent', 'Review of example/app#12: 2 findings · QA verified', 't4', 'example/app#12', '', true],
    [NOW - 2400, 'sent', 'Review result for app#12', null, 'Omar', 'Slack refused the DM: not_in_channel', false],
    [NOW - 120, 'task', 'New task from Sara', 't2', '', '', true],
    // t2 is a case: Sara's conversation, the owner's private exchange about it, a message sent on their word
    [
      NOW - 290,
      'received',
      'Sara wrote',
      't2',
      null,
      'Can you summarise the incident thread for the postmortem?',
      true,
    ],
    [
      NOW - 240,
      'sent',
      'Reply to Sara',
      't2',
      'Sara',
      'Here is the summary:\n- 09:12 alerts fired\n- 09:40 fixed',
      true,
    ],
    [NOW - 200, 'private', 'You asked Leafy', 't2', null, 'Did you check the on-call notes too?', true],
    [NOW - 180, 'private', 'Leafy answered you', 't2', null, 'Not yet: they add one more step at 09:31.', true],
    [NOW - 150, 'sent', 'Message to Sara (on your word)', 't2', 'Sara', 'One more step at 09:31, from on-call.', true],
    [NOW - 100, 'approval', 'Asked you to approve: post the summary in #incidents', 't2', null, 'for Sara', true],
  ];
  const poll = {
    question: 'Lunch on Thursday?',
    channel: 'general',
    link: slack,
    multiple: false,
    closed: null,
    options: [
      {
        label: 'Pizza',
        votes: 2,
        voters: [
          { name: 'Sara', avatar: '' },
          { name: 'Admin', avatar: '' },
        ],
      },
      { label: 'Salad', votes: 0, voters: [] },
    ],
  };
  const review12 = {
    status: 'done',
    outcome: '2 findings · QA verified',
    task: 't4',
    head: 'abc1234',
    at: iso(NOW - 4000),
    counts: { findings: 2, blocking: 0, open: 0, open_blocking: 0, qa: 'pass' },
    run: { n: 1, of: 3, done: true },
    plan: {
      complexity: 'small',
      risk: false,
      guard: false,
      sized: 'quick',
      reviewer: 'standard',
      lanes: 3,
      models: 'lead low · Haiku/low context · lanes Sonnet/low a d, Haiku/low c · Sonnet/low verify',
    },
  };
  const pull = {
    title: 'Add the export button',
    url: 'https://github.com/example/app/pull/12',
    draft: false,
    author: 'example-admin',
    avatar: '',
    labels: [{ name: 'feature', color: '0e8a16' }],
    additions: 120,
    deletions: 8,
    created: iso(NOW - 86400),
    updated: iso(NOW - 3600),
    head: 'abc1234',
    ci: 'passing',
    review: review12,
  };
  // #12 is done; #13 and #14 were asked for with it and are still going (a review batch)
  const reviewing = { status: 'working', outcome: '', task: 't5', head: '', at: iso(NOW - 600) };
  const queued = { status: 'queued', outcome: 'Waiting for a free slot', task: '', head: '', at: '' };
  const worst = {
    status: 'done',
    outcome: '2 findings (1 blocking) · QA partly verified',
    task: 't6',
    head: 'old1234',
    at: iso(NOW - 5000),
    counts: { findings: 2, blocking: 1, open: 0, open_blocking: 0, qa: 'partial' },
    plan: {
      complexity: 'medium',
      risk: true,
      guard: true,
      sized: 'standard',
      reviewer: 'standard',
      advised: 2,
      lanes: 4,
      models:
        'lead medium · Haiku/low context · lanes Opus/medium a b, Haiku/low c, Sonnet/medium d · Opus/medium verify',
    },
    detail: {
      findings: [
        {
          title: 'Revoked grants survive the migration',
          severity: 'blocking',
          lane: 'correctness',
          path: 'api/src/migrate/inputs.ts',
          line: 88,
          start_line: 80,
          body:
            'The stop list is applied before the role defaults, so a grant revoked for a role ' +
            'comes back on the next run.',
          link: 'https://github.com/example/app/blob/old1234/api/src/migrate/inputs.ts#L80-L88',
          excerpt:
            '   const grants = await load(role);\n' +
            '-  const kept = applyDefaults(grants).filter(notStopped);\n' +
            '+  const kept = applyDefaults(grants.filter(notStopped));\n' +
            '   return kept;',
        },
        {
          title: 'migratedAdditionsFor re-reads the same table per role',
          severity: 'non-blocking',
          lane: 'performance',
          path: 'api/src/migrate/additions.ts',
          line: 41,
          start_line: null,
          body: 'Load the grants once and group them; 40 roles means 40 queries today.',
          link: 'https://github.com/example/app/blob/old1234/api/src/migrate/additions.ts#L41',
        },
      ],
      qa: {
        verdict: 'partial',
        text: '4 of 6 claims verified. Revoking a grant could not be checked: the staging seed has no revoked grants.',
        url: 'https://github.com/example/app/pull/15#issuecomment-1',
      },
      review_url: 'https://github.com/example/app/pull/15#pullrequestreview-1',
    },
  };
  const pullRows: (typeof pulls.$inferInsert)[] = [];
  const labelRows: (typeof pullLabels.$inferInsert)[] = [];
  for (const [number, title, hours, review] of [
    [12, pull.title, 1, review12],
    [13, 'Fix the date picker on Safari', 2, { ...reviewing, run: { n: 2, of: 3, done: false } }],
    [14, 'Bump the API client', 3, { ...queued, run: { n: 3, of: 3, done: false } }],
    // the worst case for a narrow screen: a long title, labels, a blocking result and new commits since
    [
      15,
      'refactor(api): reduce migration-inputs to the tenantless ops grants, one role-default entry per role, ' +
        'revoke and stop lists and one pure migratedAdditionsFor [ENG-6025]',
      4,
      worst,
    ],
  ] as const) {
    const p: Json = { ...pull, title, url: `https://github.com/example/app/pull/${number}`, review };
    if (number === 14) p['draft'] = true;
    if (number === 15) {
      p['labels'] = [
        { name: 'lane:red', color: 'd73a4a' },
        { name: 'agent', color: 'ededed' },
      ];
      Object.assign(p, { additions: 3684, deletions: 67853, head: 'new5678' });
    }
    const { updated: _updated, labels, ...fields } = p;
    const id = `example/app#${number}`;
    pullRows.push({
      id,
      repo: 'example/app',
      number,
      updated: iso(NOW - hours * 3600),
      ...toColumns(PULL_FIELDS, fields),
    });
    for (const [position, label] of (labels as { name: string; color: string }[]).entries())
      labelRows.push({ pullId: id, position, ...label });
  }
  const { db, close } = emptyCompanionDb(path);
  db.insert(tasks).values(taskCards(slack)).run();
  db.insert(ledgerItemsTable).values(ledgerItems()).run();
  db.insert(thread).values(threadLines()).run();
  db.insert(events)
    .values(ev.map(([at, kind, title, task, to, detail, ok]) => ({ at: inMs(at), kind, title, task, to, detail, ok })))
    .run();
  // what the chat state manager did to t2's T3 chat: settled once answered, made active when it needed the owner again
  const chatStep = (at: number, title: string, outcome: string, by: string) => ({
    at: inMs(at),
    kind: 'trace',
    title,
    task: 't2',
    to: 'system',
    detail: JSON.stringify({ step: 'chat', outcome, data: { thread: 'thread-t2', by } }),
    ok: true,
  });
  db.insert(events)
    .values([
      chatStep(NOW - 230, 'Chat settled', 'it was answered', 'phase change'),
      chatStep(NOW - 110, 'Chat made active', 'it waits on you', 'phase change'),
    ])
    .run();
  // what went to people and channels: the sent and files events above, each with what produced it
  db.insert(messages)
    .values(
      ev
        .filter(([, kind]) => kind === 'sent' || kind === 'files')
        .map(([at, kind, title, task, to, detail, ok]) => ({
          at: inMs(at),
          source: title.startsWith('Review')
            ? ('review' as const)
            : to?.startsWith('#')
              ? ('post' as const)
              : ('message' as const),
          task,
          to: to ?? '',
          title,
          text: kind === 'files' ? '' : detail,
          files: kind === 'files' ? [detail] : [],
          link: '',
          ok,
        })),
    )
    .run();
  // what only the messages table holds: a team reminder, a vacation reply, the digest and a notice to its owner
  db.insert(messages)
    .values([
      {
        at: inMs(NOW - 1800),
        source: 'reminder',
        task: 't4',
        to: 'Ali',
        title: 'Reminded Ali',
        text: "🌴 On Sara's behalf while they're away:\nThe release PR waits for your review: it is the last one for Friday.\n\nReply snooze to pause these.",
        files: [],
        link: '',
        ok: true,
      },
      {
        at: inMs(NOW - 3600),
        source: 'vacation',
        task: 't2',
        to: 'Omar',
        title: 'Message to Omar',
        text: "🌴 On Sara's behalf while they're away:\nBack on Monday, I will answer then.",
        files: [],
        link: `${slack}77`,
        ok: true,
      },
      {
        at: inMs(NOW - 5000),
        source: 'digest',
        task: null,
        to: 'you',
        title: 'Vacation mode, the last day',
        text: 'Reminded: Ali about the release PR.\n3 came in, 2 answered for you.',
        files: [],
        link: '',
        ok: true,
      },
      {
        at: inMs(NOW - 6000),
        source: 'notice',
        task: null,
        to: 'you',
        title: 'Test message on Slack',
        text: 'A test from the hub: Scout reaches you here on Slack.',
        files: [],
        link: '',
        ok: true,
      },
    ])
    .run();
  const { options, ...pollFields } = poll;
  db.insert(pollsTable)
    .values({
      id: 'p1',
      task: 't1',
      open: true,
      closes: inMs(NOW + 86400),
      updated: inMs(NOW),
      ...toColumns(POLL_FIELDS, pollFields),
    })
    .run();
  for (const [position, option] of options.entries()) {
    db.insert(pollOptions).values({ pollId: 'p1', position, label: option.label, votes: option.votes }).run();
    for (const [at, voter] of option.voters.entries())
      db.insert(pollVoters)
        .values({ pollId: 'p1', option: position, position: at, ...voter })
        .run();
  }
  db.insert(pulls).values(pullRows).run();
  db.insert(pullLabels).values(labelRows).run();
  db.insert(decisionsTable).values(decisions()).run();
  close();
}

function companion(root: string): void {
  const helper = join(root, 'companions', OTHER);
  dump(join(helper, 'heartbeat.json'), {
    name: OTHER,
    agent: 'sara',
    app: 'telegram',
    apps: ['telegram'],
    connections: { telegram: true },
    at: inMs(NOW + 1e6),
    connected: true,
  });
  dump(join(helper, 'settings-schema.json'), []);
  dump(join(root, 'agents', 'sara', 'workspace', '.companion', OTHER, 'status.json'), {
    state: 'not configured',
    error: '',
  });
  write(
    join(root, 'agents', 'admin', 'workspace', '.companion', COMPANION, 'logs', 'companion.log'),
    '2026-11-02 10:00:00 scout: connected to Slack\n2026-11-02 10:00:05 scout: 1 task waiting\n',
  );
  const folder = join(root, 'companions', COMPANION);
  companionDb(join(folder, 'companion.db'));
  dump(join(root, 'rendered', 'companions-template.json'), {
    [COMPANION]: {
      template_from: 'a1b2c3d',
      template_to: 'e4f5a6b',
      result: 'conflict',
      detail: 'template update needs merging (conflicts in: bot/prompts.py)',
      at: '2026-11-02T04:31:00+03:00',
    },
  });
  dump(join(folder, 'heartbeat.json'), {
    name: COMPANION,
    agent: 'admin',
    // stays "live" while the throwaway instance runs; from NOW, so the golden's offset never drifts a second
    at: inMs(NOW + 1e6),
    since: inMs(NOW - 86400),
    connected: true,
    app: 'slack',
    apps: ['slack'],
    connections: { slack: true },
    mode: 'review',
    workspace: 'example',
    channels: [
      { id: 'C1', name: 'general', member: true },
      { id: 'C2', name: 'random', member: false },
    ],
    people: [
      { id: 'U0ALI', name: 'Ali', avatar: '' },
      { id: 'U0OMAR', name: 'Omar', avatar: OMAR },
    ],
    github: {
      ready: true,
      bot: 'scout-example',
      accounts: ['example'],
      at: inMs(NOW),
      error: '',
      repos: ['example/qa-evidence', 'example/secrets'],
    },
  });
  dump(join(folder, 'settings-schema.json'), [
    {
      key: 'mode',
      label: 'Mode',
      type: 'choice',
      options: [
        { value: 'review', label: 'Review before sending' },
        { value: 'auto', label: 'Send on its own' },
      ],
      default: 'review',
      group: 'who',
    },
    { key: 'access', label: 'People', type: 'people', when: { mode: ['review'] }, default: [], group: 'who' },
    {
      key: 'reviews',
      label: 'Reviews for others',
      type: 'bool',
      default: true,
      help: 'Off: Scout turns down review requests from other people and answers that reviews are turned off. You can still start reviews yourself, and reviews already running finish.',
      group: 'reviews',
    },
    {
      key: 'review_slots',
      label: 'Reviews at a time',
      type: 'choice',
      options: [1, 2, 3, 4, 5, 6].map((n) => ({ value: String(n), label: String(n) })),
      default: '4',
      group: 'reviews',
    },
    { key: 'github_user', label: 'Your GitHub username', type: 'text', default: 'example-admin', group: 'reviews' },
    {
      key: 'qa_evidence_repo',
      label: 'QA screenshots repository',
      type: 'text',
      default: '',
      source: 'github_repos',
      group: 'reviews',
    },
  ]);
  dump(join(folder, 'settings.json'), {});
}

// Each agent's chats (fixtures/t3-chats.json): the thread's row and payload as T3 writes them, its runs as
// [status, requested s ago, completed s ago or null], and a request it waits on.
export interface Chat {
  thread: string;
  title: string;
  project: string;
  payload: Record<string, unknown>;
  runs: [string, number, number | null][];
  request: string;
}
export const CHATS = JSON.parse(readFileSync(join(import.meta.dir, 'fixtures', 't3-chats.json'), 'utf8')) as Record<
  string,
  Chat[]
>;

// T3's time format, `secondsAgo` before NOW (whole seconds)
export function t3Iso(secondsAgo: number): string {
  return `${new Date(Math.trunc(NOW - secondsAgo) * 1000).toISOString().slice(0, 19)}.000Z`;
}

export function chat(c: Chat): T3Chat {
  return {
    thread: c.thread,
    title: c.title,
    project: c.project,
    payload: c.payload,
    runs: c.runs.map(([status, start, done]) => ({
      status,
      requested: t3Iso(start),
      completed: done === null ? null : t3Iso(done),
    })),
    request: c.request,
    requestAt: t3Iso(780),
    updated: t3Iso(0),
  };
}

function t3(root: string): void {
  for (const a of AGENTS) {
    const folder = join(root, 'agents', a, 'home', '.t3', 'userdata');
    mkdirSync(folder, { recursive: true });
    const chats = CHATS[a];
    if (chats) writeChats(join(folder, 'statev2.sqlite'), chats.map(chat));
  }
}

export function makeFixtures(root: string): void {
  rmSync(root, { recursive: true, force: true });
  rendered(root);
  secrets(root);
  companion(root);
  t3(root);
  mkdirSync(join(root, 'data'), { recursive: true });
}

if (import.meta.main) {
  const root = process.argv[2];
  if (!root) throw new Error('usage: bun tests/hub/support/fixtures.ts <folder>');
  makeFixtures(root);
}
