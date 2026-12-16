// A task's explicit states: who it is with (party), where the owner follows it (case), the turn under way (turn), and
// what the hub shows (phase). Every change goes through the functions here; nothing is inferred from leftovers.
//
// party  owner (the owner's own task) | colleague (someone the owner lets use it) | errand (someone who asked the owner)
// case   {head, mode, copy, private}: where the owner follows a party's conversation (never for party owner)
//          head  own (a message it posted in the owner's DM) | card (the requests channel's card) | errand
//          mode  private (the colleague hears only what the agent sends them) | shared (answered in their thread)
// turn   {n, by, place, state, outcome, at, ended}
//          by     owner | colleague | decision | t3 (started in T3 directly) | system
//          place  where the message the agent answers was written: thread | case | t3 (answered in T3 only)
//          state  running -> ended; outcome answered | asked | silent | nothing_to_do | failed | stopped
// question  the agent waits on an answer to its question
// paused    {at, resumes_at, run, why} while a running turn waits out a usage limit or an expired sign-in
// phase     derived from the above plus the ledger, stored for the hub
// The turn, question, pause, stop_cause, pause_closed and phase are the task machine's (../task.machine.ts): send()
// below is the only writer of those fields of the record.
import type { Phase } from '@agentlab/core/companion-model';
import { apply, restore } from '@agentlab/platform/utils/machine';
import { chat } from '@/features/channels/index.ts';
import { IllegalStateError } from '@/features/tasks/machine.ts';
import {
  phaseOf as machinePhaseOf,
  stateFor,
  taskMachine,
  type TaskContext,
  type TaskEvent,
  type TaskSnapshot,
} from '@/features/tasks/task.machine.ts';
import { isOwner, log, owner as firstOwner } from './host.ts';
import { later } from './later.ts';
import * as ledger from './ledger.ts';
import {
  HEADS,
  MODES,
  OUTCOMES,
  PARTY_KINDS,
  PLACES,
  TURN_BY,
  type DmThread,
  type Head,
  type Mode,
  type Outcome,
  type Party,
  type PartyKind,
  type Pause,
  type Place,
  type Task,
  type Turn,
  type TurnBy,
} from './shapes.ts';
import { save } from './state.ts';

export { IllegalStateError };

// owner: the owner as the conversation's app knows them (the home app's for work from the hub).
export function partyOf(guest?: string | null, requester?: string | null, owner: string = firstOwner()): Party {
  if (requester) return { kind: 'errand', user: requester };
  if (guest && !isOwner(guest)) return { kind: 'colleague', user: guest };
  return { kind: 'owner', user: owner };
}

export function party(task: Task): Party {
  return task.party ?? { kind: 'owner', user: chat.owner(task.channel) };
}

export function isColleague(task: Task): boolean {
  return party(task).kind === 'colleague';
}

export function setParty(task: Task, kind: PartyKind, user: string): void {
  if (!PARTY_KINDS.includes(kind)) throw new IllegalStateError(`party '${kind}'`);
  const old = party(task).kind;
  if (old !== 'owner' && old !== kind) throw new IllegalStateError(`party ${old} -> ${kind}`);
  task.party = { kind, user };
}

// The owner's case: `priv`, the thread where they and the companion talk, and `copy`, the thread with the copy of the
// conversation (every head but an errand's, whose thread is the owner's own).
export function openCase(
  task: Task,
  head: Head,
  priv: DmThread,
  copy: DmThread | null = null,
  mode: Mode = 'private',
): void {
  if (!HEADS.includes(head) || !MODES.includes(mode)) throw new IllegalStateError(`case ${head}/${mode}`);
  if (party(task).kind === 'owner') throw new IllegalStateError('the owner needs no case for their own task');
  if (task.case) throw new IllegalStateError('the task has a case already');
  if ((head === 'errand') !== (copy === null)) {
    throw new IllegalStateError(`a ${head} case ${copy ? 'has' : 'needs'} a copy thread`);
  }
  task.case = { head, mode, copy, private: priv };
}

// The case's copy and its private talk are two threads (a case opened before they were kept apart has one).
export function split(task: Task): boolean {
  const c = task.case;
  return Boolean(c?.copy && (c.copy.ch !== c.private.ch || c.copy.ts !== c.private.ts));
}

export function caseMode(task: Task): string {
  return task.case?.mode ?? '';
}

export function turn(task: Task): Turn {
  return task.turn ?? {};
}

// Where the current (or last) turn is answered.
export function place(task: Task): Place {
  return turn(task).place ?? 'thread';
}

