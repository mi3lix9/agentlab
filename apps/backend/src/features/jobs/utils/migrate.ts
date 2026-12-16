// The rules of the first start's carry-over from the Python watcher, read pure: what an old job's name looks like, and
// an old job's {op, args} as the contract's Manage.
import { Manage } from '@agentlab/core/host';
import { asTrimmedScalar as str } from '@agentlab/platform/utils/json';
import type { Request } from '@agentlab/platform/requests';
import type { Queue } from 'bullmq';
import type { JobRef } from '@/core/host-context.ts';

export const OLD_JOB = /^\d{10}-[0-9a-f]{8}$/;

export interface Migrator {
  hostQueue: Queue; // where manage jobs go
  request: (agent: string, request: Request, legacy: string) => Promise<JobRef>;
}

export type Done = Record<string, number>; // step -> when it was done (epoch ms)

// A Python job's {op, args} as the contract's Manage; undefined when it doesn't fit (the job then fails with why).
export function manageOf(op: string, args: Record<string, unknown>): Manage | undefined {
  const optional = (k: string, v: unknown): Record<string, string> => (str(v) ? { [k]: str(v) } : {});
  const raw: Record<string, unknown> = { op };
  if (op === 'agent.add')
    Object.assign(
      raw,
      { id: args['id'], email: args['email'] },
      optional('memory', args['memory']),
      optional('cpus', args['cpus']),
    );
  else if (op === 'agent.set')
    Object.assign(raw, { id: args['id'] }, optional('memory', args['memory']), optional('cpus', args['cpus']));
  else if (op === 'agent.remove') Object.assign(raw, { id: args['id'], deleteData: args['delete_data'] === true });
  else if (op === 'storage.set')
    Object.assign(raw, optional('personSize', args['person_size']), optional('hostReserve', args['host_reserve']));
  else Object.assign(raw, { disk: args['disk'] });
  const parsed = Manage.safeParse(raw);
  return parsed.success ? parsed.data : undefined;
}
