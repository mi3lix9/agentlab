// The Jobs page: every background job the viewer may see, across every stack's queues (the host's, each agent's, each
// companion's, the hub's own), with the controls on them. People see and control their own; an admin also sees the
// status of everyone else's (what kind of job, its state and times: never its title, reason or log, which can carry
// chat content) and controls the host's. Every control goes to the stack that owns the job, in the viewer's name.
import { agentKey, mine, mineCompanion, shown, shownCompanion, type View } from '@/features/display/index.ts';
import { CallError, type Client } from '@agentlab/core';
import type { HubJob, JobSourceKind, JobsPage } from '@agentlab/core/hub-system';
import type { JobAction, JobLink, JobRef, jobs, JobView } from '@agentlab/core/jobs';
import { JOB_ACTIONS } from '@agentlab/core/jobs';
import { kindLabel } from '@agentlab/core/jobs-rules';
import { emailKey } from '@agentlab/core/person-rules';
import { capitalize, plural } from '@agentlab/core/text-rules';
import { agentIds, companions, displayName, isHostAgent } from '@agentlab/platform/cluster';
import type { Whose } from './queues.ts';
import { Refusal } from '@/core/answer.ts';
import { ownT3Ready } from '@/features/agents/index.ts';

type JobsApi = Client<typeof jobs>;

interface Source {
  key: string;
  kind: JobSourceKind;
  label: string;
  agent: string; // the agent it belongs to ('' for the host's and the hub's)
  owned: boolean; // the viewer controls its jobs (the hub's own: per job, by whose it is)
  api: () => JobsApi;
}

const HOST_LABEL = 'This machine';
const HUB_LABEL = 'Hub';

function sources(v: View): Source[] {
  const { cluster, viewer } = v.ctx;
  const out: Source[] = [];
  if (viewer.admin) {
    out.push({ key: 'host', kind: 'host', label: HOST_LABEL, agent: '', owned: true, api: () => v.services.host.api });
  }
  for (const id of agentIds(cluster)) {
    if (!shown(v.ctx, agentKey(id))) continue;
    out.push({
      key: `agent:${id}`,
      kind: 'agent',
      label: isHostAgent(cluster, id) ? 'Host agent' : id,
      agent: id,
      owned: mine(v.ctx, id),
      api: () => v.services.agents.jobsApi(id),
    });
  }
  for (const [name, agent] of companions(cluster)) {
    if (!shownCompanion(v.ctx, name)) continue;
    out.push({
      key: `companion:${name}`,
      kind: 'companion',
      label: displayName(cluster, name),
      agent,
      owned: mineCompanion(v.ctx, name),
      api: () => v.services.companionApi.jobsApi(name),
    });
  }
  const own = v.services.background.jobsApi;
  if (own) out.push({ key: 'hub', kind: 'hub', label: HUB_LABEL, agent: '', owned: viewer.admin, api: () => own });
  return out;
}

function sourceOf(v: View, key: string): Source {
  const found = sources(v).find((s) => s.key === key);
  if (!found) throw new Refusal('That is not yours to see.');
  return found;
}

// A hub job is the viewer's when it is for them (a push) or for a companion of theirs (an ask).
function mineHub(v: View, w: Whose): boolean {
  if (w.person) return emailKey(w.person) === v.ctx.viewer.email;
  if (w.companion) return mineCompanion(v.ctx, w.companion);
  return false;
}

// Another person's job, as an admin may see it: its kind, state and times only (never a link into their chats).
export function statusOnly(j: JobView): JobView {
  const { audit: _audit, link: _link, ...rest } = j;
  return {
    ...rest,
    title: kindLabel(j.name), // what a job is, without anything of what it is about
    failedReason: j.state === 'failed' ? 'Failed' : j.state === 'cancelled' ? 'Cancelled' : null,
    progress: null,
    why: j.why === 'the usage limit' ? j.why : j.why ? 'waiting' : null,
  };
}

// The job's link as the viewer opens it: a T3 chat becomes a link into its agent's T3 app; none when it can't be.
function linked(v: View, s: Source, link: JobLink): HubJob['link'] {
  const href = (link.thread && s.agent ? v.services.t3.threadLink(s.agent, link.thread) : '') || link.href;
  return href ? { label: link.label, href } : undefined;
}

