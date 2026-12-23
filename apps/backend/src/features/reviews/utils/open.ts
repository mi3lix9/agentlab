// A review's lead chat: the sizing of its models, the PR's facts, the brief, a short-lived token in its outbox folder, and the
// chat started in T3 with its task.
import { join } from 'node:path';
import { clip } from '@agentlab/core/text-rules';
import { shortSha } from '@agentlab/platform/utils/text';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { writeFileAtomic, writeJsonAtomic } from '@agentlab/platform/files';
import { marked, modelsOf } from '@agentlab/platform/review/brief';
import { reviewFolder } from '@agentlab/platform/review/kit';
import * as triage from '@agentlab/platform/review/triage';
import { chat } from '@/features/channels/index.ts';
import { chatState } from '@/features/chat-state/index.ts';
import { bridgeClient as t3, projects } from '@/features/chats/index.ts';
import { GitHubError } from '@/features/github/index.ts';
import type { Review, ReviewEntry } from './shapes.ts';
import { askers, batch, threadOf } from './batch.ts';
import { show } from './card.ts';
import { OFF } from './gate.ts';
import {
  boxes,
  config,
  key,
  lastPublished,
  log,
  machine,
  newTask,
  prompts,
  reviewOf,
  save,
  state,
  tasks,
  COMP,
} from './host.ts';
import { transition } from './lifecycle.ts';
import { app, now } from './lookup.ts';
import { record } from './record.ts';
import { barredEntry, startDecision } from './request.ts';
import * as brief from './prompts.ts';
import * as pulls from './pulls.ts';
import { short, type Queued } from './read.ts';

// T3 didn't start a review's chat (it may be restarting): worth another try.
export class StartFailedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'StartFailedError';
  }
}

// The PR was closed or merged before its review could start: nothing to review, and nothing for anyone to fix.
export class PrNotOpenError extends Error {
  constructor(why: string) {
    super(why);
    this.name = 'PrNotOpenError';
  }
}

// The Reviews switch went off while the review was being sized: its chat is not started.
export class ReviewsOffError extends Error {
  constructor() {
    super(OFF);
    this.name = 'ReviewsOffError';
  }
}

const TITLE_MAX = 90; // characters of a review's chat and task title

// A rung that failed because the agent is restarting waits for it and asks the same rung again (a restart never sends the
// review down the ladder to its all-standard fallback); a rung that failed with the agent up gives way to the next.
const askRung: triage.Ask = async (prompt, rung) => {
  for (;;) {
    const seen = { away: false };
    const call: triage.Call = async (p, tier, effort) => {
      const got = await t3.triage(p, tier, effort);
      seen.away = got.away === true;
      return got;
    };
    const text = await triage.askRung(call, prompt, rung);
    if (text !== null || !seen.away || !(await t3.agentBack())) return text;
  }
};

// Each rung the ladder asks is recorded on the review's trace (which rung, how long, whether it gave a usable answer).
function recorded(key: string): triage.Ask {
  return async (prompt, rung) => {
    const began = Date.now();
    const text = await askRung(prompt, rung);
    if (key) {
      record(key, 'sized', `Asked the ${rung} tier to size it`, {
        actor: 'system',
        outcome: text === null ? 'no usable answer: failed, too slow or the agent was away' : 'answered',
        ok: text !== null,
        data: { rung, ms: Date.now() - began },
      });
    }
    return text;
  };
}

// What sizing chose, in one line for the trace: who sized it, who leads and how many lanes run.
function planData(plan: triage.Plan): Record<string, unknown> {
  return {
    sized: plan.sized,
    reviewer: plan.reviewer.model,
    lanes: plan.lanes.length,
    ...(plan.deepWhy ? { deep_why: plan.deepWhy } : {}),
  };
}

// The tiers and lanes the sizing ladder picks for the PR (`triage.ladder`, which always ends in a plan) in the owner's
// review mode (orchestrator or ladder), or the one tier the owner fixed for reviews. Null (the plain brief on the agent's default model) only when the agent's Accounts
// reports no models. `key`: the review's trace, where each rung and the choice are recorded.
export async function size(f: pulls.Facts, key = ''): Promise<triage.Plan | null> {
  const view = await t3.models();
  if (!view?.tiers) {
    if (key)
      record(key, 'sized', 'No models to size with', {
        actor: 'system',
        outcome: 'the plain brief on the default model',
      });
    return null;
  }
  const mode = view.settings.uses.reviews;
  if (mode !== 'ladder' && mode !== 'orchestrator') {
    const plan = triage.fixed(mode);
    if (key) {
      record(key, 'sized', `Fixed tier: ${mode}`, {
        actor: 'owner',
        outcome: triage.modelsLine(plan),
        data: planData(plan),
      });
    }
    return plan;
  }
  const a = app();
  const diff = async (): Promise<string | null> => {
    if (!a) return null;
    try {
      return await pulls.diffText(a, f, triage.MAX_DIFF);
    } catch {
      return null; // the diff could not be read: the standard tier sizes it from the facts
    }
  };
  const plan = await triage.ladder(f, recorded(key), diff, mode);
  log.info('review sized', `${f.repo}#${f.number}`, triage.modelsLine(plan));
  if (key) record(key, 'sized', 'Sized', { actor: 'system', outcome: triage.modelsLine(plan), data: planData(plan) });
  return plan;
}

