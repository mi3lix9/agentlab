// What mentions refuse: a report of a run the agent was never dispatched, a move the run's machine does not take, and
// a call to what the agent provides (its chats, link or queue) that got no answer.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class MentionNotFound extends Schema.TaggedError<MentionNotFound>()('MentionNotFound', {
  message: Schema.String,
}) {}

export class MentionRefused extends Schema.TaggedError<MentionRefused>()('MentionRefused', {
  message: Schema.String,
}) {}

export class MentionHostUnreachable extends Schema.TaggedError<MentionHostUnreachable>()('MentionHostUnreachable', {
  message: Schema.String,
}) {}