function shaped(v: View, s: Source, j: JobView, owned: boolean): HubJob {
  const { link, ...seen } = owned ? j : statusOnly(j);
  const shown = link && linked(v, s, link);
  return {
    ...seen,
    ...(shown ? { link: shown } : {}),
    source: s.key,
    sourceLabel: s.label,
    kind: s.kind,
    agent: s.agent,
    owned,
  };
}

async function hubOwned(v: View, j: JobView): Promise<boolean | null> {
  const mine = mineHub(v, await v.services.background.whose(j.queue, j.id));
  if (mine) return true;
  return v.ctx.viewer.admin ? false : null; // null: not theirs to see at all
}

// A stack's refusal says why; one that doesn't answer is "not reachable".
async function through<T>(s: Source, work: () => Promise<T>): Promise<T> {
  try {
    return await work();
  } catch (error) {
    if (error instanceof CallError && error.status >= 400 && error.status < 500 && error.status !== 404) {
      throw new Refusal(error.message, { cause: error });
    }
    if (error instanceof CallError && error.status === 404) throw new Refusal(error.message || 'That job is gone.');
    if (error instanceof Error && error.name === 'Refused') throw new Refusal(error.message, { cause: error });
    throw new Refusal(`${s.label} is not reachable right now.`, { cause: error });
  }
}

export async function jobsPage(v: View): Promise<JobsPage> {
  const all = sources(v);
  await ownT3Ready(v); // a T3 chat's link names its agent's environment, which the agent answers
  const held = v.ctx.viewer.admin ? v.services.host.snapshot().then((s) => s.held) : Promise.resolve([]);
  const read = await Promise.all(
    all.map(async (s) => {
      try {
        const api = s.api();
        const [list, queues] = await Promise.all([api.list({}), s.owned ? api.queues({}) : null]);
        return { s, list: list.jobs, queues, reachable: true };
      } catch {
        return { s, list: [] as JobView[], queues: null, reachable: false };
      }
    }),
  );
  const out: JobsPage = { sources: [], jobs: [], queues: [], schedules: [], held: await held.catch(() => []) };
  for (const { s, list, queues, reachable } of read) {
    out.sources.push({ key: s.key, label: s.label, kind: s.kind, agent: s.agent, owned: s.owned, reachable });
    for (const j of list) {
      const owned = s.kind === 'hub' ? await hubOwned(v, j) : s.owned;
      if (owned !== null) out.jobs.push(shaped(v, s, j, owned));
    }
    for (const q of queues?.queues ?? []) out.queues.push({ ...q, source: s.key, sourceLabel: s.label });
    for (const sc of queues?.schedules ?? []) out.schedules.push({ ...sc, source: s.key, sourceLabel: s.label });
  }
  out.jobs.sort((a, b) => (b.finishedAt ?? b.startedAt ?? b.createdAt) - (a.finishedAt ?? a.startedAt ?? a.createdAt));
  return out;
}

async function controls(v: View, s: Source, ref: JobRef): Promise<boolean> {
  return s.kind === 'hub' ? mineHub(v, await v.services.background.whose(ref.queue, ref.id)) : s.owned;
}

// One job with its record and log; another person's, its status only.
export async function jobDetail(
  v: View,
  source: string,
  queue: string,
  id: string,
): Promise<{ job: HubJob; log: string[] }> {
  const s = sourceOf(v, source);
  await ownT3Ready(v);
  const got = await through(s, () => s.api().get({ queue, id }));
  const owned = s.kind === 'hub' ? await hubOwned(v, got.job) : s.owned;
  if (owned === null) throw new Refusal('That is not yours to see.');
  return { job: shaped(v, s, got.job, owned), log: owned ? got.log : [] };
}

const DONE: Record<JobAction, string> = {
  cancel: 'Cancelled.',
  pause: 'Paused.',
  resume: 'Resumed.',
  'run-now': 'Running it now.',
  retry: 'Trying it again.',
  dismiss: 'Dismissed.',
};

