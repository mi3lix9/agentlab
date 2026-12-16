// Every chat app's adapter, by its id in @agentlab/core's registry (CHAT_APPS, the single list): the adapter is the
// folder of the same name, loaded when first used, so an app nobody runs never loads its code.
import { CHAT_APPS, type ChatApp } from '@agentlab/core/chat-apps';
import type { ChannelAdapter } from './contract.ts';

export async function loadAdapter(app: ChatApp): Promise<ChannelAdapter> {
  if (!CHAT_APPS.includes(app)) throw new Error(`no chat app ${app}`);
  const { adapter } = (await import(`./${app}/index.ts`)) as { adapter: ChannelAdapter };
  if (adapter.app !== app) throw new Error(`${app}/index.ts exports the ${adapter.app} adapter`);
  return adapter;
}
