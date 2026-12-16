// The queues the targets share names and wrappers for: each target's own Valkey, never one across people.
import type { Queue } from 'bullmq';
import { Context, Layer } from 'effect';

export const AGENT = 'agent'; // an agent's own queue (Valkey inside its container)
export const DOCKET = 'docket'; // the Docket service's queue, and the Accounts app's jobs for its runs
export const ASKS = 'asks'; // what the hub asks a companion

// The agent queue: chores of the agent itself (a stopped chat's resume, a review's worktrees released).
export class AgentQueue extends Context.Service<AgentQueue, Queue>()('agentlab/accounts/AgentQueue') {
  static layer(queue: Queue): Layer.Layer<AgentQueue> {
    return Layer.succeed(AgentQueue, queue);
  }
}

// The code index queue: its running job is what the Accounts page and the hub card show of the index.
export class IndexQueue extends Context.Service<IndexQueue, Queue | undefined>()('agentlab/accounts/IndexQueue') {
  static layer(queue: Queue | undefined): Layer.Layer<IndexQueue> {
    return Layer.succeed(IndexQueue, queue);
  }
}

// The Docket queue: a Docket run's reconciler and effects, a mention's run and the reports to the Docket service.
export class DocketQueue extends Context.Service<DocketQueue, Queue>()('agentlab/accounts/DocketQueue') {
  static layer(queue: Queue): Layer.Layer<DocketQueue> {
    return Layer.succeed(DocketQueue, queue);
  }
}

// The watches' queue and, on a lane of its own, their looks into claims.
export class WatchQueue extends Context.Service<WatchQueue, Queue>()('agentlab/accounts/WatchQueue') {
  static layer(queue: Queue): Layer.Layer<WatchQueue> {
    return Layer.succeed(WatchQueue, queue);
  }
}

export class LookQueue extends Context.Service<LookQueue, Queue>()('agentlab/accounts/LookQueue') {
  static layer(queue: Queue): Layer.Layer<LookQueue> {
    return Layer.succeed(LookQueue, queue);
  }
}

// A failed job as one log line. An upstream that answers with an HTTP error says its status (and the host the request
// went to, which the call that made it put on the error): never the page it answered with, which can be a whole
// HTML document.
const HTML = /<(!doctype|html)\b/i;
const LINE_MAX = 300;

export interface Upstream extends Error {
  status?: number;
  host?: string;
}

// `error` marked with the host its request went to; the error itself, so what tells it apart (its class) stays.
export function fromHost<E extends Error>(error: E, host: string): E {
  (error as Upstream).host = host;
  return error;
}

// A job can fail with anything thrown, not only an Error: a string, an object, or nothing at all.
function messageOf(error: unknown): string {
  if (typeof error === 'string') return error;
  const message = (error as { message?: unknown } | null | undefined)?.message;
  if (typeof message === 'string' && message) return message;
  if (error === null) return 'it failed without saying why';
  if (typeof error === 'number' || typeof error === 'boolean' || typeof error === 'bigint') return `${error}`;
  try {
    // undefined for undefined, a function or a symbol, whatever its type says
    const text = JSON.stringify(error) as string | undefined;
    return text ?? 'it failed without saying why';
  } catch {
    return 'it failed with something that cannot be shown';
  }
}

export function failureLine(error: unknown): string {
  const { status, host } = (error ?? {}) as Upstream;
  const message = messageOf(error);
  const page = message.search(HTML);
  if (typeof status === 'number' && status > 0) {
    // what the upstream said in words (a GraphQL error), when it said any and did not answer with a page
    const first = page >= 0 ? '' : (message.split('\n')[0] ?? '');
    const words = first && first.length <= LINE_MAX && !first.startsWith('GraphQL Error (Code') ? `: ${first}` : '';
    return `the upstream answered ${status}${host ? ` (${host})` : ''}${words}`;
  }
  if (page >= 0) return `${message.slice(0, page).replace(/[\s:-]+$/, '')} (a page, left out)`.slice(0, LINE_MAX);
  return (message.split('\n')[0] ?? '').slice(0, LINE_MAX);
}
