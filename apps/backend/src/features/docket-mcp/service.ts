// Docket's MCP server, one session per agent chat (agent, thread and the companion it speaks for), fed one message at a
// time over the agent's link. A chat lists and calls only the tools of whom it speaks for, decided here on every
// message, and every tool runs with the agent's own scope.
import type { Tool } from '@agentlab/core/docket-model';
import { Context, Effect, Layer } from 'effect';
import type { Message } from '@/core/mcp-transport.ts';
import type { AgentWho } from '@/features/boards/index.ts';
import { CompanionsViewService } from '@/features/companions/index.ts';
import { McpUnanswered } from './errors.ts';
import { DocketMcpMcp } from './mcp.ts';
import { DocketMcpSessionService, type Session } from './session.service.ts';

const MAX_SESSIONS = 500;

export class DocketMcpService extends Context.Service<
  DocketMcpService,
  {
    // one message from a chat of `who` (as the agent relays it) -> the answer, or null for a notification
    readonly handle: (who: AgentWho, thread: string, message: Message) => Effect.Effect<Message | null, McpUnanswered>;
  }
>()('agentlab/docket-mcp/DocketMcpService') {
  static readonly make = Effect.gen(function* docketMcp() {
    const companions = yield* CompanionsViewService;
    const { defs } = yield* DocketMcpMcp;
    const opening = yield* DocketMcpSessionService;
    const sessions = new Map<string, Session>();
    return {
      handle: (who, thread, message) =>
        Effect.gen(function* handle() {
          const key = `${who.agent}\n${thread}\n${who.companion ?? ''}`;
          let session = sessions.get(key);
          if (session) sessions.delete(key);
          else session = yield* opening.open(who, defs);
          sessions.set(key, session); // newest last: the oldest go first past the cap
          for (const old of sessions.keys()) {
            if (sessions.size <= MAX_SESSIONS) break;
            sessions.delete(old);
          }
          yield* opening.list(session, new Set<Tool>(companions.toolsOf(who.agent, who.companion)), defs);
          const transport = session.transport;
          return yield* Effect.tryPromise({
            try: () => transport.handle(message),
            catch: (error) => new McpUnanswered({ message: error instanceof Error ? error.message : String(error) }),
          });
        }),
    } satisfies DocketMcpService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(DocketMcpMcp.layer, DocketMcpSessionService.layer)),
  );
}

export type DocketMcpApi = DocketMcpService['Service'];
