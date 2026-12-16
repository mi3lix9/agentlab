// The `channels` MCP server: the agent's own chats set up its owner's channels (their chat-app connections, run by their
// channels service) and which of its companions listen on each. Claude Code and Codex start `channels-mcp` (stdio),
// which posts each message to the relay here with the agent's key and the chat's T3 thread; a companion's chat gets no
// channels tools (utils/channel-tools.ts has them).
import { Context, Effect, Layer } from 'effect';
import type { JSONRPCMessage } from '@modelcontextprotocol/sdk/types.js';
import { SessionTransport, type Message } from '@/core/mcp-transport.ts';
import type { ChannelTools } from './utils/channel-tools.ts';
import { server } from './utils/server.ts';
import { ANSWER_MS } from './utils/setup.ts';

const MAX_SESSIONS = 200;

// No answer in time is no answer (the chat asks again), not an error.
const silent = (): null => null;

export class ChannelsMcp extends Context.Service<
  ChannelsMcp,
  {
    // One session per chat (thread), newest kept past the cap.
    readonly handle: (thread: string, message: Message) => Effect.Effect<JSONRPCMessage | null>;
  }
>()('agentlab/channels/ChannelsMcp') {
  static make(tools: ChannelTools): Context.Service.Shape<typeof ChannelsMcp> {
    const sessions = new Map<string, SessionTransport>();
    return {
      handle: (thread, message) =>
        Effect.gen(function* handling() {
          let relay = sessions.get(thread);
          if (relay) sessions.delete(thread);
          else {
            const opened = new SessionTransport(ANSWER_MS, silent);
            yield* Effect.promise(() => server(tools).connect(opened));
            relay = opened;
          }
          sessions.set(thread, relay);
          for (const old of sessions.keys()) {
            if (sessions.size <= MAX_SESSIONS) break;
            sessions.delete(old);
          }
          const answering = relay;
          return yield* Effect.promise(() => answering.handle(message));
        }),
    };
  }

  static layer(tools: ChannelTools): Layer.Layer<ChannelsMcp> {
    return Layer.succeed(this, this.make(tools));
  }
}
