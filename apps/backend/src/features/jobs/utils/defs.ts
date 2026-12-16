// The host queue's kinds of job. Four queues, for four kinds of concurrency: `host` runs the admin's changes one at a
// time, oldest first (agentctl also takes one change at a time); `host-requests` answers agents' companion requests;
// `host-chores` tidies and upgrades beside them; `host-network` fixes networks at once, never behind a long chore (an
// agent left on a network Coolify added could reach past its firewall).
import { DISK, Manage } from '@agentlab/core/host';
import { isChannelRequest, Request } from '@agentlab/platform/requests';
import { defineJob } from '@agentlab/platform/queue';
import { z } from 'zod';
import { command, UnitRun } from '@/features/deploys/index.ts';

export const HOST = 'host';
export const REQUESTS = 'host-requests';
export const CHORES = 'host-chores';
export const NETWORK = 'host-network';
export const QUEUES = [HOST, REQUESTS, CHORES, NETWORK] as const;
export const CONCURRENCY: Record<(typeof QUEUES)[number], number> = {
  [HOST]: 1,
  [REQUESTS]: 2,
  [CHORES]: 2,
  [NETWORK]: 1,
};

const run = UnitRun.optional(); // the agentctl run under way, while it lasts

export const manageJob = defineJob({
  queue: HOST,
  name: 'manage',
  schema: z.object({ job: Manage, by: z.string(), run }),
  title: (d) => command(d.job)[1],
  // agentctl's own refusal fails it at once (it says why); only a run that never started or was lost is tried again
  options: { attempts: 4, backoff: { type: 'exponential', delay: 30_000 } },
});

export const convertJob = defineJob({
  queue: HOST,
  name: 'convert',
  schema: z.object({ disk: z.string().regex(DISK), by: z.string(), run }), // on agentctl's command line: never an option
  title: (d) => `Convert the ${d.disk} disk to btrfs`,
});

export const updateJob = defineJob({
  queue: HOST,
  name: 'update',
  schema: z.object({ run }),
  title: () => 'Update agentlab',
  // a failed update says why in its log; tomorrow's run is the next try, not a loop tonight
  options: { attempts: 2, backoff: { type: 'fixed', delay: 600_000 } },
});

export const backupJob = defineJob({
  queue: HOST,
  name: 'backup',
  schema: z.object({ run }),
  title: () => 'Back up chats, companions and the config',
  options: { attempts: 3, backoff: { type: 'exponential', delay: 300_000 } },
});

const REQUEST_WORDS: Record<Request['action'], string> = {
  create: 'Create',
  remove: 'Remove',
  secret: 'Store a secret for',
  settings: 'Change the settings of',
  restart: 'Restart',
  stop: 'Stop',
  start: 'Start',
  'channel-create': 'Add',
  'channel-remove': 'Remove',
  'channel-secret': 'Store a secret for',
  'channel-attach': 'Attach a companion to',
  'channel-detach': 'Detach a companion from',
  'channel-pause': 'Pause',
  'channel-resume': 'Resume',
  'channel-restart': 'Reconnect',
  'channel-move': 'Move',
  'channel-rename': 'Rename',
  'channel-list': 'List',
  'channel-people': 'List the people of',
  'channel-link': 'Link a phone to',
};

function requestTitle(r: Request, agent: string): string {
  const what = isChannelRequest(r) ? `the ${r.channel} channel` : `the ${r.companion} companion`;
  return `${REQUEST_WORDS[r.action]} ${what} for ${agent}`;
}

// An agent's companion or channel request; a secret never gets here (written at intake), nor does its value.
const NoSecret = Request.refine(
  (r) => r.action !== 'secret' && r.action !== 'channel-secret',
  'a secret request never enters a job',
);
export const requestJob = defineJob({
  queue: REQUESTS,
  name: 'request',
  schema: z.object({
    agent: z.string(),
    request: NoSecret,
    legacy: z.string().optional(), // the old <action>~companion~<name> file's name: its result is answered in that form
    run,
  }),
  title: (d) => requestTitle(d.request, d.agent),
  options: { attempts: 5 },
});

export const janitorJob = defineJob({
  queue: CHORES,
  name: 'janitor',
  schema: z.object({ why: z.string() }),
  title: (d) => `Clean up leftovers and free disk space${d.why === 'scheduled' ? '' : ` (${d.why})`}`,
  options: { attempts: 3 },
});

// What a cleanup would do now, changing nothing (the hub's Cleanup page asks for it).
export const janitorPreviewJob = defineJob({
  queue: CHORES,
  name: 'janitor-preview',
  schema: z.object({}),
  title: () => 'Cleanup preview',
});

export const depsJob = defineJob({
  queue: CHORES,
  name: 'deps-upgrade',
  schema: z.object({}),
  title: () => 'Upgrade dependencies',
  // it bisects and holds back what fails by itself; a failure here is the machinery's, tried again tomorrow
  options: { attempts: 2, backoff: { type: 'fixed', delay: 1_800_000 } },
});

// The T3 desktop's custom frontend, built for the T3 version the agents run. A failure is recorded with its key and waits
// for a person (or a new key): it is not tried again by itself.
export const t3FrontendJob = defineJob({
  queue: CHORES,
  name: 't3-frontend',
  schema: z.object({ why: z.string() }),
  title: (d) => `Build the T3 desktop frontend${d.why === 'scheduled' ? '' : ` (${d.why})`}`,
});

export const joinJob = defineJob({
  queue: NETWORK,
  name: 'join-networks',
  schema: z.object({
    container: z.string(),
    service: z.string(),
    connect: z.array(z.string()),
    disconnect: z.array(z.string()),
    agent: z.string(),
  }),
  title: (d) => (d.connect.length ? `Reconnect ${d.service} to agents` : `Isolate the ${d.agent} agent again`),
});

export const DEFS = [
  manageJob,
  convertJob,
  updateJob,
  backupJob,
  requestJob,
  janitorJob,
  janitorPreviewJob,
  depsJob,
  t3FrontendJob,
  joinJob,
] as const;
