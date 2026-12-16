// The Whatsapp adapter, as @agentlab/core's registry lists it.
import { adapter as registered } from '@agentlab/core/chat-apps';
import type { ChannelAdapter } from '../contract.ts';
import { WhatsappTransport } from './transport.ts';

export const adapter: ChannelAdapter = {
  app: 'whatsapp',
  storeKeys: registered('whatsapp').storeKeys,
  transport: (ctx) => new WhatsappTransport(ctx),
};
