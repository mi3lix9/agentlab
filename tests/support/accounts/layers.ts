// The features shaped as Effect services, built once from what a test opened: runs.db, the agent queue, T3 and the
// models feature's files; the workspace from where it is; the runs' and mentions' services from a test's wiring (the
// link, chats and queues they run on). The tests reach them through the shapes this gives.
import type { Queue } from 'bullmq';
import { Effect, Layer, type Context } from 'effect';
import { T3, type T3Client } from '@agentlab/t3';
import { AgentCtx, type Ctx } from '#backend/src/core/agent-ctx.ts';
import { Database, MIGRATIONS, type Db } from '#backend/src/core/database.ts';
import { openMigrated } from '#tests/support/migrated.ts';
import { Pause } from '#backend/src/core/pause.ts';
import { AgentQueue, IndexQueue } from '#backend/src/core/queue.ts';
import { Runner } from '#backend/src/core/runner.ts';
import type { ShellRunner } from '#backend/src/core/shell.ts';
import {
  AgentLinkAgentClient,
  AgentLinkEndpointController,
  type OnConnect,
} from '#backend/src/features/agent-link/index.ts';
import { AgentsController } from '#backend/src/features/agents/index.ts';
import { AgentSettingsController } from '#backend/src/features/agent-settings/index.ts';
import {
  ChatsBridgeController,
  ChatsBridgeService,
  ChatsRuntimeController,
  ChatsRuntimeHost,
  ChatsService,
  ChatsTriageService,
  type Cancelled,
} from '#backend/src/features/chats/index.ts';
import { CodeIndexService } from '#backend/src/features/code-index/index.ts';
import {
  ConnectorsMcpClient,
  ConnectorsService,
  ConnectorsSigninRepository,
  ConnectorsSigninService,
  SigninKeeper,
  type Mcp,
  type SigninJobs,
  type Spec,
} from '#backend/src/features/connectors/index.ts';
import { DocketMcpController, DocketMcpRegisterService } from '#backend/src/features/docket-mcp/index.ts';
import { MentionHost, MentionsService, type MentionHostApi } from '#backend/src/features/mentions/index.ts';
import { ModelsController, ModelsLayer, ModelsService } from '#backend/src/features/models/index.ts';
import { PairingController } from '#backend/src/features/pairing/index.ts';
import { ReviewsRunService, ReviewsService } from '#backend/src/features/reviews/index.ts';
import { liveLayer, runStagesLayer, RunsService, type PipelineDeps } from '#backend/src/features/runs/index.ts';
import { SignInsCardService, SignInsController, SignInsService } from '#backend/src/features/sign-ins/index.ts';
import { WaitsController, WaitsJobs, WaitsService } from '#backend/src/features/waits/index.ts';
import {
  WatchesController,
  WatchesFolderService,
  WatchesHostService,
  WatchesRepository,
  WatchesService,
  type WatchDeps,
} from '#backend/src/features/watches/index.ts';
import { WorkspaceHost, WorkspaceService } from '#backend/src/features/workspace/index.ts';

export type ChatsShape = Context.Service.Shape<typeof ChatsService>;
export type WaitsShape = Context.Service.Shape<typeof WaitsService>;
export type ModelsShape = Context.Service.Shape<typeof ModelsService>;
export type WorkspaceShape = Context.Service.Shape<typeof WorkspaceService>;
export type RunsShape = Context.Service.Shape<typeof RunsService>;
export type MentionsShape = Context.Service.Shape<typeof MentionsService>;

export interface Features {
  chats: ChatsShape;
  waits: WaitsShape;
  waitsController: Context.Service.Shape<typeof WaitsController>;
  waitsJobs: Context.Service.Shape<typeof WaitsJobs>;
  models: ModelsShape;
  modelsController: Context.Service.Shape<typeof ModelsController>;
  reviews: Context.Service.Shape<typeof ReviewsService>;
  runReviews: Context.Service.Shape<typeof ReviewsRunService>;
}

// What the models feature reads and writes, and how the agent's notes are rewritten; none: it touches no file.
export interface ModelsEnv {
  models: string;
  agent: string;
  notes: string;
  refreshNotes: () => Promise<void>;
}

const NO_MODELS: ModelsEnv = { models: '', agent: '', notes: '', refreshNotes: () => Promise.resolve() };

export function featuresLayer(db: Db, agentQueue: Queue, t3: T3Client, ctx: Ctx, models: ModelsEnv = NO_MODELS) {
  const modelsLayer = ModelsLayer(
    { models: models.models, agent: models.agent, notes: models.notes },
    models.refreshNotes,
  );
  return Layer.mergeAll(
    ChatsService.layer,
    WaitsService.layer,
    WaitsController.layer,
    WaitsJobs.layer,
    ReviewsService.layer,
    ReviewsRunService.layer.pipe(Layer.provide(runStagesLayer)),
    modelsLayer,
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(Database, db),
        Layer.succeed(AgentQueue, agentQueue),
        Layer.succeed(T3, t3),
        AgentCtx.layer(ctx),
        Runner.layer(Effect),
      ),
    ),
  );
}

