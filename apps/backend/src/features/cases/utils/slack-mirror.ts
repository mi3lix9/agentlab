// The mirror's copies on Slack (mirror.ts, Slack-only: imported only while Slack runs): each copy shows the message
// exactly, its own blocks (rich text keeps every bit of formatting), attachments and files, under a head line with the
// author's picture, where it was said (a link to it) and when. Everything here reads the Slack message itself
// (ThreadMessage.native).
import { plural } from '@agentlab/core/text-rules';
import { config, log } from '@/core/companion-config.ts';
import * as mirror from './mirror.ts';
import { moveAttachment, type Attachment, type Json, type Task } from '@/features/tasks/index.ts';
import { firstSentence } from '@agentlab/platform/chat/text';
import { say } from '@agentlab/platform/chat/when';
import { asRecord as rec, asRecords as arr, asString as str } from '@agentlab/platform/utils/json';
import { aimAt, chat, send, sentError, slack } from '@/features/channels/index.ts';

export const SKIPPED = ['channel_join', 'channel_leave', 'group_join', 'group_leave']; // Slack's notices, not words
export const ACTING = ['actions', 'input']; // buttons and inputs belong to the original: a copy can't act for it
export const MAX_BLOCKS = 50;
const MENTION = /<@([A-Z][A-Z0-9_]*)(?:\|[^>]*)?>/g;
const SPECIAL = /<!(here|channel|everyone)(?:\|[^>]*)?>/g;
const GROUP = /<!subteam\^[A-Z0-9]+(?:\|([^>]*))?>/g;

export function skipped(msg: Json): boolean {
  return SKIPPED.includes(str(msg['subtype']));
}

// The message's own link: a reply's opens its thread.
function linkOf(task: Task, ts: string): string {
  const url = slack().link(task.channel, ts);
  return url && ts !== task.thread_ts ? `${url}?thread_ts=${task.thread_ts}&cid=${task.channel}` : url;
}

// What the message says, as its copy shows it: text, blocks, attachments (not link previews, which Slack adds later)
// and files. A change is an edit.
export function sig(msg: Json): string {
  const notes = arr(msg['attachments'])
    .filter((a) => !a['from_url'])
    .map((a) => a['text'] || (a['fallback'] ?? null));
  // hashed: the Python companion's signature, so the copies it made don't all read as edited after the upgrade
  return mirror.hashed([msg['text'], msg['blocks'], notes, arr(msg['files']).map((f) => f['id'])]);
}

// [name, avatar URL or ''] of whoever wrote the message: a person, the companion, or another app.
export function who(msg: Json): [string, string] {
  const user = str(msg['user']);
  const profile = rec(msg['bot_profile']);
  const icon = str(rec(profile['icons'])['image_48']);
  const s = slack();
  if (user && user === s.botUser()) return [config.NAME, icon];
  if (user && !s.botMessage(msg)) return [s.name(user), s.avatar(user)];
  return [str(profile['name']) || str(msg['username']) || 'An app', icon];
}

function esc(text: string): string {
  return text.replaceAll('&', '&amp;').replaceAll('<', '&lt;').replaceAll('>', '&gt;');
}

// The copy's first line: avatar, who, where (a link to the message itself), when, and an edit or deletion.
export function head(task: Task, there: string, msg: Json, mark = ''): Json {
  const [name, avatar] = who(msg);
  const at = Math.trunc(Number(msg['ts']));
  const when = `<!date^${at}^{date_short_pretty} at {time}|${say(at, 'stamp')}>`;
  const link = linkOf(task, str(msg['ts']));
  const line = `*${esc(name)}*  ·  ${link ? `<${link}|${there}>` : there}  ·  ${when}`;
  const elements: Json[] = avatar ? [{ type: 'image', image_url: avatar, alt_text: name }] : [];
  elements.push({ type: 'mrkdwn', text: line + (mark ? `  ·  _${mark}_` : '') });
  return { type: 'context', elements };
}

// Mentions as names: a copy notifies no one, so @-mentions become plain @Name text.
function plain(text: string): string {
  const s = slack();
  return text
    .replace(MENTION, (_m, id: string) => `@${s.name(id)}`)
    .replace(SPECIAL, '@$1')
    .replace(GROUP, (_m, label: string | undefined) => label || '@group');
}

