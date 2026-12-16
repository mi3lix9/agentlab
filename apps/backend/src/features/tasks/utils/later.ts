// Work started now and finished in the background, logged as the companion (@agentlab/platform/chat/later): a
// listener that posts to a chat app, a slow part of a button's handler. Durable or retried work is a queue job instead
// (runner.ts).
import * as background from '@agentlab/platform/chat/later';
import { log } from './host.ts';
import { ChannelAway, CHANNEL_CONNECT_MS } from '@/features/channels/index.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import { touched } from './flush.ts';

export const settled = background.settled;

// Whatever the work changed is written once it ends.
function touching(fn: () => unknown): () => Promise<unknown> {
  return async () => {
    try {
      return await fn();
    } finally {
      touched();
    }
  };
}

// Whether `error` is only the agent or a channel being away for a restart: no failure of the work that reached it, it
// tries again on its next pass. Each has one state that says so once, at info, and gives up on a restart past its window.
export async function away(error: unknown): Promise<boolean> {
  return error instanceof ChannelAway || (await t3.restarting(error));
}

function whileAway(fn: () => unknown): () => Promise<void> {
  return async () => {
    try {
      await fn();
    } catch (error) {
      if (!(await away(error))) throw error;
    }
  };
}

export function guarded(label: string, fn: () => unknown): Promise<void> {
  return background.guarded(log, label, whileAway(touching(fn)));
}

export function later(label: string, fn: () => unknown): void {
  background.later(log, label, whileAway(touching(fn)));
}

const REFUSED = /ECONNREFUSED|ConnectionRefused|Unable to connect/i;

// A call to a service that is restarting (a deploy restarts the channels service and the hub): tried again for up to
// `tries` × `waitMs` before it counts as failed, so a deploy logs no error for it; a channel that is not live yet for as
// long as a channel takes to connect. Other errors go straight through.
export async function whenReachable<T>(
  fn: () => Promise<T>,
  tries = 10,
  waitMs = 3000,
  sleep: (ms: number) => Promise<unknown> = Bun.sleep,
): Promise<T> {
  let tried = 0;
  let waitedForChannel = 0;
  for (;;) {
    try {
      return await fn();
    } catch (error) {
      if (error instanceof ChannelAway && waitedForChannel < CHANNEL_CONNECT_MS) {
        waitedForChannel += waitMs;
        await sleep(waitMs);
        continue;
      }
      tried++;
      const said = `${(error as { code?: string }).code ?? ''} ${(error as Error).message}`;
      if (tried >= tries || !REFUSED.test(said)) throw error;
      await sleep(waitMs);
    }
  }
}
