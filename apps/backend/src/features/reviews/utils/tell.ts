// What a review says to the person who asked for it, posted and recorded as sent to them (the Sent list shows it).
import { aimAt, chat, type Aim } from '@/features/channels/index.ts';
import { conversations, send } from './host.ts';

function say(
  to: Aim,
  source: 'review' | 'notice',
  name: string,
  title: string,
  md: string | undefined,
  note: string | null,
  task: string | undefined,
): Promise<string | null> {
  return send({
    source,
    ...(task ? { task } : {}),
    to: name,
    title: title.slice(0, 200),
    text: md ?? title,
    ...to,
    ...(md ? { post: { md, note } } : {}),
  });
}

// A message for the person named (`by`: their own thread, or their chat), or, with nobody named, a notice for everyone
// who reads that thread (the verdict and the wrap-up of a review asked there): never a message to a made-up person.
export function tell(
  channel: string,
  thread: string | null,
  by: string | null,
  title: string,
  md?: string,
  note: string | null = null,
  task?: string,
): Promise<string | null> {
  const to: Aim = by ? aimAt(channel, thread, 'asker', by) : aimAt(channel, thread, 'thread');
  return say(
    to,
    by ? 'review' : 'notice',
    by ? chat.name(by) : chat.channelName(channel) || 'a thread',
    title,
    md,
    note,
    task,
  );
}

// A notice for the owner alone (the agent's sign-in expired, the usage limit): in the batch's thread when that is the owner's
// own chat, else in their private chat; gives the sent message's ts and chat, to edit it later.
export async function tellOwner(
  channel: string,
  thread: string | null,
  title: string,
  md: string,
): Promise<{ ts: string; channel: string } | null> {
  const to = await conversations.aim(null, 'owner', { here: [channel, thread] });
  const ts = await say(to, 'notice', 'you', title, md, null, undefined);
  return ts ? { ts, channel: to.channel } : null;
}
