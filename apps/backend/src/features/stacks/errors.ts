// What the stacks feature is refused or fails with, in words for the person or the activity log.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

// The stack asked for has no compose file rendered.
export class UnknownStack extends Schema.TaggedError<UnknownStack>()('UnknownStack', { message: Schema.String }) {}

// Docker would not make a network change (or says why not): each failed change, joined.
export class NetworkFixFailed extends Schema.TaggedError<NetworkFixFailed>()('NetworkFixFailed', {
  message: Schema.String,
}) {}
