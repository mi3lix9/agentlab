// The words of a conversation the companion and the hub share: what kind it is and where it stands (the conversations
// feature decides both from the facts of a task; the hub's case screen shows them).

export const KINDS = [
  'case', // a colleague's conversation, copied into the owner's DM
  'errand', // something the owner is asked to do, worked in their own thread
  'reply', // vacation mode's answer to someone who wrote while the owner is away
  'team_look', // vacation mode's look at the team's work
  'digest', // vacation mode's digest
  'review', // a pull request review
  'draft', // a product update waiting for the owner's yes
  'request', // someone's ask to the companion, waiting for the owner's yes
  'notice', // one message to the owner, with no conversation behind it
  'task', // the owner's own task
] as const;
export type ConversationKind = (typeof KINDS)[number];

export const KIND_LABELS: Readonly<Record<ConversationKind, string>> = {
  case: 'Case',
  errand: 'Errand',
  reply: 'Away reply',
  team_look: 'Team look',
  digest: 'Digest',
  review: 'Review',
  draft: 'Draft',
  request: 'Request',
  notice: 'Notice',
  task: 'Task',
};

export const CONVERSATION_PHASES = ['asked', 'drafting', 'held', 'sent', 'failed', 'stalled', 'done'] as const;
export type ConversationPhase = (typeof CONVERSATION_PHASES)[number];

export const PHASE_LABELS: Readonly<Record<ConversationPhase, string>> = {
  asked: 'Asked',
  drafting: 'Working',
  held: 'Held for you',
  sent: 'Sent',
  failed: 'Failed',
  stalled: 'Stalled',
  done: 'Done',
};
