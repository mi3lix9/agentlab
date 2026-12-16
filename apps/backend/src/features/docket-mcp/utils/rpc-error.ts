import { UNREACHABLE } from '@agentlab/core/mcp';
import type { Message } from '@/core/mcp-transport.ts';

// The JSON-RPC error answering `msg` (undefined for a notification, which takes no answer).
export function rpcError(msg: Message, message: string): Message | undefined {
  const id = msg['id'];
  if (id === undefined || id === null) return undefined;
  return { jsonrpc: '2.0', id, error: { code: UNREACHABLE, message } };
}
