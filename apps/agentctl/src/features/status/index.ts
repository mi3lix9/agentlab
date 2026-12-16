// `agentctl status`. The status command (command.ts) shows what the service collects; main.ts imports it by path.
import { StatusCollectService } from './collect.service.ts';

// The services of status; needs the core and the stacks.
export const StatusLayer = StatusCollectService.layer;

export { StatusCollectService, type StatusCollect } from './collect.service.ts';
export type { AgentStatus, CompanionStatus, ContainerState, OldDocket, OwnStatus, Status } from './utils/status.ts';
