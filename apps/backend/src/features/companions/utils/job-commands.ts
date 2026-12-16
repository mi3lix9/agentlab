// The owner's job commands, in any chat app, read by code (never a model call, so they work out of usage too): `jobs`
// lists their running, waiting, delayed, paused and failed jobs (the agent's and the companion's), numbered; cancel,
// pause, resume, retry and run (now) take those numbers or job ids; `cancel all [kind]` asks for a `yes` first. They
// use the same job controls as the hub's Jobs page. The host's jobs are the hub's to control, not a companion's.
import type { Client } from '@agentlab/core';
import { jobs as jobsCalls, type JobAction, type JobView } from '@agentlab/core/jobs';
import { clip } from '@agentlab/core/text-rules';
import { jobsApi } from '@agentlab/platform/queue';
import { send } from '@/features/channels/index.ts';
import { conversations } from '@/features/conversations/index.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import { jobs } from '@/features/tasks/index.ts';
import { firstSentence } from '@agentlab/platform/chat/text';
import { say } from '@agentlab/platform/chat/when';
import { errorText } from '@agentlab/platform/utils/text';

type JobsApi = Client<typeof jobsCalls>;

export interface Source {
  label: string;
  api: () => JobsApi;
}

type Verb = 'cancel' | 'pause' | 'resume' | 'retry' | 'run';

export type Command =
  | { kind: 'list' }
  | { kind: 'help' }
  | { kind: 'yes' }
  | { kind: 'act'; verb: Verb; targets: string[]; forced: boolean }
  | { kind: 'all'; of: string; forced: boolean };

interface Listed {
  source: number; // index into sources()
  job: JobView;
}

const VERBS: Record<Verb, JobAction> = {
  cancel: 'cancel',
  pause: 'pause',
  resume: 'resume',
  retry: 'retry',
  run: 'run-now',
};
const DID: Record<Verb, string> = {
  cancel: 'Cancelled',
  pause: 'Paused',
  resume: 'Resumed',
  retry: 'Retrying',
  run: 'Running now',
};
const SHOWN: readonly JobView['state'][] = [
  'active',
  'cancelling',
  'waiting',
  'delayed',
  'retrying',
  'paused',
  'failed',
];
const CANCELLABLE: ReadonlySet<JobView['state']> = new Set(['active', 'waiting', 'delayed', 'retrying', 'paused']);
const MAX_LINES = 20;
const CONFIRM_MS = 5 * 60_000;

export const HELP = [
  'Job commands:',
  'jobs: your running, waiting, delayed and failed jobs, numbered',
  'cancel 2, pause 2, resume 2, retry 2, run 2 (now): by number or job id; several: cancel 1 3',
  'cancel all, or cancel all <kind> (like cancel all reviews): asks first',
].join('\n');

// The last listing in each chat (its numbers) and each chat's cancel all waiting for a yes.
const listings = new Map<string, Listed[]>();
const confirms = new Map<string, { picked: Listed[]; until: number }>();

let agentCalls: JobsApi | null = null;
let custom: Source[] | null = null;

function defaultSources(): Source[] {
  agentCalls ??= t3.agentClient(jobsCalls, { timeoutMs: 15_000 });
  const agent = agentCalls;
  return [
    { label: 'agent', api: () => agent },
    { label: 'companion', api: () => jobsApi(jobs.queues(), jobs.defs()) },
  ];
}

function sources(): Source[] {
  return custom ?? defaultSources();
}

// Tests give their own stacks.
export function useSources(s: Source[] | null): void {
  custom = s;
  listings.clear();
  confirms.clear();
}

const NUMBER = /^\d{1,3}$/;
const ID = /^[\w:.-]{2,200}$/;

