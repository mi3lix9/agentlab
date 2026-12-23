// Each agent's Accounts app (contracts' `accounts`, :8790 on the agent's network): its card, its Accounts page and
// buttons. The hub scopes every call to the agent's owner before it makes it. What is slow to make (CLI calls, its
// chats' databases) is kept (core/utils/kept.ts): the last answer comes at once while a new one is fetched behind it, `changed`
// is told when that one differs, and any change made through the hub drops it.
import { client, CallError, type Client, type Input, type Output } from '@agentlab/core';
import { accounts, KEY_HEADER, summaryFromWire, type Summary } from '@agentlab/core/accounts';
import { jobs, type JobState, type JobView } from '@agentlab/core/jobs';
import { watchOwner } from '@agentlab/core/watch';
import {
  activityFromWire,
  runtime,
  type Activity,
  type ThreadIssue,
  type WatchAsk,
  type Watched,
} from '@agentlab/core/runtime';
import { Context, Layer } from 'effect';
import { Refusal } from '@/core/answer.ts';
import { KeptAnswers } from '@/core/utils/kept.ts';
import { sameCard } from './utils/summary.ts';
import { readFromWire } from './utils/wire.ts';

export const SUMMARY_FRESH = 15_000; // ms
export const SUMMARY_KEEP = 600_000; // ms
export const PAGE_FRESH = 2_000; // ms: what a page of the agent shows, asked again behind every look
export const ASKS_TIMEOUT = 2_000; // ms: an agent that hangs never holds the menu's Needs you number

type Calls = typeof accounts;
export type { Summary };

// The reads that are slow to make, each with the screens that show it (the names /api/events tells a tab).
const KEPT_READS: readonly (readonly [keyof Calls, readonly string[]])[] = [
  ['page', ['accounts']],
  ['devices', ['devices', 't3-apps']],
  ['models', ['models']],
  ['keepalive', ['keepalive']],
];

// Told when the agent has something newer to show on these screens.
export type AgentChanged = (agent: string, screens: readonly string[]) => void;

export interface AgentsApi {
  asksTimeoutMs: number;
  // a read of the agent's: an agent that doesn't answer, or answers with an error, is "not reachable"
  get<K extends keyof Calls>(agent: string, call: K, input: Input<Calls[K]>): Promise<Output<Calls[K]>>;
  // a change on the agent's: its refusal carries its why; no answer is "not reachable". Its card is dropped
  post<K extends keyof Calls>(agent: string, call: K, input: Input<Calls[K]>): Promise<Output<Calls[K]>>;
  // the agent's card data (null when it does not answer), kept as SUMMARY_FRESH and SUMMARY_KEEP say
  summary(agent: string): Promise<Summary | null>;
  summaries(agents: string[]): Promise<Map<string, Summary | null>>;
  // the agent's background jobs as it serves them (contracts' `jobs`); none when it doesn't answer
  jobs(agent: string, state?: JobState): Promise<JobView[]>;
  // the agent's jobs API (the Jobs page's list and controls); the caller scopes it to the agent's owner first
  jobsApi(agent: string): Client<typeof jobs>;
  // retries or dismisses one of the agent's failed jobs
  job(agent: string, act: 'retry' | 'dismiss', queue: string, id: string): Promise<void>;
  // the agent's PR watches (contracts' `watchOwner`): its read is "not reachable" when it doesn't answer
  watches(agent: string): Promise<Output<typeof watchOwner.list>>;
  // how many asks the agent's PR watches have waiting (contracts' `watchOwner.needs`, counts only), kept like its card:
  // a count younger than SUMMARY_FRESH as is, an older one at once while a new one is fetched; an agent that doesn't
  // answer within ASKS_TIMEOUT keeps its last count (0 at first)
  watchAsks(agent: string): Promise<number>;
  // starts a watch or acts on one; a refusal carries the agent's why. Its kept asks count is dropped
  watch(
    agent: string,
    input:
      | { start: Input<typeof watchOwner.start> }
      | { startMany: Input<typeof watchOwner.startMany> }
      | { act: Input<typeof watchOwner.act> },
  ): Promise<string>;
  // how busy the agent's chats are, with the ids the T3 app's links need (contracts' `runtime.activity`)
  t3Activity(agent: string): Promise<Activity>;
  // what a phone-ping poll reads of the agent's T3 (contracts' `runtime.watch`); short, as the poll waits on it
  t3Watch(agent: string, ask: WatchAsk): Promise<Watched>;
  // the Docket issue the agent's chat works on (contracts' `runtime.thread`), or null when none or it doesn't answer
  t3Thread(agent: string, thread: string): Promise<ThreadIssue | null>;
  // a browser's sign-in to the agent's T3 web app: T3's Set-Cookie, [] when it is signed in already or can't be asked
  t3Session(agent: string, browser: Input<typeof accounts.browserSession>): Promise<string[]>;
  // everything kept of the agent's
  forget(agent: string): void;
}

