// What changing the token fails with.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

// The hub did not take the new token, so the old one stays in use.
export class StatusRefused extends Schema.TaggedError<StatusRefused>()('StatusRefused', { message: Schema.String }) {}
