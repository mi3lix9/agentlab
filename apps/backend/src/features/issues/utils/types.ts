// The shapes an issue is read and written in.
import type { Actor, Assignee } from '@agentlab/core/docket-model';
import type {
  cycles,
  Cycle,
  issueLinear,
  issues,
  links,
  LinkPr,
  milestones,
  PendingStart,
} from '@/features/issues/schema.ts';
import type { IssueLink } from './linear.ts';

export type IssueColumns = typeof issues.$inferSelect;
export type LinkRow = typeof links.$inferSelect;

export interface Milestone {
  id: string; // Linear's
  name: string;
}

// An issue as its board's counts need it; asks: its start waits on a person.
export type CountedIssue = Pick<IssueRow, 'id' | 'board' | 'status'> & { asks: boolean };

export type IssueRow = Omit<
  IssueColumns,
  | 'project'
  | 'dueMs'
  | 'parent'
  | 'assigneeKind'
  | 'assigneePerson'
  | 'assigneeAgent'
  | 'assigneeCompanion'
  | 'startState'
  | 'startBy'
  | 'startMs'
  | 'startWhy'
  | 'startAbout'
  | 'startAboutWho'
  | 'cycle'
  | 'milestone'
> &
  IssueLink & {
    project: string; // '' : none
    due: string; // YYYY-MM-DD ('' : none)
    parent: string; // '' : none
    assignee: Actor | null;
    start: PendingStart | null;
    labels: string[]; // its labels' names, by name
    cycle: Cycle | null; // Linear's, read-only
    milestone: Milestone | null; // its project's in Linear, read-only
  };
export type IssueValues = Partial<Omit<IssueRow, 'id'>>;

// An issue's columns with the rows it is read together with.
export interface Joined {
  issue: IssueColumns;
  cycle: typeof cycles.$inferSelect | null;
  milestone: typeof milestones.$inferSelect | null;
  link: typeof issueLinear.$inferSelect | null;
}

// What a person, an agent or the Linear sync may set on an issue.
export interface Fields {
  title?: string | undefined;
  body?: string | undefined;
  priority?: number | undefined;
  labels?: string[] | undefined;
  assignee?: Assignee | null | undefined;
  estimate?: number | null | undefined;
  due?: string | undefined;
  parent?: string | undefined;
  project?: string | undefined;
}
export type Field = keyof Fields;

export interface NewIssue extends Fields {
  title: string;
  status?: string | undefined;
}

// One change to many issues.
export interface BulkValues {
  status?: string | undefined;
  priority?: number | undefined;
  assignee?: Assignee | null | undefined;
  estimate?: number | null | undefined;
  due?: string | undefined;
  project?: string | undefined;
  addLabels?: string[] | undefined;
  removeLabels?: string[] | undefined;
  archive?: true | undefined;
}

export interface MoveOutcome {
  issue: string; // the identifier it had
  moved: boolean;
  to: string; // its identifier on the target ('' : not moved)
  why: string; // why not, or what changed on the way
}

// The other end of a relation, or a parent, as people see it: an issue on the board, or one only Linear has.
export interface RefView {
  issue: string;
  identifier: string;
  title: string;
  state: string;
  closed: boolean;
  url: string;
}

export interface RelationView extends RefView {
  id: string;
  type: 'blocks' | 'blocked_by' | 'related' | 'duplicate' | 'duplicated_by';
}

export interface LinkView {
  id: string;
  url: string;
  title: string;
  pr: LinkPr | null;
  by: string;
  at: number;
  linear: boolean;
}

// An archived issue, with who archived it and when ('linear': it was archived in Linear).
export interface ArchivedView {
  id: string;
  identifier: string;
  title: string;
  at: number;
  by: string;
  linear: boolean;
}
