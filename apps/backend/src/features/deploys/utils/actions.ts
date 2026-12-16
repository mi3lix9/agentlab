// What the Manage page's buttons and the stacks' Deploy ask of the host: add, resize or remove an agent, resize the
// disks, set the short address, deploy a stack. Each is a job on the host's queue (agentctl in its own unit); each
// answers the toast text, and a Refusal carries the reason for the person.
import { LABEL } from '@agentlab/core/name-rules';
import { RESERVE } from '@agentlab/core/host';
import { EMAIL, ID, RESERVED } from '@agentlab/core/names';
import { emailKey } from '@agentlab/core/person-rules';
import { SIZE } from '@agentlab/core/size-rules';
import { agents, companions } from '@agentlab/platform/cluster';
import { fixedOwner } from '@/features/agents/index.ts';
import type { Ctx, ViewServices } from '@/features/display/index.ts';
import { Refusal } from '@/core/answer.ts';
import { text as str } from '@/core/utils/shapes.ts';

type Json = Record<string, unknown>;

function limitArgs(b: Json): { memory?: string; cpus?: string } {
  const out: { memory?: string; cpus?: string } = {};
  const memory = str(b['memory']).trim().toLowerCase();
  const cpus = str(b['cpus']).trim().toLowerCase();
  if (memory) {
    if (memory !== 'default' && memory !== 'auto' && !SIZE.test(memory))
      throw new Refusal('Memory is a size such as 8g or 16g, or auto.');
    out.memory = memory;
  }
  if (cpus) {
    const n = Number(cpus);
    if (!(cpus === 'default' || (Number.isFinite(n) && n > 0 && n <= 512)))
      throw new Refusal('CPUs is a number such as 2 or 4.');
    out.cpus = cpus;
  }
  return out;
}

export async function configDeploy(h: ViewServices, ctx: Ctx, b: Json): Promise<string> {
  const id = str(b['id']);
  if (!h.stacks.list().some((s) => s.id === id)) throw new Refusal('Unknown stack.');
  await h.host.manage(ctx.viewer.email, { op: 'stack.deploy', stack: id });
  return 'Deploying; the result shows under Deploys.';
}

// A Manage agents job for the host queue; the toast text.
export async function manage(h: ViewServices, ctx: Ctx, what: string, b: Json): Promise<string> {
  await h.host.needWatcher();
  const by = ctx.viewer.email;
  const known = agents(ctx.cluster);
  const aid = str(b['id']).trim().toLowerCase();
  if (what === 'add') {
    let email = emailKey(str(b['email']));
    const fixed = fixedOwner(ctx.cluster);
    if (fixed && email && email !== fixed) {
      throw new Refusal(`This setup is for one person (${fixed}): its agents are published straight on the network.`);
    }
    email ||= fixed;
    if (!ID.test(aid)) throw new Refusal('The name is lowercase letters, digits and dashes, starting with a letter.');
    if (RESERVED.has(aid)) throw new Refusal(`${aid} is a name the cluster uses itself; pick another.`);
    if (known.has(aid)) throw new Refusal(`There is already an agent called ${aid}.`);
    if (!EMAIL.test(email)) throw new Refusal('Enter the email address the person signs in with.');
    await h.host.manage(by, { op: 'agent.add', id: aid, email, ...limitArgs(b) });
    return `Adding ${aid}. Follow along below; it takes a few minutes.`;
  }
  if (!known.has(aid)) throw new Refusal('Unknown agent.');
  if (what === 'resize') {
    const args = limitArgs(b);
    if (!args.memory && !args.cpus) throw new Refusal('Nothing to change.');
    await h.host.manage(by, { op: 'agent.set', id: aid, ...args });
    return `Resizing ${aid}; it restarts with the new limits.`;
  }
  const deleteData = b['deleteData'] === true;
  if (deleteData && str(b['confirm']).trim() !== aid) throw new Refusal(`Type ${aid} to confirm deleting its files.`);
  const tied = [...companions(ctx.cluster)].filter(([, a]) => a === aid).map(([n]) => n);
  if (tied.length) throw new Refusal(`${aid} has companions (${tied.join(', ')}): remove them first, on their pages.`);
  await h.host.manage(by, { op: 'agent.remove', id: aid, deleteData });
  return `Removing ${aid}.`;
}

export async function diskSizes(h: ViewServices, ctx: Ctx, b: Json): Promise<string> {
  await h.host.needWatcher();
  const size = str(b['personSize']).trim().toLowerCase();
  const reserve = str(b['hostReserve']).trim().toLowerCase();
  if (size && size !== 'auto' && !SIZE.test(size)) throw new Refusal('The disk size is "auto" or a size such as 80g.');
  if (reserve && !RESERVE.test(reserve))
    throw new Refusal('The host reserve is a share such as 15% or a size such as 64g.');
  if (!size && !reserve) throw new Refusal('Nothing to change.');
  await h.host.manage(ctx.viewer.email, {
    op: 'storage.set',
    ...(size ? { personSize: size } : {}),
    ...(reserve ? { hostReserve: reserve } : {}),
  });
  return 'Resizing disks. Agents on a disk that shrinks stop for a few minutes.';
}

// The short tailnet name links use: a name, or '' to find it again.
export async function shortHost(h: ViewServices, ctx: Ctx, b: Json): Promise<string> {
  if (ctx.cluster.auth.mode !== 'tailscale') throw new Refusal('A short address is for a cluster on a tailnet.');
  await h.host.needWatcher();
  const name = str(b['shortHost']).trim().toLowerCase();
  if (name && !LABEL.test(name)) throw new Refusal('The short address is one name with no dots, such as box.');
  await h.host.manage(ctx.viewer.email, { op: 'address.set', shortHost: name || 'auto' });
  return name ? `Links will use ${name}.` : 'Looking for the short address.';
}
