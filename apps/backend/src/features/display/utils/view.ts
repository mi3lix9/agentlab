// What a screen of the hub reads: who is asking, and the services around it, each made once by the hub's layers.
import type { AuditLog } from '@agentlab/platform/audit';
import type { ClusterJson } from '@agentlab/platform/cluster';
import type { Logger } from '@agentlab/platform/log';
import type { Context, Effect } from 'effect';
import type { EvlogLogger } from 'evlog/effect';
import type { Env } from '@/core/hub-env.ts';
import type { Host } from '@/core/host-client.ts';
import type { AgentsApi } from '@/features/agents/index.ts';
import type { ChannelsClient, ChannelsSettingsClient } from '@/features/channels/index.ts';
import type { CompanionsAsksClient, HubCompanionsApi } from '@/features/companions/index.ts';
import type { ChangesApi } from '@/features/overview/index.ts';
import type { InboxApi, DocketApi } from '@/features/inbox/index.ts';
import type { Background } from '@/features/jobs/index.ts';
import type { BarkApi, PushApi, SentApi, WatcherApi, WebPushApi } from '@/features/push/index.ts';
import type { RoutingRulesApi } from '@/features/routing-rules/index.ts';
import type { SecretStore } from '@/features/secrets/index.ts';
import type { StacksApi } from '@/features/stacks/index.ts';
import type { T3ActivityApi } from '@/features/chats/index.ts';
import type { DisplayApi } from './api.ts';
import type { Ctx } from './scope.ts';

// What a request of the hub reads and writes, each from the layer of the feature that owns it.
export interface ViewServices {
  readonly env: Env;
  readonly log: Logger;
  readonly audit: AuditLog | undefined; // what an admin reads of what is not theirs is written down here
  cluster(): ClusterJson;
  readonly host: Host;
  // `work` as the wide event `action`, run for a screen's action: its value, or a Refusal with the failure in words
  answered<A, E extends { readonly message: string }>(
    action: string,
    work: Effect.Effect<A, E, EvlogLogger>,
  ): Promise<A>;
  readonly agents: AgentsApi;
  readonly changes: ChangesApi; // what changed upstream, for every open tab
  readonly secrets: SecretStore;
  readonly companions: HubCompanionsApi;
  readonly rules: RoutingRulesApi; // what the owner set for each companion's notices, routing and instructions
  readonly stacks: StacksApi; // the compose files agentctl rendered
  readonly display: DisplayApi;
  readonly inbox: InboxApi;
  readonly push: PushApi; // push subscriptions, Bark settings, snoozes' log: hub.db
  readonly sent: SentApi; // what was already sent, so a restart sends nothing twice: hub.db
  readonly bark: BarkApi;
  readonly webpush: WebPushApi;
  readonly t3: T3ActivityApi;
  readonly background: Background;
  readonly companionApi: Context.Service.Shape<typeof CompanionsAsksClient>;
  readonly channels: Context.Service.Shape<typeof ChannelsClient>;
  readonly settings: Context.Service.Shape<typeof ChannelsSettingsClient>; // what the owner set for each companion on its channels
  build: string; // the web app's build, sent on every reply
  watcher: WatcherApi | null; // the phone-ping loop, when Bark is set up
}

export interface View {
  services: ViewServices;
  ctx: Ctx;
  identity: Record<string, string>; // the request's identity headers, which Docket checks itself
  from: string; // the request's X-Forwarded-For, for the audit log
  docket: DocketApi; // the Docket listener the request's own listener uses (the published one's for the published port)
}
