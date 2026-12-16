// Hub -> Docket service: what people see and do on Docket. The hub forwards /api/docket/* with the gate's proof; the
// service finds the viewer itself and scopes every call to the boards they belong to (admins get counts only).
import {
  Actor,
  Ask,
  Assignee,
  BoardKind,
  BoardRole,
  BOARD_KEY,
  EstimateScale,
  HaltShown,
  HEX_COLOR,
  Priority,
  Relation,
  Resumable,
  RunWait,
  Stage,
  StatusRole,
  StatusType,
  Tool,
} from './docket-model.ts';
import { z } from 'zod';
import { JobView } from './jobs.ts';
import { Failure, call, type Output } from './rpc.ts';

import { LINEAR_FILE_PATH } from './docket-rules.ts';

export { RESUME_WORDS } from './docket-model.ts';
export { LINEAR_FILE_PATH, LINEAR_UPLOADS, linearUpload, shownFileUrl, UPLOAD_MAX } from './docket-rules.ts';

const Id = z.string().min(1).max(100);
const Ref = z.string().trim().min(1).max(100); // an issue's id or its identifier (ENG-12)
// where a page of closed issues starts: "<closed at>:<issue id>" ('' : nothing more)
const ClosedCursor = z.string().regex(/^(\d+:[^:]{0,100})?$/);
const BoardRef = z.string().trim().min(1).max(100); // a board's id or its key (ENG)
const Color = z.string().regex(HEX_COLOR);
const Day = z.string().regex(/^\d{4}-\d{2}-\d{2}$/);

export const BoardKey = z
  .string()
  .trim()
  .regex(BOARD_KEY, 'A key is 1 to 10 capital letters and digits, starting with a letter.');

// --- what people see ---------------------------------------------------------------------------------------------

export const Counts = z.object({
  open: z.number().int(),
  ready: z.number().int(),
  working: z.number().int(),
  review: z.number().int(),
  waiting: z.number().int(), // issues whose run waits on its agent's owner
});
export type Counts = z.infer<typeof Counts>;

export const BoardSummary = z.object({
  id: Id,
  key: z.string(),
  name: z.string(),
  kind: BoardKind,
  role: BoardRole,
  counts: Counts,
  linear: z.boolean(),
  members: z.number().int(), // people on it (a private board: its owner)
});

// A board the viewer owns that was archived: they restore it or delete it for good.
export const ArchivedBoard = z.object({
  id: Id,
  key: z.string(),
  name: z.string(),
  kind: BoardKind,
  linear: z.boolean(),
  issues: z.number().int(),
});

// A board an admin is not on: how much is on it, never what (a private board is named by its person only).
export const BoardCounts = z.object({ id: Id, kind: BoardKind, label: z.string(), counts: Counts });

export const Status = z.object({
  id: Id,
  name: z.string(),
  type: StatusType,
  color: Color,
  position: z.number(),
  role: StatusRole.nullable(),
  linear: z.string(), // the Linear state it follows ('' : by type)
});
export type Status = z.infer<typeof Status>;
export const StatusInput = Status.partial({ id: true, position: true, linear: true, role: true }).extend({
  color: Color.default('#bec2c8'),
});

export const Label = z.object({ name: z.string().min(1).max(60), color: Color });
export const Project = z.object({ id: Id, name: z.string().min(1).max(80), repo: z.string().max(200) });
export const View = z.object({
  id: Id,
  name: z.string().min(1).max(40),
  shared: z.boolean(), // the board's members see it; else only its maker
  filters: z.record(z.string(), z.unknown()).default({}),
  group: z.string().max(40).default(''),
  sort: z.string().max(40).default(''),
  layout: z.enum(['board', 'list']).default('board'),
});

