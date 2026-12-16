// Calls both ways over one connection that only one side may open: the Docket service dials into an agent (an agent
// may not open connections to shared services), and the agent then calls back over the same socket. The calls are
// ordinary contracts (rpc.ts); each side serves its list and calls the other's, validated both ways.
import { z } from 'zod';
import { logUnexpected } from './fastify.ts';
import { CallError, type Calls, type Client } from '@agentlab/core/rpc';
import { after, type Timer } from '../io/time.ts';

export const Frame = z.discriminatedUnion('kind', [
  z.object({ kind: z.literal('call'), id: z.string().min(1), path: z.string(), input: z.unknown() }),
  z.object({ kind: z.literal('result'), id: z.string().min(1), output: z.unknown() }),
  z.object({ kind: z.literal('error'), id: z.string().min(1), status: z.number().int(), error: z.string() }),
]);
export type Frame = z.infer<typeof Frame>;

// A connected socket, whichever side opened it (Bun's WebSocket on both ends; a pair in memory in tests).
export interface Channel {
  send(text: string): void;
  onMessage(fn: (text: string) => void): void;
  onClose(fn: () => void): void;
}

export type Handlers<C extends Calls> = {
  [K in keyof C]: (input: z.output<C[K]['input']>) => Promise<z.input<C[K]['output']>>;
};

export interface PeerOptions {
  timeoutMs?: number;
  onError?: (path: string, error: unknown) => void; // a handler that threw something other than a CallError
}

interface Pending {
  resolve: (value: unknown) => void;
  reject: (error: CallError) => void;
  timer: Timer;
}

// Serves `mine` with `handlers` and returns a client for `theirs`. Calls still waiting when the channel closes fail
// with status 0, as an unreachable HTTP server would.
export function peer<Mine extends Calls, Theirs extends Calls>(
  channel: Channel,
  mine: Mine,
  handlers: Handlers<Mine>,
  theirs: Theirs,
  opts: PeerOptions = {},
): Client<Theirs> {
  const served = new Map(Object.entries(mine).map(([name, spec]) => [spec.path, { name, spec }]));
  const pending = new Map<string, Pending>();
  let closed = false;

  const answer = async (id: string, path: string, input: unknown): Promise<void> => {
    const entry = served.get(path);
    if (!entry) {
      channel.send(JSON.stringify({ kind: 'error', id, status: 404, error: `no call ${path}` }));
      return;
    }
    const parsed = entry.spec.input.safeParse(input);
    if (!parsed.success) {
      channel.send(JSON.stringify({ kind: 'error', id, status: 400, error: z.prettifyError(parsed.error) }));
      return;
    }
    try {
      const handler = handlers[entry.name as keyof Mine] as (input: unknown) => Promise<unknown>;
      const output: unknown = entry.spec.output.parse(await handler(parsed.data));
      channel.send(JSON.stringify({ kind: 'result', id, output }));
    } catch (error) {
      if (error instanceof CallError) {
        channel.send(JSON.stringify({ kind: 'error', id, status: error.status || 500, error: error.message }));
      } else {
        (opts.onError ?? logUnexpected)(path, error);
        channel.send(JSON.stringify({ kind: 'error', id, status: 500, error: 'internal error' }));
      }
    }
  };

  channel.onMessage((text) => {
    let frame: Frame;
    try {
      frame = Frame.parse(JSON.parse(text));
    } catch (error) {
      (opts.onError ?? logUnexpected)('(frame)', error);
      return;
    }
    if (frame.kind === 'call') {
      void answer(frame.id, frame.path, frame.input);
      return;
    }
    const waiting = pending.get(frame.id);
    if (!waiting) return; // answered after its timeout
    pending.delete(frame.id);
    waiting.timer.cancel();
    if (frame.kind === 'result') waiting.resolve(frame.output);
    else waiting.reject(new CallError(frame.status, frame.error, ''));
  });

  channel.onClose(() => {
    closed = true;
    for (const waiting of pending.values()) {
      waiting.timer.cancel();
      waiting.reject(new CallError(0, 'unreachable: the link closed', ''));
    }
    pending.clear();
  });

  const invoke = async (path: string, spec: Theirs[keyof Theirs], input: unknown): Promise<unknown> => {
    if (closed) throw new CallError(0, 'unreachable: the link is closed', path);
    const body: unknown = spec.input.parse(input);
    const id = crypto.randomUUID();
    const raw = await new Promise<unknown>((resolve, reject) => {
      const timer = after(opts.timeoutMs ?? 120_000, () => {
        pending.delete(id);
        reject(new CallError(0, 'unreachable: no answer in time', path));
      });
      pending.set(id, { resolve, reject, timer });
      channel.send(JSON.stringify({ kind: 'call', id, path, input: body }));
    });
    const parsed = spec.output.safeParse(raw);
    if (!parsed.success) {
      throw new CallError(502, `the answer broke the contract: ${z.prettifyError(parsed.error)}`, path);
    }
    return parsed.data;
  };

  const out: Record<string, (input: unknown) => Promise<unknown>> = {};
  for (const [name, spec] of Object.entries(theirs)) {
    out[name] = (input: unknown) => invoke(spec.path, spec as Theirs[keyof Theirs], input);
  }
  return out as Client<Theirs>;
}
