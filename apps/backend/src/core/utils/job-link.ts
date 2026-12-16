import type { JobLink } from '@agentlab/core/jobs';

// A job's T3 chat as its link (the hub makes it a link into this agent's T3); none before the chat started.
export function threadLink(thread: string): JobLink | undefined {
  return thread ? { label: 'T3 chat', thread } : undefined;
}
