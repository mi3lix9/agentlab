// What running the instance fails with.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

// Another instance already runs.
export class InstanceFailed extends Schema.TaggedError<InstanceFailed>()('InstanceFailed', {
  message: Schema.String,
}) {}
