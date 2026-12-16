// The Docket MCP tools, after Linear's MCP server: what an agent's chats may do on the boards its owner gave it and the
// issues assigned to it, one file per group over the issues, boards and comments services.
import { Context, Effect, Layer } from 'effect';
import { DocketMcpBoardsMcp } from './boards.mcp.ts';
import { DocketMcpCommentsMcp } from './comments.mcp.ts';
import { DocketMcpIssuesMcp } from './issues.mcp.ts';
import { TOOL_ORDER } from './utils/order.ts';
import type { Def } from './utils/tool.ts';

export class DocketMcpMcp extends Context.Service<DocketMcpMcp, { readonly defs: Record<string, Def> }>()(
  'agentlab/docket-mcp/DocketMcpMcp',
  {
    make: Effect.gen(function* docketMcpMcp() {
      const groups: Record<string, Def> = {
        ...(yield* DocketMcpIssuesMcp).tools,
        ...(yield* DocketMcpBoardsMcp).tools,
        ...(yield* DocketMcpCommentsMcp).tools,
      };
      return { defs: Object.fromEntries(TOOL_ORDER.map((name) => [name, groups[name] as Def])) };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make).pipe(
    Layer.provide(Layer.mergeAll(DocketMcpIssuesMcp.layer, DocketMcpBoardsMcp.layer, DocketMcpCommentsMcp.layer)),
  );
}
