// The connectors feature: the MCP connectors the owner added (shared by Claude Code and Codex), code mode, the one
// `code` server that reaches them through a sandbox, and the keeper of their OAuth sign-ins.
import { Layer } from 'effect';
import { ConnectorsCodeserviceService } from './codeservice.service.ts';
import { ConnectorsMcpClient } from './mcp.client.ts';
import { ConnectorsMcpService } from './mcp.service.ts';
import { ConnectorsService } from './service.ts';
import { ConnectorsSigninRepository } from './signin.repository.ts';
import { ConnectorsSigninService } from './signin.service.ts';

// What the Accounts entry needs: the agent's context.
export const ConnectorsLayer = Layer.mergeAll(
  ConnectorsService.layer,
  ConnectorsCodeserviceService.layer,
  ConnectorsMcpService.layer,
  ConnectorsSigninService.layer,
);

export { connectorSignins } from './schema.ts';
export { ConnectorsCodeserviceService, type CodeConnector } from './codeservice.service.ts';
export { ConnectorsMcpClient, ConnectorsMcpService, ConnectorsSigninRepository, ConnectorsSigninService };
export { ConnectorsService } from './service.ts';
export * as claudeai from './utils/claudeai.ts';
export {
  FAILURES_TO_GIVE_UP,
  freshSignin,
  moveSignin,
  restoreSignin,
  SIGNIN_STATES,
  signinMachine,
  signinState,
  signinUsable,
  type SigninContext,
  type SigninEvent,
  type SigninState,
} from './signin.machine.ts';
export { type SigninRow, type SigninStore } from './signin.repository.ts';
export * as codemode from './utils/codemode.ts';
export * as connectors from './utils/connectors.ts';
export {
  isReadTool,
  McpError,
  McpPool,
  readTools,
  specOf,
  trustOf,
  type Answer,
  type Mcp,
  type Opener,
  type Spec,
  type Tool,
  type Trust,
} from './utils/mcp-pool.ts';
export { bullSigninJobs, signinCheck } from './utils/signin-job.ts';
export {
  backoffOf,
  CHECK_MAX_MS,
  CHECK_MIN_MS,
  dueAt,
  intervalOf,
  REFRESH_STUCK_MS,
  RENEW_LEAD_MS,
  RENEW_WINDOW_MS,
  SigninKeeper,
  type SigninDeps,
  type SigninJobs,
  type SigninListener,
  type Tokens,
} from './utils/signin.ts';
export { NAME } from './utils/connectors.ts';
