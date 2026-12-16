// The Accounts app did not say whether a chat is a review's.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class ReviewLookupFailed extends Schema.TaggedError<ReviewLookupFailed>()('ReviewLookupFailed', {
  message: Schema.String,
}) {}
