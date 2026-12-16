// A pull request's author stopping, pausing or resuming the companion's reviews of their own pull requests: "cancel the
// last 2 reviews", "pause your reviews of my PRs". Whatever route their message took (a direct message, a tag, a thread, or
// the one vacation mode takes), one quick-tier call tells such a request from anything else, and code does the rest: only
// PRs whose GitHub author is paired with the sender (the hub's GitHub people) are touched, a running review stops as the
// owner's Stop does (tasks.stopByOwner), a queued one leaves its queue (join.dropQueued), and a pause (pause.ts) turns
// down colleagues' asks for the PR's review until the author resumes it.
import type { OpenPull } from '@agentlab/platform/companion';
import { briefs } from '@/features/briefs/index.ts';
import { chat } from '@/features/channels/index.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import { z } from 'zod';
import { notStarted, run } from './batch.ts';
import { COMP, config, log, machine, state, taskOf, tasks } from './host.ts';
import { dropQueued } from './join.ts';
import { isPaused, pause, resume } from './pause.ts';
import { short } from './read.ts';
import type { ReviewEntry } from './shapes.ts';

const Said = z.object({
  action: z.enum(['none', 'stop', 'pause', 'resume']),
  which: z.enum(['recent', 'all', 'named', 'unclear']).default('recent'),
  count: z.number().int().min(1).max(50).optional(),
  numbers: z.array(z.number().int()).default([]),
  others: z.boolean().default(false),
});
type Said = z.infer<typeof Said>;

// What the sender is told, in markdown and plain, and the PRs it concerned.
export interface Controlled {
  md: string;
  plain: string;
  stopped: string[];
  paused: string[];
}

// The open PRs written by the people this chat user is paired with.
function ownPulls(user: string): OpenPull[] {
  return (state.pulls ?? []).filter((p) => config.slackForGithub(p.author) === user);
}

// Could this sender be asking about their own pull requests (they have one open)? The only check before the model call.
export function ownsPulls(user: string | null | undefined): boolean {
  return Boolean(user) && ownPulls(String(user)).length > 0;
}

// The review of each of these PRs that is running or queued, oldest first.
function active(own: readonly OpenPull[]): ReviewEntry[] {
  const ids = new Set(own.map((p) => p.id));
  return run().filter((e) => ids.has(e.id ?? '') && (notStarted(e) || e.state === 'reviewing'));
}

// The model's answer: one JSON object somewhere in its words; null when there is none or it is not the shape.
function parse(answer: string): Said | null {
  const open = answer.indexOf('{');
  const close = answer.lastIndexOf('}');
  if (open < 0 || close <= open) return null;
  try {
    const found = Said.safeParse(JSON.parse(answer.slice(open, close + 1)));
    return found.success ? found.data : null;
  } catch {
    return null;
  }
}

// Stop one review through the path the owner's Stop uses; '' when it stopped, else why not.
async function stop(e: ReviewEntry, by: string): Promise<string> {
  const task = taskOf(e.task ?? '');
  if (task && machine.running(task)) return tasks.stopByOwner(task, by);
  if (notStarted(e) && (await dropQueued(e, `${by} stopped it`, by))) return '';
  return 'it is starting just now, ask again in a minute';
}

const link = (e: ReviewEntry): string => `[${short(e.id ?? '')}](${e.url})`;
const plainOf = (md: string): string => md.replace(/\[([^\]]+)\]\([^)]*\)/g, '$1');
const and = (parts: readonly string[]): string =>
  parts.length > 1 ? `${parts.slice(0, -1).join(', ')} and ${parts.at(-1)}` : (parts[0] ?? '');
const reply = (md: string, stopped: string[] = [], paused: string[] = []): Controlled => ({
  md,
  plain: plainOf(md),
  stopped,
  paused,
});

// If this message from `user` asks to stop or pause the reviews of their own pull requests, do it and say what was done;
// null when it asks no such thing (or the model could not say), so its route goes on as it would.
export async function control(user: string, text: string): Promise<Controlled | null> {
  const own = ownPulls(user);
  const words = text.trim();
  if (!own.length || !words) return null;
  const now = active(own);
  const name = own[0]?.author ?? 'someone'; // their GitHub login: all the prompt needs to call them
  const going = new Set(now.map((e) => e.id ?? ''));
  const pulls = own.map((p) => ({ number: p.number, title: p.title, going: going.has(p.id) }));
  const res = await t3.triage(briefs.reviewControl(name, pulls, words), 'quick', 'lowest');
  const said = res.ok ? parse(res.text) : null;
  if (!said || said.action === 'none') return null;
  const by = chat.name(user) === user ? name : chat.name(user); // how a stop is told: their name in the chat, else their GitHub login
  if (said.action === 'resume') {
    const lifted = own.filter((p) => isPaused(p.id)).map((p) => p.id);
    resume(lifted);
    log.info(`review control by ${user}: resume`, lifted);
    if (lifted.length) COMP.event('settings', `${by} turned reviews of their pull requests back on`, {});
    return reply(
      lifted.length
        ? 'Reviews of your pull requests are on again. Send me a link when you want one.'
        : 'None of your pull requests has its reviews paused.',
    );
  }
  const mine = new Set(own.map((p) => p.number));
  const foreign = said.others || said.numbers.some((n) => !mine.has(n));
  const named = said.numbers.filter((n) => mine.has(n));
  let targets: ReviewEntry[];
  if (said.which === 'all') targets = now;
  else if (said.which === 'named') targets = now.filter((e) => named.includes(Number(e.id?.split('#')[1])));
  else if (said.which === 'recent') targets = now.slice(-(said.count ?? 1));
  else targets = now.length === 1 ? now : [];
  if (said.which === 'unclear' && now.length > 1 && said.action === 'stop') {
    const list = and(now.map(link));
    return reply(
      `Which of your reviews? ${list} are running or waiting. Say "stop #<number>" or "stop all my reviews".`,
    );
  }
  const lines: string[] = [];
  const stopped: string[] = [];
  const failed: string[] = [];
  for (const e of targets) {
    const why = await stop(e, by);
    if (why) failed.push(`${link(e)} (${why})`);
    else stopped.push(e.id ?? '');
  }
  const done = targets.filter((e) => stopped.includes(e.id ?? ''));
  if (done.length) lines.push(`Stopped the review${done.length > 1 ? 's' : ''} of ${and(done.map(link))}.`);
  if (failed.length) lines.push(`Couldn't stop ${and(failed)}.`);
  const onlyForeign = said.which === 'named' && !named.length;
  if (said.action === 'stop' && !targets.length && !onlyForeign) {
    lines.push('None of your pull requests is being reviewed or waiting for a review right now.');
  }
  const held =
    said.action === 'pause'
      ? (said.which === 'named' ? own.filter((p) => named.includes(p.number)) : own).map((p) => p.id)
      : [];
  if (held.length) {
    pause(held);
    lines.push(
      `Paused: I won't review ${held.length > 1 ? 'those' : 'it'} for anyone who asks until you say "resume reviews".`,
    );
  }
  if (foreign) lines.push("I only stop reviews of your own pull requests; for someone else's, ask its author.");
  const out = reply(lines.join(' '), stopped, held);
  log.info(`review control by ${user}: ${said.action} ${said.which}`, stopped, held);
  if (stopped.length || held.length) {
    COMP.event('stopped', `${by} asked to ${said.action} reviews of their pull requests`, {
      detail: out.plain.slice(0, 300),
    });
  }
  return out;
}
