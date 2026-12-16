// What choosing a display setting refuses, and what a request for a page may not have.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class UnknownSetting extends Schema.TaggedError<UnknownSetting>()('UnknownSetting', {
  message: Schema.String,
}) {}

// A route or a thing in it that is not there for this viewer (the hub answers 404).
export class HubNotFound extends Schema.TaggedError<HubNotFound>()('HubNotFound', { message: Schema.String }) {}

// A thing that is there but not this viewer's (the hub answers 403).
export class HubForbidden extends Schema.TaggedError<HubForbidden>()('HubForbidden', { message: Schema.String }) {}