export const Pipeline = z.object({
  on: z.boolean(),
  start: z.enum(['auto', 'ask']), // ask: each start waits for the agent owner's Start
  plans: z.enum(['always', 'risky', 'never']),
  merge: z.enum(['ask', 'low_risk', 'never']),
  rounds: z.number().int().min(0).max(10),
  wip: z.number().int().min(1).max(10), // runs at once per agent on this board
  repo: z.string().max(200), // the default repository ('' : each issue's project says, else the agent picks)
  agent: z.string().max(40), // the board's default agent, one of its setter's own ('' : none)
  // Ready issues that are unassigned or its agent's owner's go to the default agent by themselves, most urgent and
  // oldest first, within `wip`; never another person's, a blocked or a closed one
  autoPickup: z.boolean(),
});
export type Pipeline = z.infer<typeof Pipeline>;

export const LinearState = z.object({
  state: z.enum(['off', 'setup', 'ok', 'error']),
  team: z.string(),
  label: z.string(),
  comments: z.boolean(),
  note: z.string(),
  at: z.number(), // the last sync
  teams: z.array(z.object({ id: z.string(), key: z.string(), name: z.string() })),
  me: z.string(), // the key's Linear user, by name: their issues are the key owner's here ('' : not known yet)
  // the re-sync of every linked issue: "Re-syncing 340 of 1,214" while running
  repair: z.object({
    state: z.enum(['', 'running', 'done', 'error']),
    done: z.number().int(),
    total: z.number().int(),
    changed: z.number().int(), // issues it corrected
    at: z.number(),
    note: z.string(),
  }),
});

// Someone in Linear who is not on the board, as Linear shows them; read-only.
export const LinearPerson = z.object({ id: z.string(), name: z.string(), email: z.string(), avatar: z.string() });
export const Cycle = z.object({
  id: z.string(),
  number: z.number().int(),
  name: z.string(),
  starts: z.string(),
  ends: z.string(),
});
export const Milestone = z.object({ id: z.string(), name: z.string() });

// An issue at the other end of a relation, or a parent: on the board (issue is its id), or only in Linear (issue '',
// read-only, with Linear's identifier, title and state).
export const IssueRefView = z.object({
  issue: z.string(),
  identifier: z.string(),
  title: z.string(),
  state: z.string(), // its status's name, or Linear's state's
  closed: z.boolean(), // done, canceled or a duplicate
  url: z.string(), // Linear's ('' : on the board only)
});

export const LinkView = z.object({
  id: Id,
  url: z.string(),
  title: z.string(),
  pr: z.object({ repo: z.string(), number: z.number().int(), state: z.string() }).nullable(), // a GitHub PR
  by: z.string(), // who linked it, by name
  at: z.number(),
  linear: z.boolean(), // Linear has it
});

const LinearKey = z.string().trim().min(1, 'Paste a Linear API key.').max(200);
export const LinearTeam = z.object({ id: z.string(), key: z.string(), name: z.string(), issues: z.number().int() });

export const Person = z.object({ email: z.string(), handle: z.string(), name: z.string() });
export const Member = Person.extend({ role: BoardRole });
export const Grant = z.object({ agent: z.string(), owner: z.string(), level: z.enum(['read', 'work']) });

// Whom an issue can be assigned to on this board: its members and their agents (each in its companions' roles).
export const Assignable = z.object({
  assignee: Assignee,
  name: z.string(),
  handle: z.string(),
  owner: z.string(), // the person it is, or whose agent it is
});

export const Companion = z.object({
  agent: z.string(),
  handle: z.string(),
  name: z.string(),
  tools: z.array(Tool),
  bot: z.string(),
});

export const AskView = z.object({
  kind: Ask,
  text: z.string(),
  at: z.number(),
  to: z.string(), // the agent owner it waits on
  mergeAt: z.number(), // > now while a merge's yes can still be undone
});

