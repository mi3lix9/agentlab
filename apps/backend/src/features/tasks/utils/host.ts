// What the tasks need of the code that calls them (the cases, posts and outbox, and what waits for the owner): the
// companion registers them when it starts (wire), so loading this feature in another service (the hub reads the tasks'
// tables) never opens the companion's files or database. The companion's own settings, folders and database come from
// the core's companion config. Each one is a handle that reads the registered module when it is used, so a module's spy
// or reload is seen at once.
import { lazy, registry } from '@/core/utils/lazy.ts';
import type { cases as Cases, errands as Errands, inbox as Inbox } from '../../cases/index.ts';
import type { conversations as Conversations } from '../../conversations/index.ts';
import type { gate as Gate, notices as Notices } from '../../outbox/index.ts';
import type { drafts as Drafts, polls as Polls, posts as Posts } from '../../posts/index.ts';

export {
  COMP,
  autoRetry,
  config,
  hasAccess,
  isOwner,
  log,
  org,
  owner,
  slackForGithub,
  workTools,
} from '@/core/companion-config.ts';

export interface Host {
  readonly cases: typeof Cases;
  readonly conversations: typeof Conversations;
  readonly drafts: typeof Drafts;
  readonly errands: typeof Errands;
  readonly gate: typeof Gate;
  readonly inbox: typeof Inbox;
  readonly notices: typeof Notices;
  readonly polls: typeof Polls;
  readonly posts: typeof Posts;
}

const host = registry<Host>('the tasks are not started: the companion registers what they need at start');
export const useHost = host.register;
const use = host.use;

export const cases = lazy(() => use().cases);
export const conversations = lazy(() => use().conversations);
export const drafts = lazy(() => use().drafts);
export const errands = lazy(() => use().errands);
export const gate = lazy(() => use().gate);
export const inbox = lazy(() => use().inbox);
export const notices = lazy(() => use().notices);
export const polls = lazy(() => use().polls);
export const posts = lazy(() => use().posts);
