// What the Linear sync passes around: Linear's answers as Docket reads them, what Docket sends, and the calls to Linear.
import type { Effect } from 'effect';
import type { LinearPerson } from '@/features/boards/index.ts';
import type { Cycle, LinearRef, LinkPr } from '@/features/issues/index.ts';
import type { LinearUnreachable } from '../errors.ts';

export interface LinearTeam {
  id: string;
  key: string;
  name: string;
  issues?: number; // its open and closed issues, archived ones aside
}

export interface LinearStateRow {
  id: string;
  name: string;
  type: string; // triage | backlog | unstarted | started | completed | canceled | duplicate
  color: string;
  position: number;
}

export interface LinearCommentRow {
  id: string;
  body: string;
  createdAt: string;
  parentId: string; // '' : it starts a thread
  userName: string;
  userEmail: string;
  reactions: { emoji: string; name: string; email: string }[]; // emoji: Linear's name for it (+1, heart, …)
  resolvedAt: string; // '' : its thread is open (only a thread's first comment is resolved)
  resolvedByName: string; // '' with no email : Linear itself
  resolvedByEmail: string;
}

export interface LinearAttachment {
  id: string;
  url: string;
  title: string;
  pr: LinkPr | null; // a GitHub pull request
}

// A relation as Linear keeps it: `from` blocks, duplicates or relates to `to`; one of them is the issue itself.
export interface LinearRelation {
  id: string;
  type: string; // blocks | duplicate | related | similar
  from: LinearRef;
  to: LinearRef;
}

// An entry of the issue's Linear history, in Docket's words (kind, from, to, detail as Docket's history has them).
export interface LinearHistoryRow {
  id: string;
  at: string;
  by: string; // the actor's name ('' : Linear itself)
  kind: string;
  from: string;
  to: string;
  detail: string;
}

export interface LinearIssue {
  id: string;
  identifier: string;
  url: string;
  title: string;
  description: string;
  priority: number;
  estimate: number | null;
  dueDate: string | null;
  updatedAt: string;
  archived: boolean;
  stateId: string;
  stateType: string;
  stateName: string;
  labels: string[];
  comments: LinearCommentRow[];
  assignee: LinearPerson | null;
  parent: LinearRef | null;
  cycle: Cycle | null;
  project: { id: string; name: string } | null;
  milestone: { id: string; name: string } | null;
  attachments: LinearAttachment[];
  relations: LinearRelation[]; // both ways
  subscribers: string[]; // emails, lowercased
  history: LinearHistoryRow[];
  stateChange: LinearStateChange | null; // the last change of its state that Linear's history still lists
}

// When Linear's state last changed and who changed it: a person only when no integration or automation did it.
export interface LinearStateChange {
  at: string;
  person: { id: string; email: string } | null;
}

// What Docket sends of an issue; an assignee, parent or project left out stays as Linear has it.
export interface IssueInput {
  title: string;
  description: string;
  priority: number;
  estimate: number | null;
  dueDate: string | null;
  stateId: string;
  labelIds: string[];
  assigneeId?: string | null;
  parentId?: string | null;
  projectId?: string | null;
  teamId?: string; // an issue moved to a board that syncs another team moves there in Linear too
}

// Where Linear wants a file's bytes PUT (with these headers), and the address it is then served at.
export interface LinearUploadTarget {
  uploadUrl: string;
  assetUrl: string;
  headers: { key: string; value: string }[];
}

type Call<A> = Effect.Effect<A, LinearUnreachable>;

// What Docket asks of Linear with one key.
export interface LinearApi {
  teams(): Call<LinearTeam[]>;
  viewer(): Call<LinearPerson>;
  users(): Call<LinearPerson[]>;
  states(team: string): Call<{ states: LinearStateRow[]; labels: { id: string; name: string }[] }>;
  issuesSince(team: string, label: string, since: string): Call<LinearIssue[]>;
  issuesByIds(ids: string[]): Call<LinearIssue[]>;
  createIssue(team: string, input: IssueInput): Call<LinearIssue>;
  updateIssue(id: string, input: IssueInput): Call<LinearIssue>;
  createComment(issue: string, body: string, parent?: string): Call<string>;
  updateComment(id: string, body: string): Call<void>;
  deleteComment(id: string): Call<void>;
  resolveComment(id: string): Call<void>;
  unresolveComment(id: string): Call<void>;
  createRelation(from: string, to: string, type: string): Call<string>;
  deleteRelation(id: string): Call<void>;
  createLink(issue: string, url: string, title: string): Call<string>;
  deleteLink(id: string): Call<void>;
  fileUpload(contentType: string, filename: string, size: number): Call<LinearUploadTarget>;
}

// Someone in Linear as Docket knows them: a member or a person of the cluster by email, else Linear's own person.
export type Author = { kind: 'person'; email: string } | { kind: 'linear'; id: string; name: string };

export type AuthorOf = (name: string, email: string) => Author;

// How a push ended, for the issue's sync state.
export type PushEnd = { ok: true } | { ok: false; note: string };

// The client service: Linear as one key sees it.
export interface LinearClientApi {
  readonly api: (key: string) => LinearApi;
}

// A job's progress as it goes (an import's or a re-sync's: how many of its issues are done).
export type Progress = (done: number, total: number) => Effect.Effect<void>;