// Blocks as they are, mentions made plain (rich text's user, usergroup and broadcast elements too).
function quiet(node: unknown): unknown {
  if (Array.isArray(node)) return node.map(quiet);
  if (typeof node !== 'object' || node === null) return node;
  const n = node as Json;
  const kind = n['type'];
  if (kind === 'user' && 'user_id' in n) {
    return { type: 'text', text: `@${slack().name(str(n['user_id']))}`, style: { bold: true } };
  }
  if (kind === 'usergroup') return { type: 'text', text: '@group', style: { bold: true } };
  if (kind === 'broadcast') return { type: 'text', text: `@${str(n['range']) || 'here'}`, style: { bold: true } };
  return Object.fromEntries(
    Object.entries(n).map(([k, v]) => [k, k === 'text' && typeof v === 'string' ? plain(v) : quiet(v)]),
  );
}

function sections(text: string): Json[] {
  const out: Json[] = [];
  for (let i = 0; i < text.length; i += 3000) {
    out.push({ type: 'section', text: { type: 'mrkdwn', text: text.slice(i, i + 3000) } });
  }
  return out;
}

// What an attachment says ('' for a link preview).
function noted(a: Json): string {
  return a['from_url'] ? '' : str(a['text']) || str(a['fallback']);
}

// The message's content exactly: its own blocks (rich text keeps every bit of formatting), else its text; then what
// its attachments say (not link previews).
export function body(msg: Json): Json[] {
  let out = arr(msg['blocks']).filter((b) => !ACTING.includes(str(b['type'])));
  if (!out.length && msg['text']) out = sections(str(msg['text']));
  for (const a of arr(msg['attachments'])) {
    const said = noted(a);
    if (said)
      out.push(
        ...sections(
          said
            .split(/\r?\n/)
            .map((line) => `>${line}`)
            .join('\n'),
        ),
      );
  }
  return (quiet(out) as Json[]).slice(0, MAX_BLOCKS - 2);
}

// One run of rich text with its style as Markdown; spaces stay outside the markers (Markdown needs that).
function styled(text: string, style: Json): string {
  if (!text.trim()) return text;
  const core0 = text.trim();
  const lead = text.slice(0, text.length - text.trimStart().length);
  const trail = text.slice(text.trimEnd().length);
  if (style['code']) return `${lead}\`${core0}\`${trail}`;
  let core = core0;
  for (const [k, mark] of [
    ['bold', '**'],
    ['italic', '_'],
    ['strike', '~~'],
  ] as const) {
    if (style[k]) core = `${mark}${core}${mark}`;
  }
  return lead + core + trail;
}

// A rich text section's runs as Markdown: text, links, mentions, channels, emoji.
function inline(elements: Json[]): string {
  const s = slack();
  const out: string[] = [];
  for (const e of elements) {
    const kind = e['type'];
    const style = rec(e['style']);
    if (kind === 'text') out.push(styled(str(e['text']), style));
    else if (kind === 'link') {
      const url = str(e['url']);
      out.push(e['text'] ? `[${styled(str(e['text']), style)}](${url})` : url);
    } else if (kind === 'user') out.push(`@${s.name(str(e['user_id']))}`);
    else if (kind === 'channel') {
      const id = str(e['channel_id']);
      out.push(`#${s.channelName(id) || id}`);
    } else if (kind === 'emoji') out.push(`:${str(e['name']) || 'None'}:`);
    else if (kind === 'broadcast') out.push(`@${str(e['range']) || 'here'}`);
    else if (kind === 'date' || kind === 'usergroup') out.push(str(e['fallback']) || str(e['usergroup_id']));
  }
  return out.join('');
}

