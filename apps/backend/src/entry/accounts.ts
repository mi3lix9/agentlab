// The Accounts app (supervisord `accounts`): `accounts.ts` serves :8790 and the Docket and channels MCP relay on loopback
// and runs the agent's queue workers; `accounts.ts code-mode` is code mode's service (supervisord `code-mode`, only while
// it is on). The features hold what the app does; this composes their layers, routes and workers and starts them.
//
// The Accounts app's HTTP side on :8790, which the agent's companions reach too (and a companion reads other people's
// messages): the owner's routes need the key only the hub and the gate have (~/.config/agent/accounts-key), each
// companion's bridge routes its own key, the jobs API either (the owner's job commands in a companion's chats), the
// Docket link the agent's link key; health and the two redirects (/ and /browser, which the edge sends behind the
// gate) need none.
import { KEY_HEADER, PORT } from '@agentlab/core/accounts';
import { KEY_HEADER as BRIDGE_KEY_HEADER } from '@agentlab/core/bridge';
import { RELAY_PORT } from '@agentlab/core/mcp';
import { runMain } from '@agentlab/platform/io/main';
import { logger } from '@agentlab/platform/log';
import { connection, queueOf, recoverStalled, stopWorkers, workerOf } from '@agentlab/platform/queue';
import { serveJobs } from '@agentlab/platform/queue/fastify';
import { useContracts } from '@agentlab/platform/rpc/fastify';
import type { ConnectionOptions, Queue, Worker } from 'bullmq';
import { Cause, Effect, Layer } from 'effect';
import Fastify, { type FastifyRequest } from 'fastify';
import { AgentCtx, type Ctx } from '@/core/agent-ctx.ts';
import { AgentBots } from '@/core/bots.ts';
import { agentEnv, pathsOf } from '@/core/utils/agent-env.ts';
import { Database, MIGRATIONS, openDatabase, type Db } from '@/core/database.ts';
import { Http } from '@/core/http.ts';
import { keyMatches } from '@/core/key.ts';
import { Log } from '@/core/log.ts';
import { AGENT, AgentQueue, DOCKET, DocketQueue, IndexQueue, LookQueue, WatchQueue } from '@/core/queue.ts';
import { Runner } from '@/core/runner.ts';
import { realShell } from '@/core/shell.ts';
import { Shutdown } from '@/core/stopping.ts';
import { Logins, tmuxSessions } from '@/core/utils/logins.ts';
import { AgentSettingsController } from '@/features/agent-settings/index.ts';
import {
  AgentLinkAgentClient,
  AgentLinkAgentJobs,
  AgentLinkCompanionsController,
  AgentLinkEndpointController,
  AgentLinkHandlersService,
  AgentLinkMentionsHostService,
  AgentLinkMentionsJobs,
  AgentLinkRunsHostService,
  AgentLinkRunsJobs,
  docketReport,
} from '@/features/agent-link/index.ts';
import { AgentsController, AgentsPagesController } from '@/features/agents/index.ts';
import { ChannelsMcp, ChannelTools, fileAsk } from '@/features/channels/index.ts';
import {
  ChatsBridgeController,
  ChatsBridgeService,
  ChatsJobs,
  ChatsRuntimeController,
  ChatsService,
  ChatsTriageService,
  release,
  useCompanions,
} from '@/features/chats/index.ts';
import {
  CODE_INDEX,
  codeIndex,
  CodeIndexJobs,
  CodeIndexService,
  codeIndexNightly,
} from '@/features/code-index/index.ts';
import { records } from '@/features/companions/index.ts';
import {
  codemode,
  ConnectorsCodeserviceService,
  ConnectorsMcpService,
  ConnectorsService,
  ConnectorsSigninService,
  signinCheck,
} from '@/features/connectors/index.ts';
import { DocketMcpController, DocketMcpRegisterService } from '@/features/docket-mcp/index.ts';
import { GithubGhClient } from '@/features/github/index.ts';
import { KeepaliveLayer, KeepaliveJobs, KeepaliveController, usagePing } from '@/features/keepalive/index.ts';
import { MentionsService, mentionRun } from '@/features/mentions/index.ts';
import { ModelsController, ModelsJobs, ModelsLive, ModelsService, ModelsT3Service } from '@/features/models/index.ts';
import { PairingController } from '@/features/pairing/index.ts';
import { QaKitsController, QaKitsJobs, QaKitsLayer } from '@/features/qa-kits/index.ts';
import { ReviewsRunService, ReviewsService } from '@/features/reviews/index.ts';
import { docketEffects, docketTick, pipelineStall, pipelineStep, runStagesLayer } from '@/features/runs/index.ts';
import {
  FLOWS,
  loginChangedAt,
  SignInsCardService,
  SignInsController,
  SignInsService,
} from '@/features/sign-ins/index.ts';
import {
  migrateAccounts,
  resume,
  WaitsController,
  WaitsJobs,
  WaitsPauseService,
  WaitsRuntimeHostService,
  WaitsService,
} from '@/features/waits/index.ts';
import {
  WATCH,
  LOOK,
  WATCH_DEFS,
  WatchesController,
  WatchesHostService,
  WatchesJobs,
  WatchesService,
} from '@/features/watches/index.ts';
import { WorkspaceHost, WorkspaceService } from '@/features/workspace/index.ts';

