// The watches' rows in runs.db and the machines they keep: every change of state goes through a machine's move (a move
// it does not allow throws), is saved with its context, and what a person did is logged on the watch with who.
import { partsOf } from '@agentlab/platform/auth/approval';
import type { NoticeButton, NoticeKind } from '@agentlab/core/watch';
import type { Ctx } from '@/core/agent-ctx.ts';
import type { WatchFiles } from '@/features/watches/folder.service.ts';
import type { CheckRow, ClaimRow, HitRow, WatchRow, WatchStore } from '@/features/watches/repository.ts';
import { signedApproval } from './approval.ts';
import { moveClaim, restoreClaim, type ClaimEvent, type ClaimState } from '@/features/watches/claim.machine.ts';
import {
  completeFix,
  freshFix,
  moveFix,
  restoreFix,
  type FixEvent,
  type FixState,
} from '@/features/watches/fix.machine.ts';
import {
  freshSignin,
  moveSignin,
  restoreSignin,
  type SigninEvent,
  type SigninState,
} from '@/features/watches/signin.machine.ts';
import {
  askKey,
  batchSeen,
  planSeen,
  type Ask,
  type PlanShown,
  type ReadTools,
  type RepoConfig,
  type Shown,
} from './spec.ts';
import {
  moveWatch,
  restoreWatch,
  watchState,
  type WatchEvent,
  type WatchSnapshot,
  type WatchState,
} from '@/features/watches/watch.machine.ts';

export type { CheckRow, ClaimRow, HitRow, WatchRow } from '@/features/watches/repository.ts';

// What a step reads and writes: the agent's context, runs.db's rows and the files of its folders.
export interface Store {
  ctx: Ctx;
  repo: WatchStore;
  files: WatchFiles;
}

const LOG_KEPT = 50;

export function watchRow(s: Store, id: string): WatchRow | undefined {
  return s.repo.watch(id);
}

export function allWatches(s: Store, limit = 30): WatchRow[] {
  return s.repo.watches(limit);
}

// Every watch in that state, however many there are.
export function watchesIn(s: Store, state: WatchState): WatchRow[] {
  return s.repo.watchesIn(state);
}

// A hit as read from its row: its fix context complete, whatever shape it was saved in (every read of a hit goes here).
function completeHit(row: HitRow): HitRow {
  return row.fixContext ? { ...row, fixContext: completeFix(row.fixContext) } : row;
}

// Every hit whose fix is in that state, of any watch.
export function hitsWithFix(s: Store, state: FixState): HitRow[] {
  return s.repo.hitsWithFix(state).map(completeHit);
}

export function snapshotOf(row: WatchRow): WatchSnapshot {
  return restoreWatch(row.state, row.context);
}

export function log(s: Store, id: string, by: string, what: string): void {
  const row = watchRow(s, id);
  if (!row) return;
  const kept = [...row.log, { at: s.ctx.now(), by, what }].slice(-LOG_KEPT);
  s.repo.setWatch(id, { log: kept });
}

// The watch moved by `event`, saved; its new state. Throws when its state does not take the event.
export function move(s: Store, id: string, event: WatchEvent): WatchState {
  const row = watchRow(s, id);
  if (!row) throw new Error(`no watch ${id}`);
  const next = moveWatch(snapshotOf(row), event);
  const state = watchState(next);
  const left = row.state === 'needs_you' && state !== 'needs_you';
  const context = left ? { ...next.context, resumedAt: s.ctx.now() } : next.context;
  s.repo.setWatch(id, { state, context, updated: s.ctx.now() });
  return state;
}

// The same, when the watch's state takes the event; undefined (and nothing saved) when it does not.
export function moveIf(s: Store, id: string, event: WatchEvent): WatchState | undefined {
  const row = watchRow(s, id);
  if (!row || !snapshotOf(row).can(event)) return undefined;
  return move(s, id, event);
}

export function patchWatch(s: Store, id: string, change: Partial<WatchRow>): void {
  s.repo.setWatch(id, { ...change, updated: s.ctx.now() });
}

// The watch's checks, oldest first.
export function checksOf(s: Store, watchId: string): CheckRow[] {
  return s.repo.checks(watchId);
}

export function patchCheck(s: Store, id: string, change: Partial<CheckRow>): void {
  s.repo.setCheck(id, change);
}

export function claimsOf(s: Store, watchId: string): ClaimRow[] {
  return s.repo.claims(watchId);
}

export function moveClaimRow(s: Store, row: ClaimRow, event: ClaimEvent): ClaimState {
  const next = moveClaim(restoreClaim(row.state, row.context), event);
  const state = next.value;
  s.repo.setClaim(row.id, { state, context: next.context });
  return state;
}

export function hitsOf(s: Store, watchId: string): HitRow[] {
  return s.repo.hits(watchId).map(completeHit);
}

export function hitRow(s: Store, id: string): HitRow | undefined {
  const row = s.repo.hit(id);
  return row && completeHit(row);
}

// Whether the hit's fix takes that event now.
export function fixCan(row: HitRow, event: FixEvent): boolean {
  if (!row.fixState || !row.fixContext) return false;
  return restoreFix(row.fixState, row.fixContext).can(event);
}

