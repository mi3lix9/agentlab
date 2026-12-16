// What the T3 fork asks of a chat it shows: the Docket issue its agent's run works on, or the companion task it belongs to.
// Only what the viewer owns is looked at (the same rule as their agents' and companions' own pages), so no chat of anyone
// else is ever named.
import type { T3Thread } from '@agentlab/core/t3-frontend';
import { agentIds, companions } from '@agentlab/platform/cluster';
import { HubNotFound, mine, mineCompanion, type Json, type View } from '@/features/display/index.ts';

const MAX_THREAD = 200;

export async function t3Thread(v: View, input: Json): Promise<T3Thread> {
  const thread = typeof input['thread'] === 'string' ? input['thread'].trim() : '';
  if (!thread || thread.length > MAX_THREAD) throw new HubNotFound({ message: 'no such chat' });
  const { agents, companions: records } = v.services;
  const cluster = v.services.cluster();
  const asked = await Promise.all(
    agentIds(cluster)
      .filter((id) => mine(v.ctx, id))
      .map((id) => agents.t3Thread(id, thread)),
  );
  const issue = asked.find((found) => found !== null);
  const task = [...companions(cluster).keys()]
    .filter((name) => mineCompanion(v.ctx, name))
    .flatMap((name) => {
      const found = records.db(name).taskOfThread(thread);
      return found ? [{ title: found.title, path: `/companions/${name}/work` }] : [];
    })[0];
  if (!issue && !task) throw new HubNotFound({ message: 'no such chat' });
  return {
    ...(issue
      ? {
          docket: {
            key: issue.identifier,
            title: issue.title || issue.identifier,
            path: `/docket/${issue.identifier}`,
          },
        }
      : {}),
    ...(task ? { task } : {}),
  };
}
