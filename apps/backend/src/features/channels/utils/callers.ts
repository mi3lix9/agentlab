// Who is calling the service's API: the control key (the watcher's, the hub's), or one attached companion's key. Bearer
// keys, compared in constant time.
import type { FastifyRequest } from 'fastify';
import { sameKey } from '@agentlab/platform/auth';
import { refuse } from '@agentlab/platform/rpc/fastify';
import { ChannelRefused, NotLive } from '@/features/channels/errors.ts';
import type { Keys } from './env.ts';

export type Caller = { control: true } | { control: false; companion: string };

export function callerOf(req: FastifyRequest, keys: Keys): Caller {
  const header = req.headers.authorization ?? '';
  const key = header.startsWith('Bearer ') ? header.slice(7).trim() : '';
  if (key && sameKey(key, keys.control)) return { control: true };
  for (const [companion, k] of keys.companions) if (key && sameKey(key, k)) return { control: false, companion };
  throw refuse(401, 'a channels key is needed');
}

export function controlOnly(caller: Caller): void {
  if (!caller.control) throw refuse(403, 'only the control key may do this');
}

// What the service refused as the HTTP refusal it is; anything else as it is.
export function refusal(error: unknown): unknown {
  if (error instanceof ChannelRefused) return refuse(409, error.message);
  if (error instanceof NotLive) return refuse(503, error.message);
  return error;
}
