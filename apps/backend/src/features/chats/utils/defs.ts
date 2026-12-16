// The chats' job on the agent's queue.
import { defineJob } from '@agentlab/platform/queue';
import { z } from 'zod';
import { AGENT } from '@/core/queue.ts';
import { threadLink } from '@/core/utils/job-link.ts';

// A finished PR review's worktrees, dropped (they only read the code, so nothing in them is kept).
export const release = defineJob({
  queue: AGENT,
  name: 'release',
  schema: z.object({ thread: z.string().min(1) }),
  title: () => 'Drop the worktrees of a finished PR review',
  link: (d) => threadLink(d.thread),
  // its id (the chat) dedupes only while it waits or runs: a later review in the same chat is released again
  options: { attempts: 3, removeOnComplete: true },
});
