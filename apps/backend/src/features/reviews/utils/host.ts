// What the companion's review code needs of the process that runs it: jobs, tasks and state (its settings and secrets
// are the core's companion config). The companion registers them when it starts (`useCompanion`), so loading the feature
// in another service (the agent's Accounts keeps the hand-overs) never opens the companion's files or database. Each is
// a handle that reads the registered module when it is used, so a module's spy or reload is seen at once.
import type { GithubStatus } from '@agentlab/platform/companion';
import { lazy, registry } from '@/core/utils/lazy.ts';
import type { BoxPlain } from '../box.service.ts';
import type { briefs as Briefs } from '@/features/briefs/index.ts';
import type { GitHub } from '@/features/github/index.ts';
import type { conversations as Conversations, head as Head } from '@/features/conversations/index.ts';
import type { send as Send } from '@/features/channels/index.ts';
import type { notices as Notices } from '@/features/outbox/index.ts';
import type {
  jobs as Jobs,
  laters as Later,
  machine as Machine,
  store as Store,
  tasking as Tasks,
} from '@/features/tasks/index.ts';

export interface Companion {
  readonly box: BoxPlain; // the files of a review outbox
  readonly conversations: typeof Conversations; // where a message for the owner or an asker goes
  readonly head: typeof Head; // the head every conversation opens with
  readonly jobs: typeof Jobs;
  readonly later: typeof Later;
  readonly machine: typeof Machine;
  readonly notices: typeof Notices;
  readonly prompts: typeof Briefs; // only its outbox: the reviews' own text is theirs
  readonly send: typeof Send; // one message to a person, posted and recorded as sent
  readonly store: typeof Store;
  readonly tasks: typeof Tasks;
  readonly github: {
    app(): GitHub | null; // the GitHub App's client, null while its secrets are not set
    readonly status: GithubStatus;
  };
}

const companion = registry<Companion>('the reviews are not started: the companion registers itself with them at start');
export const useCompanion = companion.register;
const use = companion.use;

export { COMP, config, log } from '@/core/companion-config.ts';
export const boxes = lazy(() => use().box);
export const conversations = lazy(() => use().conversations);
export const head = (...args: Parameters<typeof Head>): ReturnType<typeof Head> => use().head(...args);
export const send = (...args: Parameters<typeof Send>): ReturnType<typeof Send> => use().send(...args);
export const jobs = lazy(() => use().jobs);
export const later = (...args: Parameters<typeof Later.later>): void => {
  use().later.later(...args);
};
export const machine = lazy(() => use().machine);
export const notices = lazy(() => use().notices);
export const prompts = lazy(() => use().prompts);
export const tasks = lazy(() => use().tasks);
export const github = lazy(() => use().github);

// the companion's memory: its tasks and the reviews' batches, and its one write of them
export const state = lazy(() => use().store.state);
export const save = (): void => {
  use().store.save();
};
export const taskOf = (...args: Parameters<typeof Store.taskOf>): ReturnType<typeof Store.taskOf> =>
  use().store.taskOf(...args);
export const tasksIn = (...args: Parameters<typeof Store.tasksIn>): ReturnType<typeof Store.tasksIn> =>
  use().store.tasksIn(...args);
export const newestReviews = (
  ...args: Parameters<typeof Store.newestReviews>
): ReturnType<typeof Store.newestReviews> => use().store.newestReviews(...args);
export const lastPublished = (
  ...args: Parameters<typeof Store.lastPublished>
): ReturnType<typeof Store.lastPublished> => use().store.lastPublished(...args);
export const key = (...args: Parameters<typeof Store.key>): ReturnType<typeof Store.key> => use().store.key(...args);
export const keyOf = (...args: Parameters<typeof Store.keyOf>): ReturnType<typeof Store.keyOf> =>
  use().store.keyOf(...args);
export const reviewOf = (...args: Parameters<typeof Store.reviewOf>): ReturnType<typeof Store.reviewOf> =>
  use().store.reviewOf(...args);
export const newTask = (...args: Parameters<typeof Store.newTask>): ReturnType<typeof Store.newTask> =>
  use().store.newTask(...args);
export const taskChat = (...args: Parameters<typeof Store.taskChat>): ReturnType<typeof Store.taskChat> =>
  use().store.taskChat(...args);
