import { EMOJI } from '@agentlab/core/emoji';

/** :shortcodes: as emoji; one it doesn't know stays as typed. */
export const emojify = (s: string) => s.replace(/:([a-z0-9_+-]+):/g, (code, name: string) => EMOJI[name] ?? code);

// Slack's own markup (mrkdwn) next to Markdown: *bold* is Markdown's italic, ~strike~ its ~~strike~~, links are
// <url|label>, and & < > arrive escaped. Code spans and blocks are left exactly as written.
export const CODE = /(```[\s\S]*?```|`[^`\n]+`)/;

/** A Slack link: <url> or <url|label> (http(s) only; an empty label reads as none). */
export const SLACK_LINK = /<(https?:\/\/[^|>\s]+)(?:\|([^>]*))?>/g;

/** Slack links as Markdown's: [label](url), or the bare url when it has no label. */
const slackLinks = (s: string) =>
  s.replace(SLACK_LINK, (_, url: string, label: string | undefined) => (label ? `[${label}](${url})` : url));

function slackSpan(s: string): string {
  return slackLinks(s)
    .replace(/<mailto:([^|>]+)\|([^>]+)>/g, '[$2](mailto:$1)')
    .replace(/<#[A-Z0-9]+\|([^>]+)>/g, '#$1')
    .replace(/<!(here|channel|everyone)>/g, '@$1')
    .replace(/(^|[^\w*])\*(?!\s)([^*\n]+?)(?<!\s)\*(?![\w*])/g, '$1**$2**')
    .replace(/(^|[^\w~])~(?!\s)([^~\n]+?)(?<!\s)~(?![\w~])/g, '$1~~$2~~')
    .replace(/&lt;/g, '<')
    .replace(/&gt;/g, '>')
    .replace(/&amp;/g, '&');
}

/** Slack mrkdwn as Markdown (code untouched). */
export function fromSlack(s: string): string {
  return s
    .split(CODE)
    .map((part, i) => (i % 2 ? part : slackSpan(part)))
    .join('');
}

/** :shortcodes: as emoji, and <url|label> links (written by the companion in any text) as Markdown links, outside
 * code. */
export function tidy(s: string): string {
  return s
    .split(CODE)
    .map((part, i) => (i % 2 ? part : emojify(slackLinks(part))))
    .join('');
}

const LINK = /\[([^\]]+)\]\(([^)\s]+)\)/g;

/** The links in Markdown, as [text, address] pairs. */
export const linksIn = (s: string): [string, string][] => [...s.matchAll(LINK)].map((m) => [m[1] ?? '', m[2] ?? '']);

/** Markdown with each link turned into its text: for a line that can't hold a control (a row's detail). */
export const unlinked = (s: string) => s.replace(LINK, '$1');

/** A task list item's box: its lead (indent and bullet) and its mark. */
export const TASK = /^([ \t]*(?:[-*+]|\d+[.)])[ \t]+)\[([ xX])\]/gm;

/** Which task (0, 1, …) is on the line at `offset`: the tasks on the lines before it. */
export function taskIndexAt(body: string, offset: number): number {
  const line = body.lastIndexOf('\n', offset - 1) + 1;
  return [...body.matchAll(TASK)].filter((m) => m.index < line).length;
}

/** Whether an address is one of Docket's own files (an upload, or a Linear upload through it): the only images the hub
 * shows inline, the rest stay their alt text. */
export const isDocketFile = (url: string) => /^\/api\/docket\/(attachment|file)\?/.test(url);
