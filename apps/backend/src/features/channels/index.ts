// The channels feature: a person's chat-app connections (channels.db), each run by an actor with its lifecycle, who is
// attached to it and what the owner set for them, what is heard and routed, what is sent, and the API and the webhook; and
// the typed clients of that API: the hub's, the host's reads, the Accounts MCP server and the `channel` command, and the
// companion's chat, which reaches its channels through the same contract.
import { Layer } from 'effect';
import { ChannelsConfigService } from './config.service.ts';
import { ChannelsController } from './controller.ts';
import { ChannelsService } from './service.ts';

export * from './schema.ts';
export { ChannelsRepository } from './repository.ts';
export { ChannelsConversationsRepository } from './conversations.repository.ts';
export { ChannelsPoliciesRepository } from './policies.repository.ts';
export { ChannelsStoreRepository } from './store.repository.ts';
export { ChannelsPeopleRepository, type Listed, type NewLink, type PairRow } from './people.repository.ts';
export { ChannelsPeopleService } from './people.service.ts';
export { PeopleList, PERSON_REF, type Counts as PeopleCounts } from './utils/people.ts';
export { ChannelsConversationsService } from './conversations.service.ts';
export { ChannelsSettingsService } from './settings.service.ts';
export { ChannelsSpoolService, type SpoolApi, type SpoolFolder } from './spool.service.ts';
export { ChannelsRuntimeService, type Opener, type Runtime, type Sink } from './runtime.service.ts';
export { ChannelsService } from './service.ts';
export { ChannelsController } from './controller.ts';
export { ChannelsDatabaseService, type OpenedChannels } from './database.service.ts';
export { ChannelsKeysService } from './keys.service.ts';
export { readEnv, type Env, type Keys } from './utils/env.ts';
export { ChannelsHubController } from './hub.controller.ts';
export { ChannelsConfigService, CHECK_EVERY_MS, ChannelsFile } from './config.service.ts';
export { ChannelsActorService } from './actor.service.ts';
export {
  ChannelActor,
  openAdapter,
  type ActorDeps,
  CONNECT_MS,
  DIRECTORY_EVERY,
  WATCH_MS,
} from './utils/channel-actor.ts';
export { ChannelRefused, Held, NotLive } from './errors.ts';
export { ChannelsJobs, type QueueSink } from './jobs.ts';
export { inboundJob, outboundJob } from './utils/channel-jobs.ts';
export { backoffMs, channelMachine, Lifecycle, MAX_BACKOFF_MS, RETRY_CAP, type ChannelEvent } from './machine.ts';
export { ChannelsClient, NO_SERVICE, type ChannelsClientApi } from './client.ts';
export { ChannelsSettingsClient, type ChannelsSettingsClientApi, type Settings } from './settings.client.ts';
export { ChannelsMcp } from './mcp.ts';
export { ChannelTools, fileAsk, type Ask } from './utils/channel-tools.ts';
export { ChannelsCli } from './cli.ts';
export { ChannelCommand, run as runChannelCommand } from './utils/command.ts';
export { keyApprover, NO_APPROVAL_KEY, fatalReason } from './utils/actor.ts';
export { STAGING_KEPT_MS } from './utils/spool.ts';
export { HttpHooks, type Hooks } from './utils/hooks.ts';
export { linkPhone, whatsappPerson } from './utils/phone.ts';
export { channelAct, channelAdd, channelsPage, listensOn } from './utils/screens.ts';
export { dockerReach, type Reach } from './utils/reads.ts';
export * as reads from './utils/reads.ts';
// the companion's side: its chat apps, the channels it is attached to and how it reaches the service
export { type Companion } from './utils/companion.ts';
export * as chat from './utils/chat.ts';
export { note, send, sentError, upload, type Note, type Outgoing } from './utils/send.ts';
export { aimAt, ownerChat, refusal, type Aim, type Audience } from './utils/audience.ts';
export * as remotes from './utils/remotes.ts';
export { ChannelAway, Connecting, CHANNEL_CONNECT_MS } from './utils/away.ts';
export { slack, slackOrNull, useSlack } from './utils/slack-ref.ts';

// What the service is made of besides its runtime and database; `config` is the rendered channels file it applies.
export const ChannelsLayer = (config: string) =>
  Layer.mergeAll(ChannelsService.layer, ChannelsController.layer, ChannelsConfigService.layer(config));
