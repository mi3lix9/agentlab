// What the hub's relay refuses or answers badly.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

// The hub did not take the request; `status` is 0 when it did not answer at all.
export class HubRefused extends Schema.TaggedError<HubRefused>()('HubRefused', {
  message: Schema.String,
  status: Schema.Number,
}) {}

// The hub answered with something this program cannot read.
export class HubUnreadable extends Schema.TaggedError<HubUnreadable>()('HubUnreadable', {
  message: Schema.String,
}) {}
