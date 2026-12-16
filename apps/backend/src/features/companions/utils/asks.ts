// The hub's asks (contracts' hubCompanion.ask): each is an `ask` job on the asks queue, its id the hub's, so an ask the
// hub sends again is taken once; a task ask starts the agent in the owner's DM with the companion.
import { prUrl } from '@agentlab/core/pull-rules';
import { HubAsk } from '@agentlab/core/hub-companion';
import { defineJob, handle } from '@agentlab/platform/queue';
import type { Job } from 'bullmq';
import { z } from 'zod';
import { cases } from '@/features/cases/index.ts';
import { briefs } from '@/features/briefs/index.ts';
import { aimAt, chat, send } from '@/features/channels/index.ts';
import { COMP, config, log } from '@/core/companion-config.ts';
import {
  capabilities,
  conversations,
  done,
  refused,
  settle,
  why,
  type Outcome,
} from '@/features/conversations/index.ts';
import { notices } from '@/features/outbox/index.ts';
import { polls } from '@/features/posts/index.ts';
import { chatState } from '@/features/chat-state/index.ts';
import { projects } from '@/features/chats/index.ts';
import * as publish from './publish.ts';
import { reviewing as reviews } from '@/features/reviews/index.ts';
import {
  decisions,
  jobs,
  key,
  machine,
  newTask,
  taskChat,
  taskName,
  taskOf,
  tasking as tasks,
  type Task,
} from '@/features/tasks/index.ts';
import { firstSentence } from '@agentlab/platform/chat/text';

type TaskAsk = Extract<HubAsk, { type: 'task' }>;

const AskData = z.object({
  id: z.string(), // the hub's id
  ask: HubAsk,
  head: z.string().optional(), // a task ask: its head message in the owner's DM, once posted
});
type AskData = z.infer<typeof AskData>;

const ASKS_QUEUE = 'asks'; // what the hub asks (contracts' hubCompanion.ask)

export const askJob = defineJob({
  queue: ASKS_QUEUE,
  name: 'ask',
  schema: AskData,
  title: (d) => askTitle(d.ask),
  link: (d) =>
    d.ask.type === 'review'
      ? { label: `${d.ask.repo}#${d.ask.number}`, href: prUrl(d.ask) }
      : d.ask.type === 'remirror'
        ? taskChat(d.ask.task)
        : undefined,
});

// What the hub asked, in words.
function askTitle(ask: HubAsk): string {
  switch (ask.type) {
    case 'task':
      return `From the hub: ${firstSentence(ask.text, 60)}`;
    case 'decide':
      return ask.approve ? 'Pass on your approval' : 'Pass on your refusal';
    case 'change':
      return 'Pass on your change to a decision';
    case 'poll':
      return 'Change a poll';
    case 'pulls':
      return 'Refresh the PR list';
    case 'channels':
      return 'Refresh the channel list';
    case 'review':
      return `Review ${ask.repo}#${ask.number}`;
    case 'remirror':
      return `Copy ${taskName(ask.task)} to the chat app again`;
    case 'test':
      return `Send a test message on ${ask.app}`;
    case 'stop':
      return `Stop ${taskName(ask.task)}`;
  }
}

// The job id of the hub's ask `id` (BullMQ refuses ':' and an id that is a whole number, which the hub's own job ids are).
export function jobId(id: string): string {
  return `ask-${id.replaceAll(':', '-')}`;
}

// How long the API waits for an ask to end before it answers that it is taken: the reason an ask came to nothing reaches
// the hub (and its toast) when it ends within this; a longer one (a task opening its chat) is answered as taken.
const ASK_WAIT_MS = 5_000;

// Take the hub's ask: queued once per id, then answered with how it ended (or done, when it is still going). A refusal
// the hub hears within the wait is its toast, so no failed job is left for Needs you; one that ends after the wait stays
// failed there, with its reason, since nothing else would tell the owner.
export async function take(id: string, ask: HubAsk, waitMs = ASK_WAIT_MS): Promise<Outcome> {
  const job = jobId(id);
  await jobs.enqueue(askJob, { id, ask }, { jobId: job });
  const ended = await jobs.ended(askJob, job, waitMs);
  if (ended && !ended.ok) await jobs.forget(askJob, job);
  return ended ?? done;
}