// The command in the owner's words, or null when they are not one. Without the `jobs` in front, a word that could be
// something else asked of the companion (an id, a kind) is a command only once a job answers to it.
export function parse(words: string): Command | null {
  const tokens = words
    .toLowerCase()
    .replace(/[.!?]+$/, '')
    .split(/[\s,]+/)
    .filter(Boolean);
  const forced = tokens[0] === 'jobs' || tokens[0] === 'job';
  const rest = forced ? tokens.slice(1) : tokens;
  if (forced && !rest.length) return { kind: 'list' };
  if (rest.length === 1 && rest[0] === 'help') return forced || tokens.length === 1 ? { kind: 'help' } : null;
  if (!forced && tokens.length === 1 && tokens[0] === 'yes') return { kind: 'yes' };
  const [first, ...targets] = rest;
  if (!first || !(first in VERBS) || !targets.length) return null;
  const verb = first as Verb;
  if (targets[0] === 'all') {
    if (verb !== 'cancel' || targets.length > 2) return null;
    return { kind: 'all', of: targets[1] ?? '', forced };
  }
  if (!targets.every((t) => NUMBER.test(t) || ID.test(t))) return null;
  if (!forced && !targets.every((t) => NUMBER.test(t) || /[\d-]/.test(t))) return null;
  return { kind: 'act', verb, targets, forced };
}

// What a job is, its words.
function kindOf(name: string): string {
  return name.replaceAll('-', ' ');
}

function ofKind(job: JobView, of: string): boolean {
  if (!of) return true;
  const want = of.replace(/s$/, '');
  return [job.name, kindOf(job.name)].some((k) => k.toLowerCase() === want || k.toLowerCase() === of);
}

async function listAll(): Promise<{ listed: Listed[]; down: string[] }> {
  const all = sources();
  const read = await Promise.all(
    all.map(async (s) => {
      try {
        return (await s.api().list({})).jobs;
      } catch {
        return null;
      }
    }),
  );
  const listed: Listed[] = [];
  const down: string[] = [];
  read.forEach((list, source) => {
    if (list === null) down.push(all[source]?.label ?? '');
    for (const job of list ?? []) if (SHOWN.includes(job.state)) listed.push({ source, job });
  });
  const order = (l: Listed): number => SHOWN.indexOf(l.job.state);
  listed.sort((a, b) => order(a) - order(b) || a.job.createdAt - b.job.createdAt);
  return { listed, down };
}

function until(ms: number | null): string {
  return ms ? ` until ${say(ms, 'near')}` : '';
}

function stateWords(j: JobView): string {
  switch (j.state) {
    case 'active':
      return 'running';
    case 'waiting':
      return 'waiting';
    case 'delayed':
      return j.why ? `waiting for ${j.why}${until(j.nextTryAt)}` : `delayed${until(j.nextTryAt)}`;
    case 'paused':
      return 'paused';
    case 'failed':
      return `failed: ${(j.failedReason ?? 'no reason given').split('\n')[0]?.slice(0, 100)}`;
    case 'retrying':
      return `retrying${until(j.nextTryAt)}`;
    case 'completed':
      return 'done';
    case 'cancelling':
      return `cancelling: ${j.why ?? 'cancelled'}, its worker is stopping it`;
    case 'cancelled':
      return 'cancelled';
  }
}

function title(j: JobView): string {
  const t = j.title || kindOf(j.name);
  return clip(t, 70);
}

export function listing(listed: Listed[], down: string[]): string {
  const lines = listed.slice(0, MAX_LINES).map((l, i) => `${i + 1}. ${title(l.job)}: ${stateWords(l.job)}`);
  if (listed.length > MAX_LINES) lines.push(`…and ${listed.length - MAX_LINES} more`);
  if (!lines.length) lines.push('No jobs running, waiting or failed.');
  for (const d of down) lines.push(`(the ${d} did not answer)`);
  return lines.join('\n');
}

function why(error: unknown): string {
  return errorText(error);
}

