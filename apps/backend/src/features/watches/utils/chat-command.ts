// PR watches from chat: the owner's `watch <PR link> [4h]` (read by code, where they called the companion) asks their
// agent to watch the PR to production and check it there; the agent's notices about it come back here, posted
// where it was asked with the owner's buttons only (in the owner's own chat when that was T3, the hub or a chat the
// companion can't post in), and told to the PR's author in theirs. The agent owns every watch (the rest of this feature); the
// companion only starts them and carries their notices.
import { CallError, type Client } from '@agentlab/core';
import { buttonOf, partsOf } from '@agentlab/platform/auth/approval';
import { watchBridge, type Notice, type NoticeButton } from '@agentlab/core/watch';
import { prRef } from '@agentlab/core/pull-rules';
import type { Action as ChatAction, Button, PostOptions } from '@agentlab/platform/chat';
import { chat, ownerChat, send } from '@/features/channels/index.ts';
import { config, log } from '@/core/companion-config.ts';
import { conversations } from '@/features/conversations/index.ts';
import { bridgeClient as t3 } from '@/features/chats/index.ts';
import { buttons, save, state } from '@/features/tasks/index.ts';
import { errorText } from '@agentlab/platform/utils/text';
import { noticeCard, plain, type NoticeCard } from './notice-card.ts';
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

// What goes: a notice as its card, any other line as it is. Buttons go with the words, never in their place.
type Words = NoticeCard | string;
function dressed(words: Words, buttons: readonly Button[] = []): { title: string; post: PostOptions } {
  if (typeof words === 'string') return { title: plain(words), post: { md: words, buttons } };
  const { title, ...card } = words;
  return { title, post: { ...card, buttons } };
}

// A line of the watch's, posted and recorded: it answers in the thread the watch was asked in, read by everyone in it.
function say(
  channel: string,
  thread: string | null,
  words: Words,
  buttons?: readonly Button[],
): Promise<string | null> {
  return send({
    source: 'notice',
    to: chat.channelName(channel) || 'a thread',
    ...dressed(words, buttons),
    channel,
    thread,
    audience: 'thread',
  });
}

// Start the watch (several PRs: one batch, one Allow for them all), answered in the thread it was asked in (null: in the
// owner's own chat); its first notice follows right away.
export async function start(at: [string, string] | null, cmd: Command, by: string): Promise<void> {
  const answer = (text: string) => (at ? say(...at, text) : tellOwner(text));
  try {
    const called = at ? { companion: config.ID, app: chat.keyOf(at[0]), channel: at[0], thread: at[1] } : undefined;
    const hours = cmd.hours === undefined ? {} : { hours: cmd.hours };
    const [pr, ...more] = cmd.prs;
    if (pr && !more.length) {
      const r = await api().start({ pr, called, by, ...hours });
      if (r.again) {
        await answer(`Already watching ${r.repo}#${r.number}.`);
        return;
      }
    } else {
      const r = await api().startMany({ prs: cmd.prs, called, by, ...hours });
      const again = r.started.filter((s) => s.again).map((s) => `${s.repo}#${s.number}`);
      if (again.length) await answer(`Already watching ${again.join(', ')}.`);
      if (r.left.length) await answer(`Left out: ${r.left.map((l) => `${l.pr} (${l.why})`).join('; ')}`);
    }
  } catch (error) {
    const text =
      error instanceof CallError && error.status < 500 ? why(error) : `the agent didn't answer (${why(error)})`;
    await answer(`Couldn't watch that PR: ${text.slice(0, 200)}`);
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

// A line for the owner alone, in their own chat; false when it did not go.
async function tellOwner(words: Words, buttons: readonly Button[] = []): Promise<boolean> {
  const to = await conversations.aim(null, 'owner');
  if (!to.channel) return false;
  return Boolean(await send({ source: 'notice', to: 'you', ...dressed(words, buttons), ...to }));
}

const CANT_POST = /channel_not_found|not_in_channel|is_archived/;

// A notice for the owner: where its watch was asked, else (asked from T3 or the hub, or in a chat the companion can't post
// in) in their own chat. Null: it is another companion's, or on an app this one doesn't run.
async function posted(n: Notice): Promise<boolean | null> {
  if (!n.text) return true;
  const card = noticeCard(n, n.text, true);
  if (!n.called) return tellOwner(card, buttonsOf(n));
  const { companion, app, channel, thread } = n.called;
  if (companion !== config.ID || !chat.KEYS.includes(app)) return null;
  // asked first, so a chat it isn't in (the owner's with a colleague) is no failed message each time
  if (!(await chat.botIn(channel))) return tellOwner(card, buttonsOf(n));
  if (await say(channel, thread, noticeCard(n, n.text, ownerChat(channel)), buttonsOf(n))) return true;
  return CANT_POST.test(chat.lastError()) && tellOwner(card, buttonsOf(n));
}

// The PR's author hears how it goes in their own chat, when the hub links their GitHub login to a person there: not the
// owner, nor someone who reads it in the thread the watch was asked in.
async function tellAuthor(n: Notice): Promise<void> {
  const who = config.slackForGithub(n.author?.login);
  if (!n.author || !who || config.isOwner(who) || config.dryRun()) return;
  if (n.author.login.toLowerCase() === config.githubUser().trim().toLowerCase()) return;
  if (n.text && n.called?.thread && (await chat.wroteIn(n.called.channel, n.called.thread, who))) return;
  const card = noticeCard(n, n.author.text, false);
  try {
    const to = await conversations.aim(null, 'asker', { person: who, dm: true });
    await send({ source: 'notice', to: chat.name(who), ...dressed(card), ...to });
  } catch (error) {
    log.warn("the PR's author was not told:", n.id, why(error));
  }
}

function remember(said: ReadonlySet<string>): void {
  if (said.size) state.watch_posted = [...said];
  else delete state.watch_posted;
  save();
}

// The scheduler's run: post each waiting notice, then mark it taken. One that can't be posted stays for the next run; one
// posted while the agent couldn't be told (it restarts) is only marked by the next, never posted again.
export async function tick(): Promise<void> {
  let items: Notice[];
  try {
    items = (await api().notices({})).items;
  } catch (error) {
    if (!(await t3.restarting(error))) log.warn('watch notices not read:', why(error));
    return;
  }
  const waiting = new Set(items.map((n) => n.id));
  const before = state.watch_posted ?? [];
  const said = new Set(before.filter((id) => waiting.has(id)));
  if (said.size !== before.length) remember(said);
  for (const n of items) {
    const sent = said.has(n.id) || (await posted(n));
    if (sent === null) continue;
    if (!sent) {
      log.warn('watch notice not posted:', n.id, chat.lastError());
      continue;
    }
    if (!said.has(n.id)) remember(said.add(n.id));
    try {
      await api().taken({ id: n.id }); // before the author's: that one is never sent twice
    } catch (error) {
      if (!(await t3.restarting(error))) log.warn('watch notice not marked:', n.id, why(error));
      return;
    }
    said.delete(n.id);
    remember(said);
    await tellAuthor(n);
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