const STEP_SLOTS = 16; // the Docket worker's concurrency: steps and mentions running at once

export interface Queues {
  agent: Queue;
  docket: Queue;
  index: Queue;
  watch: Queue;
  look: Queue; // the watch's looks into claims, on their own lane
}

export const queuesOf = (valkey: ConnectionOptions): Queues => ({
  agent: queueOf(AGENT, valkey),
  docket: queueOf(DOCKET, valkey),
  index: queueOf(CODE_INDEX, valkey),
  watch: queueOf(WATCH, valkey),
  look: queueOf(LOOK, valkey),
});

export function realCtx(): Ctx {
  const env = agentEnv();
  const ctx: Ctx = {
    env,
    paths: pathsOf(env.home, env.codexHome),
    sh: realShell,
    logins: new Logins(tmuxSessions(realShell)),
    log: logger('accounts'),
    t3: ModelsT3Service.make(() => ctx),
    now: () => Date.now(),
    fetch,
  };
  return ctx;
}

// What the process gives the features: the agent's context, runs.db, the queues, the runner of what takes a Promise, the
// service stopping, the workspace's place and T3 (from the context).
const processLayer = (ctx: Ctx, db: Db, queues: Queues) =>
  ModelsT3Service.clientLayer.pipe(
    Layer.provideMerge(
      Layer.mergeAll(
        AgentCtx.layer(ctx),
        AgentBots.layer({ has: () => records.hasBot(ctx) }),
        Database.layer(db),
        Runner.layer(Effect),
        Shutdown.layer,
        AgentQueue.layer(queues.agent),
        DocketQueue.layer(queues.docket),
        IndexQueue.layer(queues.index),
        WatchQueue.layer(queues.watch),
        LookQueue.layer(queues.look),
        Layer.succeed(WorkspaceHost, { root: ctx.env.workspace, sh: ctx.sh }),
      ),
    ),
  );

