// The Docket service's jobs (queue 'docket'): calls to agents, the merge Undo window, notices to the hub, a queued run
// turning stuck, and Linear's pull, push, import and repair. They are defined together because the queue lists them
// together (DocketQueue); what each does when it runs is in the feature that owns it.
import { defineJob } from '@agentlab/platform/queue';
import { toAgent } from '@agentlab/core/docket-link';
import { toAgentSteer } from '@agentlab/core/docket-steer';
import { z } from 'zod';
import { DOCKET } from '@/core/queue.ts';

// The run request a call carries out (jobs of before requests have none).
const Request = z.string().optional();

// One call to an agent over its link; retried (with "<agent> is not reachable") until the link delivers it. When every
// try failed, what it meant shows on its run (the features/runs unreached rules).
export const DispatchData = z.discriminatedUnion('call', [
  z.object({ call: z.literal('runMention'), agent: z.string(), issue: z.string(), input: toAgent.runMention.input }),
  z.object({
    call: z.literal('startRun'),
    request: Request,
    agent: z.string(),
    issue: z.string(),
    input: toAgent.startRun.input,
  }),
  z.object({
    call: z.literal('decide'),
    request: Request,
    agent: z.string(),
    issue: z.string(),
    input: toAgent.decide.input,
  }),
  z.object({
    call: z.literal('stopRun'),
    request: Request,
    agent: z.string(),
    issue: z.string(),
    input: toAgent.stopRun.input,
  }),
  z.object({
    call: z.literal('steer'),
    request: Request,
    agent: z.string(),
    issue: z.string(),
    comment: z.string(),
    input: toAgentSteer.steer.input,
  }),
]);
export type DispatchData = z.infer<typeof DispatchData>;

export const dispatch = defineJob({
  queue: DOCKET,
  name: 'dispatch',
  schema: DispatchData,
  title: (d) => {
    switch (d.call) {
      case 'runMention':
        return `Pass the @mention to ${d.agent}`;
      case 'startRun':
        return `Start ${d.agent}’s work`;
      case 'decide':
        return `Pass your answer on to ${d.agent}'s run`;
      case 'stopRun':
        return `Stop ${d.agent}'s run`;
      case 'steer':
        return `Pass your comment on to ${d.agent}'s run`;
    }
  },
  link: (d) =>
    d.call === 'runMention' || d.call === 'startRun'
      ? { label: d.input.issue.identifier, href: d.input.issue.url }
      : undefined,
});

// A merge's yes, 6 s later unless Undo removed it: then the decide goes to the agent.
export const MergeOkData = z.object({ runId: z.string(), by: z.string() });
export const mergeOk = defineJob({
  queue: DOCKET,
  name: 'merge-ok',
  schema: MergeOkData,
  title: () => 'Merge after the Undo window',
  options: { attempts: 1 }, // it only queues a dispatch, which retries on its own
});

export const NotifyData = z.object({
  person: z.string(),
  kind: z.enum(['mention', 'reply', 'assigned', 'ask', 'invite', 'status']),
  issue: z.string(), // the identifier; '' for an invitation
  board: z.string(), // the key
  notice: z.number().int(),
});
export type NotifyData = z.infer<typeof NotifyData>;
const NOTICE_WORDS: Record<NotifyData['kind'], string> = {
  mention: 'an @mention',
  reply: 'a reply',
  assigned: 'a card given to them',
  ask: 'a question for them',
  invite: 'an invitation',
  status: 'an issue they follow closed',
};
export const notify = defineJob({
  queue: DOCKET,
  name: 'notify',
  schema: NotifyData,
  title: (d) => `Tell ${d.person} about ${NOTICE_WORDS[d.kind]}${d.issue ? ` on ${d.issue}` : ''}`,
});

// A queued run turns stuck with time alone, so no row changes then: at that time, this job tells the changes feed when
// it did (Home counts it, its card says so).
export const RunStuckData = z.object({ runId: z.string() });
export const runStuck = defineJob({
  queue: DOCKET,
  name: 'run-stuck',
  schema: RunStuckData,
  title: () => 'Show a queued run that has not started',
  options: { attempts: 1, removeOnComplete: { count: 20 } },
});

export const LinearSyncData = z.object({ board: z.string() });
export const linearSync = defineJob({
  queue: DOCKET,
  name: 'linear-sync',
  schema: LinearSyncData,
  title: () => 'Sync a board with Linear',
  // the next run of its scheduler is the retry; a run that went fine is the schedule's last run, not a job to keep
  options: { attempts: 1, removeOnComplete: { count: 20 } },
});

export const LinearPushData = z.object({ board: z.string(), issue: z.string() });
export const linearPush = defineJob({
  queue: DOCKET,
  name: 'linear-push',
  schema: LinearPushData,
  title: () => 'Send a change to Linear',
});

// A board's first pull from Linear, the whole team, for the person who imported it (its progress: { done, total }).
export const LinearImportData = z.object({ board: z.string(), person: z.string() });
export const linearImport = defineJob({
  queue: DOCKET,
  name: 'linear-import',
  schema: LinearImportData,
  title: () => 'Import a board from Linear',
  options: { attempts: 3, backoff: { type: 'exponential', delay: 10_000 } }, // a person waits on it
});

// Every issue of a board linked to Linear read again and corrected (its progress: { done, total }).
export const LinearRepairData = z.object({ board: z.string() });
export const linearRepair = defineJob({
  queue: DOCKET,
  name: 'linear-repair',
  schema: LinearRepairData,
  title: () => 'Re-sync a board’s issues with Linear',
  options: { attempts: 3, backoff: { type: 'exponential', delay: 30_000 } },
});

// Every 6 hours (a scheduler per board synced with Linear) the board's re-sync is queued as the owner's Re-sync queues
// it: one linear-repair job, none while one already waits or runs.
export const RESYNC_PATTERN = '0 */6 * * *';
export const LinearResyncData = z.object({ board: z.string() });
export const linearResync = defineJob({
  queue: DOCKET,
  name: 'linear-resync',
  schema: LinearResyncData,
  title: () => 'Queue a board’s 6-hourly re-sync with Linear',
  options: { attempts: 1, removeOnComplete: { count: 20 } },
});

export const DEFS = [
  dispatch,
  mergeOk,
  notify,
  linearSync,
  linearPush,
  linearImport,
  linearRepair,
  linearResync,
  runStuck,
];
