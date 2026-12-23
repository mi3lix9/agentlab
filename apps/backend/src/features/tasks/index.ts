// The tasks feature: a chat thread kept in sync with a T3 chat, and what the companion keeps of it. A task's record, its
// ledger (every message in and out and what waits on the owner), the decisions the owner is asked for and the lines of a
// case's thread are companion.db's rows (schema.ts, TasksRepository); a task's turn moves through its machine
// (task.machine.ts, applied by utils/lifecycle.ts), its records through theirs (machine.ts) and its messages to T3 are jobs on the turns queue (jobs.ts, utils/turns.ts).
import { Layer } from 'effect';
import { TasksJobs } from './jobs.ts';
import { TasksReaderRepository } from './reader.repository.ts';
import { TasksService } from './service.ts';

// What the tasks need from the companion: its database.
export const TasksLayer = Layer.mergeAll(TasksService.layer, TasksJobs.layer, TasksReaderRepository.layer);

export * from './machine.ts';
export { TURNS_QUEUE, TurnData, turnId, turnJob, waitingId, waitingJob } from './utils/turn-data.ts';
export { TasksJobs } from './jobs.ts';
export { LINES_SHOWN, TasksReaderRepository } from './reader.repository.ts';
export { TasksService } from './service.ts';
export {
  TasksRepository,
  type ItemWrite,
  type LinesWhole,
  type ReviewOfPr,
  type StoredTask,
  type TaskListing,
  type TaskWrite,
  type TasksBatch,
} from './repository.ts';
export * as schema from './schema.ts';
export type { CardRow, TaskKind } from './schema.ts';
export * from './utils/shapes.ts';
export { useHost as useTasksHost, type Host as TasksHost } from './utils/host.ts';
export { touched, writeWith } from './utils/flush.ts';
export { away, guarded, later, settled, whenReachable } from './utils/later.ts';
export { chatsOfTasks, chatWant } from './utils/chat-want.ts';
export {
  key,
  keyOf,
  lastPublished,
  outboxFolderFor,
  newestReviews,
  newTask,
  reload,
  restoreWith,
  reviewOf,
  save,
  showWith,
  state,
  type Shown,
  taskChat,
  taskIn,
  taskName,
  taskOf,
  tasksIn,
  tasksSince,
  tasksWithMessage,
  writeCards,
  writeLines,
} from './utils/state.ts';
export * as attachments from './utils/attachments.ts';
export * as buttons from './utils/buttons.ts';
export * as decisions from './utils/decisions.ts';
export * as flush from './utils/flush.ts';
export * as laters from './utils/later.ts';
export * as ledger from './utils/ledger.ts';
export * as machine from './utils/lifecycle.ts';
export * as jobs from './utils/runner.ts';
export * as store from './utils/state.ts';
export * as tasking from './utils/api.ts';
