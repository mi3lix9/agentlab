// The agent's T3, only through the Accounts bridge (contracts' `bridge`, keyed by agent-key.txt): its actions, and what
// its chats are doing (the agent's Accounts is the one process that opens T3, so the companion reads no database).
import { CallError, client, type Calls, type Client, type ClientOptions } from '@agentlab/core';
import type { Effort, ModelsView, Tier } from '@agentlab/core/models';
import {
  bridge,
  health,
  KEY_HEADER,
  LIMITED,
  LimitOffer,
  MAX_TRIAGE,
  readKey,
  snapshotFromWire,
  type ChatRecord,
  type ChatState,
  type Routing,
  type Snapshot,
} from '@agentlab/core/bridge';
import { fromWireSeconds, fromWireSecondsOrNull } from '@agentlab/core/wire-time';
import { say } from '@agentlab/platform/chat/when';
import { epochMs, SECOND_MS } from '@agentlab/platform/utils/time';
import type { Logger } from '@agentlab/platform/log';
import { pause } from '@agentlab/platform/io/time';
import { errorText } from '@agentlab/platform/utils/text';

export type { ChatState, Snapshot };

// What the companion process tells this client when it starts (companions/utils/process.ts, from its config), so the hub and the
// other targets that load the chats feature read none of the companion's environment.
export interface Config {
  base: string; // the agent's Accounts bridge
  id: string; // this companion's id
  key: () => string; // its bridge key
  log: Logger;
  restartMs: number; // an agent gone this long is an outage, not a restart
}

let configured: Config | undefined;

export function configure(config: Config): void {
  configured = config;
}

function config(): Config {
  if (!configured) throw new Error('the bridge client is not configured: the companion entry does it at start');
  return configured;
}

// refused: the agent says the chat isn't this companion's (403), so trying again never helps
export type Reply = { ok: true; delivery?: string } | { ok: false; error: string; refused?: boolean };

let calls: Client<typeof bridge> | null = null;
let fetcher: typeof fetch | undefined;

// What a call to the agent throws while the agent is away for a restart: nothing logs it (restarting), and what made
// the call tries again on its next pass.
export class AgentAway extends Error {
  constructor() {
    super('the agent is restarting');
  }
}

// A client of one of the agent's contracts: the one way the companion reaches the agent. A call that fails while the
// agent is away for a restart throws AgentAway (the one agent-up state decides), any other failure as it is.
export function agentClient<C extends Calls>(
  contract: C,
  options: Omit<ClientOptions, 'base' | 'headers'> = {},
): Client<C> {
  const raw = client(contract, {
    base: config().base,
    headers: { [KEY_HEADER]: config().key() },
    ...(fetcher ? { fetch: fetcher } : {}),
    ...options,
  });
  const out: Record<string, (input: never) => Promise<unknown>> = {};
  for (const [name, call] of Object.entries(raw as Record<string, (input: never) => Promise<unknown>>)) {
    out[name] = async (input) => {
      try {
        return await call(input);
      } catch (error) {
        if (await restarting(error)) throw new AgentAway();
        throw error;
      }
    };
  }
  return out as Client<C>;
}

export function api(): Client<typeof bridge> {
  calls ??= agentClient(bridge);
  return calls;
}

// Tests talk to a fake agent.
export function useFetch(f: typeof fetch | undefined): void {
  fetcher = f;
  calls = null;
  up = [-UP_FOR, false];
  awaySince = null;
  login = [-LOGIN_FOR, null];
  batch = null;
  forgetOpenRuns();
}

function why(error: unknown): string {
  if (error instanceof CallError) return error.message;
  return errorText(error);
}

function failed(error: unknown): Reply {
  return error instanceof CallError && error.status === 403
    ? { ok: false, error: why(error), refused: true }
    : { ok: false, error: why(error) };
}

async function done(fn: () => Promise<unknown>): Promise<Reply> {
  try {
    await fn();
    return { ok: true };
  } catch (error) {
    return failed(error);
  }
}

// Why T3 refused a call ('' when it took it).
export function replyText(res: Reply): string {
  return res.ok ? '' : res.error.slice(0, 300);
}

const UP_FOR = 2_000; // ms one health check answers for
let up: [number, boolean] = [-UP_FOR, false];
// The one state of the agent every caller reads: since when it has not answered (epoch ms), null while it does.
let awaySince: number | null = null;