// The features' services, each on what it needs of the ones below it.
export const accountsLayer = (ctx: Ctx, db: Db, queues: Queues) => {
  const leaves = Layer.mergeAll(
    ChatsService.layer,
    ChatsTriageService.layer,
    ChatsJobs.layer,
    ChatsBridgeService.layer,
    SignInsService.layer,
    ConnectorsService.layer,
    ConnectorsMcpService.layer,
    ConnectorsSigninService.layer,
    CodeIndexService.layer,
    WorkspaceService.layer,
    GithubGhClient.layer,
    AgentLinkAgentClient.layer,
    WaitsService.layer,
    ModelsLive,
  ).pipe(Layer.provideMerge(processLayer(ctx, db, queues)));
  // what the runs, mentions and watches ask of the agent as a whole
  const hosts = Layer.mergeAll(
    WaitsPauseService.asPause,
    SignInsCardService.asCard,
    WaitsRuntimeHostService.asHost,
  ).pipe(Layer.provideMerge(leaves));
  const middle = Layer.mergeAll(
    AgentLinkRunsJobs.layer,
    AgentLinkRunsHostService.runsLayer,
    AgentLinkRunsHostService.layer,
    AgentLinkMentionsHostService.asHost,
    WatchesHostService.layer,
    ReviewsService.layer,
    ReviewsRunService.layer.pipe(Layer.provide(runStagesLayer)),
    KeepaliveLayer,
    QaKitsLayer,
    WaitsJobs.layer,
    AgentSettingsController.layer,
    PairingController.layer,
    SignInsController.layer,
    ChatsRuntimeController.layer,
    ChatsBridgeController.layer,
    DocketMcpRegisterService.layer,
    AgentLinkEndpointController.layer,
  ).pipe(Layer.provideMerge(hosts));
  const mentions = Layer.mergeAll(MentionsService.layer, AgentLinkMentionsJobs.layer).pipe(Layer.provideMerge(middle));
  const top = Layer.mergeAll(
    AgentLinkHandlersService.layer,
    WatchesService.layer,
    WatchesController.layer,
    WatchesJobs.layer,
    AgentsController.layer,
    AgentsPagesController.layer,
    CodeIndexJobs.layer,
    WaitsController.layer,
  ).pipe(Layer.provideMerge(mentions));
  return Layer.mergeAll(AgentLinkAgentJobs.layer, AgentLinkCompanionsController.layer, DocketMcpController.layer).pipe(
    Layer.provideMerge(top),
  );
};

// The owner's key (the hub's and the gate's): the app answers its routes to no one else.
const header = (req: FastifyRequest, name: string): string => {
  const given = req.headers[name];
  return typeof given === 'string' ? given : '';
};