// The hit's fix moved (a fresh one, in triage, when it had none), saved; its new state.
export function moveFixRow(s: Store, id: string, event: FixEvent): FixState {
  const row = hitRow(s, id);
  if (!row) throw new Error(`no hit ${id}`);
  const from = row.fixState && row.fixContext ? restoreFix(row.fixState, row.fixContext) : freshFix();
  const next = moveFix(from, event);
  const state = next.value;
  s.repo.setHit(id, { fixState: state, fixContext: next.context });
  return state;
}

export function startFix(s: Store, id: string): void {
  const fresh = freshFix();
  s.repo.setHit(id, { woken: true, fixState: fresh.value, fixContext: fresh.context });
}

// The most severe first, then the oldest.
const bySeverity = (a: HitRow, b: HitRow) => Number(b.severe) - Number(a.severe) || a.first - b.first;

// The hits no wake has taken yet (no fix machine), waiting for the next wake.
export function queuedHits(s: Store, watchId: string): HitRow[] {
  return hitsOf(s, watchId)
    .filter((h) => !h.fixState)
    .sort(bySeverity);
}

// The hits a wake took and has not triaged yet.
export function triageHits(s: Store, watchId: string): HitRow[] {
  return hitsOf(s, watchId)
    .filter((h) => h.fixState === 'triage')
    .sort(bySeverity);
}

// The fix states that keep the watch in fixing: the fix PR is not merged, declined or failed yet.
const FIX_OPEN = new Set<FixState | null>([
  'drafting',
  'pr_open',
  'reviewed',
  'waiting_owner',
  'changes_asked',
  'merging',
  'merge_running',
]);

// Whether any fix of the watch is still in flight (each hit's fix has its own state).
export function fixesOpen(s: Store, watchId: string): boolean {
  return hitsOf(s, watchId).some((h) => FIX_OPEN.has(h.fixState));
}

// A fix ended: the watch leaves fixing only when no other fix is in flight.
export function fixOver(s: Store, watchId: string): void {
  moveIf(s, watchId, { type: 'fix_over', open: fixesOpen(s, watchId) });
}

// A colleague's PR taken as the fix that isn't confirmed or ended yet: its issue stays open until a check after the
// PR's release no longer sees it, so the window may not end while one is.
const ADOPTED_OPEN = new Set<FixState | null>([
  'pr_open',
  'waiting_owner',
  'changes_asked',
  'merging',
  'merge_running',
  'merged',
  'released',
]);
export function adoptedOpen(row: HitRow): boolean {
  return Boolean(row.fixContext?.adopted) && ADOPTED_OPEN.has(row.fixState);
}

// The hit whose fix a hit shows: its own, or the fix PR that covers it with others.
export function fixHolder(hits: HitRow[], hit: HitRow): HitRow {
  const by = hit.fixContext?.coveredBy;
  return (by && hits.find((h) => h.id === by)) || hit;
}

export function signinOf(s: Store, server: string) {
  const row = s.repo.signin(server);
  return row ? restoreSignin(row.state, row.context) : freshSignin();
}

export function moveSigninRow(s: Store, server: string, event: SigninEvent): SigninState {
  const next = moveSignin(signinOf(s, server), event);
  const state = next.value;
  const values = { server, state, context: next.context, updated: s.ctx.now() };
  s.repo.saveSignin(values);
  return state;
}

export function signinRows(s: Store) {
  return s.repo.signins();
}

// A notice for the chat the watch was asked from (its companion carries it). A watch started in T3 or on the hub posts
// to no chat app: its card on the hub (and Needs you) and its T3 chat show it.
export function notify(s: Store, watchId: string, kind: NoticeKind, text: string, buttons: NoticeButton[] = []): void {
  const row = watchRow(s, watchId);
  if (!row?.called) return;
  const id = `${watchId}-${kind}-${s.ctx.now()}-${crypto.randomUUID().slice(0, 8)}`;
  s.repo.addNotice({ id, watchId, kind, text, called: row.called, buttons, created: s.ctx.now() });
}

export function waitingNotices(s: Store) {
  return s.repo.notices();
}

export function noticeTaken(s: Store, id: string): void {
  s.repo.takeNotice(id, s.ctx.now());
}

// What the owner approved for this repository before: its release signal and the exploration's notes.
export function repoConfig(s: Store, repo: string): RepoConfig | undefined {
  return s.repo.repoConfig(repo);
}

// Whether a row's signed Allow is read again as the owner's and showed this plan of this repository: alone, or among
// the plans of the batch it was one Allow for.
function allowed(s: Store, repo: string, approval: string, plan: Shown): boolean {
  const allow = signedApproval(s, approval);
  if (allow?.action !== 'watch_confirm') return false;
  const seen = partsOf(allow.value).seen;
  if (!plan.batch) return seen === planSeen(repo, plan.reads, plan.asks, plan.tools);
  const mine = planSeen(repo, plan.reads, plan.asks, plan.tools);
  return seen === batchSeen(plan.batch) && plan.batch.some((p) => planSeen(p.repo, p.reads, p.asks, p.tools) === mine);
}

