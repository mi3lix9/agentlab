// The docket-mcp feature: Docket's MCP server for the agent's chats (the Docket service's side), the loopback relay and
// registration of it in the agent's Claude Code and Codex (the Accounts app's side). The stdio relay Claude Code and Codex
// start is src/core/stdio-relay.ts, shared with the channels tools.
import { Layer } from 'effect';
import { DocketMcpController } from './controller.ts';
import { DocketMcpMcp } from './mcp.ts';
import { DocketMcpRegisterService } from './register.service.ts';
import { DocketMcpService } from './service.ts';

// What the Docket service's side needs over the features below it (boards, issues, comments, companions, people, inbox and
// runs' views) is DocketMcpService's alone; the controller and the registration are the Accounts app's.
export const DocketMcpLayer = Layer.mergeAll(
  DocketMcpService.layer,
  DocketMcpController.layer,
  DocketMcpRegisterService.layer,
);

export { DocketMcpController, type ChannelsRelay, type Owners } from './controller.ts';
export { CodexConfigRefused, McpRefused, McpUnanswered } from './errors.ts';
export { DocketMcpBoardsMcp } from './boards.mcp.ts';
export { DocketMcpCommentsMcp } from './comments.mcp.ts';
export { DocketMcpIssuesMcp } from './issues.mcp.ts';
export { DocketMcpMcp };
export { DocketMcpRegisterService } from './register.service.ts';
export { DocketMcpService, type DocketMcpApi } from './service.ts';
export { INSTRUCTIONS } from './utils/instructions.ts';
export { catalogue } from './utils/tool.ts';
