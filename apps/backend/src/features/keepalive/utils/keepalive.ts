// Keeping each signed-in provider's usage window running: the switch, one job per provider on the agent's queue, and
// the step each job runs. Everything here asks `Deps` for the provider, its sign-in, its reset time and the call, so
// no provider is named: what differs between them is data (plan.ts).
import type { Job, Queue } from 'bullmq';
import type { KeepalivePing, KeepaliveProvider, KeepaliveView } from '@agentlab/core/keepalive';
import { nextTry, add } from '@agentlab/platform/queue';
import { errorText } from '@agentlab/platform/utils/text';
import { readSettings, writeSetting } from '@/features/agent-settings/index.ts';
import { usagePing, type PingData } from './ping-job.ts';
import { backoffMs, farAheadMs, nextPing, PING_PROMPT, rollingOf, SIGNED_OUT_LOOK_MS } from './plan.ts';

export const SETTING = 'usage_keepalive';

// The switch (the agent's settings.json): off unless the owner turned it on.
export const isOn = (file: string): boolean => readSettings(file)[SETTING] === true;
export const turn = (file: string, on: boolean): void => {
  writeSetting(file, SETTING, on);
};

// A provider instance and the quick tier's model and effort level it is pinged on.
export interface Provider {
  instance: string;
  driver: string;
  model: string;
  level: string | undefined;
}

export interface Deps {
  now(): number; // epoch ms
  enabled(): boolean;
  save(on: boolean): void; // the switch kept
  providers(): Promise<Provider[]>; // the instances T3 lists that can be pinged, each on its quick tier
  signedIn(driver: string): Promise<boolean>;
  resetAt(driver: string): Promise<number | null>; // when its current window resets (epoch ms), from the usage data
  call(provider: Provider, prompt: string): Promise<{ ok: boolean; text: string }>;
  warn(message: string): void;
}

export const jobId = (instance: string): string => `usage-ping-${instance.replaceAll(':', '_')}`;

const REASON_MAX = 200;

// One ping of one provider: its result and when the next one runs (epoch ms; null: this job ends, the switch is off or
// the provider is gone). A provider not signed in is looked at again later; a failed ping tries again after a backoff
// that doubles to an hour, never at once.
export async function step(deps: Deps, data: PingData): Promise<{ data: PingData; next: number | null }> {
  if (!deps.enabled()) return { data, next: null };
  const provider = (await deps.providers()).find((p) => p.instance === data.instance);
  if (!provider) return { data, next: null };
  const now = deps.now();
  if (!(await deps.signedIn(provider.driver))) return { data, next: now + SIGNED_OUT_LOOK_MS };
  let ping: KeepalivePing;
  try {
    const answer = await deps.call(provider, PING_PROMPT);
    ping = { at: now, ok: answer.ok, reason: answer.ok ? null : answer.text.trim().slice(-REASON_MAX) || 'No answer' };
  } catch (error) {
    ping = { at: now, ok: false, reason: errorText(error).slice(0, REASON_MAX) };
  }
  if (!ping.ok) {
    const tries = data.tries + 1;
    deps.warn(`usage ping of ${data.instance} failed (try ${tries}): ${ping.reason ?? ''}`);
    return { data: { ...data, last: ping, tries }, next: now + backoffMs(tries) };
  }
  const reset = await deps.resetAt(provider.driver).catch(() => null);
  const next = nextPing(now, reset, rollingOf(provider.driver).windowMs);
  return { data: { ...data, last: ping, tries: 0 }, next };
}

const OPEN = new Set(['delayed', 'waiting', 'active', 'prioritized', 'waiting-children']);

// A delayed job whose next try is further ahead than any window can be: it is put back to ping now.
async function farAhead(queue: Queue, job: Job, now: number): Promise<boolean> {
  if ((await job.getState()) !== 'delayed') return false;
  const at = await nextTry(queue, String(job.id));
  return at !== null && at > now + farAheadMs();
}

// The jobs in step with the switch: on, each pingable provider has exactly one job (its id says so, so a redeploy or
// a second reconcile adds none) and a new one pings at once; off, every job is removed.
export async function reconcile(queue: Queue, deps: Deps): Promise<void> {
  if (!deps.enabled()) {
    for (const job of await queue.getJobs()) {
      if (job.name === usagePing.name) await job.remove().catch(() => undefined); // a running one ends itself
    }
    return;
  }
  for (const provider of await deps.providers()) {
    const id = jobId(provider.instance);
    const job = await queue.getJob(id);
    if (job && OPEN.has(await job.getState()) && !(await farAhead(queue, job, deps.now()))) continue;
    if (job) await job.remove().catch(() => undefined);
    await add(queue, usagePing, { instance: provider.instance }, { jobId: id });
  }
}

// What the hub shows: the switch, and each provider with its last ping and when the next runs (from its job).
export async function view(queue: Queue, deps: Deps): Promise<KeepaliveView> {
  const enabled = deps.enabled();
  const providers: KeepaliveProvider[] = [];
  for (const p of await deps.providers()) {
    const job = enabled ? await queue.getJob(jobId(p.instance)) : undefined;
    const state = job ? await job.getState() : '';
    const data = job ? (job.data as PingData) : undefined;
    const next =
      state === 'delayed' ? await nextTry(queue, jobId(p.instance)) : state === 'waiting' ? deps.now() : null;
    providers.push({
      instance: p.instance,
      driver: p.driver,
      model: p.model,
      last: data?.last ?? null,
      next,
      signedIn: await deps.signedIn(p.driver),
      tries: data?.tries ?? 0,
    });
  }
  return { enabled, providers };
}