export const IssueCard = z.object({
  id: Id,
  board: Id,
  identifier: z.string(),
  number: z.number().int(),
  title: z.string(),
  status: Id,
  position: z.number(),
  priority: Priority,
  labels: z.array(z.string()),
  project: z.string(), // a project id ('' : none)
  assignee: Assignee.nullable(),
  assigneeName: z.string(),
  // Linear's assignee when they are not on the board (assignee is then null): shown, never editable here
  linearAssignee: LinearPerson.nullable(),
  mine: z.boolean(), // assigned to the viewer or one of their agents
  estimate: z.number().nullable(),
  due: z.string(),
  parent: z.string(),
  children: z.tuple([z.number().int(), z.number().int()]), // [done, all]
  comments: z.number().int(),
  blocked: z.boolean(), // an open issue blocks it
  waitingOn: z.array(z.string()), // the open issues that block it, by identifier: "Waiting on ENG-12"
  closed: z.boolean(), // in a done or canceled status: agents never start it
  duplicateOf: z.string(), // the issue it duplicates, by identifier ('' : none)
  cycle: Cycle.nullable(), // Linear's, read-only
  milestone: Milestone.nullable(), // its project's milestone in Linear, read-only
  links: z.number().int(), // its links and PRs
  creator: Actor,
  stage: Stage.nullable(),
  // a stopping or failed run's chats (null: none, or a run that is not over); stuck: its owner stops them in T3
  halt: z.object({ state: HaltShown, why: z.string() }).nullable(),
  // its run failed or stopped and the agent keeps a chat holding its plan (the OK given, or not): Resume goes back to it
  resume: Resumable,
  ask: AskView.nullable(),
  pr: z.object({ repo: z.string(), number: z.number().int(), url: z.string() }).nullable(),
  note: z.string(), // where its run stands, in a line
  wait: RunWait.nullable(), // why its queued run has not started (null: not queued, or nothing names why)
  picked: z.string(), // why its run's agent picked the repository it works in ('' : the board or project named it)
  ran: z.number().nullable(), // when its run last moved, ms (null: no run)
  waitsOn: z.enum(['', 'you', 'someone', 'stuck']),
  linear: z.object({ key: z.string(), url: z.string(), synced: z.enum(['', 'ok', 'pending', 'error']) }),
  archived: z.boolean(),
  created: z.number(),
  updated: z.number(),
  entered: z.number(), // when it came into its status
});
export type IssueCard = z.infer<typeof IssueCard>;

export const Board = z.object({
  board: z.object({
    id: Id,
    key: z.string(),
    name: z.string(),
    kind: BoardKind,
    description: z.string(),
    role: BoardRole,
    estimates: EstimateScale,
    pipeline: Pipeline,
    linear: LinearState,
  }),
  statuses: z.array(Status.extend({ count: z.number().int() })), // count: all its issues, also the closed ones left out
  labels: z.array(Label),
  projects: z.array(Project),
  views: z.array(View),
  members: z.array(Member),
  people: z.array(Person), // the cluster's people not on it, whom its owners can add ([] : not an owner)
  invites: z.array(z.object({ email: z.string(), by: z.string(), at: z.number() })),
  grants: z.array(Grant),
  assignable: z.array(Assignable),
  companions: z.array(Companion), // the viewer's own, the ones their @mentions reach
  issues: z.array(IssueCard), // the open ones and the ones closed since `closed.since`
  // closed issues closed before `since` are left out: `older` of them, newest first from `closed` with before=`next`
  closed: z.object({ since: z.number(), older: z.number().int(), next: ClosedCursor }),
  version: z.string(), // a hash of the rest: the board's ETag, so a page asking with If-None-Match gets a 304
  // the issues' calls to agents that wait on another try or ran out of them, newest first
  jobs: z.array(z.object({ issue: Id, job: JobView })),
  me: Person.extend({ agents: z.array(z.string()) }), // the viewer and their own agents
  // the repositories in the viewer's own agents' workspaces, as each agent last sent them
  repos: z.array(z.object({ agent: z.string(), folder: z.string(), github: z.string() })),
  repoFolder: z.string(), // the one of them the board's repository names ('' : none set, or none of them)
  scale: z.array(z.number()),
  reactions: z.array(z.string()),
});
export type Board = z.infer<typeof Board>;

