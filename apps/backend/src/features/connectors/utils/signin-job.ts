// The keeper's job on the agent's queue: one scheduler per signed-in OAuth connector under its own key, every few minutes
// (utils/signin.ts says how many).
import type { Queue } from 'bullmq';
import { z } from 'zod';
import { defineJob } from '@agentlab/platform/queue';
import { AGENT } from '@/core/queue.ts';
import type { SigninJobs } from './signin.ts';

export const signinCheck = defineJob({
  queue: AGENT,
  name: 'connector-signin',
  schema: z.object({ server: z.string().min(1) }),
  title: (d) => `Keep the ${d.server} sign-in fresh`,
  // a failed check is the next one's to find: the job never retries on its own
  options: { attempts: 1, removeOnComplete: true, removeOnFail: { age: 86400 } },
});

const PREFIX = 'connector-signin-';
const keyOf = (server: string) => `${PREFIX}${server}`;
const renewalOf = (server: string) => `connector-renewal-${server}`; // the one timed check's job id

export function bullSigninJobs(queue: Queue): SigninJobs {
  return {
    every: async (server, everyMs) => {
      const found = await queue.getJobScheduler(keyOf(server));
      if (found?.every === everyMs) return;
      await queue.upsertJobScheduler(
        keyOf(server),
        { every: everyMs },
        { name: signinCheck.name, data: signinCheck.schema.parse({ server }), opts: signinCheck.options },
      );
    },
    at: async (server, atMs) => {
      const id = renewalOf(server);
      const delay = Math.max(0, atMs - Date.now());
      const found = await queue.getJob(id);
      if (found && (await found.isDelayed()) && Math.abs(found.timestamp + found.delay - atMs) < 1000) return;
      await found?.remove().catch(() => undefined); // a running one finishes; the next align sets the time again
      await queue.add(signinCheck.name, signinCheck.schema.parse({ server }), {
        ...signinCheck.options,
        jobId: id,
        delay,
      });
    },
    unschedule: async (server) => {
      await queue.removeJobScheduler(keyOf(server));
      await (await queue.getJob(renewalOf(server)))?.remove().catch(() => undefined);
    },
    scheduled: async () =>
      (await queue.getJobSchedulers())
        .filter((s) => s.name === signinCheck.name && s.key.startsWith(PREFIX))
        .map((s) => s.key.slice(PREFIX.length)),
  };
}
