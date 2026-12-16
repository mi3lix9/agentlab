// What a call into the host agent's Accounts app fails with: its CallError's text.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class HostAgentCallError extends Schema.TaggedError<HostAgentCallError>()('HostAgentCallError', {
  message: Schema.String,
}) {}
