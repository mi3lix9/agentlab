// Each agent's T3 as its Accounts app tells it (contracts' `runtime`): what a ping says and how busy the agent is
// (counts only), and its failed and paused chats for its owner alone. An answer is kept and asked again behind the
// kept one, so a request never waits on an agent.
import type { Activity, PausedChat, RunningChat, SinceFailing, WatchAsk, Watched } from '@agentlab/core/runtime';
import { Context, Effect, Layer } from 'effect';
import { short, plain } from '@/core/utils/text.ts';
import { ChatsActivityHost } from './utils/hosts.ts';
import { describeApproval, describeQuestion, requestItem } from './utils/pending.ts';

export type { PausedChat, RunningChat, SinceFailing };

export const LIVE_FRESH = 2_000; // ms
export const NEWEST_TTL_MS = 10_000;

// A chat that failed in the last hours: what it is, when and why it failed, and whether it has worked since.
export interface FailedChat {
  thread: string;
  title: string;
  at: number; // epoch ms
  reason: string;
  background: boolean; // started through T3's API, e.g. a companion's review
  since: SinceFailing;
}

export interface Live {
  chats: RunningChat[]; // newest first
  running: number;
  background: number;
  waiting: number;
  done: number;
  failed: number;
  recovered: number; // of the failed, those that finished a run since
  limited: number; // paused by a usage limit until it resets
  resumesAt: number | null; // the soonest reset among them, when one says
}

const NO_LIVE: Live = {
  chats: [],
  running: 0,
  background: 0,
  waiting: 0,
  done: 0,
  failed: 0,
  recovered: 0,
  limited: 0,
  resumesAt: null,
};

export interface T3ActivityApi {
  // What one ping poll reads of the agent's T3.
  readonly watch: (profile: string, ask: WatchAsk) => Promise<Watched>;
  // A pending request as a person reads it: (headline, details), from the chat's items that hold it.
  readonly describe: (items: Watched['items'][string], rqid: string, kind: string | null) => [string, string];
  // The agent's cancelled restarts as last asked, asked again behind the answer once NEWEST_TTL_MS old (the first look
  // has none yet); an Accounts app that can't answer keeps the last answer.
  readonly cancelled: (profile: string) => ReadonlySet<string>;
  // A fresh answer: the hub just read the nudges, or cancelled or restored one.
  readonly keepCancelled: (profile: string, runs: Iterable<string>) => void;
  // The agent's last answer, asked again behind it once LIVE_FRESH ms old (the first look has none yet); an agent that
  // can't answer keeps its last one.
  readonly activity: (profile: string) => Activity | undefined;
  // The agent's answer asked now (joining one already asked), kept for the sync reads; the last one when it can't say.
  readonly fresh: (profile: string) => Promise<Activity | undefined>;
  // The first answer of each of these agents that has none yet, so a screen's first look counts its chats.
  readonly ready: (profiles: readonly string[]) => Promise<void>;
  // The agent's T3 environment id, which its chat links name ('' until known).
  readonly environment: (profile: string) => string;
  // A t3code:// link that opens this chat in the T3 iPhone app ('' until the app is paired).
  readonly threadLink: (profile: string, tid: string) => string;
  // Link to the agent's most recent owner-started chat, or ''.
  readonly newestChatLink: (profile: string) => string;
  // How busy the agent is, without the paused chats whose restart the owner cancelled.
  readonly live: (profile: string) => Live;
  // The chats a usage limit paused, but those whose restart the owner cancelled; for the agent's owner.
  readonly paused: (profile: string, cancelled?: ReadonlySet<string>) => PausedChat[];
  // The chats that failed in the last hours, for the agent's owner; none until the agent answers.
  readonly failed: (profile: string) => FailedChat[];
}

export class ChatsActivityService extends Context.Service<ChatsActivityService, T3ActivityApi>()(
  'agentlab/chats/ChatsActivityService',
  {
    make: Effect.gen(function* chatsActivity() {
      const { activityOf, cancelledOf, watchOf } = yield* ChatsActivityHost;
      const kept = new Map<string, [number, Activity]>(); // agent -> (when answered, its activity)
      const asking = new Map<string, Promise<Activity | undefined>>();
      const cancels = new Map<string, [number, ReadonlySet<string>]>(); // agent -> (when asked, cancelled runs)
      const cancelling = new Set<string>();

      const keepCancelled = (profile: string, runs: Iterable<string>): void => {
        cancels.set(profile, [performance.now(), new Set(runs)]);
      };
      const cancelled = (profile: string): ReadonlySet<string> => {
        const last = cancels.get(profile);
        if ((!last || performance.now() - last[0] >= NEWEST_TTL_MS) && !cancelling.has(profile)) {
          cancelling.add(profile);
          void cancelledOf(profile)
            .then(
              (runs) => {
                keepCancelled(profile, runs);
              },
              () => undefined,
            )
            .finally(() => cancelling.delete(profile));
        }
        return last?.[1] ?? new Set();
      };
      const fresh = (profile: string): Promise<Activity | undefined> => {
        const asked = asking.get(profile);
        if (asked) return asked;
        const made = activityOf(profile)
          .then(
            (a) => {
              kept.set(profile, [performance.now(), a]);
              return a;
            },
            () => kept.get(profile)?.[1],
          )
          .finally(() => asking.delete(profile));
        asking.set(profile, made);
        return made;
      };
      const activity = (profile: string): Activity | undefined => {
        const last = kept.get(profile);
        if (!last || performance.now() - last[0] >= LIVE_FRESH) void fresh(profile);
        return last?.[1];
      };
      const environment = (profile: string): string => activity(profile)?.environment ?? '';
      const threadLink = (profile: string, tid: string): string => {
        const env = environment(profile);
        return env ? `t3code://threads/${encodeURIComponent(env)}/${encodeURIComponent(tid)}` : '';
      };
      const paused = (profile: string, owner: ReadonlySet<string> = cancelled(profile)): PausedChat[] =>
        (activity(profile)?.paused ?? []).filter((c) => !owner.has(c.run));

      const service: T3ActivityApi = {
        watch: (profile, ask) => watchOf(profile, ask),
        describe: (items, rqid, kind) => {
          const item = requestItem(items, rqid);
          return kind === 'user_input' ? describeQuestion(item) : describeApproval(item);
        },
        cancelled,
        keepCancelled,
        activity,
        fresh,
        ready: async (profiles) => {
          await Promise.all(profiles.filter((p) => !kept.has(p)).map((p) => fresh(p)));
        },
        environment,
        threadLink,
        newestChatLink: (profile) => {
          const newest = activity(profile)?.newest ?? '';
          return newest ? threadLink(profile, newest) : '';
        },
        live: (profile) => {
          const a = activity(profile);
          if (!a) return { ...NO_LIVE };
          const { chats, running, background, waiting, done, failed, recovered } = a;
          const left = paused(profile);
          const resets = left.flatMap((p) => (p.resets_at === null ? [] : [p.resets_at]));
          const resumesAt = resets.length ? Math.min(...resets) : null;
          return { chats, running, background, waiting, done, failed, recovered, limited: left.length, resumesAt };
        },
        paused,
        failed: (profile) =>
          (activity(profile)?.failedChats ?? []).map(({ error, said, ...c }) => ({
            ...c,
            reason: short(plain(error), 200) || short(plain(said), 200) || 'It stopped with an error.',
          })),
      };
      return service;
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
