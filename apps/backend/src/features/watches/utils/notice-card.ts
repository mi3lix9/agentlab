// A watch notice as a chat app shows it: its tone's emoji and colour, what happened in bold with the rest under it, and
// a small line with the pull request and, for the owner, the way to its card on the hub.
import type { Notice, NoticeTone } from '@agentlab/core/watch';

const LOOKS: Record<NoticeTone, { emoji: string; color: string }> = {
  watch: { emoji: 'eyes', color: '#1d9bd1' },
  live: { emoji: 'rocket', color: '#1d9bd1' },
  good: { emoji: 'white_check_mark', color: '#2eb67d' },
  bad: { emoji: 'x', color: '#e01e5a' },
  alarm: { emoji: 'rotating_light', color: '#e01e5a' },
  warn: { emoji: 'warning', color: '#ecb22e' },
  look: { emoji: 'mag', color: '#1d9bd1' },
  fix: { emoji: 'hammer_and_wrench', color: '#7c5cff' },
  wait: { emoji: 'hourglass_flowing_sand', color: '#8d8d8d' },
  ask: { emoji: 'raised_hand', color: '#ecb22e' },
  stop: { emoji: 'octagonal_sign', color: '#8d8d8d' },
};

const PULL = /(?<!\()https:\/\/github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)(?:#[\w-]+)?/g;
const LEAD = /^(.+?[.!?])\s+(.+)$/s; // its first sentence, and the rest

// Markdown as plain words (a notification, a list's title): a link is its label.
export const plain = (md: string): string => md.replace(/\[([^\]]+)\]\([^)]+\)/g, '$1');

export interface NoticeCard {
  title: string;
  md: string;
  note: string;
  color: string;
}

// `text` is the notice's own, or its author's words, which have no way to the hub (only the owner opens it).
export function noticeCard(n: Notice, text: string, forOwner: boolean): NoticeCard {
  const { emoji, color } = LOOKS[n.tone];
  const words = text.replace(PULL, (url, number: string) => `[#${number}](${url})`);
  const [, lead = words, rest = ''] = LEAD.exec(words) ?? [];
  const { title, url, repo, number } = n.pr;
  const hub = forOwner && n.hub ? `[Open on the hub](${n.hub})` : '';
  return {
    title: plain(words),
    md: `:${emoji}: **${lead}**${rest ? `\n${rest}` : ''}`,
    note: [`[${title || `#${number}`}](${url})`, repo, hub].filter(Boolean).join(' · '),
    color,
  };
}
