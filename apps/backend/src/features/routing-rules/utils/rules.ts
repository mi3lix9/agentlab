// Where a companion's notices to its owner go, and what it is told to do: each kind of notice's destination, the
// routing rules in order, and the instructions for its conversations. The companion reads them from its config.db and
// decides with the same policy (@agentlab/core/policy); what is written here only says what the owner chose.
import * as policy from '@agentlab/core/policy';
import { displayName } from '@agentlab/platform/cluster';
import { APPS, apps } from '@/features/agents/index.ts';
import type { Ctx, Json, View, ViewServices } from '@/features/display/index.ts';
import { Refusal } from '@/core/answer.ts';
import { text as str } from '@/core/utils/shapes.ts';

// Each kind's destination, the rules in order (and any the companion leaves out), and the apps and home they can name.
export function companionRouting(v: View, name: string): Json {
  const list = apps(v.ctx.cluster, name);
  const r = v.services.rules.routing(v.services.companions.folder(name), list);
  return {
    notices: r.notices,
    rules: r.rules,
    broken: r.broken,
    apps: list,
    home: v.services.companions.settingsOf(name).home,
  };
}

// A dry run: where a notice of `kind` about the example work in `b` would go now, decided as the companion decides
// (policy.decide over the saved config; reachable: the channels live now). Also every kind's place and the rule that
// decides each kind of action (`first`: its id, or null). `b.rule`: an unsaved rule, tried in place of the saved one
// with its id, else after the others; its id reads '' when it has none yet.
export function companionRoutingTry(v: View, name: string, b: Json): Json {
  const list = apps(v.ctx.cluster, name);
  const kind = b['kind'];
  if (!(policy.KINDS as readonly unknown[]).includes(kind)) throw new Refusal('Pick a kind of notice.');
  const by = b['by'] === 'owner' ? 'owner' : 'person';
  const event: policy.WorkEvent = {
    origin: list.includes(b['origin'] as never) ? String(b['origin']) : '',
    work: (policy.WORKS as readonly unknown[]).includes(b['work']) ? (b['work'] as policy.Work) : 'task',
    by,
    access: by === 'owner' || b['access'] === true,
    project: typeof b['project'] === 'string' ? b['project'] : '',
    text: typeof b['text'] === 'string' ? b['text'] : '',
  };
  const r = v.services.rules.routing(v.services.companions.folder(name), list);
  let rules = r.rules;
  const draftRaw = b['rule'];
  if (typeof draftRaw === 'object' && draftRaw !== null && !Array.isArray(draftRaw)) {
    const raw = draftRaw as Json;
    const old = rules.find((x) => x.id === raw['id']);
    const at = old ? old.position : Math.max(-1, ...rules.map((x) => x.position)) + 1;
    const [draft, why] = policy.rule({ ...raw, id: old ? old.id : '0', position: at }, list);
    if (!draft) throw new Refusal(`Not a rule yet: ${why.join('; ')}.`);
    if (!old) draft.id = '';
    rules = [...rules.map((x) => (x === old ? draft : x)), ...(old ? [] : [draft])];
  }
  const live = v.services.companions
    .companion(name)
    .apps.filter((a) => a.state === 'live')
    .map((a) => a.id);
  const home = v.services.companions.settingsOf(name).home;
  const where = (k: policy.NoticeKind): Json => {
    const d = policy.decide(k, event, rules, r.notices, home, live);
    const to = d.to === policy.ORIGIN ? event.origin || home : d.to;
    return { to, origin: d.to === policy.ORIGIN, why: d.why };
  };
  const first: Record<string, string | null> = {};
  for (const doing of policy.DOS) first[doing] = policy.first(event, rules, doing)?.id ?? null;
  const notices: Record<string, Json> = {};
  for (const k of policy.KINDS) notices[k] = where(k);
  return { ...where(kind as policy.NoticeKind), notices, first };
}

// What the owner chose, saved: each answers the toast text. The companion follows within seconds.
export async function setNotice(h: ViewServices, ctx: Ctx, name: string, b: Json): Promise<string> {
  const nice = displayName(ctx.cluster, name);
  const kind = str(b['kind']);
  const dest = str(b['dest']);
  const set = h.rules.setNotice(h.companions.folder(name), apps(ctx.cluster, name), nice, kind, dest, ctx.viewer.email);
  await h.answered('hub.routing.set-notice', set);
  const where = dest === 'origin' ? 'where the work started' : dest === 'home' ? 'its home' : (APPS[dest] ?? dest);
  return `Saved: ${kind} notices go to ${where}. ${nice} follows it within seconds.`;
}

export async function saveRule(h: ViewServices, ctx: Ctx, name: string, b: Json): Promise<string> {
  const isNew = !b['id'];
  const save = h.rules.saveRule(h.companions.folder(name), apps(ctx.cluster, name), b, ctx.viewer.email);
  await h.answered('hub.routing.save-rule', save);
  return `Rule ${isNew ? 'added' : 'saved'}. ${displayName(ctx.cluster, name)} follows it within seconds.`;
}

export async function deleteRule(h: ViewServices, name: string, b: Json): Promise<string> {
  await h.answered('hub.routing.delete-rule', h.rules.deleteRule(h.companions.folder(name), str(b['id'])));
  return 'Rule deleted.';
}

export async function moveRule(h: ViewServices, name: string, b: Json): Promise<string> {
  await h.answered(
    'hub.routing.move-rule',
    h.rules.moveRule(h.companions.folder(name), str(b['id']), b['up'] ? -1 : 1),
  );
  return 'Moved.';
}

export async function setInstructions(h: ViewServices, ctx: Ctx, name: string, b: Json): Promise<string> {
  const nice = displayName(ctx.cluster, name);
  const set = h.rules.setInstructions(
    h.companions.folder(name),
    apps(ctx.cluster, name),
    nice,
    str(b['scope']),
    str(b['text']),
    ctx.viewer.email,
  );
  await h.answered('hub.routing.set-instructions', set);
  return `Saved. ${nice} follows them from its next new conversation.`;
}

export function instructionsOf(h: ViewServices, name: string): Json {
  return { instructions: h.rules.instructions(h.companions.folder(name), h.companions.apps(name)) };
}
