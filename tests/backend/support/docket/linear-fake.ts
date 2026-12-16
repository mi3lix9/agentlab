// An in-memory Linear for the sync's tests: a team with Linear's default workflow (and its Duplicate state), people,
// issues with their relations, links, comments and history, and a board connected to it. The world's Linear service
// runs with this fake as its LinearClient and a folder of its own for the keys.
import { AuthenticationLinearError, NetworkLinearError } from '@linear/sdk';
import { eq } from 'drizzle-orm';
import { Effect, Layer } from 'effect';
import { mkdtempSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DocketBase } from '#backend/src/core/docket-base.ts';
import {
  BoardsAccessService,
  BoardsEditService,
  BoardsService,
  type LinearPerson,
  type PersonWho,
} from '#backend/src/features/boards/index.ts';
import { CommentsEditService, CommentsService } from '#backend/src/features/comments/index.ts';
import { FilesConfig } from '#backend/src/features/files/index.ts';
import { IssuesEditService, IssuesService, issueLinear, type LinearRef } from '#backend/src/features/issues/index.ts';
import {
  LinearClient,
  LinearKeysService,
  LinearUnreachable,
  type IssueInput,
  type LinearApi,
  type LinearIssue,
  type LinearOps,
  type LinearRelation,
  type LinearStateRow,
  type LinearTeam,
  type LinearUploadTarget,
} from '#backend/src/features/linear/index.ts';
import { LinearLedgerService } from '#backend/src/features/linear/ledger.service.ts';
import { linearTrouble } from '#backend/src/features/linear/utils/linear-parse.ts';
import type { Progress } from '#backend/src/features/linear/utils/types.ts';
import type { Ctx } from './ctx.ts';
import { SARA, person, teamBoard, world, type World } from './helpers.ts';
import { goAsync } from './legacy/run.ts';

export const TEAM: LinearTeam = { id: 'team-1', key: 'LIN', name: 'Linear team' };
export const STATES: LinearStateRow[] = [
  { id: 's-backlog', name: 'Backlog', type: 'backlog', color: '#bec2c8', position: 0 },
  { id: 's-todo', name: 'Todo', type: 'unstarted', color: '#e2e2e2', position: 1 },
  { id: 's-doing', name: 'In Progress', type: 'started', color: '#f2c94c', position: 2 },
  { id: 's-review', name: 'In Review', type: 'started', color: '#0f783c', position: 3 },
  { id: 's-done', name: 'Done', type: 'completed', color: '#5e6ad2', position: 4 },
  { id: 's-canceled', name: 'Canceled', type: 'canceled', color: '#95a2b3', position: 5 },
  { id: 's-duplicate', name: 'Duplicate', type: 'duplicate', color: '#95a2b3', position: 6 },
];
export const ME: LinearPerson = { id: 'u-me', name: 'Sara in Linear', email: 'sara@work.example', avatar: '' };
export const JORDAN: LinearPerson = {
  id: 'u-jordan',
  name: 'Jordan',
  email: 'jordan@work.example',
  avatar: 'https://a/b.png',
};
export const OMAR_L: LinearPerson = { id: 'u-omar', name: 'Omar', email: 'omar@example.com', avatar: '' };

// What the client makes of an error from the sdk: Linear not answering or turning the request down.
export const unreachable = (error: Error): LinearUnreachable =>
  new LinearUnreachable({ message: linearTrouble(error), detail: String(error) });

// Linear as a key it does not take sees it: every call fails.
export const down = (error: Error): LinearApi =>
  new Proxy({} as LinearApi, { get: () => () => Effect.fail(unreachable(error)) });

export class FakeLinear implements LinearApi {
  readonly issues = new Map<string, LinearIssue>();
  readonly labels = [
    { id: 'l-bug', name: 'bug' },
    { id: 'l-agent', name: 'agent' },
  ];
  readonly keys: string[] = [];
  readonly people = [ME, JORDAN, OMAR_L];
  readonly calls: string[] = []; // the writes Docket asked of it
  clock = Date.parse('2026-12-01T00:00:00Z');
  private n = 0;

  stamp(): string {
    this.clock += 1000;
    return new Date(this.clock).toISOString();
  }