// The agent answers (it is down while its Accounts app or its container restarts): one check a poll, not one per
// task, unless `fresh`. The agent going away and coming back are each said once, at info.
export async function agentUp(fresh = false): Promise<boolean> {
  if (!fresh && performance.now() - up[0] < UP_FOR) return up[1];
  let ok: boolean;
  try {
    const res = await (fetcher ?? fetch)(config().base + health.path, { signal: AbortSignal.timeout(3000) });
    ok = res.status === 200;
  } catch {
    ok = false;
  }
  up = [performance.now(), ok];
  if (!ok && awaySince === null) {
    awaySince = Date.now();
    config().log.info('the agent does not answer (restarting?): what needs it waits');
  } else if (ok && awaySince !== null) {
    config().log.info(`the agent answers again after ${Math.round((Date.now() - awaySince) / SECOND_MS)} s`);
    awaySince = null;
  }
  return ok;
}

const AWAY_LOOK_MS = 2_000; // between looks at an agent that is away

// Hold while the agent is away for a restart until it answers again: false when it is still gone after AGENT_RESTART_MS
// (an outage, not a restart).
export async function agentBack(): Promise<boolean> {
  while (!(await agentUp(true))) {
    if (awaySince !== null && Date.now() - awaySince >= config().restartMs) return false;
    await pause(AWAY_LOOK_MS);
  }
  return true;
}

const UNREACHABLE = /unreachable|ECONNREFUSED|ConnectionRefused|Unable to connect|fetch failed|timed? ?out|socket/i;

// Whether `error` is only the agent being away for the length of a restart: nothing to warn about, the next pass tries
// again. An agent gone longer than AGENT_RESTART_MS is an outage, and its errors warn.
export async function restarting(error: unknown): Promise<boolean> {
  if (error instanceof AgentAway) return true;
  if (!UNREACHABLE.test(why(error))) return false;
  if (await agentUp(true)) return false;
  return awaySince !== null && Date.now() - awaySince < config().restartMs;
}

const LOGIN_FOR = 30_000; // ms one login read answers for
let login: [number, number | null] = [-LOGIN_FOR, null];

// When the agent's model login was last written (epoch ms), or null when the agent can't say; asked only while a
// turn waits for sign-in; `fresh` reads it again whatever the last read said (a wake that must see a re-login at once).
export async function loginChangedAt(fresh = false): Promise<number | null> {
  if (!fresh && performance.now() - login[0] < LOGIN_FOR) return login[1];
  let at: number | null;
  try {
    at = fromWireSeconds((await api().login({})).changedAt);
  } catch {
    at = null;
  }
  login = [performance.now(), at];
  return at;
}

// When a usage limit holds the agent until (epoch ms), null when it is not held or the agent can't say.
export async function pausedUntil(): Promise<number | null> {
  try {
    return fromWireSecondsOrNull((await api().paused({})).until);
  } catch {
    return null;
  }
}

// Why a chat waiting out the usage limit will not be started again: its chat settled in T3 (marked settled, archived,
// deleted) or the owner cancelled its restart; '' while it still waits or nobody can say.
export async function pauseClosed(tid: string): Promise<string> {
  try {
    return (await record(tid)).pause_closed;
  } catch {
    return '';
  }
}

// Start a chat -> [threadId, error]: on T3's default model, on the owner's tier for Leafy's tasks (which hands bigger
// work to the default model), or on a tier. requestId makes a retried start get the chat the first one opened. The
// third item is there only when the agent is out of usage: when its limit resets (epoch ms), null when nothing says.
export async function startThread(
  project: string,
  title: string,
  message: string,
  requestId: string,
  tier: 'default' | 'leafy' | Tier = 'default',
  effort?: Effort,
): Promise<[string | null, string, (number | null)?]> {
  try {
    const { threadId } = await api().start({
      requestId: requestId.slice(0, 200),
      project,
      title: title.slice(0, 120),
      message,
      companion: config().id,
      tier,
      ...(effort ? { effort } : {}),
    });
    return [threadId, ''];
  } catch (error) {
    const limit =
      error instanceof CallError && error.status === LIMITED ? LimitOffer.safeParse(error.offer) : undefined;
    if (limit?.success) return [null, why(error), fromWireSecondsOrNull(limit.data.resets_at)];
    return [null, why(error) || 'no answer from T3'];
  }
}

// -> delivery 'queued' when T3 holds it until the chat's current step ends (it can't steer that run).
export async function send(thread: string, message: string): Promise<Reply> {
  try {
    const { delivery } = await api().send({ thread, message });
    return { ok: true, delivery };
  } catch (error) {
    return failed(error);
  }
}

// Answer the chat's open question box.
export async function answer(thread: string, message: string): Promise<Reply> {
  return done(() => api().respond({ thread, message }));
}

export async function stop(thread: string): Promise<Reply> {
  return done(() => api().stop({ thread }));
}