export const CommentAuthor = z.union([
  Actor,
  z.object({ kind: z.literal('linear'), id: z.string(), name: z.string() }),
]);
export const CommentView = z.object({
  id: Id,
  parent: z.string(),
  body: z.string(),
  author: CommentAuthor,
  authorName: z.string(),
  created: z.number(),
  edited: z.number(),
  deleted: z.boolean(),
  reactions: z.array(z.object({ emoji: z.string(), people: z.array(z.string()), mine: z.boolean() })),
  mentions: z.array(z.string()),
  linear: z.boolean(), // Linear has it
  resolved: z.number(), // when its thread was resolved (0 : open); set on a thread's first comment
  resolvedBy: z.string(), // their name
});

export const HistoryEntry = z.object({
  at: z.number(),
  kind: z.string(),
  by: z.string(),
  from: z.string(),
  to: z.string(),
  detail: z.string(),
});

export const MentionRun = z.object({
  id: Id,
  agent: z.string(),
  companion: z.string(),
  comment: z.string(),
  state: z.enum(['queued', 'started', 'answered', 'failed']),
  thread: z.string(),
  reason: z.string(),
  asked: z.number(),
  ended: z.number(),
});

export const Issue = z.object({
  issue: IssueCard.extend({ body: z.string(), subscribed: z.boolean() }),
  comments: z.array(CommentView),
  history: z.array(HistoryEntry),
  // each both ways, as Linear shows them; `issue` is the other end's id ('' : only in Linear, read-only)
  relations: z.array(
    IssueRefView.extend({
      id: Id,
      type: z.enum(['blocks', 'blocked_by', 'related', 'duplicate', 'duplicated_by']),
    }),
  ),
  parentRef: IssueRefView.nullable(), // its parent, also when that is only in Linear
  links: z.array(LinkView), // pull requests and other links, newest first
  children: z.array(Id),
  mentions: z.array(MentionRun),
  jobs: z.array(JobView), // the calls to agents about it, live: waiting, retrying ("not reachable"), failed
});
export type Issue = z.infer<typeof Issue>;

// Who a notice or an ask comes from: a person, an agent (`companion` its companion's name when in that role), or Docket
export const NoticeActor = z.object({
  kind: z.enum(['person', 'agent', 'docket']),
  name: z.string(),
  agent: z.string(), // the agent's id ('' : not an agent)
  companion: z.string(), // its companion's name ('' : none)
});
export type NoticeActor = z.infer<typeof NoticeActor>;

export const Notice = z.object({
  id: z.number().int(),
  issue: z.string(), // identifier
  board: z.string(),
  title: z.string(), // the issue's title, or the board's name for an invitation
  kind: z.enum(['mention', 'reply', 'assigned', 'ask', 'invite', 'status']),
  by: z.string(),
  actor: NoticeActor,
  comment: z.string(), // the comment's id ('' : none)
  excerpt: z.string(), // the comment's first words ('' : none)
  canceled: z.boolean(), // a status notice: canceled, else done
  at: z.number(),
  read: z.boolean(),
});

export const NOTICES_SHOWN_DAYS = 14; // how far back Needs you lists notices
export const NOTICES_SHOWN = 50; // and how many at most

// An issue a Needs-you row is about: its identifier, its board's key and its title
const NeedIssue = z.object({ issue: z.string(), board: z.string(), title: z.string() });

// --- what people do ----------------------------------------------------------------------------------------------

export const Acted = z.object({ message: z.string(), issue: IssueCard.nullable() });
export type Acted = z.infer<typeof Acted>;

// A refusal's one-tap way through: the person gives their agent this level on the board (setGrant), then tries again.
export const GrantOffer = z.object({
  kind: z.literal('grant'),
  board: z.string(), // its id
  key: z.string(), // ENG
  agent: z.string(),
  name: z.string(), // the companion or agent as the person @mentioned it
  level: z.enum(['read', 'work']),
});
export type GrantOffer = z.infer<typeof GrantOffer>;

