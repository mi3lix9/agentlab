// What a chat message asks the companion for: the pull requests and stacks it links, and whether it wants a review or is a
// task.
import { prLinks } from '@agentlab/core/pull-rules';
import { firstSentence } from '@agentlab/platform/chat/text';
import { plural } from '@agentlab/platform/utils/text';
import { chat } from '@/features/channels/index.ts';
import type { Origin } from './shapes.ts';

const STACK_LINK = /github\.com\/([\w.-]+\/[\w.-]+)\/stacks?\/(\d+)/g;
const ASKED = /^\W*(review|qa|test|check)\b/i;
export const PR_REF = /github\.com\/[\w.-]+\/[\w.-]+\/pull\/(\d+)|#(\d+)\b/g;
export const LEADING_REF = /^\s*(?:<?https?:\/\/\S*github\.com\/\S+\/pull\/\d+\S*|[\w./-]*#\d+\b)\s*[:,.-]?\s*/;
// A PR or stack link as readable() leaves it, with or without its scheme:
// "github.com/o/r/pull/1 (https://github.com/o/r/pull/1)".
const LINK_TEXT = /\(?<?(?:https?:\/\/)?(?:www\.)?github\.com\/[\w.-]+\/[\w.-]+\/(?:pull|stacks?)\/\d+[^\s)>]*>?\)?/g;
// The footer Slack adds to a message sent through an AI app, whole in each form the app can be named in: a raw mention,
// "Sent using @Claude Code (U1)" (readable's mention with its id), "Sent using (U1)", "Sent using @Claude", or the app's
// name ("Claude Code MCP").
const APP_ID = String.raw`\([UW][A-Z0-9]{6,}\)`;
const NAME_WORD = String.raw`[^\s()<>@*]+`;
const FOOTER = new RegExp(
  String.raw`[*_]*Sent using[*_]*\s+(?:<@\w+>|@?${NAME_WORD}(?:[ \t]+${NAME_WORD}){0,5}?[ \t]+${APP_ID}|${APP_ID}|@[\w.-]+|[A-Z][\w.-]*(?:[ \t]+[A-Z][\w.-]*)*)`,
  'g',
);
const WORDS = /[a-z]{3,}/i;

type AskKind = 'review' | 'task';
export type Pr = [repo: string, number: number];

// What a message asks the companion for: reviews of `prs` and `stacks`, or a task; `why` says what decided it.
export interface Reading {
  kind: AskKind;
  prs: Pr[];
  stacks: Pr[];
  why: string;
}

// A review asked for (origin null: from the hub or the agent's Docket).
export interface Queued {
  id: string;
  repo: string;
  number: number;
  origin: Origin | null;
}

// The words of a readable message besides its PR and stack links and Slack's "Sent using" footer.
export function rest(msg: string): string {
  return msg.replace(FOOTER, ' ').replace(LINK_TEXT, ' ').trim();
}

// Decide what a message asks for. A review: PR or stack links and nothing else, or words that start with
// review/qa/test/check (anyWords: links with any words, or "review" anywhere). Anything else is a task.
export function read(text: string, anyWords = false): Reading {
  const msg = chat.ask(text).trim();
  const prs = links(msg);
  const stacks = stackLinks(msg);
  const left = rest(msg);
  const linked = `${plural(prs.length, 'PR link')} and ${plural(stacks.length, 'stack link')}`;
  if (ASKED.test(left) || (anyWords && /\breview/i.test(left))) {
    return { kind: 'review', prs, stacks, why: `asked for a review; ${linked}` };
  }
  if (!prs.length && !stacks.length) return { kind: 'task', prs: [], stacks: [], why: 'no PR or stack link' };
  if (anyWords || !WORDS.test(left)) return { kind: 'review', prs, stacks, why: `${linked} and no other ask` };
  return { kind: 'task', prs, stacks, why: `words besides the links: '${firstSentence(left, 60)}'` };
}

// Every pull request the text links, once each, in the order written.
export function links(text: string | null | undefined): Pr[] {
  return unique(prLinks(text ?? '').map((p) => [p.repo, p.number]));
}

// Every GitHub stack the text links (github.com/<owner>/<repo>/stack/<number>), once each.
export function stackLinks(text: string | null | undefined): Pr[] {
  return unique([...(text ?? '').matchAll(STACK_LINK)].map((m) => [m[1] ?? '', Number(m[2])]));
}

function unique(prs: Pr[]): Pr[] {
  const seen = new Set<string>();
  return prs.filter(([r, n]) => !seen.has(`${r}#${n}`) && Boolean(seen.add(`${r}#${n}`)));
}

// 'org/app#5922' -> 'app#5922'.
export function short(prId: string): string {
  return prId.split('/').at(-1) ?? prId;
}
