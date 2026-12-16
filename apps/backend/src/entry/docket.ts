// The Docket service: its database and changes feed, its queue and worker, its links to the agents, and its HTTP app
// for the hub. The features' services are built here as one layer; this file only puts them together.
import { ChangesFeed, serveFeed, type Allowed, type FeedApi } from '@agentlab/platform/changes';
import { ClusterFile } from '@agentlab/platform/cluster';
import { runMain } from '@agentlab/platform/io/main';
import { every } from '@agentlab/platform/io/time';
import { fromHost, keyBytes, type Trust } from '@agentlab/platform/auth';
import { useContracts } from '@agentlab/platform/rpc/fastify';
import { Cause, Effect, Exit, Fiber, Layer, ManagedRuntime } from 'effect';
import Fastify, { type FastifyInstance } from 'fastify';
import { readFileSync } from 'node:fs';
import type { Base } from '@/core/base.ts';
import { Database, MIGRATIONS } from '@/core/database.ts';
import { DocketBase } from '@/core/docket-base.ts';
import { DocketJobs, type DocketJobsApi } from '@/core/docket-jobs.ts';
import { DocketQueue, type Workers } from '@/core/docket-queue.ts';
import { Http } from '@/core/http.ts';
import { Log } from '@/core/log.ts';
import { Runner } from '@/core/runner.ts';
import { Transaction } from '@/core/transaction.ts';
import {
  AgentLinkCallsService,
  AgentLinkController,
  AgentLinkOptions,
  AgentLinkService,
  type LinkOptions,
  type LinksApi,
} from '@/features/agent-link/index.ts';
import { BoardsAccessService, BoardsController, BoardsEditService, BoardsService } from '@/features/boards/index.ts';
import {
  CommentsController,
  CommentsEditService,
  CommentsPortsLayer,
  CommentsService,
} from '@/features/comments/index.ts';
import { CompanionsViewService } from '@/features/companions/index.ts';
import { catalogue, DocketMcpMcp, DocketMcpService } from '@/features/docket-mcp/index.ts';
import { FilesConfig, FilesController, FilesPortsLayer, FilesService } from '@/features/files/index.ts';
import {
  InboxHubAddress,
  InboxNoticesController,
  InboxNoticesJobs,
  InboxNoticesService,
  InboxPortsLayer,
} from '@/features/inbox/index.ts';
import {
  IssuesBoardReadController,
  IssuesBoardReadService,
  IssuesCompanionsService,
  IssuesController,
  IssuesEditService,
  IssuesPortsLayer,
  IssuesReadService,
  IssuesRepository,
  IssuesService,
} from '@/features/issues/index.ts';
import { LinearClient, LinearController, LinearJobs, LinearKeysService, LinearLayer } from '@/features/linear/index.ts';
import {
  MentionReportLayer,
  MentionViewLayer,
  MentionsPortsLayer,
  MentionsViewService,
} from '@/features/mentions/index.ts';
import { PeopleController, PeoplePortsLayer, PeopleService, PeopleViewerController } from '@/features/people/index.ts';
import {
  RunsController,
  RunsDocketLayer,
  RunsJobs,
  RunsJobsController,
  RunsMentionsService,
  RunsPortsLayer,
  RunsStuckService,
  RunsViewService,
} from '@/features/runs/index.ts';

const CLUSTER_CHECK_MS = 5000; // a new or removed agent is dialled or dropped this soon

// The service's settings, from its environment (agentctl renders them into the docket container).
export interface Env {
  port: number;
  db: string; // <DOCKET_DATA>/docket.db: <data>/docket mounted at /data
  files: string; // <DOCKET_DATA>/files: uploads and the Linear file cache
  secrets: string; // <data>/secrets/docket: links/<agent>.key, linear/<board>.key
  cluster: string; // cluster.json
  gateKey: string; // the gate's session.key: proofs are checked with it
  hub: string; // the hub on network agentlab-docket, for notify
  publishedOwner: string; // one-person clusters on a host port: no edge, so no identity headers
  // where the hub's published listener reaches Docket: its fixed address on network agentlab-docket, which only the
  // hub and Docket are on
  publishedAddress: string;
  publishedPort: number;
  allowNone: boolean; // auth.mode "none" answers only when explicitly allowed (local testing)
}

// What a listener trusts: only the published one takes a request without a sign-in as the published port's person.
export function trustOf(env: Env, key: Uint8Array | undefined, published: boolean): Trust {
  return { key, publishedOwner: published ? env.publishedOwner : '', allowNone: env.allowNone };
}