// A finished PR review: the agent drops the worktrees of its chat and its workers.
export async function release(thread: string): Promise<Reply> {
  return done(() => api().release({ thread }));
}

// A finished chat: out of the owner's way in T3, still there to read.
export async function settle(thread: string): Promise<Reply> {
  return done(() => api().settle({ thread }));
}

// A chat that needs the owner again: back in their active list in T3.
export async function unsettle(thread: string): Promise<Reply> {
  return done(() => api().unsettle({ thread }));
}

// Where each of these chats stands in the owner's list (settled, pinned, snoozed, archived or deleted, when its newest
// run was asked for in epoch ms); a chat T3 has no row for is left out.
export async function states(threads: readonly string[]): Promise<Record<string, ChatState>> {
  const { states: got } = await api().states({ threads: [...threads] });
  return Object.fromEntries(
    Object.entries(got).map(([thread, s]) => [thread, { ...s, lastRunAt: fromWireSeconds(s.lastRunAt) }]),
  );
}

export async function escalate(thread: string): Promise<Reply> {
  return done(() => api().escalate({ thread }));
}

// One model call on the agent's own provider: on the owner's triage tier unless a tier is asked for (a larger prompt
// for the standard and deep ones); '' when it failed, `away` when it failed only because the agent is restarting, and
// `limited` when it is out of usage: when its limit resets (epoch ms), null when nothing says. `images`: files the model
// looks at too, as the agent sees their paths (under /workspace/.companion).
export async function triage(
  prompt: string,
  model?: Tier,
  effort?: Effort,
  images: readonly string[] = [],
): Promise<{ ok: boolean; text: string; error: string; away?: boolean; limited?: { resetsAt: number | null } }> {
  try {
    const message = prompt.slice(0, !model || model === 'quick' ? 20_000 : MAX_TRIAGE);
    const { text } = await api().triage({
      message,
      model,
      ...(effort ? { effort } : {}),
      ...(images.length ? { images: [...images] } : {}),
    });
    return { ok: true, text, error: '' };
  } catch (error) {
    const limit =
      error instanceof CallError && error.status === LIMITED ? LimitOffer.safeParse(error.offer) : undefined;
    if (limit?.success) {
      return {
        ok: false,
        text: '',
        error: why(error),
        limited: { resetsAt: fromWireSecondsOrNull(limit.data.resets_at) },
      };
    }
    return { ok: false, text: '', error: why(error), away: error instanceof AgentAway };
  }
}

const MODELS_KEPT_MS = 60_000;
let known: { view: ModelsView; at: number } | undefined;

// What each tier runs on and the owner's model settings, as the agent's Accounts reports them (asked at most once a
// minute); null when it does not answer.
export async function models(): Promise<ModelsView | null> {
  if (known && Date.now() - known.at < MODELS_KEPT_MS) return known.view;
  try {
    known = { view: await api().models({}), at: Date.now() };
    return known.view;
  } catch {
    return null;
  }
}

// Tests forget what was asked.
export function forgetModels(): void {
  known = undefined;
}

export async function handovers(): Promise<
  { id: string; kind: 'review'; repo: string; number: number; state: 'open' | 'taken' | 'withdrawn' }[]
> {
  return (await api().handovers({})).items;
}

// The companion started on a hand-over: the agent waits for its answer instead of reviewing the PR itself. False when
// the run no longer wants it (withdrawn, or answered already).
export async function takeHandover(id: string): Promise<boolean> {
  return (await api().take({ id })).taken;
}

export async function handBack(input: Parameters<Client<typeof bridge>['handBack']>[0]): Promise<void> {
  await api().handBack(input);
}

// --- what the chats are doing, asked of the agent's Accounts --------------------------------------------------------

let batch: Record<string, Snapshot> | null = null;

const OPEN_FOR = 1_000; // ms one read of the running chats answers for
let openChats: [number, Set<string>] = [-OPEN_FOR, new Set()];

// Read every chat the pass will look at (thread, since) in one call; until forgetBatch, snapshot answers from it, and
// the open chats are known. A failed read leaves them asked for one by one.
export async function prefetch(chats: [string, string][]): Promise<void> {
  batch = null;
  try {
    const got = await api().read({ chats });
    batch = Object.fromEntries(Object.entries(got.snapshots).map(([key, s]) => [key, snapshotFromWire(s)]));
    openChats = [performance.now(), new Set(got.open)];
  } catch (error) {
    if (!(await restarting(error))) config().log.warn('T3 read failed:', why(error));
  }
}

export function forgetBatch(): void {
  batch = null;
}

