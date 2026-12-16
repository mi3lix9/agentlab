// A companion's @mention job on the agent's Docket queue.
import { toAgent } from '@agentlab/core/docket-link';
import { defineJob } from '@agentlab/platform/queue';
import { z } from 'zod';
import { DOCKET } from '@/core/queue.ts';
import { threadLink } from '@/core/utils/job-link.ts';
import { short } from '@/core/utils/text.ts';

// A companion's chat for an @mention on Docket; the reply goes back as its comment.
export const mentionRun = defineJob({
  queue: DOCKET,
  name: 'mention-run',
  // thread: the chat it started, for its link and for a cancel to stop (the run's state is its machine's, in runs.db)
  schema: toAgent.runMention.input.extend({ thread: z.string().default('') }),
  title: (d) => `Answer @${d.companion ?? 'agent'} on ${d.issue.identifier}: “${short(d.issue.title, 60)}”`,
  link: (d) => threadLink(d.thread) ?? { label: d.issue.identifier, href: d.issue.url },
});
