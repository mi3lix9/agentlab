// What a watch's step fails with when it threw something that is no Error.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class WatchStepFailed extends Schema.TaggedError<WatchStepFailed>()('WatchStepFailed', {
  message: Schema.String,
}) {}

// The owner's `watch` command refused or failed: what to print.
export class WatchCommandFailed extends Schema.TaggedError<WatchCommandFailed>()('WatchCommandFailed', {
  message: Schema.String,
}) {}

// T3 reports no model to put a watch's chat on.
export class WatchModelMissing extends Schema.TaggedError<WatchModelMissing>()('WatchModelMissing', {
  message: Schema.String,
}) {}
