// The keeper of the connectors' OAuth sign-ins. mcp-remote renews a token only when a request goes through it within its
// last minute, and an idle one never does, so a sign-in nobody used lapses unseen. Every shared connector that is signed in
// is looked at on its own schedule (a third of its token's lifetime, 1 to 30 minutes), and once more RENEW_LEAD_MS before
// its token expires, when a call through the shared pool makes mcp-remote renew under its own lease: the keeper never
// writes a token file. A renewal that leaves the old token in the file failed. A refusal (mcp-remote asks
// for a browser sign-in, or its sign-in file is gone) is `needs_signin`, shown on the hub; a passing failure is tried
// again later with a growing wait and changes nothing until it has happened FAILURES_TO_GIVE_UP times in a row.
import { readJsonLoose } from '@agentlab/platform/files';
import { MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { errorText } from '@agentlab/platform/utils/text';
import type { Ctx } from '@/core/agent-ctx.ts';
import type { SigninRow, SigninStore } from '@/features/connectors/signin.repository.ts';
import {
  freshSignin,
  moveSignin,
  restoreSignin,
  type SigninEvent,
  type SigninSnapshot,
  type SigninState,
} from '@/features/connectors/signin.machine.ts';
import { load, signedIn, tokenFiles } from './connectors.ts';
import { McpError, specOf, type Mcp } from './mcp-pool.ts';

export const CHECK_MIN_MS = MINUTE_MS;
export const CHECK_MAX_MS = 30 * MINUTE_MS;
export const CHECK_DEFAULT_MS = 5 * MINUTE_MS; // a token whose lifetime is unknown
export const RENEW_WINDOW_MS = MINUTE_MS; // mcp-remote renews a token only this close to its expiry (0.18.3)
export const RENEW_LEAD_MS = 30 * SECOND_MS; // the timed check's lead on the expiry, inside that window
export const SHORT_LIVED_MS = 10 * MINUTE_MS; // a token living less than this keeps its process open between checks
export const REFRESH_STUCK_MS = 10 * MINUTE_MS; // a renewal not back after this long lapsed (a crash mid-way)

// What the keeper reads and writes outside its own rows: the agent's context, the shared pool, the job schedule.
export interface SigninDeps {
  ctx: Ctx;
  store: SigninStore;
  mcp: Pick<Mcp, 'tools'>;
  jobs: SigninJobs;
  mtimeMs: (file: string) => number;
}

// One schedule per connector: its check runs every `everyMs` until it is taken off, and once at `atMs` (the renewal;
// a newer time replaces it).
export interface SigninJobs {
  every: (server: string, everyMs: number) => Promise<void>;
  at: (server: string, atMs: number) => Promise<void>;
  unschedule: (server: string) => Promise<void>;
  scheduled: () => Promise<string[]>; // the connectors that have one
}

// Told when a connector's state changed (the watches held on it go on or wait).
export type SigninListener = (server: string, state: SigninState, detail: string) => Promise<void> | void;

// An OAuth token as mcp-remote keeps it: when it expires (epoch ms; 0: no expiry), how long it lived when issued
// (0: unknown) and when its file was written.
export interface Tokens {
  expiresAt: number;
  lifetimeMs: number;
  writtenAt: number;
}

// The check's interval for a token that lives `lifetimeMs`.
export function intervalOf(lifetimeMs: number): number {
  if (lifetimeMs <= 0) return CHECK_DEFAULT_MS;
  return Math.min(Math.max(lifetimeMs / 3, CHECK_MIN_MS), CHECK_MAX_MS);
}

// The wait before the next check after `failures` passing failures in a row.
export const backoffOf = (everyMs: number, failures: number): number =>
  Math.min(everyMs * (1 + failures), Math.max(everyMs, CHECK_MAX_MS));

// Whether a token is due for a renewal: it is inside the window in which mcp-remote renews it (or past its expiry).
export function dueAt(t: Tokens, now: number): boolean {
  return t.expiresAt - now < RENEW_WINDOW_MS;
}

const live = (state: SigninState) => state === 'ok' || state === 'refreshing' || state === 'expired';

export class SigninKeeper {
  private readonly listeners: SigninListener[] = [];
  private readonly deps: SigninDeps;

  private constructor(deps: SigninDeps) {
    this.deps = deps;
  }

  static make(deps: SigninDeps): SigninKeeper {
    return new SigninKeeper(deps);
  }

  onChange(listener: SigninListener): void {
    this.listeners.push(listener);
  }

  snapshot(server: string): SigninSnapshot {
    const row = this.deps.store.get(server);
    return row ? restoreSignin(row.state, row.context) : freshSignin();
  }

  state(server: string): SigninState {
    return this.snapshot(server).value;
  }

  rows(): SigninRow[] {
    return this.deps.store.all();
  }

  // The access token's expiry and lifetime from mcp-remote's sign-in file. `expires_at` is epoch seconds or ms and
  // `expires_in` seconds, converted here once; without `expires_at` the file's own time is when it was issued.
  tokens(server: string): Tokens {
    const { ctx, mtimeMs } = this.deps;
    const none = { expiresAt: 0, lifetimeMs: 0, writtenAt: 0 };
    const s = load(ctx)[server];
    if (!s?.shared) return none;
    const file = tokenFiles(ctx, s.url).find((f) => f.endsWith('_tokens.json'));
    if (!file) return none;
    const got = readJsonLoose(file) as { expires_at?: unknown; expires_in?: unknown } | undefined;
    const writtenAt = mtimeMs(file);
    const expiresIn = typeof got?.expires_in === 'number' && got.expires_in > 0 ? got.expires_in * SECOND_MS : 0;
    let expiresAt = 0;
    if (typeof got?.expires_at === 'number')
      expiresAt = got.expires_at > 1e12 ? got.expires_at : got.expires_at * SECOND_MS;
    else if (expiresIn) expiresAt = writtenAt + expiresIn;
    const lifetimeMs = expiresIn || (expiresAt > writtenAt ? expiresAt - writtenAt : 0);
    return { expiresAt, lifetimeMs, writtenAt };
  }

  // One move of a connector's machine, saved; false when its state no longer takes the event (two checks of one
  // connector can run at once: the move is skipped, never thrown).
  private move(server: string, event: SigninEvent): SigninState | undefined {
    const snap = this.snapshot(server);
    if (!snap.can(event)) return undefined;
    const next = moveSignin(snap, event);
    this.deps.store.save({ server, state: next.value, context: next.context, updated: this.deps.ctx.now() });
    return next.value;
  }

  private async told(server: string, state: SigninState, detail: string): Promise<void> {
    for (const listener of this.listeners) await listener(server, state, detail);
  }

  // Whether the connector answers now (a token connector's only check: it has no expiry).
  private async answers(server: string): Promise<boolean> {
    try {
      await this.deps.mcp.tools(server);
      return true;
    } catch {
      return false;
    }
  }

  // The connector's sign-in looked at, renewed through mcp-remote when half of its token's lifetime is spent; its state.
  async check(server: string): Promise<SigninState> {
    const { ctx } = this.deps;
    const before = this.state(server);
    const spec = specOf(ctx, server);
    const now = ctx.now();
    let state = before;
    const go = (event: SigninEvent): boolean => {
      const moved = this.move(server, event);
      if (moved) state = moved;
      return moved !== undefined;
    };
    if (spec === undefined) {
      if (before !== 'not_connected') go({ type: 'disconnected' });
    } else if (spec === 'not_signed_in') {
      // mcp-remote deletes its sign-in file when the server refuses the renewal: one that was signed in has lost it
      if (live(before)) go({ type: 'auth_failed', why: 'the sign-in is gone: the server refused to renew it' });
    } else {
      const t = this.tokens(server);
      const updated = this.deps.store.get(server)?.updated ?? now;
      if (before === 'not_connected') go({ type: 'connected', expiresAt: t.expiresAt });
      else if (before === 'needs_signin') {
        // signed in again: a token written since the refusal, or (a token connector, no expiry) an answer
        const back = t.expiresAt === 0 ? await this.answers(server) : t.expiresAt > now && t.writtenAt >= updated;
        if (back) go({ type: 'signed_in', expiresAt: t.expiresAt });
      } else if (before === 'refreshing' && now - updated > REFRESH_STUCK_MS) go({ type: 'lapsed' });
      if ((state === 'ok' || state === 'expired') && t.expiresAt > 0 && dueAt(t, now) && go({ type: 'due' })) {
        await this.renew(server, t, now, go);
      }
    }
    if (state !== before) await this.told(server, state, `${server}: ${state.replace('_', ' ')}`);
    await this.align(server);
    return state;
  }

  // A call through the pool: mcp-remote renews the token under its lease on the way.
  private async renew(server: string, t: Tokens, now: number, go: (event: SigninEvent) => boolean): Promise<void> {
    const keepMs = t.lifetimeMs > 0 && t.lifetimeMs < SHORT_LIVED_MS ? 2 * intervalOf(t.lifetimeMs) : 0;
    try {
      await this.deps.mcp.tools(server, keepMs);
      const after = this.tokens(server).expiresAt;
      if (after > t.expiresAt) go({ type: 'refreshed', expiresAt: after });
      else go({ type: 'refresh_failed', why: 'mcp-remote kept the old token', pastExpiry: t.expiresAt <= now });
    } catch (error) {
      if (error instanceof McpError && error.kind === 'auth') go({ type: 'auth_failed', why: error.message });
      else go({ type: 'refresh_failed', why: errorText(error).slice(0, 500), pastExpiry: t.expiresAt <= now });
    }
  }

  // Something outside a check found the server refusing this sign-in (a watch's check called it).
  async refused(server: string, detail: string): Promise<void> {
    if (!this.move(server, { type: 'auth_failed', why: detail })) return;
    await this.told(server, 'needs_signin', detail);
    await this.align(server);
  }

  // A connector is kept on a schedule while it is a shared one that is signed in, or was (its sign-in file may have gone
  // while nobody looked: the next check finds the refusal, or the owner's new sign-in); one never signed in, or removed,
  // is taken off it.
  private async align(server: string): Promise<void> {
    const { ctx, jobs } = this.deps;
    const s = load(ctx)[server];
    if (!s?.shared || !(signedIn(ctx, server) || this.state(server) !== 'not_connected')) {
      await jobs.unschedule(server);
      return;
    }
    const snap = this.snapshot(server);
    const t = this.tokens(server);
    await jobs.every(server, backoffOf(intervalOf(t.lifetimeMs), snap.context.failures));
    if (t.expiresAt > 0) await jobs.at(server, Math.max(ctx.now(), t.expiresAt - RENEW_LEAD_MS));
  }

  // Every shared connector that is signed in is on its schedule, and every one that is not is off it.
  async sync(): Promise<void> {
    const names = new Set([
      ...Object.keys(load(this.deps.ctx)),
      ...this.rows().map((r) => r.server),
      ...(await this.deps.jobs.scheduled()),
    ]);
    for (const name of names) await this.align(name);
  }
}
