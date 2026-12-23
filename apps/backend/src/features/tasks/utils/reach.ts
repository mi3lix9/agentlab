// Who can see a sent message, in the words of the agent's receipt, so it never says a message reached someone it didn't.
import { chat } from '@/features/channels/index.ts';
import type { Item, Task } from './shapes.ts';

const place = (channel: string): string => `#${chat.channelName(channel) || channel}`;

// '' for an item that has not gone out (or is not a message).
export function reach(task: Task, it: Item): string {
  if (it.kind !== 'message' || it.state !== 'sent') return '';
  if (it.change?.['deleted']) return 'Deleted since; nobody can see it any more';
  const who = task.party?.user ? chat.name(task.party.user) : '';
  switch (it.to ?? '') {
    case 'thread':
      if (chat.isDm(task.channel)) {
        return task.party && task.party.kind !== 'owner'
          ? `Posted in this thread with ${who}; nobody else got it`
          : 'Posted in your thread with the owner; nobody else got it';
      }
      return `Posted in this thread in ${place(task.channel)}; everyone in the thread can see it`;
    case 'owner':
      return 'Sent to the owner in their own chat with you; nobody else got it';
    case 'colleague':
      return `Sent to ${it.label ?? who} in their thread; the owner sees a copy`;
    case 'requester':
      return `Sent to ${it.label ?? who} in their thread`;
    case 'private':
      return `Moved to ${it.label ?? who}'s private chat with you; nobody else got it`;
    case 'people': {
      const own = it.post?.to?.some((u) => chat.writesAsOwner(u)) ? ' — from your own number' : '';
      return `Sent ${it.where || `to ${it.label ?? 'them'} by DM`}${own}`;
    }
    case 'channel':
      return `Posted ${it.where || `in ${it.label ?? 'the channel'}`}; everyone in the channel can see it`;
    default:
      return '';
  }
}