// A rich_text block (how Slack stores what people and apps write: paragraphs, lists, quotes, code) as Markdown.
export function richMarkdown(block: Json): string {
  const parts: string[] = [];
  for (const el of arr(block['elements'])) {
    const kind = el['type'];
    if (kind === 'rich_text_section') parts.push(inline(arr(el['elements'])).replace(/^\n+|\n+$/g, ''));
    else if (kind === 'rich_text_list') {
      const pad = '  '.repeat(Number(el['indent'] || 0));
      const start = Number(el['offset'] || 0);
      const items = arr(el['elements']).map(
        (item, i) => pad + (el['style'] !== 'ordered' ? '- ' : `${start + i + 1}. `) + inline(arr(item['elements'])),
      );
      parts.push(items.join('\n'));
    } else if (kind === 'rich_text_preformatted') {
      const code = arr(el['elements'])
        .map((e) => str(e['text']) || str(e['url']))
        .join('');
      parts.push(`\`\`\`\n${code}\n\`\`\``);
    } else if (kind === 'rich_text_quote') {
      parts.push(
        inline(arr(el['elements']))
          .split('\n')
          .map((line) => `> ${line}`)
          .join('\n'),
      );
    }
  }
  return parts.filter(Boolean).join('\n\n');
}

// Only the words, lowercased, to compare two texts that differ in emoji, marks and punctuation.
function words(s: string): string {
  return (
    s
      .toLowerCase()
      .replace(/:[\p{L}\p{N}_+-]+:/gu, ' ')
      .match(/[\p{L}\p{N}_]+/gu) ?? []
  ).join(' ');
}

// The message's whole text for the hub, in the markup it was written in: an app's Markdown blocks as Markdown; section
// text, a person's message and grey notes in Slack's markup. Its `text` field is only the notification preview of a
// long message, so the blocks come first (rich text, how Slack stores what people and apps write, as Markdown).
// Mentions read as @Name; links keep their markup.
export function content(msg: Json): [string, 'markdown' | 'slack'] {
  const blocks = arr(msg['blocks']).filter((b) => !ACTING.includes(str(b['type'])));
  const md = blocks
    .filter((b) => b['type'] === 'markdown' || b['type'] === 'rich_text')
    .map((b) => (b['type'] === 'markdown' ? str(b['text']) : richMarkdown(b)));
  const secs = blocks.filter((b) => b['type'] === 'section').map((b) => str(rec(b['text'])['text']));
  let notes = blocks
    .filter((b) => b['type'] === 'context')
    .flatMap((b) => arr(b['elements']))
    .filter((e) => e['type'] === 'mrkdwn' || e['type'] === 'plain_text')
    .map((e) => str(e['text']));
  let text: string;
  let markup: 'markdown' | 'slack';
  if (md.length) [text, markup] = [md.join('\n\n'), 'markdown'];
  else [text, markup] = [secs.join('\n\n') || str(msg['text']), 'slack'];
  // a status line and its grey note often say the same thing ("🌱 Picked this up…" / "Picked this up · worked 16
  // min"): keep the fuller one only
  const said = words(text);
  if (said && notes.some((n) => words(n).startsWith(said))) text = '';
  notes = notes.filter((n) => !words(text).startsWith(words(n)));
  if (notes.length) text += `\n\n${notes.map((n) => `_${n}_`).join(' · ')}`;
  for (const a of arr(msg['attachments'])) {
    const note = noted(a);
    if (note) {
      text += `\n\n${note
        .split(/\r?\n/)
        .map((line) => `> ${line}`)
        .join('\n')}`;
    }
  }
  const s = slack();
  text = text.replace(/<@([A-Z0-9]+)>/g, (_m, id: string) => `@${s.name(id)}`);
  return [text.trim(), markup];
}

// The words alone, for when Slack refuses the blocks.
export function plainBody(msg: Json): Json[] {
  return msg['text'] ? sections(plain(str(msg['text']))) : [];
}

// Notification text: 'Alex: the first sentence'.
export function summary(text: string, msg: Json): string {
  const said = firstSentence(slack().readable(plain(str(msg['text']))), 150);
  const n = arr(msg['files']).length;
  if (said) return `${text}: ${said}`;
  return n ? `${text} sent ${plural(n, 'file')}` : text;
}

// A line naming the files that didn't come through, and why.
function filesLine(files: Attachment[]): Json[] {
  const missed = files.filter((a) => a.state !== 'sent' && a.state !== 'ready');
  if (!missed.length) return [];
  const said = missed.map((a) => `${a.name} ${a.state}${a.note ? ` (${a.note})` : ''}`).join(' · ');
  return [{ type: 'context', elements: [{ type: 'mrkdwn', text: `:paperclip: _${esc(said)}_` }] }];
}

