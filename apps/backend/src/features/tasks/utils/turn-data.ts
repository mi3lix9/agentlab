// The tasks' jobs on the turns queue: a message to T3 for a task (its start, a follow-up, an answer to its open
// question), and a message that waited for the turn under way. One sent while T3 or the agent is down retries instead of
// being lost. What runs them is utils/turns.ts and utils/waiting.ts.
import { defineJob, type Resume } from '@agentlab/platform/queue';
import { z } from 'zod';
import { PLACES, Queued, type Json, type ThreadMessage } from './shapes.ts';
import { taskChat, taskName } from './state.ts';

export const TURNS_QUEUE = 'turns'; // a message to T3 for a task: start its chat or send to it

// What a colleague's case opens with once the chat has started (cases.openCase).
export const Opening = z.object({
  ask: z.string(),
  where: z.string(),
  card: z.string().nullable(),
  before: z.array(z.custom<ThreadMessage>()),
  files: z.array(z.custom<Json>()),
  reminder: z.string().default(''), // the team reminder this case is the reply to: the case's first message
});

export const TurnData = z.discriminatedUnion('kind', [
  z.object({
    kind: z.literal('start'),
    task: z.string(),
    project: z.string(),
    title: z.string(),
    message: z.string(),
    tier: z.enum(['standard', 'default']).default('default'),
    asker: z.string(),
    chan: z.string(),
    guest: z.string(),
    opening: Opening.nullable(),
    thread: z.string().default(''), // the checkpoint: the chat this start opened
  }),
  z.object({
    kind: z.literal('send'),
    task: z.string(),
    ts: z.string(),
    text: z.string(),
    place: z.enum(PLACES),
    by: z.string(),
    other: z.boolean(),
    decision: z.boolean(),
    check: z.boolean().default(false), // vacation mode's check sent a draft back: nobody wrote it, so no notice is posted for it
    private: z.boolean(),
    sent: z.boolean().default(false), // the checkpoint: T3 has it
    delivery: z.string().default(''),
    behindQuestionBox: z.boolean().default(false), // an open question box T3 would not let the companion answer
  }),
]);
export type TurnData = z.output<typeof TurnData>;
export type StartData = Extract<TurnData, { kind: 'start' }>;
export type SendData = Extract<TurnData, { kind: 'send' }>;

export const turnJob = defineJob({
  queue: TURNS_QUEUE,
  name: 'turn',
  schema: TurnData,
  title: (d) =>
    d.kind === 'start'
      ? d.title.trim()
        ? `Start the chat “${d.title.trim()}”`
        : 'Start a chat'
      : `Pass a message on to ${taskName(d.task)}`,
  link: (d) => (d.kind === 'start' && d.thread ? { label: 'T3 chat', thread: d.thread } : taskChat(d.task)),
});

// A turn job whose worker went away: once T3 has the turn (its checkpoint) only the companion's bookkeeping is left, so a
// restart is no failure of it; before that it starts over, counted.
export const resumeTurn = (d: TurnData): Resume => ((d.kind === 'start' ? d.thread : d.sent) ? 'continues' : 'again');

// A job id holds no ':' (a task key does).
const safe = (s: string): string => s.replace(/[^\w.-]/g, '-');

// The turn job of one message (its chat-app ts) for a task: queueing it again is a no-op.
export const turnId = (taskKey: string, ts: string): string => `turn-${safe(taskKey)}-${safe(ts)}`;

// A message that waited for a turn the Python companion had already ended (migrateTurns): it goes as nextInLine sends
// it, once the chat apps and T3 answer, tried again until then so it can't be lost to a start where they don't yet.
export const waitingJob = defineJob({
  queue: TURNS_QUEUE,
  name: 'waiting',
  schema: z.object({ task: z.string(), waiting: Queued }),
  title: (d) => `Pass a held message on to ${taskName(d.task)}`,
  link: (d) => taskChat(d.task),
  options: { attempts: 20, backoff: { type: 'exponential', delay: 30_000 } },
});

// The job id of a task's waiting message: queueing it again is a no-op.
export const waitingId = (taskKey: string, ts: string): string => `waiting-${safe(taskKey)}-${safe(ts)}`;
