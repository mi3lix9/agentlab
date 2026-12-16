// Where a message to the owner goes: the one module that picks it for a notice (an approval card, a question, a turn's
// end, a review batch), by asking the policy with what the owner set on the hub. Answers never come here: they go
// back where they were asked. Also the owner's DM when no conversation says, and the hub's test message.
import * as policy from '@agentlab/core/policy';
import { chat, send, sentError, type Aim } from '@/features/channels/index.ts';
import { machine, store, type Task } from '@/features/tasks/index.ts';
import { conversations, head } from '@/features/conversations/index.ts';
import { COMP, config, hasAccess, isOwner, log } from './host.ts';

// Work as the rules read it: the app it came in on (no conversation: from the hub), its kind, who asked (null: the
// owner), the folder its chat works in and what was asked.
export function about(
  conversation: string | null | undefined,
  work: policy.Work,
  user: string | null = null,
  project = '',
  text = '',
): policy.WorkEvent {
  const owner = user === null || isOwner(user);
  return {
    origin: conversation ? chat.keyOf(conversation) : '',
    work,
    by: owner ? 'owner' : 'person',
    access: owner || (conversation ? chat.hasAccessIn(conversation, user) : hasAccess(user)),
    project,
    text,
  };
}

// A task as the rules read it.
export function event(task: Task): policy.WorkEvent {
  const party = machine.party(task);
  const how = task.audit;
  const work: policy.Work = Object.keys(store.reviewOf(task)).length
    ? 'review'
    : party.kind === 'errand'
      ? 'errand'
      : task.poll
        ? 'poll'
        : how?.via === 'from the hub'
          ? 'post'
          : 'task';
  const user = party.kind === 'owner' ? null : party.user;
  return about(task.channel, work, user, task.route.project, task.title || '');
}

// The owner's routing rules, each checked; a refused one is logged and left out.
export function rules(): policy.Rule[] {
  const out: policy.Rule[] = [];
  for (const raw of config.rules()) {
    const [r, why] = policy.rule(raw, chat.KEYS);
    if (r) out.push(r);
    else log.warn('routing rule left out:', raw['id'], why.join('; '));
  }
  return out;
}

// Does a rule say this work's posts wait for the owner's preview, wherever they go?
export function needsApproval(ev: policy.WorkEvent): boolean {
  return policy.first(ev, rules(), 'approval') !== null;
}

// The app the policy sends this notice to; '' for where its work started.
function appFor(kind: policy.NoticeKind, ev: policy.WorkEvent): string {
  const to = policy.decide(
    kind,
    ev,
    rules(),
    policy.prefs(config.noticePrefs(), chat.KEYS),
    chat.home(),
    chat.KEYS.filter((a) => chat.reachable(a)),
  ).to;
  return to === policy.ORIGIN ? '' : to;
}

// Where a notice that moves whole (a card with its buttons) goes, for the owner alone: their DM in the app the policy
// names, else where they alone read about its conversation (no task: their DM in the app of `where`).
export async function place(
  kind: policy.NoticeKind,
  task: Task | null = null,
  where: string | null = null,
  ev: policy.WorkEvent | null = null,
): Promise<Aim> {
  const app = appFor(kind, ev ?? (task ? event(task) : about(where, 'task')));
  return conversations.aim(task, 'owner', { where, ...(app ? { app } : {}) });
}

// A notice that stays in its conversation (`at`: where the owner replies to it) gets a one-line pointer in the owner's
// DM on the app the policy names, when that is another app.
export async function point(
  kind: policy.NoticeKind,
  task: Task,
  at: readonly [string, string | null],
  what: string,
): Promise<void> {
  const app = appFor(kind, event(task));
  if (!app || app === chat.keyOf(at[0])) return;
  const link = at[1] ? chat.link(at[0], at[1]) : '';
  const h = head({ kind: 'notice', me: config.NAME, topic: what, links: link ? { source: link } : {} });
  await send({
    source: 'notice',
    to: 'you',
    task: store.keyOf(task),
    title: what,
    ...(await conversations.aim(null, 'owner', { app })),
    post: { md: h.md },
  });
}

// The hub's "Send me a test": one message in the owner's DM on `app`, recorded either way. -> why it did not go, '' when it did.
export async function test(app: string): Promise<string> {
  if (!chat.KEYS.includes(app) || chat.PAUSED.has(app)) {
    const why = `${config.NAME} does not run ${app || 'that app'} now`;
    COMP.event('failed', 'Test message not sent', { detail: why, ok: false });
    return why;
  }
  const to = await conversations.aim(null, 'owner', { app });
  const name = chat.appName(to.channel);
  const text = `A test from the hub: ${config.NAME} reaches you here on ${name}.`;
  const h = head({ kind: 'notice', me: config.NAME, icon: ':wave:', topic: text });
  const sent = await send({
    source: 'notice',
    to: 'you',
    title: `Test message on ${name}`,
    notify: text,
    text,
    ...to,
    post: { md: h.md },
  });
  if (sent) return '';
  const why = sentError() || `${name} did not take the message`;
  COMP.event('failed', `Test message on ${name} not sent`, { detail: why, ok: false });
  return why;
}
