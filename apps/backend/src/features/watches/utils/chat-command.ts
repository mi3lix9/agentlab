// PR watches from chat: the owner's `watch <PR link> [4h]` (read by code, where they called the companion) asks their
// agent to watch the PR to production and check it there; the agent's notices about it come back here, posted only
// where it was asked, with the owner's buttons only. The agent owns every watch (the rest of this feature); the
// companion only starts them and carries their notices.
import { CallError, type Client } from '@agentlab/core';
import { buttonOf, partsOf } from '@agentlab/platform/auth/approval';
import { watchBridge, type Notice, type NoticeButton } from '@agentlab/core/watch';
import { prRef } from '@agentlab/core/pull-rules';
import type { Action as ChatAction, Button } from '@agentlab/platform/chat';
import { chat, send } from '@/features/channels/index.ts';
import { config, log } from '@/core/companion-config.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import { buttons } from '@/features/tasks/index.ts';
import { errorText } from '@agentlab/platform/utils/text';
import { SECOND_MS } from '@agentlab/platform/utils/time';

export const NOTICES_EVERY_MS = 20 * SECOND_MS; // between looks for the agent's watch notices

type Calls = Client<typeof watchBridge>;
let calls: Calls | null = null;

function api(): Calls {
  calls ??= t3.agentClient(watchBridge, { timeoutMs: 30_000 });
  return calls;
}

// Tests talk to a fake agent.
export function useCalls(c: Calls | null): void {
  calls = c;
}

export interface Command {
  prs: string[];
  hours: number | undefined;
}

const WATCH = /^watch\s+(.+?)(?:\s+(?:for\s+)?(\d{1,2}(?:\.\d)?)\s*(?:h|hrs?|hours?))?[.!]?$/i;
const BARE = /^#(\d+)$/;

// `watch <PR link or owner/repo#N> ... [4h]` in the owner's words, else null (anything else is asked of the
// companion). A bare #N takes the repo of the first full reference beside it.
export function parse(words: string): Command | null {
  const m = WATCH.exec(words.trim());
  if (!m?.[1]) return null;
  const tokens = m[1].split(/\s+/).map((t) => t.replace(/^<|>$/g, '').split('|')[0] ?? '');
  const repo = tokens.map((t) => prRef(t)?.repo).find(Boolean);
  const prs: string[] = [];
  for (const t of tokens) {
    const bare = BARE.exec(t)?.[1];
    if (bare && repo) prs.push(`${repo}#${bare}`);
    else if (prRef(t)) prs.push(t);
    else return null;
  }
  return { prs, hours: m[2] ? Number(m[2]) : undefined };
}

function why(error: unknown): string {
  return errorText(error);
}

// A line of the watch's, posted and recorded: it answers in the thread the watch was asked in, read by everyone in it.
function say(
  channel: string,
  thread: string | null,
  text: string,
  buttons?: readonly Button[],
): Promise<string | null> {
  return send({
    source: 'notice',
    to: chat.channelName(channel) || 'a thread',
    title: text.slice(0, 200),
    text,
    channel,
    thread,
    audience: 'thread',
    ...(buttons ? { post: { buttons } } : {}),
  });
}

// Start the watch (several PRs: one batch, one Allow for them all), answered in the thread it was asked in; its first
// notice follows right away.
export async function start(channel: string, thread: string, cmd: Command, by: string): Promise<void> {
  try {
    const called = { companion: config.ID, app: chat.keyOf(channel), channel, thread };
    const hours = cmd.hours === undefined ? {} : { hours: cmd.hours };
    const [pr, ...more] = cmd.prs;
    if (pr && !more.length) {
      const r = await api().start({ pr, called, by, ...hours });
      if (r.again) {
        await say(channel, thread, `Already watching ${r.repo}#${r.number}.`);
        return;
      }
    } else {
      const r = await api().startMany({ prs: cmd.prs, called, by, ...hours });
      const again = r.started.filter((s) => s.again).map((s) => `${s.repo}#${s.number}`);
      if (again.length) await say(channel, thread, `Already watching ${again.join(', ')}.`);
      if (r.left.length) await say(channel, thread, `Left out: ${r.left.map((l) => `${l.pr} (${l.why})`).join('; ')}`);
    }
  } catch (error) {
    const text =
      error instanceof CallError && error.status < 500 ? why(error) : `the agent didn't answer (${why(error)})`;
    await say(channel, thread, `Couldn't watch that PR: ${text.slice(0, 200)}`);
    return;
  }
  await tick();
}

