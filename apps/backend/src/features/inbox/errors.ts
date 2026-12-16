// What the inbox refuses: snoozing a row without saying which, and a notice that is not in the person's inbox.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class WhichRow extends Schema.TaggedError<WhichRow>()('WhichRow', { message: Schema.String }) {}

export class NoticeNotFound extends Schema.TaggedError<NoticeNotFound>()('NoticeNotFound', {
  message: Schema.String,
}) {}
