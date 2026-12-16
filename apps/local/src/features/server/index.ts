// The server feature: the MCP server for the chosen level, behind the token, over streamable HTTP.
import { ServerService } from './service.ts';

// The server service, with its bridge; it needs nothing from the core.
export const ServerLayer = ServerService.layer;

export { ServerFailed } from './errors.ts';
export { ServerBridgeService } from './bridge.service.ts';
export { ServerService } from './service.ts';
export { PACKAGES, serverCommand } from './utils/launch.ts';
export type { Bridge, BridgeOptions, Command } from './utils/types.ts';
