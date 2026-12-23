// The gate: the agent never sends anything itself. It writes items to outbox/<task>/send.json; each pass they are
// checked here and recorded in the ledger (ledger.ts), and each recorded item is a `deliver` job on the outbox queue
// that hands it to the one module acting on its type, so a chat app that is down is retried, never skipped. What
// became of each one is written back to outbox/<task>/receipts.json (ledger.receipts).
//
// send.json: one item or a list. Every item names its "type" (gate.ITEM_TYPES, or a synonym of the same meaning in
// gate.TYPE_ALIASES), and a message its "to"; the one default is the owner's own task's thread, for a message with no
// "to":
//   {"type": "message", "to": "<who>", "text": "...", "files": [...], "poll": {...}}
//        to: the colleague's or requester's name | "owner" | "thread" (gate.THREAD_WORDS) | "#channel" | a person's
//        name, id, @mention or email | [those] | "private" (a guest mention only: the conversation moves to a new thread in the asker's DM,
//        tasks.moveToPrivate)
//        public: true, with "to": "thread", in a turn someone other than the owner started in a thread others read while the
//        owner follows the work privately: the reply is for everyone there (without it "thread" is refused, unmarkedPublic)
//        thread: a channel message replies inside a thread there: "<link to a message in it>" (then "to" may be left
//        out: the link's channel) or the thread's ts (with "#channel" as "to")
//   {"type": "edit", "id": "<a message's id from receipts.json>", "text": "<the complete new text>"}
//   {"type": "delete", "id": "<a message's id from receipts.json>"}       takes back a message it sent
//        asked, on a message, an edit, a delete or a poll_change, in a turn the owner typed in T3: their exact words that
//        ask for it. Without them it waits for the owner's yes in their private chat (gate.quotes, NOT_ASKED)
//   {"type": "approval", "action": "...", "details": "...", "reply": "<errands: for the requester once done>",
//    "files": [...]}
//   {"type": "withdraw", "why": "..."}                       takes back the approval waiting
//   {"type": "credential", "for", "service", "url", "username", "password", "note"}
//   {"type": "poll_change", "poll": "<id>", ...the fields that change}
//   {"type": "review", "prs": ["<pull request or stack links>"]}  hands them to the review queue (reviews.fromTask)
//   {"type": "escalate", "why": "..."}                      a chat on the standard model hands on (tasks.escalate)
//   {"type": "no_action", "why": "..."}                     nothing to do or to say this turn (an errand: nothing for the agent to do)
//   {"type": "fetch", "file": "<id or link>"}              a file found by search or history into the outbox folder
// review.json is a PR review's own hand-over (features/reviews).
import { basename, join } from 'node:path';
import { handleOf } from '@agentlab/core/docket-rules';
import { CAPTION_MAX, chars, MESSAGE_MAX } from '@agentlab/platform/chat/text';
import { handle } from '@agentlab/platform/queue';
import { isRecord, pyStr as str } from '@agentlab/platform/utils/json';
import type { Job } from 'bullmq';
import { Effect } from 'effect';
import { useService } from '@/core/companion-runtime.ts';
import { pathExists } from '@/core/files.ts';
import { chat, send, sentError } from '@/features/channels/index.ts';
import { conversations } from '@/features/conversations/index.ts';
import { reviewing as reviews } from '@/features/reviews/index.ts';
import {
  attachments,
  jobs,
  ledger,
  machine,
  store,
  tasking as tasks,
  type Item,
  type ItemData,
  type Json,
  type Place,
  type Task,
} from '@/features/tasks/index.ts';
import { OutboxJobs } from '@/features/outbox/jobs.ts';
import { OutboxService } from '@/features/outbox/service.ts';
import { fetchFor } from './fetch.ts';
import type { DeliverData } from './deliver.ts';
import * as gate from './gate.ts';
import {
  cases,
  config,
  errands,
  log,
  owner,
  polls,
  posts,
  vacationDigest,
  vacationReply,
  vacationTeam,
} from './host.ts';

const deliver = () => useService(OutboxJobs, (j) => Effect.succeed(j));

// The folder of the agent's outboxes, one per task.
export const outboxFolder = (): string => join(config.FILES, 'outbox');
const CHANNEL_ID = /^[CG][A-Z0-9]{6,}$/;

// Kinds whose item, once recorded, is acted on by a deliver job; the others act at once (withdraw, credential, fetch and
// escalate leave no item to key a job on, and a credential's password never goes into job data).
const DELIVERED: ReadonlySet<string> = new Set(['message', 'edit', 'approval', 'poll_change', 'review']);

