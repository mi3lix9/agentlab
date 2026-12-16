// `agentctl channel add|remove|list|attach|detach|move|rename` (command.ts) and how the host reaches a person's channels
// service (service.ts).
import { Layer } from 'effect';
import { ChannelsCommand } from './command.ts';
import { ChannelsService } from './service.ts';

// The channels command and its service; need the core, the stacks, apply and the companions' archive.
export const ChannelsLayer = ChannelsCommand.layer.pipe(Layer.provideMerge(ChannelsService.layer));

export { ChannelsService, type Channels } from './service.ts';
export type { AttachOptions, Event } from './utils/channels.ts';
