import { Context } from 'effect';
import type { ShellRunner } from '@/core/shell.ts';

// Where the workspace is, and the shell that reads its repositories.
export class WorkspaceHost extends Context.Service<WorkspaceHost, { root: string; sh: ShellRunner }>()(
  'agentlab/workspace/WorkspaceHost',
) {}