export async function tick(task: Task): Promise<void> {
  if (!task.outbox) return;
  const box = join(outboxFolder(), task.outbox);
  // asked before the items are taken: with T3 away they stay for the next pass
  const typed = pathExists(join(box, 'send.json')) ? await tasks.typedInT3(task) : null;
  const written = useService(OutboxService, (s) => s.items(box));
  // the team look's messages to one teammate go as one: a teammate gets one a day
  const raw = vacationTeam.isTeam(task)
    ? vacationTeam.batch(written, (one) => gate.itemType(one)[0] === 'message')
    : written;
  for (const [i, one] of raw.entries()) {
    try {
      await take(task, box, one, typed);
    } catch (error) {
      useService(OutboxService, (s) => s.putBack(box, raw.slice(i)));
      throw error;
    }
  }
  if (!Object.keys(store.reviewOf(task)).length) return;
  const code = useService(OutboxService, (s) => s.code(box));
  const r = useService(OutboxService, (s) => s.review(box));
  if (isRecord(r)) reviews.handOver(task, box, r);
  else if (isRecord(code)) reviews.handCode(task, box, code);
}

// Is `low` (a lowercase "to") this user's name, as the agent was told it: the saved name, or "a contact with no saved name".
function named(low: string, user: string): boolean {
  return [chat.name(user), chat.nameForAgent(user)].some((n) => n.toLowerCase() === low);
}

