// Companions at work on Docket, as its service keeps them: a person's @mention of one of their own companions (or of
// their agent itself) runs it on their own agent, in that role, with the issue as context. Its chat gets the companion's
// tools through the MCP server and answers in the thread with the comment tool; the agent reports the run (started,
// answered, failed). The asker hears of the answer in their inbox, never in a chat app.
import type { Actor } from '@agentlab/core/docket-model';
import type { MentionSummary, MentionViewRow } from './types.ts';

// A new run, queued.
export function queuedRun(
  a: { id: string; issue: string; comment: string; root: string; agent: string; companion: string; by: string },
  asked: number,
): MentionViewRow {
  return { ...a, state: 'queued', thread: '', seq: 0, reason: '', reply: '', asked, ended: 0 };
}

export function summaryOf(m: MentionViewRow): MentionSummary {
  return {
    id: m.id,
    agent: m.agent,
    companion: m.companion,
    comment: m.comment,
    state: m.state,
    thread: m.thread,
    reason: m.reason,
    asked: m.asked,
    ended: m.ended,
  };
}

// Who a run speaks as in its thread: its agent, or its companion.
export function actorOfRun(agent: string, companion: string): Actor {
  return companion ? { kind: 'agent', agent, companion } : { kind: 'agent', agent };
}

interface Said {
  id: string;
  parent: string;
  created: number;
  authorKind: string | null;
  authorAgent: string | null;
  authorCompanion: string | null;
}

// The agent's newest comment in the run's thread since it was asked.
export function replyTo(run: Pick<MentionViewRow, 'agent' | 'companion' | 'asked' | 'root'>, said: readonly Said[]) {
  let newest: Said | undefined;
  for (const c of said) {
    const here =
      c.created >= run.asked &&
      (c.parent === run.root || c.id === run.root) &&
      c.authorKind === 'agent' &&
      c.authorAgent === run.agent &&
      c.authorCompanion === run.companion;
    if (here && (!newest || c.created > newest.created)) newest = c;
  }
  return newest?.id;
}
