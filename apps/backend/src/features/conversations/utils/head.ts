// The head every thread opens with, for every kind of conversation: an icon, who, what, one status line from the phase
// model, a short summary and the links to the source thread, the owner's thread and the copy. A kind differs only in the
// data it feeds in and in the few words of its row below.
import { firstSentence, quote } from '@agentlab/platform/chat/text';
import { line, type Line, type Phase } from './phases.ts';
import type { Kind } from './kinds.ts';

// A case has two threads in the owner's DM, each with a head of its own: the copy ('case') and their private one. A
// mirror head is the first line of one copied message in the copy.
export type HeadKind = Kind | 'private' | 'mirror';

export interface HeadFacts {
  kind: HeadKind;
  me: string; // the companion's name
  who?: string; // the person the conversation is with
  verb?: string; // what they did, in words: 'asked you', 'DMed you', 'wrote to you while you are away'
  where?: string; // where they did it: 'in #general'; a mirror's: the message's place as a link
  topic?: string; // what it is about, short: what triage called it, a draft's title, a pull request (as a link)
  name?: string; // its plain name, for the thread's title: a pull request's short id
  ask?: string; // their words
  summary?: string; // what has come of it so far, or how it ended
  icon?: string; // the icon of a one-off message that is not a conversation's head (the digest, the hub's test)
  when?: string; // a mirror's: when the copied message was written
  mark?: string; // a mirror's: an edit or deletion mark
  phase?: Phase; // none: a message with no status line of its own (a notice, the digest, a mirror's first line)
  status?: Partial<Omit<Line, 'me'>>; // what the phase's line says: when, what waits, why, how it ended
  hint?: string; // after the status line: what to do with the thread
  links?: { source?: string; owner?: string; copy?: string };
}

export interface Head {
  title: string; // the name of the thread, where the chat app names threads (a Telegram topic)
  text: string; // the plain words a notification shows
  md: string;
  note: string; // the status line
}

interface Row {
  icon: string | ((f: HeadFacts) => string); // '' for none
  title: (f: HeadFacts) => string;
  text: (f: HeadFacts) => string;
  subject: (f: HeadFacts) => string; // the bold words
  tail?: (f: HeadFacts) => string; // after them, before the links
  quoted?: number; // how much of the ask is quoted (none: no quote)
  whole?: boolean; // the quote is the ask itself, cut with a mark past `quoted`, not its first sentences
  hint?: string; // after the status line
}

const QUOTE = 600; // a Slack section holds 3000 characters and a phone shows little of a long quote
const clip = (t: string, n: number): string => (t.length > n ? `${t.slice(0, n - 1)}…` : t);

const who = (f: HeadFacts): string => f.who ?? 'Someone';
const topic = (f: HeadFacts): string => (f.topic ? `: ${f.topic}` : '');
const away = (f: HeadFacts): string => `${who(f)} wrote to you ${f.where ?? ''} while you are away`.replace('  ', ' ');

