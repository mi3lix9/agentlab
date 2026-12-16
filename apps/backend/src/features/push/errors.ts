// What the push feature fails with: a browser's subscription it refuses, and a look it could not finish.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class NotASubscription extends Schema.TaggedError<NotASubscription>()('NotASubscription', {
  message: Schema.String,
}) {}

// A person's look at the cases waiting on them failed (reading them, or handing a push to the queue).
export class PushFailed extends Schema.TaggedError<PushFailed>()('PushFailed', { message: Schema.String }) {}

// An agent's phone-ping check failed (reading its chats, or handing a ping to the queue); the message is what the
// Notifications page shows as why the agent is not watched.
export class WatchFailed extends Schema.TaggedError<WatchFailed>()('WatchFailed', { message: Schema.String }) {}