export class AgentsClient extends Context.Service<AgentsClient, AgentsApi>()('agentlab/agents/AgentsClient') {
  static make(
    urlOf: (agent: string) => string,
    keyOf: (agent: string) => string,
    fetcher?: typeof fetch,
    changed: AgentChanged = () => undefined,
  ): AgentsApi {
    // an answer kept by agent, shown on these screens
    const keptFor = <T>(screens: readonly string[], freshMs = PAGE_FRESH, same?: (a: T, b: T) => boolean) =>
      new KeptAnswers<T>({
        freshMs,
        keepMs: SUMMARY_KEEP,
        changed: (agent) => {
          changed(agent, screens);
        },
        ...(same ? { same } : {}),
      });
    const cards = keptFor<Summary | null>(['overview', 'nav'], SUMMARY_FRESH, sameCard);
    const asks = keptFor<number>(['nav'], SUMMARY_FRESH); // its PR watches' asks
    const failedJobs = keptFor<JobView[]>(['overview']);
    const watchLists = keptFor<Output<typeof watchOwner.list>>(['watches', 'overview', 'nav']);
    const reads = new Map(KEPT_READS.map(([call, screens]) => [call, keptFor<unknown>(screens)]));

    // Each call carries the agent's Accounts key: the companions on its network have none.
    const options = (agent: string, timeoutMs: number) => ({
      base: urlOf(agent),
      timeoutMs,
      headers: { [KEY_HEADER]: keyOf(agent) },
      ...(fetcher ? { fetch: fetcher } : {}),
    });
    const api = (agent: string, timeoutMs = 60_000): Client<Calls> => client(accounts, options(agent, timeoutMs));

    const summary = (agent: string): Promise<Summary | null> =>
      cards.get(agent, () =>
        api(agent)
          .summary({})
          .then(
            (s) => summaryFromWire(s),
            () => null,
          ),
      );

    const forget = (agent: string): void => {
      cards.forget(agent);
      for (const held of reads.values()) held.forget(agent);
    };
    const forgetWatches = (agent: string): void => {
      asks.forget(agent);
      watchLists.forget(agent);
    };

    const self: AgentsApi = {
      asksTimeoutMs: ASKS_TIMEOUT,
      get: async (agent, call, input) => {
        const ask = async (): Promise<Output<Calls[typeof call]>> => {
          const fn = api(agent)[call] as (i: typeof input) => Promise<Output<Calls[typeof call]>>;
          return readFromWire(call, await fn(input));
        };
        const held = reads.get(call) as KeptAnswers<Output<Calls[typeof call]>> | undefined;
        try {
          return await (held ? held.get(agent, ask) : ask());
        } catch (error) {
          throw new Refusal(`${agent} is not reachable right now.`, { cause: error });
        }
      },
      post: async (agent, call, input) => {
        try {
          const fn = api(agent)[call] as (i: typeof input) => Promise<Output<Calls[typeof call]>>;
          return await fn(input);
        } catch (error) {
          if (error instanceof CallError && error.status !== 0 && error.status !== 502) {
            throw new Refusal(error.message || 'That did not work.', { cause: error });
          }
          throw new Refusal(`${agent} is not reachable right now.`, { cause: error });
        } finally {
          forget(agent);
        }
      },
      summary,
      summaries: async (agents) => {
        const answers = await Promise.all(agents.map((a) => summary(a)));
        return new Map(agents.map((a, i) => [a, answers[i] ?? null]));
      },
      jobs: (agent, state) => {
        const list = async (): Promise<JobView[]> => {
          try {
            const own = client(jobs, options(agent, 10_000));
            return (await own.list(state ? { state } : {})).jobs;
          } catch {
            return [];
          }
        };
        // the failed ones are asked for by every look at Home
        return state === 'failed' ? failedJobs.get(agent, list) : list();
      },
      jobsApi: (agent) => client(jobs, options(agent, 15_000)),
      job: async (agent, act, queue, id) => {
        try {
          const own = client(jobs, options(agent, 10_000));
          await own[act]({ queue, id });
        } catch (error) {
          if (error instanceof CallError && error.status >= 400 && error.status < 500)
            throw new Refusal(error.message, { cause: error });
          throw new Refusal(`${agent} is not reachable right now.`, { cause: error });
        } finally {
          failedJobs.forget(agent);
        }
      },
      watches: async (agent) => {
        try {
          return await watchLists.get(agent, () => client(watchOwner, options(agent, 15_000)).list({}));
        } catch (error) {
          throw new Refusal(`${agent} is not reachable right now.`, { cause: error });
        }
      },
      watchAsks: (agent) => {
        const before = asks.last(agent) ?? 0;
        return asks.get(agent, () =>
          client(watchOwner, options(agent, self.asksTimeoutMs))
            .needs({})
            .then(
              (r) => r.asks,
              () => before,
            ),
        );
      },
      watch: async (agent, input) => {
        const own = client(watchOwner, options(agent, 30_000));
        try {
          if ('act' in input) return (await own.act(input.act)).message;
          if ('startMany' in input) {
            const r = await own.startMany(input.startMany);
            const fresh = r.started.filter((s) => !s.again).length;
            const left = r.left.length ? ` Left out: ${r.left.map((l) => `${l.pr} (${l.why})`).join('; ')}` : '';
            return `Watching ${fresh} PR${fresh === 1 ? '' : 's'} to production under one shared check.${left}`;
          }
          const r = await own.start(input.start);
          return r.again
            ? `Already watching ${r.repo}#${r.number}.`
            : `Watching ${r.repo}#${r.number} to production, then ${r.hours} h of checks.`;
        } catch (error) {
          if (error instanceof CallError && error.status !== 0 && error.status !== 502) {
            throw new Refusal(error.message || 'That did not work.', { cause: error });
          }
          throw new Refusal(`${agent} is not reachable right now.`, { cause: error });
        } finally {
          forgetWatches(agent);
        }
      },
      t3Activity: async (agent) => activityFromWire(await client(runtime, options(agent, 10_000)).activity({})),
      t3Watch: (agent, ask) => client(runtime, options(agent, 3_000)).watch(ask),
      t3Thread: async (agent, thread) => {
        try {
          return (await client(runtime, options(agent, 3_000)).thread({ thread })).issue;
        } catch {
          return null; // an agent that does not answer says nothing of its chats
        }
      },
      t3Session: async (agent, browser) => {
        try {
          return (await client(accounts, options(agent, 10_000)).browserSession(browser)).cookies;
        } catch {
          return [];
        }
      },
      forget: (agent) => {
        forget(agent);
        forgetWatches(agent);
        failedJobs.forget(agent);
      },
    };
    return self;
  }

  static layer(urlOf: (agent: string) => string, keyOf: (agent: string) => string, fetcher?: typeof fetch) {
    return Layer.succeed(AgentsClient, AgentsClient.make(urlOf, keyOf, fetcher));
  }
}