const DID: Record<JobAction, string> = {
  cancel: 'cancelled or stopping', // a running one is cancelled once its worker stopped it
  pause: 'paused',
  resume: 'resumed',
  'run-now': 'started',
  retry: 'retried',
  dismiss: 'dismissed',
};

function actionOf(raw: unknown): JobAction {
  const a = text(raw);
  if (!(JOB_ACTIONS as readonly string[]).includes(a)) throw new Refusal('Unknown action.');
  return a as JobAction;
}

function text(v: unknown): string {
  return typeof v === 'string' ? v : '';
}

function by(v: View): string {
  return v.ctx.viewer.email || 'the owner';
}

export async function jobAct(v: View, body: Record<string, unknown>): Promise<string> {
  const s = sourceOf(v, text(body['source']));
  const ref = { queue: text(body['queue']), id: text(body['id']) };
  const action = actionOf(body['action']);
  if (!(await controls(v, s, ref))) throw new Refusal('Only its owner can do that.');
  await through(s, () => s.api().act({ ...ref, action, by: by(v) }));
  if (action !== 'cancel') return DONE[action];
  // a running job is cancelled once its worker stopped it: said as its stack shows it now
  const after = await through(s, () => s.api().get(ref)).catch(() => undefined);
  return after?.job.state === 'cancelling'
    ? 'Cancel sent: it shows Cancelling until its worker stops it.'
    : DONE.cancel;
}

export async function jobBulk(v: View, body: Record<string, unknown>): Promise<string> {
  const action = actionOf(body['action']);
  const raw = Array.isArray(body['jobs']) ? (body['jobs'] as Record<string, unknown>[]) : [];
  if (!raw.length) throw new Refusal('Pick some jobs first.');
  const bySource = new Map<string, JobRef[]>();
  for (const r of raw.slice(0, 200)) {
    const key = text(r['source']);
    bySource.set(key, [...(bySource.get(key) ?? []), { queue: text(r['queue']), id: text(r['id']) }]);
  }
  let done = 0;
  const why: string[] = [];
  for (const [key, refs] of bySource) {
    const s = sourceOf(v, key);
    const mine: JobRef[] = [];
    for (const ref of refs) {
      if (await controls(v, s, ref)) mine.push(ref);
      else why.push('only its owner can do that');
    }
    if (!mine.length) continue;
    try {
      const { results } = await through(s, () => s.api().bulk({ jobs: mine, action, by: by(v) }));
      for (const r of results) {
        if (r.ok) done += 1;
        else why.push(r.error ?? 'it did not work');
      }
    } catch (error) {
      why.push(...mine.map(() => (error as Error).message));
    }
  }
  const n = (k: number): string => plural(k, 'job');
  if (!why.length) return `${n(done)} ${DID[action]}.`;
  const first = why[0] ?? '';
  return done ? `${n(done)} ${DID[action]}; ${n(why.length)} not: ${first}.` : `${capitalize(first)}.`;
}

export async function queueAct(v: View, body: Record<string, unknown>): Promise<string> {
  const s = sourceOf(v, text(body['source']));
  if (!s.owned) throw new Refusal('Only its owner can do that.');
  const action = body['action'] === 'resume' ? 'resume' : 'pause';
  await through(s, () => s.api().queue({ queue: text(body['queue']), action, by: by(v) }));
  return action === 'pause' ? 'Paused: it starts nothing new until resumed.' : 'Resumed.';
}

export async function scheduleAct(v: View, body: Record<string, unknown>): Promise<string> {
  const s = sourceOf(v, text(body['source']));
  if (!s.owned) throw new Refusal('Only its owner can do that.');
  const raw = text(body['action']);
  if (raw !== 'pause' && raw !== 'resume' && raw !== 'run-now') throw new Refusal('Unknown action.');
  await through(s, () =>
    s.api().schedule({ queue: text(body['queue']), name: text(body['name']), action: raw, by: by(v) }),
  );
  return raw === 'pause' ? 'Paused until you resume it.' : raw === 'resume' ? 'Resumed.' : 'Started; it shows above.';
}