// The agent's workers: its own chores, the Docket queue's steps, the code index (one at a time: each takes minutes of CPU
// and up to its memory ceiling) and the watches'.
const accountsProgram = (valkey: ConnectionOptions, queues: Queues) =>
  Effect.gen(function* accountsProgram() {
    const ctx = yield* AgentCtx;
    const db = yield* Database;
    const http = yield* Http;
    const stopping = yield* Shutdown;
    const waits = yield* WaitsService;
    const waitsJobs = yield* WaitsJobs;
    const chats = yield* ChatsService;
    const chatsJobs = yield* ChatsJobs;
    const keepalive = yield* KeepaliveJobs;
    const qaKits = yield* QaKitsJobs;
    const models = yield* ModelsJobs;
    const runs = yield* AgentLinkRunsJobs;
    const mentions = yield* AgentLinkMentionsJobs;
    const agentLink = yield* AgentLinkAgentJobs;
    const codeIndexJobs = yield* CodeIndexJobs;
    const watches = yield* WatchesJobs;
    const signIns = yield* SignInsService;
    const connectors = yield* ConnectorsService;
    const signin = yield* ConnectorsSigninService;
    const index = yield* CodeIndexService;
    const docketMcp = yield* DocketMcpRegisterService;

    yield* migrateAccounts.migrate(ctx, queues.agent, waits, db);
    yield* waitsJobs.start;
    yield* docketMcp.ensureKey;
    yield* codeIndexJobs.clear; // the index loop queues every build that is due again right away
    const running: Worker[] = [
      workerOf(
        AGENT,
        [...waitsJobs.handlers, ...chatsJobs.handlers, ...keepalive.handlers, ...signin.handlers],
        valkey,
        { concurrency: 4 },
      ),
      // long steps mostly wait on a chat; the Docket service paces runs (WIP), mentions wait for one of MAX_CHATS
      workerOf(DOCKET, [...runs.handlers, ...mentions.handlers, ...agentLink.handlers], valkey, {
        concurrency: STEP_SLOTS,
      }),
      workerOf(CODE_INDEX, codeIndexJobs.handlers, valkey, { concurrency: 1 }),
    ];
    for (const w of running) {
      w.on('failed', (job, error) => {
        ctx.log.warn(`job ${job?.name ?? '?'} ${job?.id ?? ''} failed (try ${job?.attemptsMade ?? 0}):`, error.message);
      });
      w.on('error', (error) => {
        ctx.log.error('queue worker:', error);
      });
    }
    running.push(...watches.workers(valkey));
    for (const q of [queues.agent, queues.docket, queues.index, queues.watch, queues.look]) {
      const ids = yield* Effect.promise(() => recoverStalled(q)); // their steps follow their checkpoints: the same chats go on
      if (ids.length) ctx.log.info(`stopped by a restart, back in line: ${ids.join(', ')}`);
    }
    yield* runs.sweep; // every going Docket run looks again, and what it owes is done
    yield* Effect.addFinalizer(() =>
      Effect.gen(function* stopping_() {
        stopping.stop();
        yield* Effect.promise(() => stopWorkers(running)); // a step waiting on its chat goes back in line and follows it after the restart
        yield* watches.closing;
      }),
    );

    const background = (label: string, work: Effect.Effect<unknown, unknown>) =>
      Effect.forkScoped(
        work.pipe(
          Effect.catchCause((cause) =>
            Effect.sync(() => {
              ctx.log.error(`${label} failed:`, Cause.squash(cause));
            }),
          ),
        ),
      );
    yield* Effect.forkScoped(waitsJobs.scanning); // chats a usage limit stopped go on after the reset
    yield* Effect.forkScoped(models.following); // the model tiers follow T3, and the agent's instructions follow them
    yield* Effect.forkScoped(keepalive.following); // the usage window pings follow their switch
    yield* Effect.forkScoped(agentLink.repositories); // the workspace's repositories, for the board settings' Repository menu
    yield* Effect.forkScoped(codeIndexJobs.indexing); // the T3 projects' repositories indexed, and updated after chat turns change them
    yield* Effect.forkScoped(qaKits.following); // what became of the chat making a QA kit
    yield* background('scheduling the nightly code index update', codeIndexJobs.nightly);
    // each rewrites Codex's config, so one after the other
    yield* background(
      'setting up the MCP tools',
      Effect.gen(function* setupTools() {
        yield* connectors.migrate;
        yield* signin.sync; // every signed-in OAuth connector is kept fresh, from now on
        const why = yield* docketMcp.register();
        if (why) ctx.log.warn(why);
        yield* index.follow;
      }),
    );
    yield* background('taking the watches’ old sign-in checks off the queue', watches.retire);
    yield* background('the account pool sync', signIns.pool.sync);
    yield* background('code mode', connectors.codeMode.follow);
    yield* background('the claude.ai connectors setting', connectors.claudeaiConnectors.follow);
    for (const flow of Object.keys(FLOWS))
      yield* background(
        `refreshing the ${flow} sign-in`,
        Effect.promise(() => signIns.signIns.refresh(flow)),
      );

    const relay = Fastify();
    const channels = ChannelsMcp.make(
      new ChannelTools(
        fileAsk(ctx.env.home),
        undefined,
        undefined,
        (name) => {
          records.botMade(ctx, name);
        },
        async () => (await Effect.runPromise(signIns.pool.state)).accounts,
      ),
    );
    const { link } = yield* AgentLinkAgentClient;
    yield* (yield* DocketMcpController).register(relay, chats, link, channels);
    yield* http.serve(relay, { host: '127.0.0.1', port: RELAY_PORT });
    const app = yield* accountsApp(queues);
    yield* http.serve(app, { host: ctx.env.bind, port: PORT });
    ctx.log.info(`accounts on ${ctx.env.bind}:${PORT}`);
    return yield* Effect.never;
  });

