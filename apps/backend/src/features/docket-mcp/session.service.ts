// One MCP session of an agent's chat: the SDK's server with every tool registered, switched on or off by whom the chat
// speaks for. A tool is checked again when it runs: the list a chat got may be older than its owner's last change.
import type { Tool } from '@agentlab/core/docket-model';
import { McpServer, type RegisteredTool } from '@modelcontextprotocol/sdk/server/mcp.js';
import { Cause, Context, Effect, Layer } from 'effect';
import { DocketBase } from '@/core/docket-base.ts';
import { SessionTransport } from '@/core/mcp-transport.ts';
import { Runner } from '@/core/runner.ts';
import type { AgentWho } from '@/features/boards/index.ts';
import { CompanionsViewService } from '@/features/companions/index.ts';
import { INSTRUCTIONS } from './utils/instructions.ts';
import { refusalOf } from './utils/refusal.ts';
import { granted, writes, type Def } from './utils/tool.ts';
import { unanswered } from './utils/unanswered.ts';

export interface Session {
  transport: SessionTransport;
  tools: Map<string, RegisteredTool>;
}

const ANSWER_MS = 60_000;

export class DocketMcpSessionService extends Context.Service<
  DocketMcpSessionService,
  {
    readonly open: (who: AgentWho, defs: Record<string, Def>) => Effect.Effect<Session>;
    // The session's tools as the chat's grants list them now.
    readonly list: (session: Session, grants: ReadonlySet<Tool>, defs: Record<string, Def>) => Effect.Effect<void>;
  }
>()('agentlab/docket-mcp/DocketMcpSessionService') {
  static readonly make = Effect.gen(function* make() {
    const { log } = yield* DocketBase;
    const companions = yield* CompanionsViewService;
    const run = yield* Runner;
    // what a tool answers the chat: its answer as text, or why it could not
    const told = (text: string, isError = false) => ({
      content: [{ type: 'text' as const, text }],
      ...(isError ? { isError } : {}),
    });
    return {
      open: (who, defs) =>
        Effect.promise(async () => {
          const server = new McpServer({ name: 'docket', version: '2' }, { instructions: INSTRUCTIONS });
          const tools = new Map<string, RegisteredTool>();
          for (const [name, def] of Object.entries(defs)) {
            const registered = server.registerTool(
              name,
              {
                title: def.title,
                description: def.description,
                inputSchema: def.input.shape,
                annotations: { readOnlyHint: !writes(def), destructiveHint: false },
              },
              // the SDK calls a tool with a promise: the one place a tool's Effect is run
              (args: Record<string, unknown>) => {
                const grants = new Set<Tool>(companions.toolsOf(who.agent, who.companion));
                if (!granted(def, grants)) {
                  const whom = who.companion ? `@${who.companion}` : `${who.agent}’s own chats`;
                  return Promise.resolve(
                    told(`${name} is not one of your Docket tools: its owner has not enabled it for ${whom}.`, true),
                  );
                }
                return run.promise(
                  def.run(who, args, grants).pipe(
                    Effect.map((value) => told(JSON.stringify(value))),
                    Effect.catchCause((cause) => {
                      const error = Cause.squash(cause);
                      const refusal = refusalOf(error);
                      if (refusal === undefined) log.error(`docket tool ${name} failed:`, error);
                      return Effect.succeed(told(refusal ?? 'That did not work.', true));
                    }),
                  ),
                );
              },
            );
            tools.set(name, registered);
          }
          const transport = new SessionTransport(ANSWER_MS, unanswered);
          await server.connect(transport);
          return { transport, tools };
        }),
      list: (session, grants, defs) =>
        Effect.sync(() => {
          for (const [name, tool] of session.tools) {
            const on = defs[name] !== undefined && granted(defs[name], grants);
            if (on && !tool.enabled) tool.enable();
            if (!on && tool.enabled) tool.disable();
          }
        }),
    } satisfies DocketMcpSessionService['Service'];
  });

  static readonly layer = Layer.effect(this, this.make);
}
