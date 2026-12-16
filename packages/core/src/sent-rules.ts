// What produced a message that went out (the messages table's `source`, the hub's Sent filter): a case's or errand's
// message to a person, a post or poll in a channel or to people, a vacation reply, a team reminder, the digest, a review's
// comment or result, someone's login, and a notice to the owner (not "sent to someone": Sent hides them until asked).
export const SENT_SOURCES = ['message', 'post', 'vacation', 'reminder', 'digest', 'review', 'login', 'notice'] as const;
export type SentSource = (typeof SENT_SOURCES)[number];