// An ask that came to nothing is a failed job with its reason (never tried again), so the hub is told why.
async function run(data: AskData, job: Job): Promise<void> {
  settle(await perform(data, job));
}

// A string of why an ask came to nothing, '' when it was done, as an outcome.
const outcomeOf = (reason: string): Outcome => (reason ? refused(reason) : done);

async function perform(data: AskData, job: Job): Promise<Outcome> {
  const { ask } = data;
  switch (ask.type) {
    case 'task':
      return start(ask, data, job);
    case 'poll': {
      const problem = await polls.change(ask);
      return outcomeOf(problem && `The poll was not changed: ${problem}.`);
    }
    case 'pulls':
      await refreshPulls();
      return done;
    case 'channels':
      await refreshChannels();
      return done;
    case 'remirror':
      return remirror(ask.task);
    case 'stop':
      return stop(ask.task);
    case 'decide':
      return decide(ask.decision, ask.approve);
    case 'change':
      return change(ask.decision, ask.text);
    case 'test':
      return outcomeOf(await notices.test(ask.app));
    case 'review': {
      const problem = reviews.problemOf(
        await reviews.request({ pr: { repo: ask.repo, number: ask.number }, via: 'hub' }),
      );
      if (problem) COMP.event('failed', `Could not review ${ask.repo}#${ask.number}`, { detail: problem, ok: false });
      return outcomeOf(problem);
    }
    default:
      return ask satisfies never;
  }
}

// The ask job's handler, once, when the companion starts (loading this module in the hub registers nothing).
export function register(): void {
  jobs.register(handle(askJob, run));
}

// What the task can be asked to do now, from its live record (the hub shows the same verdicts from companion.db).
const capabilitiesOf = (task: Task) =>
  capabilities({ status: publish.STATUS[task.phase ?? machine.phaseOf(task)], case: task.case ?? null });

// Copy a case's thread again under a new head; its old copy thread is deleted as it goes.
export async function remirror(k: string): Promise<Outcome> {
  const task = taskOf(k);
  if (!task) return refused('That case is not there any more.');
  const verdict = capabilitiesOf(task);
  const copied = !why(verdict.copyAgain) && (await cases.rebuildCopy(task));
  COMP.event('settings', copied ? 'Case copied again' : 'Case not copied again', { task: k, detail: k, ok: copied });
  if (copied) return done;
  return refused(why(verdict.copyAgain) || `${chat.APP()} did not take the new copy’s first message.`);
}

// The owner's Stop from the hub, shown at once; a stop T3 does not show settled is logged as failed and the task goes on.
export async function stop(k: string): Promise<Outcome> {
  const task = taskOf(k);
  if (!task) return refused('That task is not there any more.');
  const verdict = capabilitiesOf(task);
  if (!verdict.stop.ok) return refused(verdict.stop.reason);
  if (!machine.running(task)) return refused('Nothing is running in it right now: it waits on an answer.');
  const problem = await tasks.stopByOwner(task);
  if (problem) COMP.event('failed', `Could not stop: ${task.title || ''}`, { task: k, detail: problem, ok: false });
  await publish.now();
  return outcomeOf(problem);
}

// Re-read open pull requests and publish them at once.
export async function refreshPulls(): Promise<void> {
  await reviews.refresh();
  await publish.now();
}

// The owner's yes or no from the hub, run like the chat app's button, then shown at once.
export async function decide(decision: string, approve: boolean): Promise<Outcome> {
  if (!decision) return refused('Which decision?');
  const problem = await decisions.answer(decision, approve);
  await publish.now();
  return outcomeOf(problem);
}

// The owner's one-line change from the hub instead of a yes or no, sent back to be redone, then shown at once.
export async function change(decision: string, text: string): Promise<Outcome> {
  if (!decision) return refused('Which decision?');
  const problem = await decisions.change(decision, text);
  await publish.now();
  return outcomeOf(problem);
}