// Whether the owner approved this exact call (the tool with these arguments) for this repository: its row's signed
// Allow is read again and must have shown this call, so a row written into runs.db any other way approves nothing.
export function approvedTool(s: Store, repo: string, a: Ask): boolean {
  const key = askKey(repo, a);
  const row = s.repo.tool(key);
  return Boolean(row && allowed(s, repo, row.approval, row.plan) && row.plan.asks.some((c) => askKey(repo, c) === key));
}

// The read tools of this connector the owner allowed this repository's checks to call, and when, read the same way;
// undefined when none was allowed (an Allow signed before the tools were listed is none).
export function approvedRead(s: Store, repo: string, server: string): { tools: string[]; at: number } | undefined {
  const row = s.repo.read(`${repo} ${server}`);
  const tools = row?.plan.tools?.[server];
  if (!row || !tools || !row.plan.reads.includes(server)) return undefined;
  // a read-only connector is allowed by the watch itself, with no signed Allow; a release call never is
  const auto = row.by === AUTO_READ && row.approval === '' && row.plan.asks.length === 0;
  return auto || allowed(s, repo, row.approval, row.plan) ? { tools, at: row.at } : undefined;
}

export const AUTO_READ = 'automatically, read-only';

// A connector's read tools (the ones a check may call, never one that can write) allowed by the watch itself, kept as
// such: it is no owner's signed Allow, and a release call that isn't read-only still needs one.
export function approveReads(s: Store, repo: string, server: string, tools: string[]): void {
  const kept = {
    approval: '',
    plan: { reads: [server], asks: [], tools: { [server]: tools } },
    by: AUTO_READ,
    at: s.ctx.now(),
  };
  s.repo.saveRead({ key: `${repo} ${server}`, repo, server, ...kept }, kept);
}

// The owner approved a watch's plan on its confirm: the connectors its checks read with their read tools, and the
// exact calls it asked for, each kept with their signed Allow and the whole plan it showed.
// `plan.batch` names every plan one Allow covered together, which the Allow's hash is read against.
export function approve(s: Store, repo: string, plan: Shown, by: string, approval: string): void {
  const kept = { approval, plan, by, at: s.ctx.now() };
  for (const a of plan.asks) {
    s.repo.saveTool({ key: askKey(repo, a), repo, server: a.server, tool: a.tool, args: a.args, ...kept }, kept);
  }
  for (const server of plan.reads) {
    s.repo.saveRead({ key: `${repo} ${server}`, repo, server, ...kept }, kept);
  }
}

// The PRs started together, oldest first; just this watch when it was started alone.
export function batchOf(s: Store, w: WatchRow): WatchRow[] {
  return w.batch ? s.repo.watchesOfBatch(w.batch) : [w];
}

// The plan an Allow shows for a watch.
export const planOf = (w: WatchRow): PlanShown => ({
  repo: w.repo,
  reads: w.plan.reads,
  asks: w.asks,
  tools: w.plan.tools,
});

// The hash of the plan a batch was last asked to allow, '' before the first ask.
export function batchAsked(s: Store, batch: string): string {
  return s.repo.batch(batch)?.asked ?? '';
}

export function saveBatch(s: Store, id: string, asked: string): void {
  const kept = s.repo.batch(id);
  s.repo.saveBatch({ id, asked, created: kept?.created ?? s.ctx.now() });
}

// The shared check chat the last check ran in, with when it opened and the tools its primer named; none yet.
export function lastCheckChat(
  s: Store,
): { thread: string; model: string; opened: number; tools: ReadTools; turns: number } | undefined {
  const last = s.repo.lastChecked();
  if (!last) return undefined;
  const chat = s.repo.checkChat(last.thread);
  const rows = s.repo.checksOnThread(last.thread);
  // a chat from before checks were shared has no record of its own: it opened with its first check, naming no tool
  const opened = chat?.opened ?? rows[0]?.at ?? 0;
  const turns = new Set(rows.map((r) => r.turn || r.id)).size;
  return { thread: last.thread, model: last.model, opened, tools: chat?.tools ?? {}, turns };
}

export function saveCheckChat(s: Store, thread: string, tools: ReadTools): void {
  s.repo.saveCheckChat({ thread, opened: s.ctx.now(), tools });
}

// How many shared check chats were opened so far.
export function checkChatCount(s: Store): number {
  return s.repo.checkChatCount();
}

// The check rows still running, of any watch.
export function runningChecks(s: Store): CheckRow[] {
  return s.repo.runningChecks();
}

// The parts of the turn this check was one of, oldest first: every watch it covered.
export function turnOf(s: Store, row: CheckRow): CheckRow[] {
  return row.turn ? s.repo.checksOnThread(row.thread).filter((r) => r.turn === row.turn) : [row];
}

// The release signal that worked for a repository, for its next watches.
export function keepConfig(s: Store, repo: string, config: RepoConfig, by: string): void {
  const kept = { config, by, at: s.ctx.now() };
  s.repo.saveRepo(repo, kept);
}
