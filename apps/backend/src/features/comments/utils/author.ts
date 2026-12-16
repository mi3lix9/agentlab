// Who wrote a comment, as the key the rest of Docket tells actors by and as the name a person sees.
import type { CommentAuthor } from '@/features/comments/schema.ts';

export function authorKey(author: CommentAuthor): string {
  if (author.kind === 'linear') return `linear:${author.id}`;
  if (author.kind === 'person') return `person:${author.email}`;
  return author.companion ? `agent:${author.agent}/${author.companion}` : `agent:${author.agent}`;
}

// The name a Linear author goes by; anyone else is named by the cluster (undefined here).
export function linearName(author: CommentAuthor): string | undefined {
  return author.kind === 'linear' ? author.name : undefined;
}
