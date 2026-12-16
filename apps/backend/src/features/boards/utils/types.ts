// The shapes boards are read in, and who acts on them.
import type { boards, LinearSettings, PipelineSettings, statuses } from '@/features/boards/schema.ts';

export type BoardColumns = typeof boards.$inferSelect;
export type BoardRow = BoardColumns & { pipeline: PipelineSettings; linear: LinearSettings };

export type StatusRow = typeof statuses.$inferSelect;
export type StatusOf = (board: string, id: string) => StatusRow | undefined;

export type Level = 'read' | 'work'; // read: see, comment, react; work: also create, edit, move

export interface PersonWho {
  kind: 'person';
  email: string;
  admin: boolean;
}
export interface AgentWho {
  kind: 'agent';
  agent: string;
  owner: string;
  companion?: string; // speaking in a companion's role
}
export type Who = PersonWho | AgentWho;
