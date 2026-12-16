// What a watch asks of T3 beyond Docket's chats: its read-only check chats (each turn's answer held to a schema, the
// approvals it waits on, its runtime mode), and the models its own chat's turns run on. The Accounts entry makes the real
// ones (chats.client.ts); tests replace it.
import type { Pending } from '@agentlab/t3';

export type { Pending };

export interface WatchChats {
  readonly approvalMode: string; // the runtime mode a check chat is held to
  checksRoot(): string; // the folder of the "Watch checks" T3 project, a folder in it for each watch
  // a new check chat in `project`, a folder inside the "Watch checks" T3 project (rooted at `checksRoot`), on the quick model,
  // primed and held to approval-required mode; its model
  open(project: string, title: string, primer: string): Promise<{ thread: string; model: string } | { error: string }>;
  mode(thread: string): Promise<string>; // its runtime mode now
  hold(thread: string): Promise<void>; // back to approval-required mode
  ask(thread: string, message: string, schema: Record<string, unknown>): Promise<{ runId: string } | { error: string }>;
  status(runId: string): Promise<string>; // the run's status ('' when T3 shows none)
  pending(thread: string): Promise<Pending[]>;
  respond(thread: string, requestId: string, decision: 'accept' | 'decline'): Promise<void>;
  output(runId: string): Promise<unknown>; // the answer the run handed back, undefined when none
  compacted(thread: string): Promise<boolean>;
  settle(thread: string): Promise<void>;
  standard(thread: string): Promise<void>; // the chat's next turns on the standard tier's model
  model(thread: string): Promise<string>; // the model its turns run on now
}
