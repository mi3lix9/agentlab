// Asking for reviews: a chat message, the agent's "review" item or the hub names pull requests or stacks, each is queued (or
// followed, when it already is) in the batch; a stack's pull requests one at a time.
import { pyStr as str } from '@agentlab/platform/utils/json';
import { stamp } from '@agentlab/platform/utils/time';
import { chat, note } from '@/features/channels/index.ts';
import { GitHubError } from '@/features/github/index.ts';
import type { Task } from '@/features/tasks/index.ts';
import type { Origin, ReviewStack, Source } from './shapes.ts';
import { moveStack } from '@/features/reviews/review.machine.ts';
import { going, queuedEntry, run, stackLabel, stacksNow, verdictOf } from './batch.ts';
import { OFF, noAppText } from './gate.ts';
import { keyOf, log, machine, save, state } from './host.ts';
import { follow } from './join.ts';
import { app, latest } from './lookup.ts';
import { tell } from './tell.ts';
import { notReviewing, stackEnded, stackStarted } from './view.ts';
import * as pulls from './pulls.ts';
import { problemOf, request, switchedOff } from './request.ts';
import { links, read, rest, short, stackLinks, type Pr } from './read.ts';

export interface FromSlack {
  by?: string | null; // a colleague asking (questions go to the owner, the result back to them)
  anyWords?: boolean; // PR links are enough
  approvedBy?: string | null;
  via?: string | null;
}

// Start a review of each PR this message asks for; false means it asks for none (an ordinary task).
export async function fromSlack(
  channel: string,
  threadTs: string,
  triggerTs: string,
  text: string,
  opts: FromSlack = {},
): Promise<boolean> {
  const by = opts.by ?? null;
  const r = read(text, opts.anyWords ?? false);
  let { prs, stacks } = r;
  if (r.kind === 'review' && !prs.length && !stacks.length && threadTs !== triggerTs) {
    // "review this" under links
    const root = (await chat.threadMessages(channel, threadTs, triggerTs)).slice(0, 1);
    const said = root[0] ? chat.readable(root[0].raw_text) : '';
    prs = links(said);
    stacks = stackLinks(said);
  }
  if (r.kind === 'review' && !prs.length && !stacks.length) {
    // "review #5922": the one open PR with that number
    const n = /#(\d+)\b/.exec(rest(chat.ask(text)));
    const hits: Pr[] = (state.pulls ?? []).filter((p) => n && p.number === Number(n[1])).map((p) => [p.repo, p.number]);
    prs = hits.length === 1 ? hits : [];
  }
  const wanted = r.kind === 'review' && Boolean(prs.length || stacks.length);
  log.info(`${channel} ${triggerTs}:`, wanted ? 'review' : 'task', '-', r.why);
  if (!wanted) return false;
  if (switchedOff('chat', by, opts.approvedBy)) {
    await refuseAll(prs, stacks, by, 'chat', opts.approvedBy ?? null); // each ask is turned down by the gate, recorded
    await tell(channel, threadTs, by, OFF);
    return true;
  }
  const via = opts.via || chat.via(channel);
  let thread = threadTs;
  if (threadTs === triggerTs) {
    // a new top-level message: the app may open a thread for it (Telegram: a topic)
    const [first] = prs;
    const [firstStack] = stacks;
    const title = first
      ? `Review ${short(`${first[0]}#${first[1]}`)}`
      : `Review stack ${firstStack?.[0]}#${firstStack?.[1]}`;
    thread = await chat.threadFor(channel, triggerTs, title);
  }
  const origin: Origin = { channel, thread_ts: thread, trigger_ts: triggerTs, via };
  if (by) origin.by = by;
  if (opts.approvedBy) origin.approved_by = opts.approvedBy;
  const asked = await askAll(prs, stacks, origin, by, 'chat');
  const refused = asked.filter(([, p]) => p);
  const turnedDown = notReviewing(refused, asked.length);
  if (turnedDown) await tell(channel, thread, by, turnedDown[0], turnedDown[1]);
  if (refused.length < asked.length) await chat.react(channel, triggerTs, 'eyes');
  return true;
}