  teamList: LinearTeam[] = [{ ...TEAM, issues: 3 }];
  teams() {
    return Effect.succeed(this.teamList);
  }
  viewer() {
    return Effect.succeed(ME);
  }
  users() {
    return Effect.succeed(this.people);
  }
  states() {
    return Effect.succeed({ states: STATES, labels: this.labels });
  }
  issuesSince(_team: string, label: string, since: string): Effect.Effect<LinearIssue[], LinearUnreachable> {
    return Effect.succeed(
      [...this.issues.values()].filter(
        (i) => i.updatedAt > since && (!label || i.labels.some((l) => l.toLowerCase() === label.toLowerCase())),
      ),
    );
  }
  issuesByIds(ids: string[]) {
    return Effect.succeed(ids.map((id) => this.issues.get(id)).filter((i): i is LinearIssue => i !== undefined));
  }
  ref(id: string): LinearRef {
    const i = this.issues.get(id);
    const state = STATES.find((s) => s.id === i?.stateId);
    return {
      id,
      identifier: i?.identifier ?? id,
      title: i?.title ?? '',
      url: i?.url ?? '',
      state: state?.name ?? '',
      type: state?.type ?? '',
    };
  }
  add(fields: Partial<LinearIssue> = {}): LinearIssue {
    const n = ++this.n;
    const issue: LinearIssue = {
      id: `lin-${n}`,
      identifier: `LIN-${n}`,
      url: `https://linear.app/x/issue/LIN-${n}`,
      title: `Linear ${n}`,
      description: '',
      priority: 0,
      estimate: null,
      dueDate: null,
      updatedAt: this.stamp(),
      archived: false,
      stateId: 's-todo',
      stateType: 'unstarted',
      stateName: 'Todo',
      labels: ['agent'],
      comments: [],
      assignee: null,
      parent: null,
      cycle: null,
      project: null,
      milestone: null,
      attachments: [],
      relations: [],
      subscribers: [],
      history: [],
      stateChange: null,
      ...fields,
    };
    this.issues.set(issue.id, issue);
    return issue;
  }
  // a relation made in Linear: both its issues list it, as Linear's relations and inverseRelations do
  relate(from: string, to: string, type: string, id = `r-${++this.n}`): string {
    const rel: LinearRelation = { id, type, from: this.ref(from), to: this.ref(to) };
    for (const end of [from, to]) {
      const i = this.issues.get(end);
      if (i) this.issues.set(end, { ...i, relations: [...i.relations, rel], updatedAt: this.stamp() });
    }
    return id;
  }
  private apply(issue: LinearIssue, input: IssueInput): LinearIssue {
    const state = STATES.find((s) => s.id === input.stateId);
    const names = input.labelIds.map((id) => this.labels.find((l) => l.id === id)?.name ?? '');
    const assignee =
      input.assigneeId === undefined ? issue.assignee : (this.people.find((p) => p.id === input.assigneeId) ?? null);
    const at = this.stamp();
    const moved = state !== undefined && state.id !== issue.stateId;
    const next: LinearIssue = {
      ...issue,
      // Docket's push changes it as the key's user, as Linear's history then says
      stateChange: moved ? { at, person: { id: ME.id, email: ME.email } } : issue.stateChange,
      title: input.title,
      description: input.description,
      priority: input.priority,
      estimate: input.estimate,
      dueDate: input.dueDate,
      stateId: state?.id ?? issue.stateId,
      stateType: state?.type ?? issue.stateType,
      stateName: state?.name ?? issue.stateName,
      labels: names,
      assignee,
      updatedAt: at,
    };
    this.issues.set(next.id, next);
    return next;
  }
  createIssue(_team: string, input: IssueInput): Effect.Effect<LinearIssue, LinearUnreachable> {
    this.calls.push('createIssue');
    return Effect.succeed(this.apply(this.add(), input));
  }
  updateIssue(id: string, input: IssueInput): Effect.Effect<LinearIssue, LinearUnreachable> {
    this.calls.push(`updateIssue ${id}${input.teamId && input.teamId !== TEAM.id ? ` team ${input.teamId}` : ''}`);
    const issue = this.issues.get(id);
    if (!issue) return Effect.fail(unreachable(new Error('Entity not found')));
    return Effect.succeed(this.apply(issue, input));
  }
  createComment(issue: string, body: string, parent?: string) {
    const found = this.issues.get(issue);
    const id = `c-${++this.n}`;
    if (found) {
      found.comments.push({
        id,
        body,
        createdAt: this.stamp(),
        parentId: parent ?? '',
        userName: 'API',
        userEmail: '',
        reactions: [],
        resolvedAt: '',
        resolvedByName: '',
        resolvedByEmail: '',
      });
    }
    return Effect.succeed(id);
  }
  private commentOf(id: string) {
    return [...this.issues.values()]
      .flatMap((i) => i.comments.map((c) => ({ issue: i, c })))
      .find((x) => x.c.id === id);
  }
  updateComment(id: string, body: string) {
    const found = this.commentOf(id);
    if (!found) return Effect.fail(unreachable(new Error('Entity not found')));
    found.c.body = body;
    return Effect.void;
  }
  deleteComment(id: string) {
    const found = this.commentOf(id);
    if (!found) return Effect.fail(unreachable(new Error('Entity not found')));
    found.issue.comments = found.issue.comments.filter((c) => c.id !== id);
    return Effect.void;
  }
  // as the key's user, the way Linear resolves a thread for whoever asks
  resolveComment(id: string) {
    this.calls.push(`resolveComment ${id}`);
    const found = this.commentOf(id);
    if (!found) return Effect.fail(unreachable(new Error('Entity not found')));
    Object.assign(found.c, { resolvedAt: this.stamp(), resolvedByName: ME.name, resolvedByEmail: ME.email });
    return Effect.void;
  }
  unresolveComment(id: string) {
    this.calls.push(`unresolveComment ${id}`);
    const found = this.commentOf(id);
    if (!found) return Effect.fail(unreachable(new Error('Entity not found')));
    Object.assign(found.c, { resolvedAt: '', resolvedByName: '', resolvedByEmail: '' });
    return Effect.void;
  }
  createRelation(from: string, to: string, type: string) {
    this.calls.push(`createRelation ${from} ${type} ${to}`);
    return Effect.succeed(this.relate(from, to, type));
  }
  deleteRelation(id: string) {
    this.calls.push(`deleteRelation ${id}`);
    for (const [key, i] of this.issues) {
      this.issues.set(key, { ...i, relations: i.relations.filter((r) => r.id !== id) });
    }
    return Effect.void;
  }
  createLink(issue: string, url: string, title: string) {
    this.calls.push(`createLink ${issue} ${url}`);
    const id = `a-${++this.n}`;
    const i = this.issues.get(issue);
    if (i) this.issues.set(issue, { ...i, attachments: [...i.attachments, { id, url, title, pr: null }] });
    return Effect.succeed(id);
  }
  deleteLink(id: string) {
    this.calls.push(`deleteLink ${id}`);
    for (const [key, i] of this.issues) {
      this.issues.set(key, { ...i, attachments: i.attachments.filter((a) => a.id !== id) });
    }
    return Effect.void;
  }
  fileUpload(contentType: string, filename: string, size: number) {
    this.calls.push(`fileUpload ${contentType} ${filename} ${size}`);
    const n = ++this.n;
    const target: LinearUploadTarget = {
      uploadUrl: `https://storage.example/put/${n}`,
      assetUrl: `https://uploads.linear.app/org/${n}/${filename}`,
      headers: [{ key: 'x-goog-meta', value: 'linear' }],
    };
    return Effect.succeed(target);
  }
}

