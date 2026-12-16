// A run's chats are kept once, in `chats` (run_id); the run reads them from there with itself.

// A run's chats as `chats` binds them to it ('' : none): its work chat, the chat that holds its plan when that is not
// its work chat, and its own review chat.
export interface RunChats {
  work: string;
  plan: string;
  review: string;
}
export const noChats = (): RunChats => ({ work: '', plan: '', review: '' });

// the run's chats and the moment they are bound
export interface Binding {
  chats: RunChats;
  atMs: number;
}

export const ROLES = ['work', 'plan', 'review'] as const; // the purposes of a run's chats
