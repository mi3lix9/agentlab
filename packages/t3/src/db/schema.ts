// T3's database (statev2.sqlite): the tables and columns agentlab reads. T3 owns the schema; these mirror it.
import { integer, sqliteTable, text } from 'drizzle-orm/sqlite-core';

export type Payload = Record<string, unknown>;

export const Project = sqliteTable('projection_projects', {
  projectId: text('project_id').primaryKey(),
  title: text('title'),
  workspaceRoot: text('workspace_root'),
  deletedAt: text('deleted_at'),
});

// A chat. payload: lineage.parentThreadId (a worker's lead), pullRequests, branchPullRequest, worktreePath,
// creationSource, createdBy, settledAt, unsettledAt, archivedAt, deletedAt, updatedAt.
export const Thread = sqliteTable('orchestration_v2_projection_threads', {
  threadId: text('thread_id').primaryKey(),
  projectId: text('project_id'),
  title: text('title'),
  runtimeMode: text('runtime_mode'), // approval-required | auto-accept-edits | auto | full-access
  createdAt: text('created_at'),
  updatedAt: text('updated_at'),
  deletedAt: text('deleted_at'),
  payload: text('payload_json', { mode: 'json' }).$type<Payload>().notNull(),
});

// One run of a chat: status running | completed | interrupted | cancelled ...; completed_at null while open.
// payload: userMessageId (the message that asked it), restartContinuationOfRunId (T3 continued a run its restart cut).
export const Run = sqliteTable('orchestration_v2_projection_runs', {
  runId: text('run_id').primaryKey(),
  threadId: text('thread_id').notNull(),
  status: text('status'),
  requestedAt: text('requested_at'),
  completedAt: text('completed_at'),
  payload: text('payload_json', { mode: 'json' }).$type<Payload>(),
});

// A message in a chat; payload.text is what was said.
export const Message = sqliteTable('orchestration_v2_projection_messages', {
  messageId: text('message_id').primaryKey(),
  threadId: text('thread_id').notNull(),
  runId: text('run_id'),
  role: text('role'),
  streaming: integer('streaming'),
  createdAt: text('created_at'),
  payload: text('payload_json', { mode: 'json' }).$type<Payload>().notNull(),
});

// A question or approval the chat waits on; payload.responseCapability.type 'message': answered by any message.
export const Request = sqliteTable('orchestration_v2_projection_runtime_requests', {
  runtimeRequestId: text('runtime_request_id').primaryKey(),
  threadId: text('thread_id').notNull(),
  kind: text('kind'),
  status: text('status'),
  createdAt: text('created_at'),
  payload: text('payload_json', { mode: 'json' }).$type<Payload>().notNull(),
});

// A step of a run: reasoning, assistant_message, command_execution, dynamic_tool (payload.toolName, input, output),
// approval_request (payload.requestId, requestKind, prompt), compaction, error ...
export const TurnItem = sqliteTable('orchestration_v2_projection_turn_items', {
  turnItemId: text('turn_item_id').primaryKey(),
  threadId: text('thread_id').notNull(),
  runId: text('run_id'),
  ordinal: integer('ordinal'),
  type: text('type'),
  status: text('status'),
  payload: text('payload_json', { mode: 'json' }).$type<Payload>().notNull(),
});