export function featuresOf(db: Db, agentQueue: Queue, t3: T3Client, ctx: Ctx, models?: ModelsEnv): Features {
  const services = Effect.gen(function* services() {
    return {
      chats: yield* ChatsService,
      waits: yield* WaitsService,
      waitsController: yield* WaitsController,
      waitsJobs: yield* WaitsJobs,
      models: yield* ModelsService,
      modelsController: yield* ModelsController,
      reviews: yield* ReviewsService,
      runReviews: yield* ReviewsRunService,
    };
  });
  return Effect.runSync(services.pipe(Effect.provide(featuresLayer(db, agentQueue, t3, ctx, models))));
}

// The agent's own settings, sign-ins, connectors, code index, pairing and card, built once from its Ctx and the code
// index queue (none: no index job is shown).
export interface AppFeatures {
  settings: Context.Service.Shape<typeof AgentSettingsController>;
  pairing: Context.Service.Shape<typeof PairingController>;
  signIns: Context.Service.Shape<typeof SignInsService>;
  signInsController: Context.Service.Shape<typeof SignInsController>;
  connectors: Context.Service.Shape<typeof ConnectorsService>;
  signin: Context.Service.Shape<typeof ConnectorsSigninService>;
  codeIndex: Context.Service.Shape<typeof CodeIndexService>;
  agentsController: Context.Service.Shape<typeof AgentsController>;
  linkEndpoint: Context.Service.Shape<typeof AgentLinkEndpointController>;
  docketMcp: Context.Service.Shape<typeof DocketMcpRegisterService>;
  docketMcpController: Context.Service.Shape<typeof DocketMcpController>;
  chatsTriage: Context.Service.Shape<typeof ChatsTriageService>;
}

// A queue with no schedulers, and none made.
const noQueue = {
  getJobScheduler: () => Promise.resolve(undefined),
  getJobSchedulers: () => Promise.resolve([]),
  upsertJobScheduler: () => Promise.resolve(undefined),
  removeJobScheduler: () => Promise.resolve(false),
} as unknown as Queue;

export function appFeaturesOf(ctx: Ctx, indexQueue?: Queue): AppFeatures {
  const services = Layer.mergeAll(
    SignInsService.layer,
    ConnectorsService.layer,
    ConnectorsSigninService.layer,
    CodeIndexService.layer,
    ChatsTriageService.layer,
  );
  const layer = Layer.mergeAll(
    AgentSettingsController.layer,
    PairingController.layer,
    SignInsController.layer,
    AgentsController.layer,
    AgentLinkEndpointController.layer,
    DocketMcpController.layer,
    DocketMcpRegisterService.layer,
  ).pipe(
    Layer.provide(SignInsCardService.asCard),
    Layer.provideMerge(services),
    Layer.provide(
      Layer.mergeAll(
        AgentCtx.layer(ctx),
        Layer.succeed(IndexQueue, indexQueue),
        Runner.layer(Effect),
        // the connectors' sign-in keeper: its rows and its schedule, which no test of these features runs
        Database.layer(openMigrated('', MIGRATIONS.accounts).db),
        Layer.succeed(AgentQueue, noQueue),
      ),
    ),
  );
  const built = Effect.gen(function* built() {
    return {
      settings: yield* AgentSettingsController,
      pairing: yield* PairingController,
      signIns: yield* SignInsService,
      signInsController: yield* SignInsController,
      connectors: yield* ConnectorsService,
      signin: yield* ConnectorsSigninService,
      codeIndex: yield* CodeIndexService,
      agentsController: yield* AgentsController,
      linkEndpoint: yield* AgentLinkEndpointController,
      docketMcp: yield* DocketMcpRegisterService,
      docketMcpController: yield* DocketMcpController,
      chatsTriage: yield* ChatsTriageService,
    };
  });
  return Effect.runSync(built.pipe(Effect.provide(layer)));
}

// The agent's end of the Docket link; `onConnect` runs each time the service dials in.
export function agentLinkOf(ctx: Ctx, onConnect: OnConnect) {
  const link = Effect.map(Effect.service(AgentLinkAgentClient), (client) => {
    client.link.connected = onConnect;
    return client.link;
  });
  return Effect.runSync(link.pipe(Effect.provide(AgentLinkAgentClient.layer), Effect.provide(AgentCtx.layer(ctx))));
}

