// The one way a review is asked for and the one place its job is queued: whatever asked (a chat message, the hub, a Docket
// hand-over, the agent's own review item), `request` gathers the facts, has the gate decide, records the request and the
// decision, and then queues the review, follows the one already going, or turns it down. A job that has to start (a
// retry, a restart, the first start after the Python companion) re-enters through `adopt`, `requeue` and `startGate`.
import { GitHubError } from '@/features/github/index.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import { chat } from '@/features/channels/index.ts';
import type { Origin, ReviewEntry, Source } from './shapes.ts';
import { askers, batch, endedBatches, entryOfTask, going, queuedEntry, run } from './batch.ts';
import { show } from './card.ts';
import {
  describe,
  gate,
  type AppFact,
  type Decision,
  type GateFacts,
  type GateRequest,
  type GoingFact,
} from './gate.ts';
import { COMP, config, lastPublished, later, log, machine, reviewOf, save, state } from './host.ts';
import { follow, joinBatch } from './join.ts';
import { runningReview, stopReplaced } from './replace.ts';
import { transition } from './lifecycle.ts';
import { app, headOf, latest, now } from './lookup.ts';
import { isAuthor, isPaused, resume } from './pause.ts';
import * as pulls from './pulls.ts';
import { dataOf, enqueue, jobIdFor, jobState, onQueue, origins, reviewsQueue } from './queue.ts';
import type { Queued } from './read.ts';
import { keyOfEntry, record } from './record.ts';
import { held, limitedUntil, working } from './slots.ts';

export interface ReviewRequest {
  pr: { repo: string; number: number };
  by?: string | null; // a colleague asking (none: the owner)
  via: Source;
  origin?: Origin | null; // the chat message that asked
  approvedBy?: string | null; // the owner approved a colleague's ask
  handover?: string; // the Docket hand-over it answers
}

export interface Requested {
  id: string; // the request's id: its job's id, and the key of its trace until its task exists
  decision: Decision;
  entry: ReviewEntry | null; // the review it queued or the one it follows
}

// The text a refused request tells its asker, '' when it was not refused.
export function problemOf(r: Requested): string {
  return r.decision.kind === 'refuse' ? r.decision.text : '';
}

const actorOf = (by: string | null | undefined): string => (by ? chat.name(by) : 'owner');

// Where a request came from when it names no chat message.
const SOURCE_WORDS: Readonly<Record<Source, string>> = {
  chat: 'in chat',
  hub: 'from the hub',
  docket: 'from Docket',
  agent: "from the agent's review item",
};

// The GitHub App as a request meets it.
async function appFact(repo: string): Promise<AppFact> {
  const a = app();
  if (!a) return 'none';
  try {
    return (await a.installationFor(repo)) === null ? { notInstalled: repo.split('/')[0] ?? '' } : 'ready';
  } catch (error) {
    if (error instanceof GitHubError) return { unreachable: error.message };
    throw error;
  }
}

// The PR's head and state as the App sees them now; null when it cannot tell.
async function prNow(repo: string, number: number): Promise<{ head: string; state: string } | null> {
  const a = app();
  if (!a) return null;
  try {
    const f = await pulls.facts(a, repo, number);
    return { head: f.head, state: f.state };
  } catch (error) {
    if (error instanceof GitHubError) return null;
    throw error;
  }
}

// What the PR's review is doing now, from the batch and the newest review task; `running_older` when it was pushed since
// the running one started (`running`: that one, when the batch follows it).
async function goingFact(
  req: ReviewRequest,
  id: string,
): Promise<{ going: GoingFact; on: ReviewEntry | null; running?: ReturnType<typeof runningReview> }> {
  const on = going(id);
  const [k, t] = latest(id);
  const running = t && machine.running(t) ? t : null;
  if (queuedEntry(id)) return { going: 'queued', on };
  if (running) {
    const now = await headOf(req.pr.repo, req.pr.number);
    const newer = now !== '' && now !== reviewOf(running).head;
    return { going: newer ? 'running_older' : 'running', on, running: runningReview(k ?? '') };
  }
  return { going: req.by && on ? 'running' : 'none', on };
}

// Where a request's steps are recorded so someone can read them back: a review it queues has its job's id (its task's key
// takes over once the chat opens), one it follows is the followed review, a refused one the PR's newest review when there is
// one. A refusal with no review to hang on is in the activity feed.
function keyOfRequest(decision: Decision, job: string, on: ReviewEntry | null, earlierKey: string | null): string {
  if (decision.kind === 'queue' && decision.mode === 'follow' && on) return keyOfEntry(on);
  if (decision.kind === 'refuse' && earlierKey) return earlierKey;
  return job;
}

// A job id no entry holds: one message asking again (a stack reaching its PR) must not reuse a review's job and chat.
function unusedJob(id: string): string {
  const taken = new Set([batch(), ...endedBatches()].flatMap((b) => b?.prs ?? []).map((e) => e.job));
  let free = id;
  for (let n = 2; taken.has(free); n++) free = `${id}-${n}`;
  return free;
}

