// The SDK's transport for one MCP session behind a relay: a message in, the answer to it out. Docket's tools and the
// channels tools are both served this way; what a late answer becomes is each one's (`late` returns what to answer with,
// or throws).
import { after } from '@agentlab/platform/io/time';
import type { Transport } from '@modelcontextprotocol/sdk/shared/transport.js';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { Context, Layer } from 'effect';

export type Message = Record<string, unknown>;

export class SessionTransport implements Transport {
  onmessage?: (message: JSONRPCMessage) => void;
  onclose?: () => void;
  onerror?: (error: Error) => void;
  private readonly waiting = new Map<string, (message: JSONRPCMessage) => void>();
  private readonly answerMs: number;
  private readonly late: () => null;

  constructor(answerMs: number, late: () => null) {
    this.answerMs = answerMs;
    this.late = late;
  }

  start(): Promise<void> {
    return Promise.resolve();
  }

  close(): Promise<void> {
    this.onclose?.();
    return Promise.resolve();
  }

  send(message: JSONRPCMessage): Promise<void> {
    const m = message as Message;
    if (('result' in m || 'error' in m) && 'id' in m) {
      const id = JSON.stringify(m['id']);
      this.waiting.get(id)?.(message);
      this.waiting.delete(id);
    } // notifications to the client (a changed tool list) have no way back: the next tools/list says it
    return Promise.resolve();
  }

  // One message; its answer, or null for a notification (or what `late` says for no answer in time).
  handle(message: Message): Promise<JSONRPCMessage | null> {
    if (!('id' in message) || message['id'] === null || !('method' in message)) {
      this.onmessage?.(message as JSONRPCMessage);
      return Promise.resolve(null);
    }
    const id = JSON.stringify(message['id']);
    return new Promise((resolve, reject) => {
      const timer = after(this.answerMs, () => {
        this.waiting.delete(id);
        try {
          resolve(this.late());
        } catch (error) {
          reject(error instanceof Error ? error : new Error(String(error)));
        }
      });
      this.waiting.set(id, (answer) => {
        timer.cancel();
        resolve(answer);
      });
      this.onmessage?.(message as JSONRPCMessage);
    });
  }
}

export interface McpTransportApi {
  // the transport of one session: `late` says what a message that got no answer in `answerMs` becomes
  session(answerMs: number, late: () => null): SessionTransport;
}

export class McpTransport extends Context.Service<McpTransport, McpTransportApi>()('agentlab/McpTransport') {
  static make(): McpTransportApi {
    return { session: (answerMs, late) => new SessionTransport(answerMs, late) };
  }

  static layer: Layer.Layer<McpTransport> = Layer.sync(McpTransport, () => McpTransport.make());
}
