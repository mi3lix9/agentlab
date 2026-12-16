// The bridge's refusals, as the JSON-RPC errors an MCP client reads.

export function refuse(status: number, message: string, headers: Record<string, string> = {}): Response {
  return Response.json({ jsonrpc: '2.0', error: { code: -32001, message }, id: null }, { status, headers });
}

// Why the bridge could not listen, in the person's words.
export const listenFailure = (port: number, why: string): string =>
  /EADDRINUSE|in use/i.test(why) ? `port ${port} is in use by another program` : `could not listen: ${why}`;