// What the service gives a test: each of its Effects as a promise that rejects with the refusal it always threw.
type Promised<S> = {
  [K in keyof S]: S[K] extends (...args: infer A) => Effect.Effect<infer R, unknown>
    ? (...args: A) => Promise<R>
    : S[K];
};

function promised<S extends object>(service: S): Promised<S> {
  const entries = Object.entries(service).map(([name, member]): [string, unknown] => [
    name,
    typeof member === 'function'
      ? (...args: unknown[]) => goAsync((member as (...a: unknown[]) => Effect.Effect<unknown, unknown>)(...args))
      : member,
  ]);
  return Object.fromEntries(entries) as Promised<S>;
}

// The services Linear works with, as the world has them.
const worldServices = (ctx: Ctx) =>
  Layer.mergeAll(
    Layer.succeed(DocketBase, ctx),
    Layer.succeed(BoardsService, ctx.services.boards),
    Layer.succeed(BoardsAccessService, ctx.services.boardsAccess),
    Layer.succeed(BoardsEditService, ctx.services.boardsEdit),
    Layer.succeed(IssuesService, ctx.services.issues),
    Layer.succeed(IssuesEditService, ctx.services.issueEdit),
    Layer.succeed(CommentsService, ctx.services.comments),
    Layer.succeed(CommentsEditService, ctx.services.commentsEdit),
  );

// What a test hands the calls below: the Linear service as promises, and where its keys are.
export interface LinearDeps {
  secrets: string;
  sync: Promised<LinearOps>;
}

// An issue's sync state as pushes and pulls end it.
export function storeOf(ctx: Ctx) {
  const layer = LinearLedgerService.layer.pipe(Layer.provide(worldServices(ctx)));
  const ledger = Effect.runSync(Effect.service(LinearLedgerService).pipe(Effect.provide(layer)));
  return {
    endPush: (issue: string, rev: number, ended: { ok: true } | { ok: false; note: string }): void => {
      Effect.runSync(ledger.endPush(issue, rev, ended));
    },
    pulled: (issue: string): void => {
      Effect.runSync(ledger.pulled(issue));
    },
  };
}