// The routes: the owner's (the hub and the gate), the jobs', the companions' bridge and the Docket link's door.
export const accountsApp = (queues: Queues) =>
  Effect.gen(function* accountsApp() {
    const ctx = yield* AgentCtx;
    const pages = yield* AgentsPagesController;
    const rules = yield* ChatsBridgeService;
    const bridge = yield* ChatsBridgeController;
    const runtime = yield* ChatsRuntimeController;
    const chatsJobs = yield* ChatsJobs;
    const link = yield* AgentLinkAgentClient;
    const endpoint = yield* AgentLinkEndpointController;
    const watches = yield* WatchesController;
    const features = {
      chats: yield* ChatsService,
      waits: yield* WaitsService,
      models: yield* ModelsService,
      reviews: yield* ReviewsService,
      runReviews: yield* ReviewsRunService,
    };
    const owners = [
      yield* SignInsController,
      yield* AgentsController,
      yield* PairingController,
      yield* ModelsController,
      yield* KeepaliveController,
      yield* AgentSettingsController,
      yield* AgentLinkCompanionsController,
      yield* QaKitsController,
    ];
    const waitsController = yield* WaitsController;
    useCompanions(records);
    const app = Fastify({ bodyLimit: 1_048_576 });
    useContracts(app);
    pages.routes(app);
    const owner = (req: FastifyRequest): boolean => keyMatches(ctx.paths.accountsKey, header(req, KEY_HEADER));
    app.register((scope, _opts, done) => {
      scope.addHook('onRequest', async (req, reply) => {
        if (!owner(req)) return reply.code(403).send({ error: 'only the hub and the gate call this' });
      });
      watches.owner(scope);
      for (const controller of owners) controller.routes(scope);
      runtime.owner(scope);
      waitsController.routes(scope, () => ctx.now());
      done();
    });
    // the agent's jobs: the hub's Jobs page, and the owner's job commands in their companions' chats
    app.register((scope, _opts, done) => {
      scope.addHook('onRequest', async (req, reply) => {
        if (!owner(req) && !Effect.runSync(rules.companionOf(header(req, BRIDGE_KEY_HEADER))))
          return reply.code(403).send({ error: 'only the hub, the gate and its companions call this' });
      });
      serveJobs(
        scope,
        [queues.agent, queues.docket, queues.index, queues.watch, queues.look],
        [
          resume,
          release,
          docketTick,
          docketEffects,
          pipelineStep,
          pipelineStall,
          mentionRun,
          docketReport,
          codeIndex,
          codeIndexNightly,
          usagePing,
          signinCheck,
          ...WATCH_DEFS,
        ],
      );
      done();
    });
    bridge.routes(app, {
      features,
      releasing: chatsJobs.releasing,
      changedAt: () => loginChangedAt(ctx),
      also: (scope, caller) => {
        watches.bridge(scope, caller);
      },
    });
    yield* endpoint.routes(app, link.link);
    return app;
  });

if (import.meta.main) {
  const ctx = realCtx();
  if (process.argv[2] === 'code-mode') {
    runMain(
      Effect.promise(() =>
        codemode.serve(ctx, () =>
          Effect.runPromise(
            ConnectorsCodeserviceService.use((service) => Effect.scoped(service.serve)).pipe(
              Effect.provide(ConnectorsCodeserviceService.layer),
              Effect.provide(Layer.mergeAll(AgentCtx.layer(ctx), Runner.layer(Effect))),
            ),
          ),
        ),
      ).pipe(Effect.flatMap((served) => (served ? Effect.void : Effect.sync(() => process.exit(1))))),
    );
  } else if (process.argv[2] === undefined) {
    const valkey = connection();
    const queues = queuesOf(valkey);
    const { db } = openDatabase(ctx.paths.runsDb, MIGRATIONS.accounts);
    runMain(
      Effect.scoped(accountsProgram(valkey, queues).pipe(Effect.provide(accountsLayer(ctx, db, queues)))).pipe(
        Effect.provide(Layer.mergeAll(Log.layer('accounts'), Http.layer)),
      ),
    );
  } else {
    ctx.log.error(`usage: ${process.argv[1] ?? 'accounts'} [code-mode]`);
    process.exit(2);
  }
}