// The agent's workspace: the folder its repositories are cloned in, read through the shell.
export function workspaceOf(root: string, sh: ShellRunner): WorkspaceShape {
  const workspace = Effect.gen(function* workspace() {
    return yield* WorkspaceService;
  });
  return Effect.runSync(
    workspace.pipe(
      Effect.provide(
        WorkspaceService.layer.pipe(
          Layer.provide(Layer.mergeAll(Layer.succeed(WorkspaceHost, { root, sh }), Runner.layer(Effect))),
        ),
      ),
    ),
  );
}

// What the agent does for a Docket run, on the services the run's deps give (the live ones, or a test's).
export function runsOf(d: PipelineDeps): RunsShape {
  const runs = Effect.gen(function* runs() {
    return yield* RunsService;
  });
  return Effect.runSync(runs.pipe(Effect.provide(RunsService.layer.pipe(Layer.provide(d.layer ?? liveLayer(d))))));
}

// What the watches read and write outside the process: runs.db's rows, the agent's files, the connectors' MCP pool.
export function watchPartsOf(db: Db, specFor: (server: string) => Spec | 'not_signed_in' | undefined) {
  const parts = Effect.gen(function* parts() {
    const repository = yield* WatchesRepository;
    const folders = yield* WatchesFolderService;
    const mcp = yield* ConnectorsMcpClient;
    return { repo: repository.store, files: folders.files, mcp: mcp.pool(specFor) };
  });
  const layer = Layer.mergeAll(WatchesRepository.layer, WatchesFolderService.layer, ConnectorsMcpClient.layer).pipe(
    Layer.provide(Database.layer(db)),
  );
  return Effect.runSync(parts.pipe(Effect.provide(layer)));
}

// The connectors' sign-in keeper over runs.db's rows, on a test's context, pool and schedule (no queue).
export function keeperOf(
  db: Db,
  ctx: Ctx,
  mcp: Pick<Mcp, 'tools'>,
  jobs: SigninJobs,
  mtimeMs: (file: string) => number,
): SigninKeeper {
  const { store } = Effect.runSync(
    Effect.service(ConnectorsSigninRepository).pipe(
      Effect.provide(ConnectorsSigninRepository.layer.pipe(Layer.provide(Database.layer(db)))),
    ),
  );
  return SigninKeeper.make({ ctx, store, mcp, jobs, mtimeMs });
}

// The watches' service and routes, on what a test runs them with (its context, runs.db, chats, T3, queue).
export function watchesOf(
  db: Db,
  d: WatchDeps,
): {
  service: Context.Service.Shape<typeof WatchesService>;
  controller: Context.Service.Shape<typeof WatchesController>;
} {
  const watches = Effect.gen(function* watches() {
    return { service: yield* WatchesService, controller: yield* WatchesController };
  });
  const layer = Layer.mergeAll(WatchesService.layer, WatchesController.layer).pipe(
    Layer.provide(Layer.mergeAll(Layer.succeed(WatchesHostService, d), Database.layer(db), Runner.layer(Effect))),
  );
  return Effect.runSync(watches.pipe(Effect.provide(layer)));
}

// A companion's @mention runs, on runs.db and a test's wiring.
export function mentionsOf(db: Db, host: MentionHostApi): MentionsShape {
  const mentions = Effect.gen(function* mentions() {
    return yield* MentionsService;
  });
  const layer = MentionsService.layer.pipe(
    Layer.provide(Layer.mergeAll(Layer.succeed(Database, db), Layer.succeed(MentionHost, host))),
  );
  return Effect.runSync(mentions.pipe(Effect.provide(layer)));
}

// The agent's HTTP side into its chats: its T3 for the owner's and a companion's key, and the companion bridge.
// `cancelled` says which runs of a chat the owner cancelled the restart of; `db` is runs.db for the routes that read it
// (a test that calls none leaves it out); `pausedUntil` is when a usage limit holds the agent until (epoch ms; none).
export function chatsRoutesOf(ctx: Ctx, cancelled: Cancelled, db: Db = {} as Db, pausedUntil?: number) {
  const routes = Effect.gen(function* routes() {
    return {
      bridge: yield* ChatsBridgeController,
      runtime: yield* ChatsRuntimeController,
      rules: yield* ChatsBridgeService,
    };
  });
  const layer = Layer.mergeAll(
    ChatsBridgeController.layer,
    ChatsRuntimeController.layer,
    ChatsBridgeService.layer,
  ).pipe(
    Layer.provide(
      Layer.mergeAll(
        Layer.succeed(AgentCtx, ctx),
        Layer.succeed(ChatsRuntimeHost, { cancelled }),
        Database.layer(db),
        Runner.layer(Effect),
        Pause.layer({ until: Effect.succeed(pausedUntil), promise: () => Promise.resolve(pausedUntil) }),
      ),
    ),
  );
  return Effect.runSync(routes.pipe(Effect.provide(layer)));
}