async function actOn(picked: Listed[], verb: Verb, by: string): Promise<string> {
  const done: string[] = [];
  const stopping: string[] = []; // running ones: cancelled once their worker stopped them, which the job list shows
  const not: string[] = [];
  for (const { source, job } of picked) {
    const s = sources()[source];
    try {
      if (!s) throw new Error('gone');
      await s.api().act({ queue: job.queue, id: job.id, action: VERBS[verb], by });
      (verb === 'cancel' && job.state === 'active' ? stopping : done).push(title(job));
    } catch (error) {
      not.push(`${title(job)}: ${why(error)}`);
    }
  }
  const lines: string[] = [];
  if (done.length === 1) lines.push(`${DID[verb]}: ${done[0]}.`);
  else if (done.length) lines.push(`${DID[verb]} ${done.length} jobs.`);
  if (stopping.length === 1) lines.push(`Cancelling: ${stopping[0]} (its worker is stopping it).`);
  else if (stopping.length) lines.push(`Cancelling ${stopping.length} running jobs (their workers are stopping them).`);
  for (const n of not) lines.push(`Not ${n}`);
  return lines.join('\n');
}

// The owner's words, if they are a job command: it is done and answered where only they read (true): where they wrote
// when that is their own chat, else in their DM, whatever channel they tagged the companion in; else false, and they go
// on as any other message.
export async function handle(written: string, thread: string, words: string, by: string): Promise<boolean> {
  const cmd = parse(words);
  if (!cmd) return false;
  const to = await conversations.aim(null, 'owner', { here: [written, thread] });
  const ch = to.channel; // the numbers and the yes are kept for the chat they were answered in
  const reply = (text: string) =>
    send({ source: 'notice', to: 'you', title: firstSentence(text, 80), text, ...to, notify: text });
  switch (cmd.kind) {
    case 'help':
      await reply(HELP);
      return true;
    case 'yes': {
      const pending = confirms.get(ch);
      if (!pending || pending.until < Date.now()) return false;
      confirms.delete(ch);
      await reply(await actOn(pending.picked, 'cancel', by));
      return true;
    }
    case 'list': {
      const { listed, down } = await listAll();
      listings.set(ch, listed.slice(0, MAX_LINES));
      await reply(listing(listed, down));
      return true;
    }
    case 'all': {
      const { listed } = await listAll();
      const open = listed.filter((l) => CANCELLABLE.has(l.job.state));
      const picked = open.filter((l) => ofKind(l.job, cmd.of));
      if (!cmd.forced && cmd.of && !listed.some((l) => ofKind(l.job, cmd.of))) return false;
      if (!picked.length) {
        await reply(cmd.of ? `No ${cmd.of} jobs to cancel.` : 'Nothing to cancel.');
        return true;
      }
      confirms.set(ch, { picked, until: Date.now() + CONFIRM_MS });
      const names = picked.slice(0, 5).map((l) => title(l.job));
      const more = picked.length > 5 ? `, and ${picked.length - 5} more` : '';
      const n = picked.length === 1 ? 'this job' : `these ${picked.length} jobs`;
      await reply(`Cancel ${n}: ${names.join('; ')}${more}? Say yes to cancel.`);
      return true;
    }
    case 'act': {
      const last = listings.get(ch) ?? [];
      const ids = cmd.targets.filter((t) => !NUMBER.test(t));
      const found = ids.length ? (await listAll()).listed : [];
      const picked: Listed[] = [];
      const missing: string[] = [];
      for (const t of cmd.targets) {
        const hit = NUMBER.test(t) ? last[Number(t) - 1] : found.find((l) => l.job.id.toLowerCase() === t);
        if (hit) picked.push(hit);
        else missing.push(t);
      }
      if (!cmd.forced && missing.some((t) => !NUMBER.test(t))) return false; // not a job: something else they asked
      const lines: string[] = [];
      if (picked.length) lines.push(await actOn(picked, cmd.verb, by));
      if (missing.length) {
        lines.push(
          last.length
            ? `No job ${missing.join(', ')} in the last list: say jobs to see it again.`
            : 'Say jobs first, then use its numbers.',
        );
      }
      await reply(lines.join('\n'));
      return true;
    }
  }
}