// Why a "to" naming the channel of a case's own conversation is refused, '' when it is fine: the channel is the thread's
// channel, so it would post where everyone reads and skip the "thread" rules (a private case's thread is refused, a
// public reply must say "public": true), and the owner's preview with them.
function ownChannelRefused(task: Task, to: string): string {
  const p = machine.party(task);
  if (p.kind === 'owner' || !task.case) return '';
  const ch = to.replace(/^<?#+/, '').replace(/>$/, '');
  const own = ch === task.channel || chat.channels().some((c) => c.id === task.channel && c.name === ch);
  if (!own) return '';
  const who = chat.name(p.user);
  return machine.caseMode(task) === 'private'
    ? `${to} is ${who}'s channel here, and its thread is theirs: write their name as "to"`
    : `${to} is the channel of ${who}'s thread: write "thread" with "public": true to reply there for everyone`;
}

// [target, label, problem] for a message's "to"; the target is one of the ledger's `to` values.
export function resolve(task: Task, to: unknown): [string, string, string] {
  // vacation mode's team look writes to the teammates it was given, and to the owner's digest
  if (vacationTeam.isTeam(task)) {
    const [id, label, problem] = vacationTeam.resolve(to);
    return [problem ? '' : id === 'report' ? 'report' : 'teammate', label, problem];
  }
  // the turn that writes the owner's digest sends one message, to the digest
  if (vacationDigest.isDigest(task)) {
    const ok = str(to).trim().toLowerCase() === 'digest';
    return ok ? ['digest', 'the digest', ''] : ['', '', '"to" is "digest" here: this turn writes the digest'];
  }
  const p = machine.party(task);
  if (Array.isArray(to)) {
    const names = to.map((x) => str(x).trim()).filter(Boolean);
    return names.length ? ['people', names.join(', '), ''] : ['', '', '"to" is an empty list'];
  }
  let t = str(to).trim();
  if (!t && p.kind === 'owner') t = 'thread'; // the owner's own task: its thread is where the reply goes anyway
  if (!t) return ['', '', `${gate.TO_HELP}; it is required`];
  const low = handleOf(t);
  if (low === 'owner' || named(low, owner())) {
    // a private chat between two other people is not the owner's to follow: no thread of it opens in their DM
    if (p.kind !== 'owner' && chat.guestPrivate(task.channel)) {
      const who = chat.name(owner());
      return [
        '',
        '',
        `${who} does not follow this private chat, so nothing is written to them from it: send an "approval"`,
      ];
    }
    return ['owner', chat.name(owner()), ''];
  }
  if (p.kind === 'colleague' && (low === 'colleague' || named(low, p.user))) {
    return ['colleague', chat.name(p.user), ''];
  }
  if (p.kind === 'errand' && (low === 'requester' || named(low, p.user))) {
    return ['requester', chat.name(p.user), ''];
  }
  // a case that answers a vacation-mode sender: that sender's name (or "requester" when there is one) is theirs
  const asker = vacationReply.askerNamed(task, t);
  if (asker) return ['requester', chat.name(asker), ''];
  if (low === 'private' || low === 'dm') {
    if (conversations.placeOf(task) !== 'asker')
      return ['', '', '"private" only moves a guest mention into a DM; this conversation is not one'];
    return ['private', chat.name(p.user), ''];
  }
  if (gate.THREAD_WORDS.includes(low)) {
    if (p.kind === 'colleague' && machine.caseMode(task) === 'private') {
      return ['', '', `"thread" is ${chat.name(p.user)}'s thread here: write their name as "to"`];
    }
    return ['thread', 'this thread', ''];
  }
  if (t.startsWith('#') || CHANNEL_ID.test(t) || chat.channels().some((c) => c.id === t)) {
    const own = ownChannelRefused(task, t);
    if (own) return ['', '', own];
    return ['channel', t.startsWith('#') ? t : chat.channelRef(t), ''];
  }
  return ['people', t, ''];
}

// Why a "thread" message is refused, '' when it is fine: in a turn someone other than the owner started, in a thread others
// read while the owner follows the work privately, "thread" is a public reply and must say so with "public": true, so a
// note for the owner never rides on it.
function unmarkedPublic(task: Task, target: string, raw: Json): string {
  const turn = machine.turn(task);
  if (target !== 'thread' || turn.by !== 'colleague' || raw['public'] === true) return '';
  if (!tasks.publicThread(task, turn.place)) return '';
  const who = turn.who ? chat.name(turn.who) : 'someone';
  return (
    `"thread" here is the public thread where ${who} asked, read by everyone in it: add "public": true to post a reply` +
    ` there for everyone, write "owner" for a note to ${chat.name(owner())}, or ${who}'s name for ${who}`
  );
}

// [app, ''] for a message's "on" (the chat app its people are on: one the companion is connected to), ['', ''] when it
// names none, or ['', how to fix it].
function appOn(raw: unknown): [string, string] {
  if (raw === undefined || raw === null || str(raw).trim() === '') return ['', ''];
  const app = chat.appNamed(str(raw));
  const connected = chat.apps();
  if (app && connected.includes(app)) return [app, ''];
  const have = connected.map((a) => chat.appLabel(a)).join(', ');
  return ['', `"on" "${str(raw).slice(0, 40)}" is not a chat app ${config.NAME} is connected to (it has ${have})`];
}

// "on" goes with people only: a thread, the owner and a channel have no other app to be on.
function onOnly(raw: unknown): string {
  return raw === undefined || raw === null || str(raw).trim() === ''
    ? ''
    : '"on" goes with a person\'s name, id, @mention or email as "to"; "thread", "owner" and a channel are where they are';
}

interface ThreadNamed {
  channel: string; // the channel of a message link, '' for a bare ts (it is in the channel "to" names)
  thread: string;
}

// [what a message's "thread" names, ''] (a message link of a chat app, or the thread's ts), [null, ''] when it names
// none, or [null, why] for a link that is none of ours.
function threadOf(raw: unknown): [ThreadNamed | null, string] {
  const said = str(raw).trim();
  if (!said) return [null, ''];
  if (!/^<?https?:\/\//.test(said)) return [{ channel: '', thread: said }, ''];
  const at = chat.messageAt(said);
  if (!at) return [null, `"thread" is not a link to a message in a chat app ${config.NAME} is connected to`];
  return [{ channel: at[0], thread: at[2] }, ''];
}

// The place a "thread" or "owner" message of the turn is posted in: a tag in the thread a case came from is answered
// there, one in the task's own thread in the owner's DM there.
function placeHere(task: Task): Place {
  const place = machine.place(task);
  if (place === 'source' && task.source_ch && task.source_thread) return 'source';
  return place === 'owner_dm' && task.owner_dm ? 'owner_dm' : 'thread';
}

// Does what goes to `target` reach anyone but the owner?
function readByOthers(task: Task, target: string): boolean {
  if (target === 'thread') return !tasks.readByOwnerAlone(task, placeHere(task));
  return !['', 'owner', 'report', 'digest'].includes(target);
}

// One item from the agent: checked and recorded; a recorded one goes on as a deliver job. `typed`: the owner's words when
// they started the turn in T3 (tasks.typedInT3): what others would read then waits for them unless it quotes those words.
export async function take(task: Task, box: string, raw: unknown, typed: string | null = null): Promise<void> {
  if (!isRecord(raw)) {
    ledger.add(task, 'message', 'refused', { note: 'an item must be a JSON object' });
    return;
  }
  const [kind, problem] = gate.itemType(raw);
  if (problem) {
    ledger.add(task, 'message', 'refused', { text: str(raw['text']).slice(0, 300), note: problem });
    return;
  }
  if (kind === 'withdraw') {
    await errands.withdraw(task, str(raw['why']).trim().slice(0, 300));
    return;
  }
  if (kind === 'credential') {
    await errands.askCredential(task, raw);
    return;
  }
  if (kind === 'fetch') {
    await fetchFor(task, box, raw);
    return;
  }
  if (kind === 'escalate') {
    await tasks.escalate(task, str(raw['why']).trim().slice(0, 200));
    return;
  }
  if (kind === 'no_action') {
    ledger.add(task, 'final', 'silent', { to: machine.finalGoesTo(task), text: str(raw['why']).trim().slice(0, 200) });
    return;
  }
  const it = record(task, box, kind, raw, typed !== null && !gate.quotes(typed, raw['asked']));
  if (it && DELIVERED.has(it.kind) && it.state === 'received') await enqueue(task, it);
}

// The item in the ledger, refused at once when it can't go; null for a kind this does not record. `unasked`: the owner
// started the turn in T3 and the item quotes nothing of theirs that asks for it.
function record(task: Task, box: string, kind: string, raw: Record<string, unknown>, unasked: boolean): Item | null {
  if (kind === 'review') {
    const links = raw['prs'];
    return ledger.add(task, 'review', null, { text: Array.isArray(links) ? links.map(str).join(' ') : str(links) });
  }
  const text = str(raw['text']).trim().slice(0, MESSAGE_MAX); // a reply no longer comes from the unbounded final message
  const files = (Array.isArray(raw['files']) ? raw['files'] : [])
    .map(str)
    .filter((f) => f.trim())
    .map((f) => basename(f));
  if (kind === 'message') {
    const [thread, threadProblem] = threadOf(raw['thread']);
    // a link to a message in a channel is the channel too, when "to" names none
    const unnamed = !Array.isArray(raw['to']) && str(raw['to']).trim() === '';
    const [target, label, toProblem] = resolve(task, thread?.channel && unnamed ? thread.channel : raw['to']);
    const [app, onProblem] = target === 'people' ? appOn(raw['on']) : ['', onOnly(raw['on'])];
    const inChannel = target === 'channel';
    const threadHere =
      !thread || inChannel
        ? ''
        : thread.channel && unnamed
          ? `that link is not a message in a channel ${config.NAME} can post in`
          : '"thread" goes only with a channel as "to" (or leave "to" out when "thread" is a link to a message in one)';
    const holds = unasked && readByOthers(task, target);
    // a teammate's nudge and a move to a private chat have no card to wait on
    const noCard = holds && (target === 'teammate' || target === 'private') ? gate.NOT_ASKED : '';
    const problem =
      toProblem || unmarkedPublic(task, target, raw) || onProblem || threadProblem || threadHere || noCard;
    const fields: ItemData = { to: target, label, text, files };
    if (thread && inChannel)
      fields.post = { thread: thread.thread, ...(thread.channel ? { channel: thread.channel } : {}) };
    if (target === 'requester') {
      const asker = vacationReply.askerNamed(task, str(raw['to']));
      if (asker) fields.asker = asker;
    }
    if (isRecord(raw['poll'])) fields.poll = raw['poll'];
    // vacation mode's call on a reply to the sender, and why (a task that is not vacation mode's never reads them)
    if (raw['safe'] === true || raw['safe'] === false) fields.safe = raw['safe'];
    if (raw['approve'] === true || holds) fields.approve = true;
    if (holds) fields.note = gate.NOT_ASKED;
    if (typeof raw['details'] === 'string' && raw['details'].trim())
      fields.details = raw['details'].trim().slice(0, 300);
    if (target === 'teammate') fields.nudge = vacationTeam.nudgeOf(raw, vacationTeam.resolve(raw['to'])[0]);
    if (raw['to'] !== undefined && raw['to'] !== null) fields.raw_to = raw['to'] as ItemData['raw_to'];
    // the post is built when the message is checked (posts.offer); until then it holds the app the agent named
    if (app) fields.post = { app };
    const it = ledger.add(task, 'message', null, fields);
    attachments.check(it, box); // each file ready or held, from here on
    if (problem || (!text && !files.length && !raw['poll'])) {
      ledger.move(task, it, 'refused', problem || 'it has no text and no files');
    }
    return it;
  }
  if (kind === 'edit') {
    return ledger.add(task, 'edit', null, { ref: refOf(raw), text, files, ...(unasked ? HELD : {}) });
  }
  if (kind === 'delete') {
    // the owner's to ask for: in anyone else's turn it waits for them too
    const theirs = unasked || !['owner', 't3'].includes(machine.turn(task).by ?? '');
    return ledger.add(task, 'edit', null, { ref: refOf(raw), change: { delete: true }, ...(theirs ? HELD : {}) });
  }
  if (kind === 'approval') {
    const it = ledger.add(task, 'approval', null, {
      action: str(raw['action']).trim().slice(0, 500),
      details: str(raw['details']).trim().slice(0, 3000),
      reply: str(raw['reply']).trim().slice(0, 3000),
      text,
      files,
    });
    if (!it.action) ledger.move(task, it, 'refused', 'an approval needs an "action"');
    return it;
  }
  if (kind === 'poll_change') {
    const it = ledger.add(task, 'poll_change', null, { ref: str(raw['poll']), change: raw, text, files });
    if (unasked) ledger.move(task, it, 'refused', gate.NOT_ASKED);
    return it;
  }
  return null;
}

const HELD: ItemData = { approve: true, note: gate.NOT_ASKED };

// The message an edit or a deletion names, by its id in receipts.json.
const refOf = (raw: Record<string, unknown>): string => str(raw['id']).trim().replace(/^#+/, '');

// --- the deliver job: one recorded item acted on --------------------------------------------------------------------

async function enqueue(task: Task, it: Item): Promise<void> {
  const k = store.keyOf(task);
  const { job, idOf } = deliver();
  await jobs.enqueue(job, { task: k, item: it.id }, { jobId: idOf(k, it.id) });
}

const serial = new Map<string, Promise<unknown>>();

// A task's items go in the order the agent wrote them: each waits for the one before it here.
async function inOrder(k: string, fn: () => Promise<void>): Promise<void> {
  const mine = (serial.get(k) ?? Promise.resolve()).catch(() => undefined).then(fn);
  const tail = mine.catch(() => undefined);
  serial.set(k, tail);
  try {
    await mine;
  } finally {
    if (serial.get(k) === tail) serial.delete(k);
  }
}

async function runDeliver(d: DeliverData, job: Job): Promise<void> {
  const task = store.taskOf(d.task);
  const it = task ? ledger.get(task, d.item) : undefined;
  if (!task || it?.state !== 'received') return; // gone, or already acted on: never twice
  const box = join(outboxFolder(), task.outbox);
  try {
    await act(task, box, it);
  } catch (error) {
    // act() may have moved the item before it failed
    if (job.attemptsMade + 1 >= (job.opts.attempts ?? 1) && (it.state as string) === 'received') {
      ledger.move(task, it, 'failed', (error instanceof Error ? error.message : str(error)).slice(0, 300));
    }
    throw error;
  }
}

// A deliver job of the task still waiting, retrying or running: its turn's last words wait for it, so the chat reads
// in the order the agent wrote (Python sent the items in the same pass, before it looked at the turn).
export async function delivering(task: Task): Promise<boolean> {
  if (!jobs.queues().length) return false; // inline: delivered already
  const k = store.keyOf(task);
  const { queue, idOf } = deliver();
  for (const it of ledger.items(task)) {
    if (!DELIVERED.has(it.kind) || it.state !== 'received') continue;
    const st = await jobs.queue(queue).getJobState(idOf(k, it.id));
    if (st !== 'completed' && st !== 'failed' && st !== 'unknown') return true;
  }
  return false;
}

// What the outbox adds to the companion when it starts: the deliver job's worker, and the hold that keeps a turn's last
// words behind the items the agent wrote before them.
export function register(): void {
  jobs.register(handle(deliver().job, (d, job) => inOrder(d.task, () => runDeliver(d, job))));
  tasks.holdTurnEnd(delivering);
}

// A recorded item to the module that acts on its kind.
async function act(task: Task, box: string, it: Item): Promise<void> {
  if (it.kind === 'message') {
    await message(task, it);
  } else if (it.kind === 'edit') {
    await posts.offer(task, it);
  } else if (it.kind === 'approval') {
    await errands.askApproval(task, it, box);
  } else if (it.kind === 'review') {
    const [queued, problems] = await reviews.fromTask(task, (it.text ?? '').split(' ').filter(Boolean));
    ledger.move(task, it, queued.length ? 'applied' : 'refused', problems.join('; ').slice(0, 300));
  } else if (it.kind === 'poll_change') {
    const problem = await polls.change(it.change ?? {}, task);
    ledger.move(task, it, problem ? 'refused' : 'applied', problem);
  }
}

// A checked message (its attachments ready or held) to the module that sends it to its "to".
async function message(task: Task, it: Item): Promise<void> {
  const to = it.to ?? '';
  if (it.approve && (to === 'colleague' || (to === 'thread' && readByOthers(task, to)))) {
    const there =
      to === 'thread'
        ? await conversations.aim(task, 'thread', { at: placeHere(task) })
        : await conversations.aim(task, 'asker', { at: 'thread' });
    await posts.hold(task, it, there);
  } else if (to === 'colleague') {
    await cases.deliver(task, it);
  } else if (to === 'teammate') {
    await vacationTeam.deliver(task, it);
  } else if (to === 'report') {
    vacationTeam.reported(task, it);
  } else if (to === 'digest') {
    await vacationDigest.deliver(task, it);
  } else if (to === 'owner' || to === 'thread') {
    // "owner": the owner's own ask in a group has its thread in their private chat, not the group
    const where =
      to === 'owner'
        ? await conversations.aim(task, 'owner')
        : await conversations.aim(task, 'thread', { at: placeHere(task) });
    const held = attachments.held(it);
    const text = it.text ?? '';
    const md = text + (held ? `\n:no_entry: Held back: ${held}` : '');
    const files = attachments.ready(it).length > 0;
    const apart = files && chars(md) > CAPTION_MAX; // too long for a caption: it goes as messages first, then the files
    const posts = Boolean(md) && (!files || apart); // else the files carry the words as their caption
    let cut = '';
    const ts = await send({
      source: 'message',
      task: store.keyOf(task),
      to: to === 'owner' ? 'you' : it.label || to,
      title: `Message to ${to === 'owner' ? 'you' : it.label || 'the thread'}`,
      notify: text.slice(0, 150) || 'Files',
      text: md,
      ...where,
      filesOnly: !posts,
      post: { md },
      upload: async () => {
        cut = posts ? chat.partial() : ''; // read before the files change what the app last said
        if (files) await attachments.upload(it, [where], apart ? null : md || null);
        return attachments.sentNames(it);
      },
    });
    if (posts && ts === null) {
      ledger.move(task, it, 'failed', `${chat.APP()} didn't take it: ${sentError()}`.slice(0, 300));
      return;
    }
    ledger.move(task, it, 'sent', cut ? `${cut} (the first part is in the chat; not sent again)`.slice(0, 300) : '', {
      ...(apart ? { apart: true } : {}),
      ...(ts ? { msgs: [[where.channel, ts]], where: to === 'owner' ? 'to you' : 'in this thread' } : {}),
    });
    if (cut) await cases.warnPartly(task, cut);
  } else if (to === 'requester') {
    await errands.offerReply(task, it);
  } else if (to === 'private') {
    await tasks.moveToPrivate(task, it);
  } else {
    await posts.offer(task, it);
  }
  log.info('outbox item', it.id, it.kind, to, it.state);
}

// First start after the Python companion: a send.json it had not taken yet is taken now (its items become deliver
// jobs), and an item it recorded but stopped before acting on (still "received", not one waiting for the turn's end)
// goes as a deliver job. A review.json it had moved aside was handed over already: features/reviews resumes that, never this.
// Idempotent by job id. -> the deliver job ids queued for recorded items.
export async function migrateUnsent(): Promise<string[]> {
  const queued: string[] = [];
  for (const task of Object.values(store.state.tasks)) {
    if (!task.outbox) continue;
    const box = join(outboxFolder(), task.outbox);
    for (const it of ledger.items(task)) {
      if (DELIVERED.has(it.kind) && it.state === 'received' && !it.after) {
        await enqueue(task, it);
        queued.push(deliver().idOf(store.keyOf(task), it.id));
      }
    }
    if (!pathExists(join(box, 'send.json'))) continue;
    try {
      await tick(task);
    } catch (error) {
      log.warn('outbox of', task.outbox, 'waits for the next pass:', String(error)); // T3 may not be up yet at the start
    }
  }
  return queued;
}
