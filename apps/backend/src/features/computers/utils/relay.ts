// How the relay answers a computer: JSON-RPC errors with no caching, one status for each thing the service refuses.
import type { FastifyReply, FastifyRequest } from 'fastify';
import type { Call } from './forward.ts';

const PASS = ['content-type', 'accept', 'authorization', 'mcp-session-id', 'mcp-protocol-version'];

const STATUS = {
  UnknownComputer: 404,
  WrongToken: 401,
  WrongCode: 403,
  TooManyTries: 429,
  Unreachable: 502,
} as const;

export function refuse(reply: FastifyReply, code: number, message: string): FastifyReply {
  return reply
    .code(code)
    .header('Content-Type', 'application/json')
    .header('Cache-Control', 'no-store')
    .send({ jsonrpc: '2.0', error: { code: -32001, message }, id: null });
}

// A refusal of the service, with its status and its words.
export const turnedDown = (reply: FastifyReply, e: { _tag: keyof typeof STATUS; message: string }): FastifyReply =>
  refuse(reply, STATUS[e._tag], e.message);

// The request's JSON body; {} when it has none, undefined when it is not JSON.
export function bodyOf(req: FastifyRequest): unknown {
  try {
    return Buffer.isBuffer(req.body) && req.body.length ? JSON.parse(req.body.toString('utf8')) : {};
  } catch {
    return undefined;
  }
}

// What of the request the computer's tunnel is called with.
export function callOf(req: FastifyRequest): Call {
  const headers: Record<string, string> = {};
  for (const name of PASS) {
    const value = req.headers[name];
    if (typeof value === 'string') headers[name] = value;
  }
  return {
    method: req.method,
    headers,
    ...(req.method === 'POST' && Buffer.isBuffer(req.body) ? { body: new Uint8Array(req.body) } : {}),
  };
}

// The relay's public address on the hub's hooks host; '' when the cluster has none.
export const relayAddress = (hooksDomain: string | undefined): string => (hooksDomain ? `https://${hooksDomain}` : '');