// The calls the sync's tests make, as they were made before the services (the world and its dependencies come first).
export const setKey = (_ctx: Ctx, deps: LinearDeps, who: PersonWho, ref: string, key: string) =>
  deps.sync.setKey(who, ref, key);
export const setSettings = (
  _ctx: Ctx,
  deps: LinearDeps,
  who: PersonWho,
  ref: string,
  v: { on: boolean; team: string; label: string; comments: boolean },
) => deps.sync.setSettings(who, ref, v);
export const importStates = (_ctx: Ctx, deps: LinearDeps, who: PersonWho, ref: string) =>
  deps.sync.followWorkflow(who, ref);
export const teamsFor = (deps: LinearDeps, key: string) => deps.sync.teamsFor(key);
export const importBoard = (_ctx: Ctx, deps: LinearDeps, who: PersonWho, v: Parameters<LinearOps['importBoard']>[1]) =>
  deps.sync.importBoard(who, v);
// how far a job got, as a test hears it
type Heard = (done: number, total: number) => Promise<void>;
const progressOf =
  (heard: Heard): Progress =>
  (done, total) =>
    Effect.promise(() => heard(done, total));

export const pull = (_ctx: Ctx, deps: LinearDeps, board: string, opts: { all?: boolean; progress?: Heard } = {}) => {
  const { progress, ...rest } = opts;
  return deps.sync.pull(board, progress ? { ...rest, progress: progressOf(progress) } : rest);
};
export const repair = (_ctx: Ctx, deps: LinearDeps, board: string, progress?: Heard) =>
  deps.sync.repair(board, progress && progressOf(progress));
export const push = (_ctx: Ctx, deps: LinearDeps, board: string, issue: string) => deps.sync.push(board, issue);
export const runImport = (_ctx: Ctx, deps: LinearDeps, board: string, last: boolean, progress: Heard) =>
  deps.sync.runImport(board, last, progressOf(progress));
export const dropKey = (_ctx: Ctx, deps: LinearDeps, board: string) => deps.sync.dropKey(board);

// A world whose Linear is the fake, with a folder of its own for the keys; `files` is where it keeps its files.
export async function setup(
  key = 'ENG',
  files: Layer.Layer<FilesConfig> = FilesConfig.layer('/nonexistent/docket-files'),
): Promise<{ w: World; linear: FakeLinear; deps: LinearDeps; board: string }> {
  const linear = new FakeLinear();
  const secrets = mkdtempSync(join(tmpdir(), 'docket-secrets-'));
  const api = (apiKey: string): LinearApi => {
    linear.keys.push(apiKey);
    if (apiKey === 'lin_api_down') return down(new NetworkLinearError({ message: 'fetch failed' }, []));
    if (apiKey !== 'lin_api_good')
      return down(new AuthenticationLinearError({ message: 'Authentication required' }, []));
    return linear;
  };
  const edge = Layer.mergeAll(files, LinearKeysService.layer(secrets), Layer.succeed(LinearClient, { api }));
  const w = world(undefined, edge);
  w.clock.now = Date.parse('2026-12-02T00:00:00Z');
  const board = await teamBoard(w, key);
  const deps: LinearDeps = { secrets, sync: promised(w.ctx.services.linear) };
  return { w, linear, deps, board: board.id };
}

export async function connected(label = 'agent', files?: Layer.Layer<FilesConfig>) {
  const s = await setup('ENG', files);
  await setKey(s.w.ctx, s.deps, person(SARA), s.board, 'lin_api_good');
  await setSettings(s.w.ctx, s.deps, person(SARA), s.board, { on: true, team: 'LIN', label, comments: true });
  await importStates(s.w.ctx, s.deps, person(SARA), s.board);
  return s;
}

export function boardOf(w: World, id: string) {
  const board = w.ctx.boards.find(id);
  if (!board) throw new Error('no board');
  return board;
}

export function findLinear(w: World, linearId: string): string {
  return w.ctx.db.select().from(issueLinear).where(eq(issueLinear.linearId, linearId)).get()?.issue ?? '';
}

// Someone changes an issue in Linear.
export function changeInLinear(linear: FakeLinear, id: string, fields: Partial<LinearIssue>): void {
  const issue = linear.issues.get(id);
  if (!issue) throw new Error(`no Linear issue ${id}`);
  linear.issues.set(id, { ...issue, ...fields, updatedAt: linear.stamp() });
}
