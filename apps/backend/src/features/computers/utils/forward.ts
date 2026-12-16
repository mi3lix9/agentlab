// A request passed on to a computer's quick tunnel, and what the tunnel answered.
export interface Call {
  method: string;
  headers: Record<string, string>;
  body?: Uint8Array;
}

export interface Forwarded {
  status: number;
  headers: Record<string, string>; // only the ones that pass back
  body: Buffer;
}

const FORWARD_MS = 100_000; // a quick tunnel gives up on a silent request at 100 s
const BACK = ['content-type', 'mcp-session-id'];

export async function forwarded(send: typeof fetch, url: string, call: Call): Promise<Forwarded> {
  const res = await send(`${url}/mcp`, {
    method: call.method,
    headers: call.headers,
    ...(call.body ? { body: call.body } : {}),
    redirect: 'manual',
    signal: AbortSignal.timeout(FORWARD_MS),
  });
  const body = Buffer.from(await res.arrayBuffer());
  const headers: Record<string, string> = {};
  for (const name of BACK) {
    const value = res.headers.get(name);
    if (value) headers[name] = value;
  }
  return { status: res.status, headers, body };
}
