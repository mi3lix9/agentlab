// Each companion's API (contracts' `hubCompanion` and `jobs`, on its agent's network): what the hub asks it to do, and
// its background jobs, which its owner sees and retries from the hub. An ask is one `ask` job in the hub's queue first
// (queue.ts), so one the companion can't take now is retried, and fails with its reason when out of tries.
import { Context, Layer } from 'effect';
import { client, CallError, type Client, type ClientOptions } from '@agentlab/core';
import { hubCompanion, type HubAsk, type SettingsPatch } from '@agentlab/core/hub-companion';
import { jobs, type JobState, type JobView } from '@agentlab/core/jobs';
import { Refusal } from '@/core/answer.ts';

export { HubAsk } from '@agentlab/core/hub-companion';

// Where an ask reaches its companion; `id` makes a resent one a no-op there.
export interface AskBox {
  give(companion: string, id: string, ask: HubAsk): Promise<void>;
}

export interface CompanionAsksApi extends AskBox {
  // Changes the companion's settings (a refusal says why, or that the companion is not reachable); -> their new version,
  // or 'changed' when they changed since the caller read them (its `ifVersion`).
  settings(companion: string, change: SettingsPatch): Promise<number | 'changed'>;
  // The companion's jobs API (the Jobs page's list and controls); the caller scopes it to the companion's owner first.
  jobsApi(companion: string): Client<typeof jobs>;
  // The companion's background jobs as it serves them; none when it doesn't answer.
  jobs(companion: string, state?: JobState): Promise<JobView[]>;
  // Retries or dismisses one of the companion's failed jobs.
  job(companion: string, act: 'retry' | 'dismiss', queue: string, id: string): Promise<void>;
}

export class CompanionsAsksClient extends Context.Service<CompanionsAsksClient, CompanionAsksApi>()(
  'agentlab/companions/CompanionsAsksClient',
) {
  static make(
    urlOf: (companion: string) => string,
    keyOf: (companion: string) => string,
    fetcher?: typeof fetch,
  ): CompanionAsksApi {
    const options = (companion: string, timeoutMs: number): ClientOptions => ({
      base: urlOf(companion),
      headers: { authorization: `Bearer ${keyOf(companion)}` },
      timeoutMs,
      ...(fetcher ? { fetch: fetcher } : {}),
    });

    return {
      settings: async (companion, change) => {
        try {
          return (await client(hubCompanion, options(companion, 10_000)).settings(change)).version;
        } catch (error) {
          if (error instanceof CallError && error.status === 409) return 'changed';
          if (error instanceof CallError && error.status >= 400 && error.status < 500)
            throw new Refusal(error.message, { cause: error });
          throw new Refusal(`${companion} is not reachable right now.`, { cause: error });
        }
      },
      // Throws while the companion can't take it (the job then tries again).
      give: async (companion, id, ask) => {
        await client(hubCompanion, options(companion, 15_000)).ask({ id, ask });
      },
      jobsApi: (companion) => client(jobs, options(companion, 15_000)),
      jobs: async (companion, state) => {
        try {
          return (await client(jobs, options(companion, 10_000)).list(state ? { state } : {})).jobs;
        } catch {
          return [];
        }
      },
      job: async (companion, act, queue, id) => {
        try {
          await client(jobs, options(companion, 10_000))[act]({ queue, id });
        } catch (error) {
          if (error instanceof CallError && error.status >= 400 && error.status < 500)
            throw new Refusal(error.message, { cause: error });
          throw new Refusal(`${companion} is not reachable right now.`, { cause: error });
        }
      },
    };
  }

  static layer(
    urlOf: (companion: string) => string,
    keyOf: (companion: string) => string,
    fetcher?: typeof fetch,
  ): Layer.Layer<CompanionsAsksClient> {
    return Layer.succeed(this, this.make(urlOf, keyOf, fetcher));
  }
}