// Re-read the chat app's channels (a hub search found none: maybe one it was just invited to) and publish at once.
export async function refreshChannels(): Promise<void> {
  await chat.forgetChannels(); // read again before publishing, so the hub sees the channel it was just invited to
  await publish.now();
}

// Is this the job's last try (BullMQ retries it otherwise)?
function lastTry(job: Job): boolean {
  return job.attemptsMade + 1 >= (job.opts.attempts ?? 1);
}

// A task from the hub: its head in the owner's DM (posted once: kept in the job's data), then its chat in T3 (the job
// id as requestId, so a retry gets the chat the first try opened). T3 not answering is retried; the last try says so.
export async function start(ask: TaskAsk, data: AskData, job: Job): Promise<Outcome> {
  const text = ask.text.trim().slice(0, 4000);
  if (!text) return refused('Write what you want first.');
  const channel = ask.channel;
  const where = channel ? chat.channelRef(channel) : 'a channel the agent picks';
  const dm = conversations.ownerAim({ where: channel || null }).channel; // in the app it posts to, else home
  const owner = chat.owner(dm);
  const whereTo = await projects.route('ask', text, '', '', chat.featureOn(chat.keyOf(dm), 'route_by_name'));
  // off on the hub, unless a routing rule says this work always waits for the owner
  const work = notices.about(dm, 'post', null, whereTo.project, text);
  const review = ask.review || notices.needsApproval(work);
  let head = data.head ?? '';
  if (!head) {
    const opening: conversations.Opening = { dm, ts: '' };
    await conversations
      .update(opening, {
        kind: 'notice',
        me: config.NAME,
        icon: ':inbox_tray:',
        topic: 'From the hub',
        name: `From the hub: ${firstSentence(text, 60)}`,
        where: `for ${where}`,
        ask: text,
        hint: `Working on it. ${review ? 'You see the post here before it goes out.' : 'It goes out without asking you.'}`,
      })
      .catch(() => undefined);
    head = opening.ts;
    if (!head) {
      const problem = `${chat.appName(dm)} refused the DM`;
      COMP.event('failed', `Could not take: ${firstSentence(text, 80)}`, { detail: problem, ok: false });
      return refused(`Could not take it: ${problem}.`);
    }
    await job.updateData({ ...data, head } satisfies AskData);
  }
  if (taskOf(key(dm, head))) return done; // taken on an earlier try
  const title = firstSentence(text, 70).replace(/\.+$/, '');
  const folder = `ask-${head.replaceAll('.', '')}`;
  const member = chat.channels().filter((c) => c.member);
  let prompt = briefs.hubAsk(text, chat.nameForAgent(owner), channel, member, folder, review, polls.openFor());
  prompt += tasks.instructionsFor(dm, work);
  const [tid, err] = await chatState.open(
    { type: 'task', key: key(dm, head) },
    whereTo.project,
    title,
    prompt,
    job.id ?? jobId(data.id),
  );
  if (!tid) {
    if (!lastTry(job)) throw new Error(`could not start: ${err}`);
    await send({
      source: 'notice',
      to: 'you',
      title: `Couldn't start: ${err}`,
      text: `I couldn't start on it: ${err}`,
      ...aimAt(dm, head, 'owner'),
      post: { md: `:warning: I couldn't start on it: ${err}` },
    });
    COMP.event('failed', `Could not start: ${title}`, { task: key(dm, head), detail: err, ok: false });
    return refused(`Could not start it: ${err}.`);
  }
  const t = newTask(
    dm,
    head,
    tid,
    title,
    folder,
    head,
    await tasks.postLine(aimAt(dm, head, 'owner'), tasks.THINKING),
    whereTo,
    {
      preview: review,
      audit: tasks.audit(owner, 'from the hub'),
      party: machine.partyOf(null, null, owner),
      sending_rules: briefs.sendingFingerprint(),
    },
  );
  machine.beginTurn(t, 'owner', 'thread');
  log.info('ask started', tid);
  COMP.event('started', title, { task: key(dm, head), detail: 'from the hub' });
  return done;
}