// Ask for a review of a PR: decided by the gate, recorded, then queued, followed or turned down.
export async function request(req: ReviewRequest): Promise<Requested> {
  const askedAt = now();
  const repo = req.pr.repo;
  const number = Math.trunc(req.pr.number);
  const id = `${repo}#${number}`;
  const by = req.by ?? null;
  const origin = req.origin ?? null;
  const item: Queued = { id, repo, number, origin };
  const job = unusedJob(jobIdFor(item));
  const asked: GateRequest = { source: req.via, by, approvedBy: req.approvedBy ?? null };
  const [earlierKey, earlier] = latest(id);
  const [rereviewOf] = lastPublished(id);
  const base: GateFacts = {
    id,
    reviewsOn: config.reviewsOn(),
    paused: isPaused(id),
    isAuthor: by ? isAuthor(id, by) : false,
  };
  let decision = gate(asked, base);
  let on: ReviewEntry | null = null;
  let old: ReviewEntry | null = null; // the running review a new one replaces
  if (decision.kind !== 'refuse') {
    const facts: GateFacts = { ...base, app: await appFact(repo) };
    const { going: fact, on: followed, running } = await goingFact(req, id);
    on = followed;
    old = running?.entry ?? null;
    // what the PR is now, when nothing is going: whatever asked, a closed or merged PR is turned down here
    const pr = fact === 'none' ? await prNow(repo, number) : null;
    const reviewedAtHead = Boolean(pr && earlier && reviewOf(earlier).published === pr.head);
    decision = gate(asked, {
      ...facts,
      going: fact,
      ...(running ? { running: running.fact } : {}),
      ...(pr ? { prState: pr.state } : {}),
      reviewedAtHead,
    });
    // an ask for a PR whose review runs where no batch entry follows it (its batch ended) has nothing to follow
    if (decision.kind === 'queue' && decision.mode === 'follow' && !on) {
      decision = { kind: 'refuse', why: 'already_going', text: `${id} is already being reviewed` };
    }
  }
  // the owner's ask and the author's lift the pause, unless the ask is turned down for the switch or for keeping its review
  const keeps = decision.kind === 'refuse' && (decision.why === 'reviews_off' || decision.why === 'same_head');
  if (!keeps && (!by || base.isAuthor)) resume([id]);
  const key = keyOfRequest(decision, job, on, earlierKey);
  record(key, 'requested', `${by ? chat.name(by) : 'You'} asked for a review`, {
    actor: actorOf(by),
    outcome: origin?.via ?? SOURCE_WORDS[req.via],
    at: askedAt,
    data: {
      via: req.via,
      ...(req.handover ? { handover: req.handover } : {}),
      ...(rereviewOf ? { rereview_of: rereviewOf } : {}),
    },
  });
  const [gateTitle, gateOutcome] = describe(decision);
  record(key, 'gated', gateTitle, {
    actor: 'system',
    outcome: gateOutcome,
    ok: decision.kind !== 'refuse',
    data: { decision: decision.kind, ...(decision.kind === 'refuse' ? { why: decision.why } : {}) },
  });
  let entry: ReviewEntry | null = null;
  if (decision.kind === 'refuse') {
    log.info(`review of ${id} refused: ${decision.text}`);
    if (key === job) {
      COMP.event('refused', `Review of ${id} turned down`, { to: actorOf(by), detail: decision.text, ok: false });
    }
  } else if (decision.kind === 'queue' && decision.mode === 'follow' && on && origin && by) {
    entry = on;
    await follow(on, origin, by, false);
    await show();
    save();
  } else if (decision.kind === 'go' || decision.kind === 'queue') {
    entry = await joinBatch(item, job, {
      via: req.via,
      ...(req.handover ? { handover: req.handover } : {}),
      ...(rereviewOf ? { rereview_of: rereviewOf } : {}),
    });
    const replaces = decision.kind === 'queue' && decision.mode === 'replace' ? old : null;
    if (replaces) {
      replaces.replaced_by = entry.job;
      if (replaces.by_owner) entry.by_owner = true;
    }
    save();
    await enqueue(entry);
    // stopped only now that the newer one is queued, so the PR is never left without a review
    if (replaces) later(`replacing the review of ${id}`, () => stopReplaced(replaces));
  }
  return { id: job, decision, entry };
}

// A review's entry as a request: colleagues follow it, and the owner asked for it or approved it, or no colleague did.
function entryRequest(e: ReviewEntry): GateRequest {
  const colleagues = askers(e).length > 0;
  return {
    source: e.via ?? 'chat',
    by: colleagues ? 'a colleague' : null,
    approvedBy: e.by_owner || !colleagues ? 'the owner' : null,
  };
}

// What the gate says of a review whose PR the start has just read: refuse when it is no longer open.
export function startDecision(e: ReviewEntry, prState: string): Decision {
  return gate(entryRequest(e), { id: e.id ?? '', reviewsOn: true, paused: false, isAuthor: false, prState });
}

