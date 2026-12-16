// Every chat app listener and button handler, registered once the transports are in (the companion at start; the tests'
// harness once per process): a handler registered before chat.use() would reach no app.
import { Effect } from 'effect';
import { briefs } from '@/features/briefs/index.ts';
import { chat, send, slackOrNull } from '@/features/channels/index.ts';
import {
  cases,
  errands,
  inbox,
  loadSlackMirror,
  mirror,
  vacationDigest,
  vacationReply,
  vacationTeam,
} from '@/features/cases/index.ts';
import { conversations, head } from '@/features/conversations/index.ts';
import { GithubService } from '@/features/github/index.ts';
import { gate, notices, outbox, useOutboxHost } from '@/features/outbox/index.ts';
import { drafts, polls, posts } from '@/features/posts/index.ts';
import { reviewing, startReviews, type BoxPlain } from '@/features/reviews/index.ts';
import { watchChat as watches } from '@/features/watches/index.ts';
import {
  chatsOfTasks,
  chatWant,
  jobs,
  laters as later,
  machine,
  showWith,
  store,
  tasking as tasks,
  useTasksHost,
} from '@/features/tasks/index.ts';
import { chatState, wanted } from '@/features/chat-state/index.ts';
import { useService } from '@/core/companion-runtime.ts';
import * as asks from './asks.ts';
import * as pass from './pass.ts';
import * as publish from './publish.ts';
import * as routing from './routing.ts';

// The reviews get what they need of the companion (and register their jobs); once, before anything asks for a review.
export function useReviews(box: BoxPlain): void {
  startReviews({
    box,
    conversations,
    head,
    jobs,
    later,
    machine,
    notices,
    prompts: briefs,
    send,
    store,
    tasks,
    github: {
      app: () => useService(GithubService, (s) => s.app),
      get status() {
        return useService(GithubService, (s) => Effect.succeed(s.status));
      },
    },
  });
}

// The tasks and the outbox get what they need of the companion; before anything asks for either.
export function useHosts(): void {
  useTasksHost({ cases, conversations, drafts, errands, gate, inbox, notices, polls, posts });
  useOutboxHost({ cases, errands, polls, posts, vacationDigest, vacationReply, vacationTeam });
}

// What each record wants of its chat, and the chats the first run ties to the records from before the manager.
export function useChatState(): void {
  chatState.register('task', chatWant);
  // a review follows its own state (its chat's turn ends before the review is posted), else its task's phase
  chatState.register('review', (key) => {
    const state = reviewing.entryOfTask(key)?.state;
    return state ? wanted({ record: 'review', state }) : chatWant(key);
  });
  // a revision chat is `<draft>#<revision>`: only the newest revision's chat follows the draft's status
  chatState.register('draft', (key) => {
    const [folder = '', revision] = key.split('#');
    const draft = store.state.drafts[folder];
    if (!draft) return undefined;
    const superseded = revision !== undefined && Number(revision) < (draft.chat ?? draft.revision ?? 0);
    return wanted({ record: 'draft', status: draft.status, superseded });
  });
  chatState.catchUpFrom(chatsOfTasks);
  machine.onPhase((task) => chatState.changed(store.keyOf(task)));
}

let done = false;

export async function wire(box: BoxPlain): Promise<void> {
  if (done) return;
  done = true;
  useReviews(box);
  useHosts();
  useChatState();
  showWith(publish.card);
  asks.register();
  pass.register();
  outbox.register();
  const slack = slackOrNull();
  if (slack) {
    const slackMirror = await loadSlackMirror();
    mirror.useSlackCopies(slackMirror.copies);
    polls.useSlackPolls(slack); // a poll's voters with their pictures
  }
  chat.onChange(mirror.changed);
  chat.watchLines((ts) => {
    const task = Object.values(store.state.tasks).find((t) => t.line?.ts === ts);
    return task ? { thread: task.thread_ts } : null;
  });
  posts.register();
  polls.register();
  errands.register();
  drafts.register();
  inbox.register();
  routing.register();
  watches.register();
}
