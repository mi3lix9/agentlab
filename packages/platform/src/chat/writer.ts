// Who is writing: a send made inside writingAs(name, ...) is signed with that name by a transport that signs its
// messages (SIGNS); anything else is signed with the channel's own name. On a channel several companions share, each
// send is its companion's, so each message carries exactly one signature, its writer's.
import { AsyncLocalStorage } from 'node:async_hooks';
import type { ChannelContext } from './contract.ts';

const writing = new AsyncLocalStorage<string>();

export function writingAs<R>(name: string, fn: () => Promise<R>): Promise<R> {
  return writing.run(name, fn);
}

export function writer(ctx: Pick<ChannelContext, 'name'>): string {
  return writing.getStore() ?? ctx.name;
}