// The facts a review about to start waits for, and what the gate says of them: go, hold (the entry then waits, its reason
// and since recorded) or refuse (the Reviews switch went off).
export async function startGate(e: ReviewEntry, jobId: string): Promise<Decision> {
  const id = e.id ?? '';
  const asked = entryRequest(e);
  const base: GateFacts = { id, reviewsOn: config.reviewsOn(), paused: false, isAuthor: false };
  const early = gate(asked, base);
  if (early.kind === 'refuse') return early;
  const limited = await limitedUntil();
  const decision = gate(asked, {
    ...base,
    start: {
      agentUp: await t3.agentUp(),
      earlierRunning: await earlierRunning(id, jobId),
      limitedUntil: limited,
      signedOut: await signedOut(),
      slotsFull: onQueue() && working().length + held().length >= config.reviewSlots(),
      now: now(),
    },
  });
  if (
    decision.kind === 'hold' &&
    transition(e, 'waiting', { why: decision.why, ...(decision.until ? { until: decision.until } : {}) })
  ) {
    save();
    await show(); // the card says why it waits
  }
  return decision;
}

// A running review waits for the agent's sign-in: a review started now would wait too. A wait that began before the
// agent's last sign-in is over (a re-login), whatever its chat has not noticed yet.
export async function signedOut(fresh = false): Promise<boolean> {
  const signedIn = (await t3.loginChangedAt(fresh)) ?? 0;
  return Object.values(state.tasks).some((t) => {
    const p = reviewOf(t).id && machine.running(t) ? machine.paused(t) : null;
    return p?.why === 'signin' && p.at >= signedIn;
  });
}

// A review held for the usage limit or the agent's sign-in whose hold is over: it goes back to requested and its delayed
// job is promoted at once, not at its own next look. Reviews held for a slot or the agent look again within seconds.
export async function wakeHeld(): Promise<void> {
  const held = run().filter(
    (e) => e.state === 'waiting' && !e.task && (e.wait?.why === 'limit' || e.wait?.why === 'sign_in'),
  );
  if (!held.length) return;
  const limited = await limitedUntil(now(), true); // read the sign-in again: a re-login wakes its review at once
  const signed = await signedOut(true);
  for (const e of held) {
    const why = e.wait?.why;
    if (why === 'limit' && limited) {
      transition(e, 'waiting', { why, until: limited }); // the reset moved
      continue;
    }
    if (why === 'sign_in' && signed) continue;
    transition(e, 'requested');
    if (onQueue() && e.job) {
      const job = await reviewsQueue().getJob(e.job);
      if (job && (await job.isDelayed())) await job.promote();
    }
  }
  save();
  await show();
}

// Whether a review of this PR other than the job's own runs: asked again while one runs, the new one waits for it to end,
// then reads the PR's newest head. The job's own earlier attempt (a retry after its worker died) never counts, nor does a
// running review whose job is not active on the queue any more.
async function earlierRunning(prId: string, jobId: string): Promise<boolean> {
  for (const [k, t] of Object.entries(state.tasks)) {
    if (reviewOf(t).id !== prId || !machine.running(t)) continue;
    const other = entryOfTask(k);
    if (other?.job === jobId) continue;
    if (!onQueue() || (other && (await jobState(other)).state === 'active')) return true;
  }
  return false;
}

// A review whose entry is gone (retried after it failed, or its batch ended) joins the batch again, already gated.
export async function adopt(item: Queued, jobId: string): Promise<ReviewEntry> {
  const e = await joinBatch(item, jobId);
  record(jobId, 'resumed', `Joined the batch again: ${item.id}`, { actor: 'system', outcome: 'its entry was gone' });
  return e;
}

// Whether the Reviews switch turns this asker down (a colleague without the owner's approval, or the hub).
export function switchedOff(source: Source, by: string | null | undefined, approvedBy?: string | null): boolean {
  const asked: GateRequest = { source, by: by ?? null, approvedBy: approvedBy ?? null };
  return gate(asked, { id: '', reviewsOn: config.reviewsOn(), paused: false, isAuthor: false }).kind === 'refuse';
}

// A review the switch turns down while off: colleagues follow it and the owner neither asked for nor approved it.
export function barredEntry(e: ReviewEntry): boolean {
  const entry = entryRequest(e);
  return switchedOff(entry.source, entry.by, entry.approvedBy);
}

// A queued review whose job is gone (or that never had one: queued by the Python companion) goes back in line.
export async function requeue(e: ReviewEntry, jobId: string | null = null): Promise<void> {
  e.job ??= jobId ?? jobIdFor({ ...dataOf(e, null), origin: null }, `lost-${batch()?.card ?? ''}`);
  save();
  record(keyOfEntry(e), 'resumed', `Back in the queue: ${e.id}`, { actor: 'system', outcome: 'its job was gone' });
  log.info('review back in the queue:', e.id);
  await enqueue(e);
}

// The first start after the Python companion: a review it had queued, joined to the batch and queued as a job.
export async function carryOver(item: Queued, jobId: string): Promise<ReviewEntry> {
  const had = queuedEntry(item.id);
  const e = had ?? (await joinBatch(item, jobId));
  if (had) {
    had.job ??= jobId;
    if (!origins.has(had.job)) origins.set(had.job, item.origin);
  }
  save();
  await enqueue(e);
  return e;
}