export function readEnv(env: Record<string, string | undefined> = process.env): Env {
  return {
    port: Number(env['DOCKET_PORT'] ?? 8080),
    db: `${env['DOCKET_DATA'] ?? '/data'}/docket.db`,
    files: `${env['DOCKET_DATA'] ?? '/data'}/files`,
    secrets: env['DOCKET_SECRETS'] ?? '/secrets',
    cluster: env['AGENTLAB_CLUSTER'] ?? '/etc/agentlab/cluster.json',
    gateKey: env['DOCKET_GATE_KEY'] ?? '/gate/session.key',
    hub: env['DOCKET_HUB'] ?? 'http://hub:8081', // the hub's internal port, where it hears Docket's notices
    publishedOwner: env['DOCKET_PUBLISHED_OWNER'] ?? '',
    publishedAddress: env['DOCKET_PUBLISHED_ADDRESS'] ?? '',
    publishedPort: Number(env['DOCKET_PUBLISHED_PORT'] ?? 8082),
    allowNone: env['DOCKET_ALLOW_NONE'] === '1',
  };
}

// What the service is given from outside its features: where the files are kept, where the Linear keys are kept, and
// Linear itself (LinearClient.layer; a fake in the tests).
export type Edge = FilesConfig | LinearKeysService | LinearClient;

// The edge as the service runs it: the files folder and the secrets folder, and the real Linear.
export const edgeOf = (files: string, secrets: string): Layer.Layer<Edge> =>
  Layer.mergeAll(FilesConfig.layer(files), LinearKeysService.layer(secrets), LinearClient.layer);

// The issues' port to the companions, as the companions' view fills it (the companions import the issues' own features,
// so the port is filled here rather than in the companions' index).
const issuesCompanionsPort = Layer.effect(
  IssuesCompanionsService,
  Effect.map(CompanionsViewService, (c) =>
    IssuesCompanionsService.make({
      companionsOf: (agents) => c.companionsOf(agents),
      reposOf: (agents) => c.reposOf(agents),
      agentSets: (agents) => c.agentSets(agents),
    }),
  ),
);

// The runs' port to the mentions, as the mentions' view fills it (the runs lead to the mentions' index through the
// chats, so the port is filled here rather than there).
const runsMentionsPort = Layer.effect(
  RunsMentionsService,
  Effect.map(MentionsViewService, (m) => RunsMentionsService.make({ retrying: m.retrying })),
);

// What the service is set up with beside its edge: how it dials its agents, and where the hub hears of notices.
export interface DocketSettings {
  link: LinkOptions;
  hub: string;
}

// The features' services over `base`, `jobs` (the queue's, or a recorder in tests) and `edge`. Each is built over the
// ones below it: the people, the companions and the runs' view; the boards and the issues; the mentions' view; the
// comments and the inbox; the ports those below the runs, the notices, the comments and the mentions need filled;
// what changes issues; the files; what changes boards; what changes comments; the mentions' reports; then the routes,
// the jobs and the links.
export const docketOf = (base: Base, jobs: DocketJobsApi, edge: Layer.Layer<Edge>, settings: DocketSettings) => {
  const shared = Layer.mergeAll(Transaction.layer, edge, DocketJobs.layer(jobs), Runner.layer(Effect)).pipe(
    Layer.provideMerge(Layer.mergeAll(DocketBase.layer(base), Layer.succeed(Database, base.db))),
  );
  const people = Layer.mergeAll(PeopleService.layer, CompanionsViewService.layer, RunsViewService.layer).pipe(
    Layer.provideMerge(issuesCompanionsPort.pipe(Layer.provide(CompanionsViewService.layer))),
    Layer.provideMerge(shared),
  );
  const issues = Layer.mergeAll(BoardsService.layer, BoardsAccessService.layer, IssuesService.layer).pipe(
    Layer.provideMerge(people),
  );
  const mentions = MentionViewLayer.pipe(Layer.provideMerge(issues));
  const comments = Layer.mergeAll(CommentsService.layer, InboxNoticesService.layer).pipe(Layer.provideMerge(mentions));
  const lower = Layer.mergeAll(RunsPortsLayer, CommentsPortsLayer, MentionsPortsLayer, runsMentionsPort).pipe(
    Layer.provideMerge(InboxPortsLayer),
    Layer.provideMerge(comments),
  );
  const issueEdits = Layer.mergeAll(IssuesEditService.layer, IssuesReadService.layer).pipe(Layer.provideMerge(lower));
  const boardReads = IssuesBoardReadService.layer.pipe(Layer.provideMerge(issueEdits));
  const files = FilesService.layer.pipe(Layer.provideMerge(boardReads));
  const boardsEdit = BoardsEditService.layer.pipe(
    Layer.provideMerge(Layer.mergeAll(IssuesPortsLayer, FilesPortsLayer, PeoplePortsLayer)),
    Layer.provideMerge(files),
  );
  const commentsEdit = CommentsEditService.layer.pipe(Layer.provideMerge(boardsEdit));
  const reports = MentionReportLayer.pipe(Layer.provideMerge(commentsEdit));
  // the agents' MCP server, over which the links dial and the calls to the agents are made
  const runs = RunsDocketLayer.pipe(Layer.provideMerge(reports));
  const links = AgentLinkCallsService.layer.pipe(
    Layer.provideMerge(AgentLinkService.layer.pipe(Layer.provide(Layer.succeed(AgentLinkOptions, settings.link)))),
    Layer.provideMerge(Layer.mergeAll(DocketMcpMcp.layer, DocketMcpService.layer)),
    Layer.provideMerge(runs),
  );
  return Layer.mergeAll(
    PeopleController.layer,
    PeopleViewerController.layer,
    InboxNoticesController.layer,
    InboxNoticesJobs.layer.pipe(Layer.provide(Layer.succeed(InboxHubAddress, { base: settings.hub }))),
    BoardsController.layer,
    IssuesController.layer,
    IssuesBoardReadController.layer,
    CommentsController.layer,
    FilesController.layer,
    LinearLayer,
    AgentLinkController.layer,
  ).pipe(Layer.provideMerge(links));
};

