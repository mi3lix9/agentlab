// The Telegram adapter, as @agentlab/core's registry lists it.
import { adapter as registered } from '@agentlab/core/chat-apps';
import type { ChannelAdapter } from '../contract.ts';
import { TelegramTransport } from './transport.ts';

export const adapter: ChannelAdapter = {
  app: 'telegram',
  storeKeys: registered('telegram').storeKeys,
  transport: (ctx) => new TelegramTransport(ctx),
};
