// What the review code asks of GitHub and of the companion's tasks before it acts: the App's client, the newest review of a
// pull request and its head commit now.
import { GitHubError, type GitHub } from '@/features/github/index.ts';
import type { Task } from '@/features/tasks/index.ts';
import { github, newestReviews } from './host.ts';
import * as pulls from './pulls.ts';

export function now(): number {
  return Date.now();
}

// The GitHub App's client; null while its secrets are not set.
export function app(): GitHub | null {
  return github.app();
}

// [key, task] of the newest review of this PR, or [null, null].
export function latest(prId: string): [string, Task] | [null, null] {
  return newestReviews([prId]).get(prId) ?? [null, null];
}

// The PR's head commit now, as the App sees it; '' when it cannot tell.
export async function headOf(repo: string, number: number): Promise<string> {
  const a = app();
  if (!a) return '';
  try {
    return (await pulls.facts(a, repo, number)).head;
  } catch (error) {
    if (error instanceof GitHubError) return '';
    throw error;
  }
}