// The agent's "review" item: a review of each linked PR or stack, followed in the task's thread by whoever the task
// is for. Returns [what was queued or followed, the problems].
export async function fromTask(task: Task, given: unknown): Promise<[string[], string[]]> {
  const said = Array.isArray(given) ? given.map((x) => str(x)).join(' ') : str(given ?? '');
  const prs = links(said);
  const stacks = stackLinks(said);
  if (!prs.length && !stacks.length) return [[], ['"prs" has no GitHub pull request or stack links']];
  const p = machine.party(task);
  const by = p.kind === 'colleague' ? p.user : null;
  const origin: Origin = {
    channel: task.channel,
    thread_ts: task.thread_ts,
    trigger_ts: task.trigger_ts || task.thread_ts,
    via: task.audit ? task.audit.via : 'from a task',
  };
  if (by) origin.by = by;
  const done = await askAll(prs, stacks, origin, by, 'agent');
  log.info(`${keyOf(task)}: the agent handed ${prs.length} PRs and ${stacks.length} stacks to review`);
  return [
    done.filter(([, why]) => !why).map(([label]) => label),
    done.filter(([, why]) => why).map(([l, w]) => `${l}: ${w}`),
  ];
}

// Ask for each stack, then for each PR none of those stacks holds: a PR sent beside its own stack is reviewed once, in
// the stack's turn. Returns [label, problem or ''] per stack and PR asked for.
async function askAll(
  prs: Pr[],
  stacks: Pr[],
  origin: Origin,
  by: string | null,
  via: Source,
): Promise<[string, string][]> {
  const out: [string, string][] = [];
  if (switchedOff(via, origin.by, origin.approved_by)) {
    return refuseAll(prs, stacks, origin.by ?? null, via, origin.approved_by ?? null);
  }
  const held = new Set<string>();
  for (const [repo, n] of stacks) {
    const [problem, members] = await askStack(repo, n, origin, via);
    for (const m of members) held.add(m);
    out.push([stackLabel(repo, n), problem]);
  }
  for (const [repo, n] of prs) {
    if (!held.has(`${repo}#${n}`)) out.push([short(`${repo}#${n}`), await askOne(repo, n, origin, by, via)]);
  }
  return out;
}

// Every stack and PR asked for while the Reviews switch is off: each goes through the gate, which turns it down and records
// why (a stack by its own PR). Returns [label, problem] per ask.
async function refuseAll(
  prs: Pr[],
  stacks: Pr[],
  by: string | null,
  via: Source,
  approvedBy: string | null,
): Promise<[string, string][]> {
  const out: [string, string][] = [];
  for (const [repo, n] of stacks) {
    const asked = await request({ pr: { repo, number: n }, by, via, approvedBy });
    out.push([stackLabel(repo, n), problemOf(asked)]);
  }
  for (const [repo, n] of prs) {
    const asked = await request({ pr: { repo, number: n }, by, via, approvedBy });
    out.push([short(`${repo}#${n}`), problemOf(asked)]);
  }
  return out;
}

// Ask for one pull request's review of the chat message `origin`; returns a problem or ''.
async function askOne(repo: string, number: number, origin: Origin, by: string | null, via: Source): Promise<string> {
  const asked = await request({ pr: { repo, number }, by, via, origin, approvedBy: origin.approved_by ?? null });
  return problemOf(asked);
}

// --- a GitHub stack under review: its pull requests one at a time from the bottom, each asked for when the one before it ended.

// Start reviewing a stack, one PR at a time from the bottom. Returns [problem or '', the ids of its PRs, so the same
// message's links to them aren't reviewed twice].
export async function askStack(
  repo: string,
  number: number,
  origin: Origin,
  via: Source = 'chat',
): Promise<[string, Set<string>]> {
  const a = app();
  if (!a) return [noAppText(), new Set()];
  let members: pulls.StackPull[];
  try {
    members = await pulls.stack(a, repo, number);
  } catch (error) {
    if (error instanceof GitHubError) return [`I couldn't read it from GitHub (${error.message})`, new Set()];
    throw error;
  }
  const ids = new Set(members.map((m) => `${repo}#${m.number}`));
  const sid = `${repo}/stack/${number}`;
  if (stacksNow().some((s) => s.id === sid)) return ['that stack is already being reviewed, one PR at a time', ids];
  const still = members.filter((m) => m.open).length;
  if (!still) return ['none of its pull requests is open', ids];
  const s: ReviewStack = {
    id: sid,
    repo,
    number,
    state: 'reviewing',
    origin,
    via,
    current: null,
    seen: [],
    size: members.length,
    started: stamp(),
  };
  state.review_stacks = [...stacksNow(), s];
  const label = stackLabel(repo, number);
  await note({
    channel: origin.channel,
    thread: origin.thread_ts,
    audience: 'thread',
    line: stackStarted(label, still),
  });
  await advance(s, members);
  if (s.state !== 'reviewing') await endStack(s);
  save();
  log.info(`${sid}: reviewing ${still} of ${members.length} PRs one at a time`);
  return ['', ids];
}

