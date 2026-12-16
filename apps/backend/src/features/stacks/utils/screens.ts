// The Services and Configs screens: every stack's containers and compose file, grouped by the agent they belong to,
// and what the page may do to them.
import { agentKey, HubNotFound, shown, type View } from '@/features/display/index.ts';
import { companions } from '@agentlab/platform/cluster';
import { Refusal } from '@/core/answer.ts';
import { text } from '@/core/utils/shapes.ts';
import {
  byDomain,
  byStack,
  containerNames,
  domainOf,
  stackLabel,
  stackRow,
  type StackRow,
} from '@/core/utils/stacks.ts';

type Json = Record<string, unknown>;

const shownAgent = (v: View) => (agentId: string) => shown(v.ctx, agentKey(agentId));

export async function services(v: View): Promise<Json> {
  const groups = byStack(v.ctx.cluster, (await v.services.host.snapshot()).containers.items);
  const out: { domains: Json[]; other: StackRow[] } = { domains: [], other: [] };
  for (const [prof, sids] of byDomain(v.ctx.cluster, shownAgent(v), [...groups.keys()])) {
    const stacks = sids.map((sid) => stackRow(v.ctx.cluster, sid, groups.get(sid) ?? []));
    if (prof) out.domains.push({ profile: prof, stacks });
    else out.other = stacks;
  }
  return out;
}

export function configs(v: View): Json {
  const stacks = new Map(v.services.stacks.list().map((s) => [s.id, s]));
  const out: { domains: Json[]; other: Json[] } = { domains: [], other: [] };
  const named = companions(v.ctx.cluster);
  for (const [prof, sids] of byDomain(v.ctx.cluster, shownAgent(v), [...stacks.keys()])) {
    const rows = sids.map((sid) => {
      const role = domainOf(v.ctx.cluster, sid)[1];
      return {
        id: sid,
        label: stackLabel(v.ctx.cluster, sid),
        profile: prof,
        role,
        modified: stacks.get(sid)?.modified,
        companion: role !== null && role !== 'agent' && named.has(role) ? role : null,
      };
    });
    if (prof) out.domains.push({ profile: prof, stacks: rows });
    else out.other = rows;
  }
  return out;
}

// One stack's compose file and its recent deploys; a NotFound when there is none the viewer may see.
export async function config(v: View, sid: string): Promise<Json> {
  if (!v.services.stacks.list().some((s) => s.id === sid)) throw new HubNotFound({ message: 'not found' });
  const [prof, role] = domainOf(v.ctx.cluster, sid);
  if (prof && !shown(v.ctx, agentKey(prof))) throw new HubNotFound({ message: 'not found' });
  const events = (await v.services.host.snapshot()).events.filter((e) => e.kind === 'deploy').slice(0, 50);
  return {
    id: sid,
    label: stackLabel(v.ctx.cluster, sid),
    role,
    text: v.services.stacks.read(sid),
    path: `${v.ctx.cluster.data}/rendered/compose/${sid}/docker-compose.yml`,
    deploys: events.filter((e) => e.title.startsWith(`${sid} `)).slice(0, 6),
  };
}

// The container's logs, or a restart of it; a Refusal for one that is no stack's of ours.
export async function act(v: View, what: string, b: Json): Promise<string> {
  const name = text(b['name']);
  const snapshot = await v.services.host.snapshot();
  if (!containerNames(v.ctx.cluster, snapshot.containers.items).has(name)) throw new Refusal('Unknown container.');
  if (what === 'restart') {
    await v.services.host.restart(name);
    return 'Restarting.';
  }
  return 'Fetching logs…';
}

// The container's recent log lines: empty for a name the host does not list.
export async function logs(v: View, name: string): Promise<Json> {
  const known = (await v.services.host.snapshot()).containers.items.some((r) => r.name === name);
  if (!known) return { text: '', at: 0 };
  return v.services.host.call(() => v.services.host.api.logs({ container: name }));
}