const ROWS: Readonly<Record<HeadKind, Row>> = {
  case: {
    icon: ':clipboard:',
    title: (f) => `📋 ${who(f)}`,
    text: (f) => `${who(f)} messaged ${f.me}: ${firstSentence(f.ask, 120)}`,
    subject: (f) => `${who(f)} ↔ ${f.me}`,
    tail: (f) => `${f.where ? ` ${f.where}` : ''} · live copy below`,
    quoted: 600,
  },
  private: {
    icon: ':lock:',
    title: (f) => `🔒 ${who(f)}`,
    text: (f) => `You and ${f.me} about ${who(f)}'s request`,
    subject: (f) => `You ↔ ${f.me}`,
    tail: (f) => ` · about ${who(f)}'s request: "${firstSentence(f.ask, 140)}"`,
  },
  errand: {
    icon: ':eyes:',
    title: (f) => `${who(f)} ${f.verb ?? 'asked you'}`,
    text: (f) => `${who(f)} ${f.verb ?? 'asked you'}: ${firstSentence(f.ask, 120)}`,
    subject: who,
    tail: (f) => ` ${f.verb ?? 'asked you'}${topic(f)}`,
    quoted: 400,
  },
  reply: {
    icon: ':herb:',
    title: (f) => `🌿 ${who(f)}`,
    text: (f) => `${away(f)}: ${firstSentence(f.ask, 120)}`,
    subject: who,
    tail: (f) => ` wrote to you${f.where ? ` ${f.where}` : ''} while you are away`,
    quoted: QUOTE,
    whole: true,
  },
  team_look: {
    icon: ':mag:',
    title: () => 'Team look',
    text: (f) => f.topic ?? 'Looking at the team',
    subject: () => "Looking at the team's work",
    tail: () => ' while you are away',
    hint: 'Reminders go only to the people you named.',
  },
  digest: {
    icon: ':herb:',
    title: () => 'Digest',
    text: (f) => f.topic ?? 'Writing your digest',
    subject: () => 'Writing your digest',
    tail: () => ' while you are away',
    hint: 'The digest itself arrives as its own message.',
  },
  // one pull request's (a verb says what the companion is doing) or a batch's (the topic is its whole subject)
  review: {
    icon: (f) => (f.phase === 'done' && !f.verb ? ':checkered_flag:' : ':mag:'),
    title: (f) => `Reviewing ${f.name ?? ''}`.trim(),
    text: (f) => (f.verb ? `Reviewing ${f.name ?? ''}`.trim() : (f.topic ?? 'Reviewing')),
    subject: (f) => (f.verb ? `${f.verb}: reviewing ${f.topic ?? ''}`.trim() : (f.topic ?? 'Reviewing')),
    tail: (f) => (f.verb ? ". I'll keep this updated and reply here when it's done." : ''),
  },
  draft: {
    icon: ':newspaper:',
    title: (f) => `Product update: ${f.topic ?? ''}`,
    text: (f) => `Product update draft: ${f.topic ?? ''}`,
    subject: (f) => `Product update draft ready: ${f.topic ?? ''}`,
    hint: 'The preview below is exactly what will be posted.',
  },
  request: {
    icon: ':inbox_tray:',
    title: (f) => `📥 ${who(f)}`,
    text: (f) => `${who(f)} asked: ${firstSentence(f.ask, 120)}`,
    subject: who,
    tail: (f) => ` asked${f.where ? ` ${f.where}` : ''}`,
    quoted: QUOTE,
    whole: true,
  },
  notice: {
    icon: (f) => f.icon ?? ':bell:',
    title: (f) => f.name ?? f.topic ?? 'Update',
    text: (f) => f.name ?? f.topic ?? 'Update',
    subject: (f) => f.topic ?? 'Update',
    tail: (f) => (f.where ? ` · ${f.where}` : ''),
    quoted: 400,
    whole: true,
  },
  mirror: {
    icon: '',
    title: who,
    text: (f) => `${who(f)}: ${firstSentence(f.ask, 150)}`,
    subject: who,
    tail: (f) => `  ·  ${f.where ?? ''}  ·  ${f.when ?? ''}${f.mark ? `  ·  _${f.mark}_` : ''}`,
    quoted: 20_000,
    whole: true,
  },
  task: {
    icon: ':seedling:',
    title: (f) => f.topic ?? 'Task',
    text: (f) => f.topic ?? 'Task',
    subject: (f) => f.topic ?? 'Task',
    tail: (f) => (f.where ? ` · ${f.where}` : ''),
  },
};

export function head(f: HeadFacts): Head {
  const row = ROWS[f.kind];
  const links = f.links ?? {};
  const icon = typeof row.icon === 'function' ? row.icon(f) : row.icon;
  let md = `${icon ? `${icon} ` : ''}**${row.subject(f)}**${row.tail?.(f) ?? ''}`;
  if (links.copy) md += ` · [the copy](${links.copy})`;
  if (links.source) md += ` · [${f.kind === 'case' ? 'open the original' : 'open'}](${links.source})`;
  if (row.quoted && f.ask) md += `\n${quote(row.whole ? clip(f.ask, row.quoted) : firstSentence(f.ask, row.quoted))}`;
  if (f.summary) md += `\n\n${f.summary}`;
  const talk = links.owner ? `[🔒 You ↔ ${f.me}](${links.owner})` : '';
  const status = { me: f.me, at: '', ...f.status, ...(talk ? { talk } : {}) };
  const words = f.phase ? line(f.phase, status) : '';
  const asksTalk = f.phase === 'held' && talk;
  const hint = [row.hint, f.hint, talk && !asksTalk ? `talk to ${f.me} in ${talk}` : ''].filter(Boolean).join(' · ');
  return {
    title: row.title(f),
    text: row.text(f),
    md,
    note: words && hint ? `${words} · ${hint}` : words || hint,
  };
}
