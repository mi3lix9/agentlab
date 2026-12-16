// A batch as a flow: a parent job that runs once its children are done. A flow doesn't apply a queue's default job
// options, so each job it adds carries JOB_DEFAULTS (retries, backoff, retention) plus its own.
import { FlowProducer, type ConnectionOptions, type FlowJob } from 'bullmq';
import { Effect } from 'effect';
import { edge } from '../io/edge.ts';
import { QueueError } from '../io/errors.ts';
import { PREFIX } from './connection.ts';
import { JOB_DEFAULTS } from './defaults.ts';

function withDefaults(job: FlowJob): FlowJob {
  return {
    ...job,
    opts: { ...JOB_DEFAULTS, ...job.opts },
    ...(job.children ? { children: job.children.map(withDefaults) } : {}),
  };
}

// Adds the parent and its children in one step; closes its connection when done.
export const addFlowEffect = (connection: ConnectionOptions, flow: FlowJob): Effect.Effect<void, QueueError> =>
  Effect.acquireUseRelease(
    Effect.try({
      try: () => new FlowProducer({ connection, prefix: PREFIX }),
      catch: (cause) => new QueueError({ queue: flow.queueName, cause }),
    }),
    (producer) =>
      Effect.tryPromise({
        try: async () => {
          await producer.add(withDefaults(flow));
        },
        catch: (cause) => new QueueError({ queue: flow.queueName, cause }),
      }),
    (producer) => Effect.promise(() => producer.close()),
  );

export function addFlow(connection: ConnectionOptions, flow: FlowJob): Promise<void> {
  return edge.promise(addFlowEffect(connection, flow));
}
