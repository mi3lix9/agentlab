import { slugify } from '@agentlab/core/text-rules';

// A channel id's start from its label: its slug, the chat app's name before it when it doesn't start with a letter, cut to `max`.
export function channelSlug(label: string, app: string, max: number): string {
  const slug = slugify(label, Infinity);
  return (/^[a-z]/.test(slug) ? slug : `${app}-${slug}`).slice(0, max).replace(/-+$/, '');
}
