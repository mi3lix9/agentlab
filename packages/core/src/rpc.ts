// A call between two of agentlab's processes: its method, path and Zod schemas, shared by the server that serves it and
// the client that makes it, so neither side has a hand-written copy.
import { z } from 'zod';

export type Method = 'GET' | 'POST';

export interface Call<I extends z.ZodType = z.ZodType, O extends z.ZodType = z.ZodType> {
  readonly method: Method;
  readonly path: string;
  readonly input: I;
  readonly output: O;
}

export type Calls = Readonly<Record<string, Call>>;
export type Input<C extends Call> = z.input<C['input']>;
export type Output<C extends Call> = z.output<C['output']>;

export function call<I extends z.ZodType, O extends z.ZodType>(spec: Call<I, O>): Call<I, O> {
  return spec;
}

// What every failed call answers (any status but 200); `offer`: a way through it, in the shape its contract names.
export const Failure = z.object({ error: z.string(), offer: z.record(z.string(), z.unknown()).optional() });
export type Failure = z.infer<typeof Failure>;

// A call that worked and has nothing else to say.
export const Done = z.object({ ok: z.literal(true) });

// A call that did not work: status 0 when the server was not reached, 502 when its answer broke the contract.
export class CallError extends Error {
  readonly status: number;
  readonly path: string;
  readonly offer: Record<string, unknown> | undefined;

  constructor(status: number, message: string, path: string, offer?: Record<string, unknown>) {
    super(message);
    this.name = 'CallError';
    this.status = status;
    this.path = path;
    this.offer = offer;
  }
}

export interface ClientOptions {
  base: string; // e.g. http://agent-sara:8790, or http://host for a unix socket
  headers?: Record<string, string>;
  timeoutMs?: number;
  unix?: string; // a unix socket to connect through instead of TCP
  fetch?: typeof fetch;
}

export type Client<C extends Calls> = { [K in keyof C]: (input: Input<C[K]>) => Promise<Output<C[K]>> };

// A GET call's input as its URL's query ('' with none).
export function query(input: unknown): string {
  if (input === undefined || input === null) return '';
  const params = new URLSearchParams();
  for (const [k, v] of Object.entries(input as Record<string, unknown>)) {
    if (v === undefined || v === null) continue;
    if (typeof v === 'string') params.set(k, v);
    else if (typeof v === 'number' || typeof v === 'boolean' || typeof v === 'bigint') params.set(k, v.toString());
    else throw new Error(`${k}: a GET call's input is flat`);
  }
  const text = params.toString();
  return text ? `?${text}` : '';
}

async function failure(res: Response): Promise<Failure> {
  const text = await res.text();
  try {
    return Failure.parse(JSON.parse(text));
  } catch {
    return { error: text.slice(0, 300) || res.statusText };
  }
}

export async function invoke<C extends Call>(spec: C, input: Input<C>, opts: ClientOptions): Promise<Output<C>> {
  const body = spec.input.parse(input);
  const url = opts.base + spec.path + (spec.method === 'GET' ? query(body) : '');
  const init: RequestInit & { unix?: string } = {
    method: spec.method,
    headers: { ...(spec.method === 'POST' ? { 'content-type': 'application/json' } : {}), ...opts.headers },
    signal: AbortSignal.timeout(opts.timeoutMs ?? 120_000),
    ...(spec.method === 'POST' ? { body: JSON.stringify(body) } : {}),
    ...(opts.unix ? { unix: opts.unix } : {}),
  };
  let res: Response;
  try {
    res = await (opts.fetch ?? fetch)(url, init);
  } catch (error) {
    throw new CallError(0, `unreachable: ${String(error)}`, spec.path);
  }
  if (!res.ok) {
    const failed = await failure(res);
    throw new CallError(res.status, failed.error, spec.path, failed.offer);
  }
  const parsed = spec.output.safeParse(await res.json().catch(() => undefined));
  if (!parsed.success) {
    throw new CallError(502, `the answer broke the contract: ${z.prettifyError(parsed.error)}`, spec.path);
  }
  return parsed.data as Output<C>;
}

export function client<C extends Calls>(calls: C, opts: ClientOptions): Client<C> {
  const out: Record<string, (input: unknown) => Promise<unknown>> = {};
  for (const [name, spec] of Object.entries(calls)) {
    out[name] = (input: unknown) => invoke(spec, input, opts);
  }
  return out as Client<C>;
}
