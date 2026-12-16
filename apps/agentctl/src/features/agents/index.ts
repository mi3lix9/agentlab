// Agents: `agentctl agent add | set | remove | list | adopt` (command.ts) and root's file access inside the agents'
// folders (folder.service.ts). apply imports this index for the folders, so the index cannot import the command (which
// imports apply): main.ts imports the command by path and builds its layer over this one.
import { AgentsFolderService } from './folder.service.ts';

// The agents' services; need the core.
export const AgentsLayer = AgentsFolderService.layer;

export { AgentsFolderService, type AgentsFolder, type FolderHandle } from './folder.service.ts';
export { NotAFolder } from './utils/agentfolder.ts';
export { limits, nextPorts, type AgentRow } from './utils/agents.ts';
