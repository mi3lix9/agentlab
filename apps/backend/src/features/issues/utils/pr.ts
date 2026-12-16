// A GitHub pull request as an issue's link shows it.
import { prRef } from '@agentlab/core/pull-rules';
import type { LinkPr } from '@/features/issues/schema.ts';

// A GitHub pull request's link: its repository and number.
export const githubPr = (url: string) => (url.startsWith('https://github.com/') ? prRef(url) : undefined);

// A GitHub pull request among the attachments: by its URL, its state from Linear's GitHub metadata when it has it.
export function prOf(url: string, metadata: unknown = null): LinkPr | null {
  const pr = githubPr(url);
  if (!pr) return null;
  const meta = (metadata ?? {}) as { status?: unknown; draft?: unknown };
  const state = meta.draft === true ? 'draft' : typeof meta.status === 'string' ? meta.status : '';
  return { ...pr, state };
}