// What a refused Docket call answers: the error, and an offer when one tap clears it.
export const Refused = Failure.extend({ offer: GrantOffer.optional() });
export type Refused = z.infer<typeof Refused>;

const IssueFields = z.object({
  title: z.string().max(300),
  body: z.string().max(50_000),
  priority: z.number().int().min(0).max(4),
  labels: z.array(z.string().max(60)).max(30),
  assignee: Assignee.nullable(),
  estimate: z.number().nullable(),
  due: z.union([Day, z.literal('')]),
  parent: z.string().max(100), // an issue ('' : none)
  project: z.string().max(100), // a project id ('' : none)
});

const act = <I extends z.ZodType>(path: string, input: I) =>
  call({ method: 'POST', path: `/api/docket/${path}`, input, output: Acted });

export const docket = {
  boards: call({
    method: 'GET',
    path: '/api/docket/boards',
    input: z.object({}),
    output: z.object({
      boards: z.array(BoardSummary),
      archived: z.array(ArchivedBoard),
      others: z.array(BoardCounts),
      me: Person,
    }),
  }),
  board: call({ method: 'GET', path: '/api/docket/board', input: z.object({ board: BoardRef }), output: Board }),
  // the board's closed issues closed before `before` (a board's `closed.next`; '' : its window's start), newest first
  closed: call({
    method: 'GET',
    path: '/api/docket/closed',
    input: z.object({ board: BoardRef, before: ClosedCursor.default('') }),
    output: z.object({ issues: z.array(IssueCard), next: ClosedCursor }), // next '' : no more
  }),
  issue: call({ method: 'GET', path: '/api/docket/issue', input: z.object({ ref: Ref }), output: Issue }),
  // the board's issues whose description or comments hold the words (titles the page matches itself)
  search: call({
    method: 'GET',
    path: '/api/docket/search',
    input: z.object({ board: BoardRef, q: z.string().trim().min(2).max(200) }),
    output: z.object({ ids: z.array(z.string()) }),
  }),
  inbox: call({
    method: 'GET',
    path: '/api/docket/inbox',
    input: z.object({}),
    output: z.object({ unread: z.number().int(), items: z.array(Notice) }),
  }),
  // Home's Needs-you rows, one per thing: what waits on the viewer, and their newest notices
  needs: call({
    method: 'GET',
    path: '/api/docket/needs',
    input: z.object({}),
    output: z.object({
      // their agents' issues waiting on their OK: a run's ask (a plan, a merge, a question...) or a start
      asks: z
        .array(
          NeedIssue.extend({
            kind: Ask,
            text: z.string(),
            by: NoticeActor, // the agent, in its companion's role when it works the issue as one
            pr: z.object({ repo: z.string(), number: z.number().int(), url: z.string() }).nullable(),
            at: z.number(), // ms
          }),
        )
        .default([]),
      unread: z.number().int(),
      notices: z.array(Notice).default([]), // the newest NOTICES_SHOWN of NOTICES_SHOWN_DAYS, read or not, but asks
      // their agents' Docket calls that ran out of tries
      failed: z
        .array(
          NeedIssue.extend({
            job: z.string(),
            what: z.string(),
            reason: z.string(),
            agent: z.string(),
            at: z.number(),
          }),
        )
        .default([]),
      // their agents' runs queued with nothing holding them (QUEUED_STUCK_MS)
      stuck: z.array(NeedIssue.extend({ agent: z.string(), at: z.number() })).default([]),
      // their agents' issues whose run failed or stopped with a chat to go back to, until they Resume or dismiss it
      resumes: z
        .array(
          NeedIssue.extend({
            stage: z.enum(['failed', 'stopped']),
            kind: z.enum(['plan', 'approved', 'review']),
            agent: z.string(),
            at: z.number(),
          }),
        )
        .default([]),
    }),
  }),
  // the MCP tools, and the sets the viewer's agents and companions have (each agent sends its own)
  tools: call({
    method: 'GET',
    path: '/api/docket/tools',
    input: z.object({}),
    output: z.object({
      tools: z.array(z.object({ name: Tool, title: z.string(), description: z.string(), writes: z.boolean() })),
      agents: z.array(z.object({ agent: z.string(), own: z.array(Tool), linked: z.boolean() })),
      companions: z.array(Companion),
    }),
  }),

  createBoard: act(
    'create-board',
    z.object({ key: BoardKey, name: z.string().trim().min(1).max(60), kind: BoardKind.default('team') }),
  ),
  editBoard: act(
    'edit-board',
    z.object({
      board: BoardRef,
      key: BoardKey.optional(),
      name: z.string().trim().min(1).max(60).optional(),
      description: z.string().max(2000).optional(),
      estimates: EstimateScale.optional(),
    }),
  ),
  archiveBoard: act('archive-board', z.object({ board: BoardRef })),
  restoreBoard: act('restore-board', z.object({ board: BoardRef })),
  // for good, by an owner who typed its key or name: its issues and all on them, its people and grants, its files
  deleteBoard: act('delete-board', z.object({ board: BoardRef, confirm: z.string().max(100) })),
  setMember: act('set-member', z.object({ board: BoardRef, email: z.string(), role: BoardRole })),
  removeMember: act('remove-member', z.object({ board: BoardRef, email: z.string() })),
  answerInvite: act(
    'answer-invite',
    z.object({ board: BoardRef, email: z.string(), accept: z.boolean(), role: BoardRole.default('member') }),
  ),
  setGrant: act('set-grant', z.object({ board: BoardRef, agent: z.string(), level: z.enum(['none', 'read', 'work']) })),
  setStatuses: act('set-statuses', z.object({ board: BoardRef, statuses: z.array(StatusInput).min(6).max(40) })),
  setLabels: act('set-labels', z.object({ board: BoardRef, labels: z.array(Label).max(200) })),
  setProjects: act(
    'set-projects',
    z.object({ board: BoardRef, projects: z.array(Project.partial({ id: true })).max(100) }),
  ),
  saveView: act('save-view', z.object({ board: BoardRef, view: View.partial({ id: true, shared: true }) })),
  deleteView: act('delete-view', z.object({ board: BoardRef, view: Id })),
  setPipeline: act('set-pipeline', z.object({ board: BoardRef, pipeline: Pipeline.partial() })),
  setHandle: act('set-handle', z.object({ handle: z.string(), name: z.string().max(60).optional() })),

  linearKey: act('linear-key', z.object({ board: BoardRef, key: z.string().trim().max(200) })), // '' removes it
  linearSettings: act(
    'linear-settings',
    z.object({
      board: BoardRef,
      on: z.boolean(),
      team: z.string().max(60).default(''),
      label: z.string().max(60).default(''),
      comments: z.boolean().default(true),
    }),
  ),
  linearStates: act('linear-states', z.object({ board: BoardRef })), // statuses follow the team's workflow
  linearResync: act('linear-resync', z.object({ board: BoardRef })), // re-reads every linked issue (a job)
  // a key not kept yet, checked: the teams it sees (POST, so the key is never in an address or a log)
  linearTeams: call({
    method: 'POST',
    path: '/api/docket/linear-teams',
    input: z.object({ key: LinearKey }),
    output: z.object({ teams: z.array(LinearTeam) }),
  }),
  // a new board from a Linear team: the key kept, sync on, the team's workflow; its first pull is the job `job`
  linearImport: call({
    method: 'POST',
    path: '/api/docket/linear-import',
    input: z.object({
      key: LinearKey,
      team: z.string().min(1).max(60),
      kind: BoardKind.default('team'),
      name: z.string().trim().min(1).max(60),
    }),
    output: z.object({ message: z.string(), board: z.string(), job: z.string() }),
  }),
  // that job, for its importer: progress { done, total } while it runs
  linearImportJob: call({
    method: 'GET',
    path: '/api/docket/linear-import',
    input: z.object({ job: Id }),
    output: z.object({ job: JobView }),
  }),

  createIssue: act(
    'create-issue',
    IssueFields.partial().extend({
      board: BoardRef,
      title: z.string().max(300),
      status: Id.optional(),
    }),
  ),
  editIssue: act('edit-issue', IssueFields.partial().extend({ issue: Ref })),
  moveIssue: act('move-issue', z.object({ issue: Ref, status: Id, before: Ref.optional() })),
  bulk: act(
    'bulk',
    z.object({
      issues: z.array(Ref).min(1).max(500),
      values: IssueFields.pick({ priority: true, assignee: true, estimate: true, due: true, project: true })
        .partial()
        .extend({
          status: Id.optional(),
          addLabels: z.array(z.string().max(60)).optional(),
          removeLabels: z.array(z.string().max(60)).optional(),
          archive: z.literal(true).optional(),
        }),
    }),
  ),
  relate: act('relate', z.object({ issue: Ref, type: z.union([Relation, z.literal('blocked_by')]), to: Ref })),
  unrelate: act('unrelate', z.object({ issue: Ref, relation: Id })),
  // issues to another board the caller can edit too: one transaction, an outcome per issue (an issue whose agent is
  // working on it stays, saying so); each gets a new key there, its old one still finds it
  moveIssues: call({
    method: 'POST',
    path: '/api/docket/move-issues',
    input: z.object({ issues: z.array(Ref).min(1).max(500), board: BoardRef }),
    output: z.object({
      message: z.string(),
      results: z.array(z.object({ issue: z.string(), moved: z.boolean(), to: z.string(), why: z.string() })),
    }),
  }),
  addLink: act('add-link', z.object({ issue: Ref, url: z.url().max(2000), title: z.string().max(200).default('') })),
  removeLink: act('remove-link', z.object({ issue: Ref, link: Id })),
  archiveIssue: act('archive-issue', z.object({ issue: Ref })),
  unarchiveIssue: act('unarchive-issue', z.object({ issue: Ref })),
  // the board's archived issues, last archived first (linear: Linear archived it, so it is unarchived there)
  archived: call({
    method: 'GET',
    path: '/api/docket/archived',
    input: z.object({ board: BoardRef }),
    output: z.object({
      issues: z.array(
        z.object({
          id: Id,
          identifier: z.string(),
          title: z.string(),
          at: z.number(),
          by: z.string(),
          linear: z.boolean(),
        }),
      ),
    }),
  }),
  subscribe: act('subscribe', z.object({ issue: Ref, on: z.boolean() })),

  comment: act(
    'comment',
    z.object({ issue: Ref, body: z.string().max(20_000), parent: Id.optional(), id: Id.optional() }),
  ),
  editComment: act('edit-comment', z.object({ comment: Id, body: z.string().max(20_000) })),
  deleteComment: act('delete-comment', z.object({ comment: Id })),
  react: act('react', z.object({ comment: Id, emoji: z.string().min(1).max(16) })),
  // resolves (or opens again) the thread a comment is in
  resolveThread: act('resolve-thread', z.object({ comment: Id, resolved: z.boolean() })),
  // an agent's (or its companion's) comment its owner sends to Linear
  shareComment: act('share-comment', z.object({ comment: Id })),

  // the run, for its agent's owner
  start: act('start', z.object({ issue: Ref })),
  stop: act('stop', z.object({ issue: Ref })),
  // a failed or stopped run taken back to its chat and plan; dismiss: leave it, and Needs you stops listing it
  resume: act('resume', z.object({ issue: Ref })),
  dismissResume: act('dismiss-resume', z.object({ issue: Ref })),
  decide: act('decide', z.object({ issue: Ref, yes: z.boolean(), text: z.string().max(2000).default('') })),
  undo: act('undo', z.object({ issue: Ref })),

  readInbox: act('read-inbox', z.object({ issue: Ref.optional() })),
  // one notice read or unread again, or taken out of the inbox
  markNotice: act('mark-notice', z.object({ notice: z.number().int(), read: z.boolean() })),
  dismissNotice: act('dismiss-notice', z.object({ notice: z.number().int() })),
  retryJob: act('retry-job', z.object({ issue: Ref, job: Id })),
} as const;

