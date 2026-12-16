// A companion's hooks: its own handling of one concern, asked over HTTP at the base URL its attachment names. A hook is
// only asked when the companion said it serves it (GET /channel-hooks, for HOOKS_VERSION); a hook that is slow
// (HOOK_TIMEOUT_MS), throws, or answers outside the contract counts as not there, so the default decides. Nothing a
// hook answers reaches past the floor (floor.ts).
import {
  HOOK_TIMEOUT_MS,
  HOOKS_VERSION,
  hooks as hooksContract,
  type HookAnswer,
  type HookAsk,
  type HookName,
} from '@agentlab/core/channels';
import { invoke } from '@agentlab/core';
import type { Logger } from '@agentlab/platform/log';

export const WHICH_FOR_MS = 60_000; // how long a companion's list of hooks is trusted before it is asked again

export type AnswerOf<H extends HookName> = Extract<HookAnswer, { hook: H }>;
export type AskOf<H extends HookName> = Extract<HookAsk, { hook: H }>;

export interface Hooks {
  // The companion's answer, or null: the default decides.
  ask<H extends HookName>(base: string | null, ask: AskOf<H>): Promise<AnswerOf<H> | null>;
}

interface Known {
  hooks: ReadonlySet<HookName>;
  at: number;
}

export class HttpHooks implements Hooks {
  private readonly known = new Map<string, Known>();
  private readonly log: Logger;
  private readonly headers: (base: string) => Record<string, string>; // how the service shows who it is to that companion
  private readonly timeoutMs: number;
  private readonly fetcher: typeof fetch;

  constructor(
    log: Logger,
    opts: { headers?: (base: string) => Record<string, string>; timeoutMs?: number; fetch?: typeof fetch } = {},
  ) {
    this.log = log;
    this.headers = opts.headers ?? (() => ({}));
    this.timeoutMs = opts.timeoutMs ?? HOOK_TIMEOUT_MS;
    this.fetcher = opts.fetch ?? fetch;
  }

  private async serves(base: string, hook: HookName): Promise<boolean> {
    const had = this.known.get(base);
    if (had && Date.now() - had.at < WHICH_FOR_MS) return had.hooks.has(hook);
    let served: ReadonlySet<HookName> = new Set();
    try {
      const got = await invoke(hooksContract.which, {}, this.options(base));
      if (got.version === HOOKS_VERSION) served = new Set(got.hooks);
      else this.log.warn(`hooks at ${base} answer for version ${got.version}, not ${HOOKS_VERSION}: not asked`);
    } catch (error) {
      this.log.info(`hooks at ${base} not reachable, the defaults decide:`, String(error));
    }
    this.known.set(base, { hooks: served, at: Date.now() });
    return served.has(hook);
  }

  async ask<H extends HookName>(base: string | null, ask: AskOf<H>): Promise<AnswerOf<H> | null> {
    if (!base || !(await this.serves(base, ask.hook))) return null;
    try {
      const answer = await invoke(hooksContract.ask, { version: HOOKS_VERSION, ask }, this.options(base));
      if (answer.hook !== ask.hook) throw new Error(`answered ${answer.hook}`);
      return answer as AnswerOf<H>;
    } catch (error) {
      this.log.warn(`hook ${ask.hook} at ${base} failed, the default decides:`, String(error));
      return null;
    }
  }

  private options(base: string): {
    base: string;
    headers: Record<string, string>;
    timeoutMs: number;
    fetch: typeof fetch;
  } {
    return { base, headers: this.headers(base), timeoutMs: this.timeoutMs, fetch: this.fetcher };
  }
}

// No companion takes anything over: the defaults alone.
export const NO_HOOKS: Hooks = { ask: () => Promise.resolve(null) };
