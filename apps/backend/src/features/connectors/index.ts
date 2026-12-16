// The connectors feature: the MCP connectors the owner added (shared by Claude Code and Codex) and code mode, the one
// `code` server that reaches them through a sandbox.
import { Layer } from 'effect';
import { ConnectorsCodeserviceService } from './codeservice.service.ts';
import { ConnectorsService } from './service.ts';

// What the Accounts entry needs: the agent's context.
export const ConnectorsLayer = Layer.mergeAll(ConnectorsService.layer, ConnectorsCodeserviceService.layer);

export { ConnectorsCodeserviceService, type CodeConnector } from './codeservice.service.ts';
export { ConnectorsService } from './service.ts';
export * as codemode from './utils/codemode.ts';
export * as connectors from './utils/connectors.ts';
export { NAME } from './utils/connectors.ts';
