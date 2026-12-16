// Running a program in the agent: its exit code and what it printed.
import type { Effect } from 'effect';
import type { ToolboxFailed } from '@/features/toolbox/errors.ts';

export const SUPERVISOR = ['supervisorctl', '-c', '/etc/agent-supervisord.conf'];

export interface Ran {
  code: number;
  stdout: string;
}
// A program run through the toolbox's exec service, for the features that take it as an argument.
export type Exec = (cmd: readonly string[]) => Effect.Effect<Ran, ToolboxFailed>;