// The copy as one mrkdwn comment (an upload Slack won't take blocks for): its head line, then the words.
function mrkdwnComment(blocks: Json[], plainBlocks: Json[]): string {
  const first = str(arr(blocks[0]?.['elements']).at(-1)?.['text']);
  return [first, ...plainBlocks.map((b) => str(rec(b['text'])['text']))].join('\n').slice(0, 4000);
}

// A Slack Web API failure in words: its message and Slack's own error code.
function slackErrorText(e: unknown): string {
  const data = rec(rec(e)['data']);
  return str(data['error']) ? `${e instanceof Error ? e.message : ''} ${str(data['error'])}`.trim() : String(e);
}

// Post a copy, files and all: its ts ('' when Slack doesn't say where an upload landed). Throws when Slack takes
// neither the blocks nor the plain words.
export async function post(
  here: readonly [string, string],
  text: string,
  blocks: Json[],
  plainBlocks: Json[],
  files: Attachment[],
): Promise<string> {
  const s = slack();
  const ready = files.filter((a) => a.state === 'ready');
  const uploads = ready.map((a) => ({ file: a.path, filename: a.name }));
  for (const asBlocks of ready.length ? [true, false] : []) {
    let r: Json;
    try {
      const shown = asBlocks
        ? { blocks: JSON.stringify([...blocks, ...filesLine(files)]) }
        : { initial_comment: mrkdwnComment(blocks, plainBlocks) };
      r = rec(
        await s.client.filesUploadV2({
          channel_id: here[0],
          thread_ts: here[1],
          file_uploads: uploads,
          ...shown,
        } as never),
      );
    } catch (error) {
      // blocks refused: the words as a comment; refused again: the files are named failed
      log.warn('mirror upload failed:', slackErrorText(error));
      if (!asBlocks) {
        for (const a of ready) {
          a.state = moveAttachment(a.state, { type: 'fail' });
          a.note = `Slack didn't take it: ${slackErrorText(error).slice(0, 120)}`;
        }
      }
      continue;
    }
    for (const a of ready) a.state = moveAttachment(a.state, { type: 'send' });
    return s.landed(here[0], r);
  }
  const ts = await send({
    source: 'notice',
    to: 'you',
    title: text,
    ...aimAt(here[0], here[1], 'owner'),
    blocks: [blocks, [...blocks.slice(0, 1), ...plainBlocks]].map((b) => [...b, ...filesLine(files)]),
  });
  if (ts === null) throw new Error(sentError().slice(0, 200));
  return ts;
}

// Change a copy in place: its blocks, else (Slack refuses them, e.g. too long) its head and plain words, as post falls
// back. Throws with the last refusal.
export async function update(
  here: readonly [string, string],
  ts: string,
  text: string,
  blocks: Json[],
  plainBlocks: Json[],
): Promise<void> {
  let last: unknown = null;
  for (const b of [blocks, plainBlocks]) {
    try {
      await slack().client.chat.update({ channel: here[0], ts, text: text.slice(0, 3000), blocks: b as never });
      return;
    } catch (error) {
      last = error;
      const why = slackErrorText(error);
      if (why.includes('ratelimited') || chat.gone(here[0], why)) break; // the plain words won't fare better
    }
  }
  throw new Error(slackErrorText(last).slice(0, 200));
}

// Say a copied message was deleted: on its copy, or below (throws when Slack refuses).
export async function gone(here: readonly [string, string], copy: string, whoName: string): Promise<void> {
  const line = `*${esc(whoName)}* deleted this message`;
  const blocks = [{ type: 'context', elements: [{ type: 'mrkdwn', text: `:wastebasket: _${line}_` }] }];
  if (copy) {
    await slack().client.chat.update({ channel: here[0], ts: copy, text: `${whoName} deleted a message`, blocks });
    return;
  }
  const ts = await send({
    source: 'notice',
    to: 'you',
    title: `${whoName} deleted a message`,
    ...aimAt(here[0], here[1], 'owner'),
    blocks: [blocks],
  });
  if (ts === null) throw new Error(sentError().slice(0, 200));
}

export const copies: mirror.SlackCopies = {
  skipped,
  sig,
  who,
  content,
  summary,
  head,
  body,
  plainBody,
  post,
  update,
  gone,
};
