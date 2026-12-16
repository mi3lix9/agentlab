// The admin's Manage screens' jobs: each one agentctl command, its arguments only ever values the contract checked.
import type { Manage } from '@agentlab/core/host';
import { capitalize } from '@agentlab/core/text-rules';

function limits(m: { memory?: string | undefined; cpus?: string | undefined }): string[] {
  return [...(m.memory ? ['--memory', m.memory] : []), ...(m.cpus ? ['--cpus', m.cpus] : [])];
}

// [agentctl arguments, title] for a job.
export function command(m: Manage): [argv: string[], title: string] {
  switch (m.op) {
    case 'agent.add':
      return [['agent', 'add', m.id, m.email, ...limits(m)], `Add ${m.id} for ${m.email}`];
    case 'agent.set':
      return [['agent', 'set', m.id, ...limits(m)], `Resize ${m.id}`];
    case 'agent.remove':
      return m.deleteData
        ? [['agent', 'remove', m.id, '--yes'], `Remove ${m.id} and delete its files`]
        : [['agent', 'remove', m.id, '--keep-data'], `Remove ${m.id} (files kept)`];
    case 'storage.set':
      return [
        [
          'storage',
          'set',
          ...(m.personSize ? ['--person-size', m.personSize] : []),
          ...(m.hostReserve ? ['--host-reserve', m.hostReserve] : []),
        ],
        'Change disk sizes',
      ];
    case 'address.set':
      return [
        ['address', 'set', m.shortHost],
        m.shortHost === 'auto' ? 'Find the short address' : `Use the short address ${m.shortHost}`,
      ];
    case 'disk.peek':
      return [['disk', 'peek', m.disk], `Look inside the unused ${m.disk} disk`];
    case 'disk.archive':
      return [['disk', 'remove', m.disk, '--yes', '--archive'], `Archive the unused ${m.disk} disk`];
    case 'disk.remove':
      return [['disk', 'remove', m.disk, '--yes'], `Delete the unused ${m.disk} disk`];
    case 'stack.deploy':
      return [['apply', '--stack', m.stack], `Deploy ${m.stack}`];
    case 'companion.remove':
      return [['companion', 'remove', '-', m.companion], `Remove the companion ${m.companion}`];
    case 'channel.add':
      return [
        ['channel', 'add', m.id, '--app', m.app, '--owner', m.owner, '--label', m.label],
        `Add the ${capitalize(m.app)} channel ${m.label}`,
      ];
    case 'channel.remove':
      return [['channel', 'remove', m.id], `Remove the channel ${m.id}`];
    case 'channel.attach':
      return [
        [
          'channel',
          'attach',
          m.id,
          m.companion,
          '--name',
          m.name,
          ...(m.default ? ['--default'] : []),
          ...m.triggers.flatMap((t) => ['--trigger', t]),
          ...m.access.flatMap((a) => ['--access', a]),
        ],
        `${m.companion} listens on ${m.id}`,
      ];
    case 'channel.detach':
      return [['channel', 'detach', m.id, m.companion], `${m.companion} stops listening on ${m.id}`];
    case 'channel.move':
      return [['channel', 'move', m.id, m.companion], `${m.id} moves to ${m.companion}`];
    case 'channel.rename':
      return [['channel', 'rename', m.id, m.label], `Rename the channel ${m.id} to ${m.label}`];
  }
}