// Where what the agent sends "to": "thread" or "owner" goes: 'case' (the owner, privately), 'thread' or 't3' (nowhere in the chat app).
export function finalGoesTo(task: Task): Place {
  if (inT3(task)) return 't3';
  if (place(task) === 'source' || place(task) === 'owner_dm') return place(task);
  const c = task.case;
  if (!c || c.head === 'errand') return 'thread';
  const by = turn(task).by;
  if (c.mode === 'private' && (by === 'colleague' || by === 'decision' || by === 'system')) return 'case';
  return place(task);
}

// A turn's who and where fit: a message written in T3 is answered in T3, and only such a message is.
function check(task: Task, by: TurnBy, at: Place): void {
  if (!TURN_BY.includes(by) || !PLACES.includes(at)) throw new IllegalStateError(`turn by '${by}' at '${at}'`);
  if ((by === 't3') !== (at === 't3')) {
    throw new IllegalStateError(`turn by '${by}' at '${at}': a turn started in T3 is answered there, and only it`);
  }
  if (at === 'case' && !task.case) throw new IllegalStateError('no case to answer in');
}

// The task's machine, from the record's fields (the pending ledger items say whether it waits on the owner).
function snapshotOf(task: Task): TaskSnapshot {
  const turn = task.turn ?? {};
  const pause = task.paused ?? null;
  const question = Boolean(task.question);
  return restore(taskMachine, stateFor(turn, question, pause), {
    turn,
    question,
    pause,
    stopCause: task.stop_cause ?? null,
    pauseClosed: task.pause_closed ?? null,
    waitingOwner: ledger.pending(task).length > 0,
  } satisfies TaskContext);
}

// The record's fields the machine owns, written from what a move changed.
function store(task: Task, was: TaskContext, now: TaskContext): void {
  if (now.turn !== was.turn) task.turn = now.turn;
  if (now.question !== was.question) task.question = now.question;
  if (now.pause !== was.pause) {
    if (now.pause) task.paused = now.pause;
    else delete task.paused;
  }
  if (now.stopCause !== was.stopCause) {
    if (now.stopCause) task.stop_cause = now.stopCause;
    else delete task.stop_cause;
  }
  if (now.pauseClosed !== was.pauseClosed) {
    if (now.pauseClosed) task.pause_closed = now.pauseClosed;
    else delete task.pause_closed;
  }
}

// The one way the task's turn, question, pause, stop cause and phase change: the machine takes `event` (an event its
// state has no way out for raises IllegalStateError), the record's fields follow, and the phase is shown again if it moved.
function send(task: Task, event: TaskEvent): void {
  const before = snapshotOf(task);
  const after = apply(taskMachine, before, event);
  store(task, before.context, after.context);
  show(task, after);
}

// A new turn: whoever's message (or decision) the agent is now answering, and where it was written.
export function beginTurn(task: Task, by: TurnBy, at: Place, who = ''): void {
  check(task, by, at);
  send(task, { type: 'begin', by, place: at, at: Date.now(), who });
}

// The running turn is taken over by a new message (`by`, written at `at`, by the person `who` unless the owner): it is
// answered there now. `since`: what the agent sent before it (epoch ms) does not stand for it; now by default.
export function retakeTurn(task: Task, by: TurnBy, at: Place, who = '', since = Date.now()): void {
  check(task, by, at);
  if (!running(task)) beginTurn(task, by, at, who);
  else send(task, { type: 'retake', by, place: at, at: since, who });
}

// The people the running turn's author waits to hear from, as the ledger's `to` values of the agent's messages; null for
// anyone (no case, an errand, a turn in T3 or the system's).
export function audience(task: Task): ReadonlySet<string> | null {
  const c = task.case;
  if (!c || c.head === 'errand' || inT3(task)) return null;
  const t = turn(task);
  if (t.by === 'colleague') return new Set(['colleague']);
  if (t.by === 'decision') return new Set(['colleague', 'owner']);
  if (t.by === 'owner') return new Set(place(task) === 'case' ? ['owner'] : ['colleague', 'thread']);
  return null;
}

// Who the running turn's follow-up names: the people waiting for an answer.
export function waitingFor(task: Task, owner: string): string[] {
  const t = turn(task);
  const p = party(task);
  if (t.by === 'decision' && p.kind === 'colleague') return [p.user, owner];
  if (t.by === 'colleague') return [t.who || (p.kind === 'colleague' ? p.user : owner)];
  // the owner wrote in the colleague's thread: the colleague reads the answer there
  if (t.by === 'owner' && p.kind === 'colleague' && task.case && place(task) === 'thread') return [p.user];
  return [owner];
}

// When the turn's one follow-up for an answer was sent (a stamp), '' before.
export function nudgedAt(task: Task): string {
  return turn(task).nudged ?? '';
}

// The companion sent the running turn its one follow-up: nothing was handed over (nudge.ts).
export function nudged(task: Task, at: string): void {
  send(task, { type: 'nudged', at });
}

