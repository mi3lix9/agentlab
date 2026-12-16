// The companions' records, which the bridge reads (which container is a companion's, whose chat this is): the Accounts
// app registers them when it starts, so the chats never load the companions feature, which reads the tasks, which start chats.
import type { records } from '@/features/companions/index.ts';

type Records = Pick<typeof records, 'ofContainer'>;

let registered: Records | undefined;

export function useCompanions(r: Records | undefined): void {
  registered = r;
}

function use(): Records {
  if (!registered) throw new Error('the chats are not started: the Accounts app registers the companions at start');
  return registered;
}

export const companions: Records = {
  ofContainer: (ctx, name) => use().ofContainer(ctx, name),
};