export async function snapshot(tid: string, sinceIso: string): Promise<Snapshot> {
  const key = readKey(tid, sinceIso);
  const held = batch?.[key];
  if (held) return held;
  const got = (await api().read({ chats: [[tid, sinceIso]] })).snapshots[key];
  if (!got) throw new Error(`the agent did not read the chat ${tid}`);
  return snapshotFromWire(got);
}

// What a side answer or a status reply tells of a chat.
export async function record(tid: string): Promise<ChatRecord> {
  return api().record({ thread: tid });
}

// An ISO time from T3 (UTC) as local time, e.g. 1:34 PM.
function local(iso: string | null | undefined): string {
  try {
    return iso ? say(epochMs(iso)) : '';
  } catch {
    return iso ?? '';
  }
}

// A compact record of a chat for a side answer: what was asked, its progress messages, its latest steps, workers, PRs
// and open question. Times are local. `shared`: the answer goes where the owner does not read alone, so the digest holds
// none of the owner's messages to the chat, the agent's replies to them or its steps: only what it runs, its request,
// workers and PRs.
export async function digest(tid: string, { shared = false }: { shared?: boolean } = {}): Promise<string> {
  const [snap, rec] = await Promise.all([snapshot(tid, '9999'), record(tid)]);
  const lines = [
    `Now: ${say()}`,
    rec.open_since
      ? `Running: yes, since ${local(rec.open_since)}`
      : `Running: no; last run ${snap.last_status || 'none'} at ${local(snap.last_done)}`,
  ];
  if (rec.first_ask) {
    const request = (rec.first_ask.split('---')[0] ?? '').split(/\s+/).filter(Boolean).join(' ').slice(0, 700);
    lines.push(`The request: ${request}`);
  }
  if (!shared) {
    lines.push(
      'Messages to it since (oldest first):',
      ...rec.asks.slice(1).map(([at, t]) => `- [${local(at)}] ${t.slice(0, 300)}`),
      'Its progress messages (oldest first):',
      ...rec.said.map(([at, t]) => `- [${local(at)}] ${t.slice(0, 300)}`),
      'Its latest steps (oldest first):',
      ...rec.steps.map((x) => `- ${x}`),
    );
  }
  for (const [w, title, isRunning] of snap.workers) {
    const last = shared ? [] : (rec.worker_steps[w] ?? []);
    lines.push(
      `Worker "${title ?? ''}": ${isRunning ? 'running' : 'finished'}${last.length ? `; last: ${last.at(-1) ?? ''}` : ''}`,
    );
  }
  for (const pr of snap.prs) if (typeof pr['url'] === 'string' && pr['url']) lines.push(`Pull request: ${pr['url']}`);
  if (snap.requests.length || snap.asked.length) lines.push('It is waiting on an answer to a question it asked.');
  return lines.join('\n');
}

// The chat or one of its T3 child threads is running: the chats with an open run, one read a second, not one per task.
export async function hasOpenRun(tid: string): Promise<boolean> {
  if (performance.now() - openChats[0] >= OPEN_FOR) {
    openChats = [performance.now(), new Set((await api().read({ chats: [] })).open)];
  }
  return openChats[1].has(tid);
}

export function forgetOpenRuns(): void {
  openChats = [-OPEN_FOR, new Set()];
}

export const SETTLE_WAIT_MS = 20 * SECOND_MS; // how long a stopped chat is read for before it counts as still running

// After a stop: whether T3 shows the chat and the chats it started settled within waitMs (read each second by the
// agent, never assumed from the stop's answer).
export async function settles(tid: string, waitMs = SETTLE_WAIT_MS): Promise<boolean> {
  forgetOpenRuns();
  try {
    return (await api().settled({ thread: tid, waitS: waitMs / SECOND_MS })).settled;
  } catch {
    return false;
  }
}

// Whether the agent's default model is a Claude one: the review tiers are Claude models.
export async function claudeAgent(): Promise<boolean> {
  try {
    return (await api().model({})).model.startsWith('claude');
  } catch {
    return false;
  }
}

// T3's projects and its newest chats, for routing a new chat.
export async function routing(): Promise<Routing> {
  return api().routing({});
}

const WAIT_FALLBACK_MS = 1_500; // how long an agent that cannot answer a wait is given before the pass looks again

// Hold until a chat the pass follows reads differently (the agent looks, the companion does not poll), or waitMs passes.
export async function waitChange(chats: [string, string][], waitMs: number): Promise<boolean> {
  try {
    return (await api().wait({ chats, waitS: waitMs / SECOND_MS })).changed;
  } catch (error) {
    config().log.warn('T3 wait failed:', why(error));
    await pause(WAIT_FALLBACK_MS);
    return false;
  }
}