// --- what the web app reads, by name -------------------------------------------------------------------------------

export type {
  Actor,
  BoardKind,
  BoardRole,
  EstimateScale,
  Priority,
  RunWait,
  Stage,
  StatusRole,
  StatusType,
} from './docket-model.ts';
export type Halt = z.infer<typeof HaltShown>;
export type Waits = IssueCard['waitsOn'];
export type BoardSummary = z.infer<typeof BoardSummary>;
export type ArchivedBoard = z.infer<typeof ArchivedBoard>;
export type Label = z.infer<typeof Label>;
export type Project = z.infer<typeof Project>;
export type View = z.infer<typeof View>;
export type LinearState = z.infer<typeof LinearState>;
export type LinearPerson = z.infer<typeof LinearPerson>;
export type IssueRefView = z.infer<typeof IssueRefView>;
export type LinkView = z.infer<typeof LinkView>;
export type LinearTeam = z.infer<typeof LinearTeam>;
export type Person = z.infer<typeof Person>;
export type Assignable = z.infer<typeof Assignable>;
export type Companion = z.infer<typeof Companion>;
export type AskView = z.infer<typeof AskView>;
export type CommentAuthor = z.infer<typeof CommentAuthor>;
export type CommentView = z.infer<typeof CommentView>;
export type HistoryEntry = z.infer<typeof HistoryEntry>;
export type MentionRun = z.infer<typeof MentionRun>;
export type Relation = Issue['relations'][number];
export type Notice = z.infer<typeof Notice>;
export type Boards = Output<typeof docket.boards>;
export type Inbox = Output<typeof docket.inbox>;
export type ClosedPage = Output<typeof docket.closed>;
export type Archived = Output<typeof docket.archived>;
export type Tools = Output<typeof docket.tools>;
export type Imported = Output<typeof docket.linearImport>;
export type Moved = Output<typeof docket.moveIssues>;
export type MoveResult = Moved['results'][number];
// what a change answers: its word and the issue it changed, or move-issues' outcome per issue
export type Reply = Acted | Moved;