// Everything the service's layer holds.
export type Docket = Layer.Success<ReturnType<typeof docketOf>>;

export interface RouteDeps {
  trust: () => Trust;
}

// The service's HTTP app: people's routes (contracts' `docket`), reached only through the hub: each request's viewer
// comes from the gate's proof, checked here, never from a parameter; every call is scoped to the boards they are on.
// `feed`: what changed, for the hub alone (the listener the hub reaches; never the published port's).
export const buildApp = (deps: RouteDeps, links?: LinksApi, feed?: { api: FeedApi; allowed: Allowed }) =>
  Effect.gen(function* buildApp() {
    const people = yield* PeopleViewerController;
    const boardRead = yield* IssuesBoardReadController;
    const boards = yield* BoardsController;
    const peopleRoutes = yield* PeopleController;
    const linear = yield* LinearController;
    const files = yield* FilesController;
    const issues = yield* IssuesController;
    const comments = yield* CommentsController;
    const runs = yield* RunsController;
    const runsJobs = yield* RunsJobsController;
    const inbox = yield* InboxNoticesController;
    const app: FastifyInstance = Fastify({ logger: false, bodyLimit: 1 << 20 });
    useContracts(app);
    app.get('/healthz', () => Promise.resolve({ ok: true, links: links?.states() ?? {} }));
    const viewer = (req: Parameters<typeof people.viewerOf>[1]) => people.viewerOf(deps.trust, req);
    boardRead.routes(app, viewer, catalogue);
    boards.routes(app, viewer);
    peopleRoutes.routes(app, viewer);
    linear.routes(app, viewer);
    files.routes(app, viewer);
    issues.routes(app, viewer);
    comments.routes(app, viewer);
    runs.routes(app, viewer);
    runsJobs.routes(app, viewer);
    inbox.routes(app, viewer);
    if (feed) serveFeed(app, feed.api, feed.allowed);
    return app;
  });

// What each job does when it runs: the features' jobs over the service's runtime, a failure as the error itself (a
// refusal of an agent's call is a CallError, which the queue tells from a failure no retry changes).
export const workersOf = (attempt: <A, E>(work: Effect.Effect<A, E, Docket>) => Promise<A>): Workers => {
  const linear = <A, E>(use: (jobs: LinearJobs['Service']) => Effect.Effect<A, E>) =>
    attempt(Effect.flatMap(Effect.service(LinearJobs), use));
  const runs = <A>(use: (jobs: RunsJobs['Service']) => Effect.Effect<A>) =>
    attempt(Effect.flatMap(Effect.service(RunsJobs), use));
  return {
    call: (d) =>
      attempt(
        Effect.gen(function* call() {
          yield* (yield* AgentLinkCallsService).send(d);
          yield* (yield* RunsJobs).sent(d);
        }),
      ),
    unreached: (d, reason) =>
      attempt(Effect.flatMap(Effect.service(AgentLinkCallsService), (c) => c.unreached(d, reason))),
    missed: (d, why) => runs((j) => j.missed(d, why)),
    mergeOk: (runId, by) => runs((j) => j.mergeOk(runId, by)),
    notify: (d) => attempt(Effect.flatMap(Effect.service(InboxNoticesJobs), (j) => j.notify(d))),
    linearSync: (board) => linear((j) => j.sync(board)),
    linearPush: (board, issue) => linear((j) => j.push(board, issue)),
    linearImport: (board, last, progress) =>
      linear((j) => j.import(board, last, (done, total) => Effect.promise(() => progress(done, total)))),
    linearRepair: (board, progress) =>
      linear((j) => j.repair(board, (done, total) => Effect.promise(() => progress(done, total)))),
    linearResync: (board) => linear((j) => j.resync(board)),
    runStuck: (runId) => runs((j) => j.runStuck(runId)),
  };
};

