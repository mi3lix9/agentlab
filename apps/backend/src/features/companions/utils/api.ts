// The companion's API for the hub (contracts' hubCompanion and jobs), on its agent's network: an ask is taken as a job
// of its own and answered at once; the jobs list is what the hub shows, retries and dismisses. Only the hub reaches it
// (the agent's container may not open connections on that network), and only with the hub's key (HUB_KEY_FILE): the
// other containers there (the WhatsApp bridge, the file manager) get nothing but /health. Its channels service asks
// the companion's hooks (channelHooks) with the companion's own channels key.
import Fastify, { type FastifyInstance } from 'fastify';
import { basename, dirname } from 'node:path';
import { bearerIs } from '@agentlab/platform/auth';
import { secretsIn } from '@agentlab/platform/chat/secret';
import { HOOKS_VERSION, hooks } from '@agentlab/core/channels';
import { HUB_KEY_FILE, hubCompanion } from '@agentlab/core/hub-companion';
import { refuse, serve, useContracts } from '@agentlab/platform/rpc/fastify';
import { serveJobs } from '@agentlab/platform/queue/fastify';
import * as asks from './asks.ts';
import * as channelHooks from './channel-hooks.ts';
import { vacation } from '@/features/cases/index.ts';
import { config, log } from '@/core/companion-config.ts';
import { jobs } from '@/features/tasks/index.ts';

// Whether `authorization` carries the hub's key; never without a key to compare with.
export function fromHub(authorization: string, key = config.optionalSecret(HUB_KEY_FILE)): boolean {
  return bearerIs(authorization, key);
}

// Whether `authorization` carries the companion's own channels key: its channels service asking a hook.
export function fromChannels(authorization: string): boolean {
  const key = secretsIn(dirname(config.CHANNELS_KEY)).optional(basename(config.CHANNELS_KEY)); // '' when it is missing
  return bearerIs(authorization, key);
}

export function build(): FastifyInstance {
  const app = Fastify({ logger: false, bodyLimit: 64 * 1024 });
  useContracts(app, (where, error) => {
    log.error(`${where} failed:`, error);
    if (error instanceof Error && error.stack) log.error(error.stack);
  });
  app.addHook('onRequest', async (req, reply) => {
    if (req.url === '/health' || fromHub(req.headers.authorization ?? '')) return;
    if (req.url.startsWith(hooks.which.path) && fromChannels(req.headers.authorization ?? '')) return;
    return reply.code(401).send({ error: 'not the hub' });
  });
  serve(app, hooks.which, () => Promise.resolve({ version: HOOKS_VERSION, hooks: channelHooks.served() }));
  serve(app, hooks.ask, async ({ ask }) => {
    const answered = await channelHooks.answer(ask);
    if (!answered) throw refuse(404, `${ask.hook} is not served here`);
    return answered;
  });
  serve(app, hubCompanion.settings, (change) => {
    // vacation mode: turned on only with the owner's Slack token and places the companion can answer in
    const why = vacation.refusal(change.values);
    if (why) throw refuse(422, why);
    return Promise.resolve({ version: config.patchSettings(change) });
  });
  serve(app, hubCompanion.ask, async ({ id, ask }) => {
    const outcome = await asks.take(id, ask);
    if (!outcome.ok) throw refuse(422, outcome.reason); // the hub shows the reason
    return { ok: true as const };
  });
  serveJobs(app, jobs.queues(), jobs.defs());
  app.get('/health', () => Promise.resolve({ ok: true }));
  return app;
}
