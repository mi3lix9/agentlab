// What the service runs against besides its database: where inbound events go, the hooks' client, the folders, the
// signing key and the clocks of its actors. main.ts makes the real ones; tests give fakes.
import { Context, Layer } from 'effect';
import type { ChannelContext, Transport } from '@agentlab/platform/chat';
import type { Inbound } from '@agentlab/core/channels';
import type { Logger } from '@agentlab/platform/log';
import type { Worker } from 'bullmq';
import type { ChannelActor } from './utils/channel-actor.ts';
import type { Paths } from './utils/context.ts';
import type { Hooks } from './utils/hooks.ts';

// Where inbound events go: the attached companion's queue, deduplicated by job id.
export interface Sink {
  deliver(companion: string, inbound: Inbound, jobId: string): Promise<void>;
}

export type Opener = (ctx: ChannelContext) => Promise<Transport>;

export interface Runtime {
  log: Logger;
  paths: Paths;
  hooks: Hooks;
  sink: Sink;
  // signs the approval a press of a watch's button by the person carries (@agentlab/platform/auth/approval), or says why
  // it can't (no key installed)
  approve?: (button: { action: string; value: string }) => { approval: string } | { unsigned: string };
  open?: Opener;
  watchMs?: number;
  connectMs?: number;
  // an attached companion's send worker on a channel, kept while it is attached (none in tests that drive sends directly)
  worker?: (actor: ChannelActor, companion: string) => Worker;
}

export class ChannelsRuntimeService extends Context.Service<ChannelsRuntimeService, Runtime>()(
  'agentlab/channels/ChannelsRuntimeService',
) {
  static make(runtime: Runtime): Runtime {
    return runtime;
  }

  // The runtime the process made.
  static layer(runtime: Runtime): Layer.Layer<ChannelsRuntimeService> {
    return Layer.succeed(ChannelsRuntimeService, ChannelsRuntimeService.make(runtime));
  }
}