function buttonsOf(n: Notice): Button[] {
  return n.buttons.map((b: NoticeButton) => [
    `watch_${b.action}`,
    b.label,
    buttonOf({ id: n.watch, action: b.action, hit: b.hit, seen: b.seen }).value, // what it shows, for its approval
    b.action === 'merge' || b.action === 'confirm' ? 'primary' : b.action === 'stop' ? 'danger' : null,
  ]);
}

// Where a notice goes: where its watch was asked, when that was this companion on one of its apps; else it's left for
// the companion it was asked of. A watch asked from T3 or the hub has no notices here: it reports on the hub.
function placeOf(n: Notice): [string, string | null] | null {
  if (!n.called || n.called.companion !== config.ID || !chat.KEYS.includes(n.called.app)) return null;
  return [n.called.channel, n.called.thread];
}

// The scheduler's run: post each waiting notice, then mark it taken. One that can't be posted stays for the next run.
export async function tick(): Promise<void> {
  let items: Notice[];
  try {
    items = (await api().notices({})).items;
  } catch (error) {
    if (!(await t3.restarting(error))) log.warn('watch notices not read:', why(error));
    return;
  }
  for (const n of items) {
    const at = placeOf(n);
    if (at === null) continue;
    const sent = await say(at[0], at[1], n.text, buttonsOf(n));
    if (!sent) {
      log.warn('watch notice not posted:', n.id, chat.lastError());
      continue;
    }
    await api().taken({ id: n.id });
  }
}

type Action = NoticeButton['action'] | 'undo';

const DONE: Record<Action, string> = {
  merge: 'Merging the fix',
  decline: 'Left the fix unmerged',
  confirm: 'Allowed: watching it to production',
  stop: 'Stopped watching',
  undo: 'Undone: nothing was merged',
};

// The owner pressed a notice's button: relayed to the agent (which refuses a second press), its answer said below.
// Allow, Merge and Undo carry the approval their channels service signed for that press, as it came (or why it
// couldn't sign it, said at once). A merge waits 6 s on the agent, so its answer carries an Undo (its own press,
// signed again).
export async function pressed(
  a: Pick<ChatAction, 'action' | 'value' | 'channel' | 'thread' | 'approval' | 'unsigned'>,
) {
  const action = a.action.replace(/^watch_/, '') as Action;
  const { id, hit } = partsOf(a.value);
  const by = `the owner in ${chat.appName(a.channel)}`;
  const approval = a.approval ?? '';
  if (a.unsigned && (action === 'merge' || action === 'undo' || action === 'confirm')) {
    await say(a.channel, a.thread, `Couldn't do that: ${a.unsigned.slice(0, 200)}.`);
    return;
  }
  const input =
    action === 'merge' || action === 'undo'
      ? { id, action, hit, by, approval }
      : action === 'decline'
        ? { id, action, hit, by }
        : action === 'confirm'
          ? { id, action, by, approval }
          : hit === 'all'
            ? { id, action, all: true, by }
            : { id, action, by };
  let line: string;
  let undo: Button[] = [];
  try {
    line = (await api().act(input)).message || DONE[action];
    if (action === 'merge') undo = [['watch_undo', 'Undo', a.value, null]];
  } catch (error) {
    line = `Couldn't do that: ${why(error).slice(0, 200)}`;
  }
  await say(a.channel, a.thread, line, undo);
}

export function register(): void {
  chat.onAction(/watch_(merge|decline|confirm|stop|undo)/, buttons.ownerOnly(pressed));
}
