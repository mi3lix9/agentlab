// One message to a person or channel, posted and recorded together: the record (the messages table, which the hub's Sent
// list, the activity feed and the digest read) is made for every message, ok or not, with where it is and why the chat
// app did not take it, so what the owner sees of what the companion did is what went. It lives with the chat apps so every
// feature can send through it, and nothing else posts. Every message says who may read it (audience.ts), and a message
// that does not fit where it goes is refused here, recorded as refused with the reason, whoever sent it.
import type { PostOptions } from '@agentlab/platform/chat';
import type { SentMessage } from '@agentlab/platform/companion';
import { errorText } from '@agentlab/platform/utils/text';
import { COMP, log } from '@/core/companion-config.ts';
import { refusal, type Aim } from './audience.ts';
import * as chat from './chat.ts';
import { slack } from './slack-ref.ts';

// Where it goes and who may read it (audience.ts), with the message: no default, so every sender says.
export type Outgoing = SentMessage &
  Aim & {
    notify?: string; // the plain text the chat app shows in a notification, when it is not the title
    post?: PostOptions;
    // Slack's own blocks, each way of showing the message in turn: the first the app takes goes (the mirror's copies)
    blocks?: readonly (readonly unknown[])[];
    filesOnly?: boolean; // nothing to post: the files that go (upload) are the message
    // the files that go after the text: the names that went (the message is recorded once they have)
    upload?: () => Promise<readonly string[]>;
    landed?: () => Promise<string | null>; // where the files landed, when the chat app did not say (read after upload)
  };

// A line posted to a place and not recorded (a note under a card), or a file sent on its own.
export type Note = Aim & { line: string };

let failure = '';

// Why the last message the chat app did not take was refused.
export const sentError = (): string => failure || chat.lastError();

async function posted(out: Outgoing): Promise<string | null> {
  failure = '';
  if (out.filesOnly) return '';
  if (!out.blocks) return chat.post(out.channel, out.thread, out.notify ?? out.title, out.post);
  for (const blocks of out.blocks) {
    try {
      const r = await slack().client.chat.postMessage({
        channel: out.channel,
        ...(out.thread ? { thread_ts: out.thread } : {}),
        text: (out.notify ?? out.title).slice(0, 3000),
        blocks: [...blocks] as never,
        unfurl_links: false,
        unfurl_media: false,
      });
      return r.ts ?? '';
    } catch (error) {
      const code = (error as { data?: { error?: unknown } }).data?.error;
      failure = `${errorText(error)}${typeof code === 'string' ? ` ${code}` : ''}`.slice(0, 200);
      log.warn('a message was refused:', failure);
    }
  }
  return null;
}

// Does the message fit where it goes? '' when it does, else why not (said in the log, so a refusal is never silent).
async function fits(aim: Aim, what: string): Promise<string> {
  const why = await refusal(aim);
  if (why) log.warn(`${what} not sent to ${aim.channel}: ${why}`);
  return why;
}

// Post `out` and record it; its ts, null when it did not fit where it goes or the chat app refused it (recorded too, with
// why: the caller says what it meant by it). A message of files alone gives '' (no ts).
export async function send(out: Outgoing): Promise<string | null> {
  const misfit = await fits(out, `"${out.title.slice(0, 60)}"`);
  const ts = misfit ? null : await posted(out);
  let why = misfit ? `refused: ${misfit}` : ts === null ? sentError() : '';
  if (misfit) failure = why;
  let ok = ts !== null && out.ok !== false;
  let files = out.files ?? [];
  let at = ts || null;
  try {
    if (ts !== null && out.upload) files = await out.upload();
    if (ts !== null && !at && out.landed) at = await out.landed();
  } catch (error) {
    ok = false;
    why = errorText(error).slice(0, 300);
    throw error;
  } finally {
    COMP.sent({
      source: out.source,
      task: out.task,
      to: out.to,
      title: out.title,
      text: out.text ?? out.post?.md ?? out.notify ?? out.title,
      files,
      link: out.link ?? chat.messageLink(out.channel, at),
      ok,
      channel: out.channel,
      ts: at,
      thread: out.thread,
      why,
    });
  }
  return ts;
}

// A line under a card or in a thread that is no message of its own (not recorded): its ts, null when it did not fit
// where it goes or the chat app refused it.
export async function note(n: Note): Promise<string | null> {
  const misfit = await fits(n, 'a note');
  if (misfit) {
    // a note that went is no message of its own, but one that was refused is on the Sent list, with why
    COMP.sent({
      source: 'notice',
      to: chat.channelName(n.channel) || n.channel,
      title: n.line.slice(0, 200),
      text: n.line,
      files: [],
      link: '',
      ok: false,
      channel: n.channel,
      ts: null,
      thread: n.thread,
      why: `refused: ${misfit}`,
    });
    return null;
  }
  return chat.noteOnly(n.channel, n.thread, n.line);
}

// Files sent to a place, with an optional Markdown comment: the ts of their message where known. Throws when they do not
// fit where they go or the chat app refuses them (as chat.upload does).
export async function upload(
  to: Aim,
  paths: readonly string[],
  comment: string | null = null,
  find = false,
): Promise<string | null> {
  const why = await fits(to, 'files');
  if (why) throw new chat.RefusedError(`refused: ${why}`);
  return chat.upload(to.channel, to.thread, paths, comment, find);
}
