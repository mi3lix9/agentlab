// What the link refuses: a call to an agent with no live link (the call fails as unreachable, and its job tries again).
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class AgentUnreachable extends Schema.TaggedError<AgentUnreachable>()('AgentUnreachable', {
  message: Schema.String,
}) {}