// Take the stack's next PR: the lowest open one not taken yet. One under review already (asked for on its own) is
// waited for, not run again; one reviewed since the stack started is skipped. None left: done.
async function advance(s: ReviewStack, given: pulls.StackPull[] | null = null): Promise<void> {
  if (switchedOff(s.via ?? 'chat', s.origin?.by, s.origin?.approved_by)) {
    s.state = moveStack(s.state, { type: 'stop' }); // the review running now finishes; no next one starts
    return;
  }
  let members = given;
  if (!members) {
    const a = app();
    try {
      if (!a) throw new GitHubError({ status: 0, detail: 'the GitHub App is not set up' });
      members = await pulls.stack(a, s.repo, s.number);
    } catch (error) {
      if (!(error instanceof GitHubError)) throw error;
      log.warn(`${s.id}: GitHub did not answer, trying again next poll (${error.message})`);
      return;
    }
  }
  s.size = members.length;
  const origin = s.origin;
  const by = origin?.by ?? null;
  for (const m of members) {
    if (s.seen.includes(m.number)) continue;
    s.seen.push(m.number);
    const prId = `${s.repo}#${m.number}`;
    const on = going(prId);
    if (on) {
      if (origin && by) await follow(on, origin, by, false);
    } else if (!m.open || reviewedSince(prId, s.started)) {
      continue;
    } else {
      const via = s.via ?? 'chat';
      const problem = origin
        ? await askOne(s.repo, m.number, origin, by, via)
        : problemOf(await request({ pr: { repo: s.repo, number: m.number }, via }));
      if (problem) {
        log.info(`${s.id}: skipping ${prId}: ${problem}`);
        continue;
      }
    }
    s.current = prId;
    return;
  }
  s.current = null;
  s.state = moveStack(s.state, { type: 'finish' });
}

// A review of this PR started at or after `started` (ISO), and has ended.
function reviewedSince(prId: string, started: string): boolean {
  const [, t] = latest(prId);
  return Boolean(t) && (t?.start ?? '') >= started && !machine.running(t ?? ({} as Task));
}

// Move each stack on once its current PR's review ended: to the next PR, or done. A stopped review stops the stack;
// one waiting on the owner's answer holds it.
export async function stacksTick(): Promise<void> {
  for (const s of stacksNow()) {
    const cur = s.current;
    if (cur) {
      const e = run().findLast((x) => x.id === cur);
      const v = e ? verdictOf(e) : null;
      if (queuedEntry(cur) || (e && (v === null || v === 'asked'))) continue;
      if (v === 'stopped') s.state = moveStack(s.state, { type: 'stop' });
    }
    if (s.state === 'reviewing') await advance(s);
    if (s.state !== 'reviewing') await endStack(s);
    save();
  }
}

// Drop a finished stack, telling the thread it was asked in.
async function endStack(s: ReviewStack): Promise<void> {
  state.review_stacks = stacksNow().filter((x) => x.id !== s.id);
  const label = stackLabel(s.repo, s.number);
  const stopped = switchedOff(s.via ?? 'chat', s.origin?.by, s.origin?.approved_by)
    ? `${OFF} The pull requests not reviewed yet were left.`
    : `stopped at ${short(s.current ?? '')}; the PRs above it were left.`;
  const md = stackEnded(label, s.state === 'stopped', stopped);
  if (s.origin) await note({ channel: s.origin.channel, thread: s.origin.thread_ts, audience: 'thread', line: md });
  log.info(`${s.id}: ${s.state}`);
}
