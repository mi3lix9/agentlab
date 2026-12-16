// What the Linear sync refuses or fails with: Linear not answering or turning a request down, what the person asked
// that can't be, and a board or an import that is not there.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

// `message` is in words for the person; `detail` is what the call failed with, for the board's note and the job's log.
export class LinearUnreachable extends Schema.TaggedError<LinearUnreachable>()('LinearUnreachable', {
  message: Schema.String,
  detail: Schema.String,
  status: Schema.optional(Schema.Number),
  host: Schema.optional(Schema.String),
}) {}

export class LinearRefused extends Schema.TaggedError<LinearRefused>()('LinearRefused', { message: Schema.String }) {}

export class LinearNotFound extends Schema.TaggedError<LinearNotFound>()('LinearNotFound', {
  message: Schema.String,
}) {}