// `person`: T3 shows the turn was stopped by a person there.
export function endTurn(task: Task, outcome: Outcome, person = false): void {
  if (!OUTCOMES.includes(outcome)) throw new IllegalStateError(`outcome '${outcome}'`);
  send(task, { type: 'end', outcome, at: Date.now(), person });
}

export function running(task: Task): boolean {
  return turn(task).state === 'running';
}

// How the last turn ended ('' while one runs).
export function outcome(task: Task): Outcome | '' {
  return turn(task).outcome ?? '';
}

export function ownersTurn(task: Task): boolean {
  const by = turn(task).by;
  return running(task) && (by === 'owner' || by === 't3') && Boolean(task.case);
}

// The turn under way (or the last) was started by the owner typing in T3: it is answered there, and the chat app
// shows nothing of it.
export function inT3(task: Task): boolean {
  const t = turn(task);
  return t.by === 't3' || t.place === 't3';
}

export function asking(task: Task): boolean {
  return Boolean(task.question);
}

// The agent's question (or what it asked) was answered, or it asked one: the phase follows at once.
export function setAsking(task: Task, asked: boolean): void {
  if (asking(task) !== asked) send(task, { type: 'question', asked });
}

export function paused(task: Task): Pause | null {
  return task.paused ?? null;
}

// The turn waits for T3 to resume the chat at the usage limit's reset (resumesAt: epoch, or null if unknown), or for
// the agent's model sign-in to work again (why 'signin').
export function pause(
  task: Task,
  at: number,
  resumesAt: number | null,
  run: string | null,
  why: Pause['why'] = 'limit',
): void {
  send(task, { type: 'pause', pause: { at, resumes_at: resumesAt, run, why } });
}

// The pause ends (T3 resumed, or the wait is given up); false if there was none.
export function unpause(task: Task): boolean {
  if (!task.paused) return false;
  send(task, { type: 'resume' });
  return true;
}

// The companion told a sign-in or slot wait to continue, or looked whether a limit wait was cancelled.
export function pauseTold(task: Task, at: number): void {
  send(task, { type: 'pause_told', at });
}

export function pauseUntold(task: Task): void {
  send(task, { type: 'pause_untold' });
}

export function pauseChecked(task: Task, at: number): void {
  send(task, { type: 'pause_checked', at });
}

// A usage-limit wait nobody will end, or the owner's Stop: the pause is over and `why` says it was cancelled.
export function cancelPause(task: Task, why: string): void {
  send(task, { type: 'pause_cancelled', why });
}

// The owner's Stop (or a held review's) is on its way: the interrupt it causes is no restart's cut.
export function stopSent(task: Task): void {
  send(task, { type: 'stop_sent' });
}

// T3 refused the stop, or the slot wait it made is over: nothing counts as stopped by us any more.
export function stopCleared(task: Task): void {
  send(task, { type: 'stop_cleared' });
}

export function phaseOf(task: Task): Phase {
  return machinePhaseOf(snapshotOf(task));
}

export type PhaseListener = (task: Task) => Promise<void> | void;
const phaseListeners: PhaseListener[] = []; // the case head (cases.ts)

export function onPhase(fn: PhaseListener): void {
  phaseListeners.push(fn);
}

// The stored phase follows the machine's state: shown again, with its history, when it moved.
function show(task: Task, snapshot: TaskSnapshot): void {
  const p = machinePhaseOf(snapshot);
  if (task.phase === p) return;
  task.phase = p;
  task.phases ??= [];
  task.phases.push([p, Date.now()]);
  task.phases.splice(0, Math.max(0, task.phases.length - 30));
  shown(task);
  save();
}

// What the task shows changed (its phase, or a new case summary): the listeners show it again.
export function shown(task: Task): void {
  for (const fn of phaseListeners) later('phase listener', () => fn(task));
}

ledger.onChange((task, it, old) => {
  if (it.state === 'awaiting_owner' || old === 'awaiting_owner') {
    send(task, { type: 'owner_waiting', waiting: ledger.pending(task).length > 0 });
  }
});

// The task's machine restored from its record, its phase shown as the machine's state says.
export function restoreTask(task: Task): void {
  show(task, snapshotOf(task));
}

// After a restart: a turn that is not running has no live thinking line, and each task's machine is restored from its
// record, its phase shown as it stands.
export function prepareAll(tasks: Iterable<Task>): void {
  for (const t of tasks) prepareOne(t);
  log.info('tasks prepared');
}

// One task read from the store after the start (state.taskOf), made ready as the others were.
export function prepareOne(task: Task): void {
  if (!running(task)) task.line = null;
  restoreTask(task);
}
