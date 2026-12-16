// The one place that decides where a message goes for the owner or the person a task is for: a sender says who may read it
// (its audience) and gets back the channel and thread, ready to send. The send layer checks the audience against the place
// again (channels/utils/audience.ts), so a wrong pick is refused there; nothing else picks the owner's or an asker's chat.
//   owner: the case's private thread, the owner's own chat, or the conversation's own thread in their DM (never a place
//          others read, whatever the placement table says for the conversation);
//   asker: the person the task is for (or `person`), in the thread the turn is answered in, or in their DM (`dm`);
//   thread: the thread the turn is answered in, read by everyone in it.
import { chat, ownerChat, slack, type Aim, type Audience } from '@/features/channels/index.ts';
import { machine, type Place, type Task } from '@/features/tasks/index.ts';
import { openQuiet, ownerThread, placeOf } from './threads.ts';

export interface Want {
  person?: string | undefined; // 'asker': who it is for, when it is not the task's own person (a nudge to a teammate)
  where?: string | null; // 'owner' with no task: the chat app of this conversation or id
  app?: string; // 'owner': this chat app's DM of the owner, whatever the task
  here?: [string, string | null]; // 'owner' with no task: where the owner wrote, kept when it is their own chat
  dm?: boolean; // 'asker': their private chat, never a thread of a channel (a login)
  at?: Place; // 'asker' and 'thread': the place of the turn, when it is not where the turn is answered
}

// The owner's own chat for what names no conversation (`app`, `here`, `where`; none: the home app's DM), as an Aim; also
// what to read when it is only the owner's chat that is wanted (`.channel`).
export function ownerAim(want: Want = {}): Aim {
  if (want.app)
    return {
      channel: want.app === 'slack' ? slack().dmOwner() : chat.dmOwner(null, want.app),
      thread: null,
      audience: 'owner',
    };
  if (want.here && ownerChat(want.here[0])) return { channel: want.here[0], thread: want.here[1], audience: 'owner' };
  return { channel: chat.dmOwner(want.where || want.here?.[0] || null), thread: null, audience: 'owner' };
}

async function ownerPlace(task: Task | null, want: Want): Promise<[string, string | null]> {
  if (want.app || !task) {
    const { channel, thread } = ownerAim(want);
    return [channel, thread];
  }
  const c = task.case;
  if (c) return [c.private.ch, c.private.ts];
  if (placeOf(task, true) === 'dm') return [chat.dmOwner(task.channel), null];
  if (!chat.isDm(task.channel)) return ownerThread(task);
  if (machine.party(task).kind !== 'owner') return [chat.dmOwner(task.channel), null]; // another person's private chat
  await ensureThread(task);
  return [task.channel, task.thread_ts];
}

// Where a message of this audience goes for `task` (null: no conversation, the owner's DM), as an Aim to send to.
export async function aim(task: Task | null, audience: 'owner', want?: Want): Promise<Aim>;
export async function aim(
  task: Task | null,
  audience: 'asker',
  want: Want & { dm: true; person: string },
): Promise<Aim>;
export async function aim(task: Task, audience: 'asker' | 'thread', want?: Want): Promise<Aim>;
export async function aim(task: Task | null, audience: Audience, want: Want = {}): Promise<Aim> {
  if (audience === 'owner') {
    const [channel, thread] = await ownerPlace(task, want);
    return { channel, thread, audience };
  }
  if (audience === 'asker' && want.dm && want.person) {
    return { channel: await chat.openDm(want.person), thread: null, audience, person: want.person };
  }
  if (!task) throw new Error(`a ${audience} message needs the conversation it is for`);
  if (audience === 'asker') {
    const person = want.person ?? machine.party(task).user;
    const [channel, thread] = want.at ? at(task, want.at) : await answerPlace(task);
    return toPerson(channel, thread, person);
  }
  const [channel, thread] = want.at ? at(task, want.at) : await answerPlace(task);
  return { channel, thread, audience };
}

// [channel, thread] the turn under way shows its progress in: where its message was written (machine.place).
export function where(task: Task): [string, string] {
  return at(task, machine.inT3(task) ? 't3' : machine.place(task));
}

// Where the turn under way shows its progress, for the person whose message it answers.
export function progress(task: Task): Aim & { thread: string } {
  const [channel, thread] = where(task);
  return { ...toPerson(channel, thread, machine.turn(task).who || machine.party(task).user), thread };
}

// A message for the person a task's turn is for. Whether they are in the thread is the send layer's to know (from the
// messages heard, or the chat app's replies): nothing is asserted here.
function toPerson(channel: string, thread: string | null, person: string): Aim {
  return { channel, thread, audience: 'asker', person };
}

// [channel, thread] of a chat place; 't3' has none: a turn the owner started in T3 is answered there, and asking where
// to post it is a bug, refused rather than sent to the task's thread.
export function at(task: Task, place: Place): [string, string] {
  if (place === 't3') {
    throw new machine.IllegalStateError(`a turn started in T3 is answered in T3: nothing of it goes to ${chat.APP()}`);
  }
  if (place === 'case') {
    if (!task.case) throw new Error('a case place needs a case');
    return [task.case.private.ch, task.case.private.ts];
  }
  if (place === 'source') {
    if (!task.source_ch || !task.source_thread) throw new Error('a source place needs the thread the case came from');
    return [task.source_ch, task.source_thread];
  }
  if (place === 'owner_dm') {
    if (!task.owner_dm) throw new Error("an owner_dm place needs the task's thread in the owner's private chat");
    return [chat.dmOwner(task.channel), task.owner_dm];
  }
  return [task.channel, task.thread_ts];
}

// A task that began without a thread in the chat app (a team look: `thread_ts` is '') gets one the first time something
// has to reach the owner; whatever posts for such a task asks here first.
export async function ensureThread(task: Task): Promise<void> {
  if (!task.thread_ts) await openQuiet(task);
}

// Where the turn's reply to this thread, and the agent's questions, go (machine.finalGoesTo).
export async function answerPlace(task: Task): Promise<[string, string]> {
  await ensureThread(task);
  return at(task, machine.finalGoesTo(task));
}
