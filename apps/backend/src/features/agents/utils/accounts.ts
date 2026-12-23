// What the hub says of an agent's Accounts app's answers: its nudges, its paused chats, its watches, the toasts of its
// buttons. The app's own routes are called through the agents client; scoping each call to the owner is the route's.
import type { AgentCompanions } from '@agentlab/core/accounts';
import { plural } from '@agentlab/core/text-rules';
import { companions, displayName } from '@agentlab/platform/cluster';
import { asString as str } from '@agentlab/platform/utils/json';
import { Refusal } from '@/core/answer.ts';
import { cancelledRuns } from '@/features/chats/index.ts';
import type { Json, View } from '@/features/display/index.ts';
import { watchAsks } from '@/features/inbox/index.ts';
import { apps } from './cluster.ts';
import { accountsPage } from './screens.ts';

export const HUB_OWNER = 'the owner on the hub';

// The agent's own Accounts page minus hidden items, plus its browser link.
export async function accountsOf(v: View, id: string): Promise<Json> {
  return accountsPage(v.ctx, id, await v.services.agents.get(id, 'page', {}));
}

// One of the agent's failed background jobs tried again or dismissed.
export async function jobAgain(v: View, id: string, again: 'retry' | 'dismiss', b: Json): Promise<string> {
  await v.services.agents.job(id, again, str(b['queue']), str(b['id']));
  return again === 'retry' ? 'Trying it again.' : 'Dismissed.';
}

export async function nudges(v: View, agentId: string): Promise<Json> {
  const { agents, t3 } = v.services;
  const out = await agents.get(agentId, 'nudges', {});
  t3.keepCancelled(agentId, cancelledRuns(out.nudges));
  await t3.ready([agentId]); // the chat links name the agent's T3 environment
  return { nudges: out.nudges.map((n) => ({ ...n, link: t3.threadLink(agentId, n.thread) })) };
}

const WAITING: ReadonlySet<string> = new Set(['scheduled', 'failed']); // a nudge that will still say continue

// The chats a usage limit paused, as the agent's card counts them, each with who continues it: its restart (an open
// nudge), the companion whose task it is, or nobody ('you'); 'unknown' while the Accounts app can't say.
export async function paused(v: View, agentId: string): Promise<Json> {
  const { agents, t3, companions: hubCompanions } = v.services;
  const listed = await agents.get(agentId, 'nudges', {}).then(
    (out) => out.nudges,
    () => null,
  );
  if (listed) t3.keepCancelled(agentId, cancelledRuns(listed));
  await t3.fresh(agentId);
  const chats = t3.paused(agentId);
  const nudgeOf = new Map((listed ?? []).map((n) => [n.run, n]));
  const background = chats.filter((c) => c.background).map((c) => c.thread);
  const companionOf = new Map<string, string>();
  for (const [name, agent] of companions(v.ctx.cluster)) {
    if (agent !== agentId || !background.length) continue;
    for (const chat of hubCompanions.db(name).t3Chats(background))
      companionOf.set(chat, displayName(v.ctx.cluster, name));
  }
  return {
    chats: chats.map((c) => {
      const nudge = nudgeOf.get(c.run) ?? null;
      const companion = companionOf.get(c.thread) ?? '';
      const by =
        listed === null ? 'unknown' : nudge && WAITING.has(nudge.state) ? 'restart' : companion ? 'companion' : 'you';
      return { ...c, by, companion, nudge, link: t3.threadLink(agentId, c.thread) };
    }),
  };
}

// The agent's chats that failed in the last 6 hours, each with why and whether it has worked since.
export async function failed(v: View, id: string): Promise<Json> {
  await v.services.t3.fresh(id);
  return { chats: v.services.t3.failed(id).map((c) => ({ ...c, link: v.services.t3.threadLink(id, c.thread) })) };
}

// The agent's companions as its owner keeps them: role, prompt, model, connectors and Docket tools.
export async function companionsOf(v: View, id: string): Promise<AgentCompanions> {
  const r = await v.services.agents.get(id, 'companions', {});
  const cluster = v.services.cluster();
  return {
    ...r,
    companions: r.companions.map((c) => ({ ...c, apps: c.container ? apps(cluster, c.container) : [] })),
  };
}

// The agent's PR watches: each one's machine state, claims and checks, hits and fixes (its owner's only), with links to
// its T3 chat and its check chat.
export async function watchesOf(v: View, id: string): Promise<Json> {
  const { agents, t3 } = v.services;
  const [r] = await Promise.all([agents.watches(id), t3.ready([id])]);
  const link = (thread: string) => (thread ? t3.threadLink(id, thread) : '');
  return {
    ...r,
    waiting: watchAsks(r.watches),
    group: { ...r.group, link: link(r.group.thread) },
    watches: r.watches.map((w) => ({
      ...w,
      link: link(w.thread),
      checks: { ...w.checks, link: link(w.checks.thread) },
    })),
  };
}

// The toast of "continue all": what was continued and what was left or refused.
export async function nudgeAll(v: View, id: string): Promise<string> {
  const { continued, refused, settled } = await v.services.agents.post(id, 'nudgeAll', {});
  if (!continued && !refused.length && !settled.length) throw new Refusal('Nothing is waiting to be nudged.');
  const chats = (n: number) => plural(n, 'chat');
  const left = settled.length ? ` Left ${chats(settled.length)} alone: settled.` : '';
  if (!continued && !refused.length) return left.trim();
  const said = `Said continue to ${chats(continued)}.`;
  if (!refused.length) return `${said}${left}`;
  const [first] = refused;
  const more = refused.length > 1 ? `, and ${refused.length - 1} more` : '';
  const why = first ? `"${first.title || 'Untitled chat'}": ${first.why}${more}` : '';
  if (!continued) throw new Refusal(`None continued (${why}).${left}`);
  return `${said} ${refused.length} didn't (${why}).${left}`;
}

// A change on the agent's, answered with `said` once it went through.
export async function agentPost(make: () => Promise<unknown>, said: string): Promise<string> {
  await make();
  return said;
}

// One change to the agent's environment: set, delete or import; its errors told for the person.
export async function envChange(v: View, agentId: string, what: string, b: Json): Promise<string> {
  const { agents } = v.services;
  try {
    const out =
      what === 'set'
        ? await agents.post(agentId, 'envSet', { key: str(b['key']), value: str(b['value']) })
        : what === 'delete'
          ? await agents.post(agentId, 'envDelete', { key: str(b['key']) })
          : await agents.post(agentId, 'envImport', { text: str(b['text']) });
    if (out.errors.length) throw new Refusal(out.errors.join('; '));
  } catch (error) {
    if (error instanceof Refusal && error.message.endsWith('is not reachable right now.')) throw error;
    if (error instanceof Refusal) throw new Refusal(error.message || 'Not saved.', { cause: error });
    throw error;
  }
  return what === 'delete' ? 'Removed.' : 'Saved.';
}