function gateKey(path: string): Uint8Array | undefined {
  try {
    const bytes = keyBytes(readFileSync(path, 'utf8'));
    return bytes.length ? bytes : undefined;
  } catch {
    return undefined;
  }
}

const program = Effect.gen(function* docketProgram() {
  const log = yield* Log;
  const http = yield* Http;
  const env = readEnv();
  const cluster = new ClusterFile(env.cluster, (why) => {
    log.error(why);
  });
  const { db } = yield* Effect.acquireRelease(
    Database.make(env.db, MIGRATIONS.docket, Date.now(), IssuesRepository.databaseHooks()),
    ({ close }) => Effect.sync(close),
  );
  for (const o of yield* Database.orphans(db))
    log.warn(`a ${o.table} row (${o.rowid}) points at a missing ${o.parent}`);
  // the queue and its worker are closed with this scope, after what is stopped in the finalizer below
  const queue = yield* DocketQueue.make().pipe(Effect.provideService(Log, log), Effect.provideService(Database, db));
  const base: Base = { db, now: Date.now, cluster: () => cluster.get(), log };
  const link: LinkOptions = {
    secrets: env.secrets,
    onLive: (agent) => {
      Effect.runFork(
        queue.promote(agent).pipe(
          Effect.catchTag('QueueError', (error) =>
            Effect.sync(() => {
              log.warn(`promoting ${agent}'s calls failed:`, error.cause);
            }),
          ),
        ),
      );
    },
  };
  // the changes feed and the features' services live as long as the service: closed by the finalizer below
  const runtime = ManagedRuntime.make(
    Layer.mergeAll(
      ChangesFeed.layer(db.$client),
      docketOf(base, queue.jobs, edgeOf(env.files, env.secrets), { link, hub: env.hub }),
    ),
  );
  const attempt = async <A, E>(work: Effect.Effect<A, E, Docket>): Promise<A> => {
    const exit = await runtime.runPromiseExit(work);
    if (Exit.isSuccess(exit)) return exit.value;
    throw Cause.squash(exit.cause);
  };
  const { feed, links, linear, stuck } = yield* Effect.promise(() =>
    runtime.runPromise(
      Effect.all({
        feed: Effect.service(ChangesFeed),
        links: Effect.service(AgentLinkService),
        linear: Effect.service(LinearJobs),
        stuck: Effect.service(RunsStuckService),
      }),
    ),
  );
  yield* queue.work(workersOf(attempt));
  const recovered = yield* queue.recover;
  if (recovered.length) log.info(`stopped by a restart, back in line: ${recovered.join(', ')}`);
  yield* Effect.promise(() => attempt(linear.start));
  links.sync(cluster.get());
  const watch = every(CLUSTER_CHECK_MS, () => {
    links.sync(cluster.get());
  });
  const runsFollowed = runtime.runFork(stuck.follow);
  yield* stuck.scheduleQueued;
  const hubHost = new URL(env.hub).hostname;
  const app = yield* Effect.promise(() =>
    attempt(
      buildApp({ trust: () => trustOf(env, gateKey(env.gateKey), false) }, links, {
        api: feed,
        allowed: (req) => fromHost(req.socket.remoteAddress, hubHost),
      }),
    ),
  );
  // bound to its own address on the hub's network alone: no agent's network or companion reaches it
  const published =
    env.publishedOwner && env.publishedAddress
      ? yield* Effect.promise(() => attempt(buildApp({ trust: () => trustOf(env, gateKey(env.gateKey), true) }, links)))
      : null;
  yield* Effect.addFinalizer(() =>
    Effect.promise(async () => {
      watch.cancel();
      await Effect.runPromise(Fiber.interrupt(runsFollowed));
      await runtime.dispose();
      links.stop();
      await published?.close();
      await app.close();
    }),
  );
  yield* http.serve(app, { host: '0.0.0.0', port: env.port });
  log.info(`listening on ${env.port}`);
  if (published) {
    yield* http.serve(published, { host: env.publishedAddress, port: env.publishedPort });
    log.info(`the published port's requests on ${env.publishedAddress}:${env.publishedPort}`);
  } else if (env.publishedOwner)
    log.error('DOCKET_PUBLISHED_OWNER is set without DOCKET_PUBLISHED_ADDRESS: not listening for it');
  return yield* Effect.never;
});

if (import.meta.main) {
  runMain(Effect.scoped(program).pipe(Effect.provide(Layer.mergeAll(Log.layer('docket'), Http.layer))));
}