// An outbox folder no review has had, so two started in one second never share it or their task key.
function freeFolder(name: string): string {
  let second = Math.floor(now() / SECOND_MS);
  while (made(join(config.FILES, 'outbox', `${name}-${second}`))) second += 1;
  return `${name}-${second}`;
}

// Whether the outbox folder is there (listing a missing one fails).
function made(box: string): boolean {
  try {
    boxes.names(box);
    return true;
  } catch {
    return false;
  }
}

// The lead chat of a review, with its brief, PR facts and a short-lived token in its outbox folder; -> the task key.
export async function openChat(item: Queued, e: ReviewEntry, requestId: string): Promise<string> {
  const a = app();
  if (!a) throw new GitHubError({ status: 0, detail: 'the GitHub App is not set up' });
  const f = await pulls.facts(a, item.repo, item.number);
  const closed = startDecision(e, f.state);
  if (closed.kind === 'refuse') throw new PrNotOpenError(closed.text);
  if (f.fork)
    throw new GitHubError({
      status: 0,
      detail: 'it comes from a fork; only branches of the repository itself are run here',
    });
  const b = batch();
  const card = b?.card;
  if (!b || !card) throw new Error(`${chat.APP()} refused the batch's message`);
  const ch = b.channel ?? '';
  const tts = threadOf(b) ?? card;
  const [, before] = lastPublished(`${f.repo}#${f.number}`);
  const rereview = before ? (reviewOf(before).published ?? '') : '';
  const folder = freeFolder(reviewFolder(f.repo, f.number));
  const box = join(config.FILES, 'outbox', folder);
  boxes.make(box);
  writeFileAtomic(join(box, 'pr.md'), brief.prMd(f), { mode: 0o644 });
  writeJsonAtomic(join(box, 'threads.json'), f.threads);
  writeFileAtomic(join(box, '.token'), await a.token(f.installation), { mode: 0o600 });
  const whereTo = await projects.route('review', '', '', f.repo);
  const inProject = whereTo.by === 'repo';
  const agentBox = prompts.outbox(folder);
  const plan = await size(f, e.job ?? '');
  if (barredEntry(e)) throw new ReviewsOffError();
  const message = marked(
    brief.lead(f, {
      owner: chat.name(config.owner()),
      box: agentBox,
      workdir: inProject ? '' : `${agentBox}/code`,
      project: inProject ? whereTo.project : '',
      rereview,
      plan,
      models: modelsOf((await t3.models())?.tiers ?? undefined),
    }),
  );
  const prId = `${f.repo}#${f.number}`;
  const title = clip(`Review ${short(prId)}: ${f.title}`, TITLE_MAX);
  const k = `${key(ch, tts)}:${folder}`; // several reviews share the batch thread
  const [tid, err] = await chatState.open(
    { type: 'review', key: k },
    whereTo.project,
    title,
    message,
    requestId,
    plan?.reviewer.model ?? 'default',
    plan?.reviewer.effort,
  );
  if (!tid) throw new StartFailedError(`T3 didn't start the chat: ${err}`);
  const known = Object.entries(state.tasks).find(([, t]) => t.thread === tid);
  if (known) {
    chatState.track(tid, { type: 'review', key: known[0] }); // a run before this one opened it (the start is keyed by the job's id)
    return known[0];
  }
  const origin = item.origin;
  const how = origin
    ? tasks.audit(origin.by || chat.owner(origin.channel), origin.via, origin.approved_by ?? null)
    : tasks.audit(config.owner(), 'from the hub');
  const review: Review = {
    id: prId,
    repo: f.repo,
    number: f.number,
    url: f.url,
    head: f.head,
    installation: f.installation,
    rereview,
    author: f.author,
    title: f.title,
    asked_by: askers(e).map((x) => x.user), // colleagues who asked for it (the hub's "started by")
    ...(plan ? { plan } : {}),
    ...(e.job ? { request: e.job } : {}),
    ...(e.via ? { via: e.via } : {}),
    ...(e.rereview_of ? { rereview_of: e.rereview_of } : {}),
    ...(e.handover ? { handover: e.handover } : {}),
  };
  const t = newTask(ch, tts, tid, title, folder, card, null, whereTo, {
    key: k,
    audit: how,
    review,
    party: machine.partyOf(),
  });
  machine.beginTurn(t, 'system', 'thread');
  Object.assign(e, { task: k, title: f.title, url: f.url, rereview, began: now() });
  transition(e, 'reviewing', {
    note: `at ${shortSha(f.head)}`,
    data: { request: e.job ?? '', head: f.head, ...(rereview ? { rereview } : {}) },
  });
  save();
  await show();
  log.info('review started', prId, tid);
  COMP.event('started', title, { task: k, detail: `${prId} at ${shortSha(f.head)}` });
  return k;
}
