// The workspace feature: the repositories in the agent's workspace and which one a run works in.
import { WorkspaceService } from './service.ts';

// What the workspace needs from the process: a WorkspaceHost (where it is, the shell that reads its repositories).
export const WorkspaceLayer = WorkspaceService.layer;

export { WorkspaceService } from './service.ts';
export { WorkspaceHost } from './utils/host.ts';
export { pick, pickPrompt, type Clues, type Issue, type Picked, type Workspace } from './utils/repos.ts';
