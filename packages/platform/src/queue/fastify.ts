// The jobs API every stack serves (contracts' `jobs`): its jobs as UIs see them, and the controls on its jobs, queues
// and schedules. Who may call it is the app's decision (it registers this under its own auth); `by` is who the caller
// says asked, for the record.
import { jobs } from '@agentlab/core/jobs';
import { refuse, serve } from '../rpc/fastify.ts';
import type { FastifyInstance } from 'fastify';
import type { Queue } from 'bullmq';
import { jobsApi } from './api.ts';
import { Refused } from './control.ts';
import type { JobDef } from './jobs.ts';

export function serveJobs(app: FastifyInstance, queues: readonly Queue[], defs: readonly JobDef[]): void {
  const api = jobsApi(queues, defs);
  const said =
    <I, O>(fn: (input: I) => Promise<O>) =>
    async (input: I): Promise<O> => {
      try {
        return await fn(input);
      } catch (error) {
        if (error instanceof Refused) throw refuse(error.status, error.message);
        throw error;
      }
    };
  serve(app, jobs.list, said(api.list));
  serve(app, jobs.get, said(api.get));
  serve(app, jobs.queues, said(api.queues));
  serve(app, jobs.act, said(api.act));
  serve(app, jobs.bulk, said(api.bulk));
  serve(app, jobs.queue, said(api.queue));
  serve(app, jobs.schedule, said(api.schedule));
  serve(app, jobs.retry, said(api.retry));
  serve(app, jobs.dismiss, said(api.dismiss));
}
