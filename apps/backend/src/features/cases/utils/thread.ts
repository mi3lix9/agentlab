// One case per channel thread: every path that looks for "the case of this thread" (routing, the requests channel, vacation
// mode) asks here, so a tag, a follow-up and a vacation message in one thread all land in the same case and chat.
import { isVacation } from './vacation-reply.ts';
import { machine, state, taskIn, type Task } from '@/features/tasks/index.ts';

// The thread's one case: the task anchored in it or a vacation case whose message is in it (a vacation case's chat is in the
// owner's DM, so it is never anchored in the thread; one that only sent an away note has no chat and is no case). A thread
// that already has two (from before this rule): the one whose turn is running, else the oldest, so the answer never changes
// as more cases come and go. `vacationOnly`: only a vacation case (the one a stranger's message may join: any other
// case's chat holds the owner's private words and other people's conversations).
export function threadCase(channel: string, thread: string, vacationOnly = false): Task | undefined {
  const anchored = taskIn(channel, thread);
  const cases = Object.values(state.tasks).filter(
    (t) =>
      (t === anchored && (!vacationOnly || isVacation(t))) ||
      (isVacation(t) && t.thread && !t.source_im && t.source_ch === channel && t.source_thread === thread),
  );
  return (
    cases.find((t) => machine.running(t)) ??
    cases.reduce<Task | undefined>((a, t) => (!a || t.start < a.start ? t : a), undefined)
  );
}