// --- files: bytes in and out, beside the JSON calls ---------------------------------------------------------------

// What an upload may be, known from its first bytes (never from the name or type the browser sent)
export const FileType = z.enum([
  'image/png',
  'image/jpeg',
  'image/gif',
  'image/webp',
  'image/avif',
  'image/heic',
  'application/pdf',
]);
export type FileType = z.infer<typeof FileType>;
export const FileId = z.string().regex(/^[a-f0-9]{32}$/);

export const Uploaded = z.object({
  id: FileId,
  name: z.string(), // the file's name, its extension the one its bytes are
  type: FileType,
  size: z.number().int(),
  url: z.string(), // what the Markdown links to: the attachment route, or Linear's own address on a synced board
  markdown: z.string(), // ![name](url) for an image, [name](url) for a PDF
  attached: z.boolean(), // also added to the issue as a link (on a synced board, a Linear attachment)
});
export type Uploaded = z.infer<typeof Uploaded>;

// Raw routes: their query is checked against `input`; the answer is the file's bytes (upload: Uploaded as JSON).
export const docketFiles = {
  // a Linear upload this board shows (its issues, comments or links), fetched with the board's Linear key
  linear: { method: 'GET', path: LINEAR_FILE_PATH, input: z.object({ board: BoardRef, url: z.string().max(2000) }) },
  // the body is the file's bytes (any content type); `issue` also adds it to that issue
  upload: {
    method: 'POST',
    path: '/api/docket/upload',
    input: z.object({ board: BoardRef, issue: Ref.optional(), name: z.string().max(200).default('') }),
    output: Uploaded,
  },
  attachment: { method: 'GET', path: '/api/docket/attachment', input: z.object({ id: FileId }) },
} as const;
