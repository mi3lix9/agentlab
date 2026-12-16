// What code mode's connectors fail with: a connector that did not answer its handshake or tool list (it is left out, with
// this as why), and a tool call it did not answer (the script is told as the tool's refusal).
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class ConnectorProbeFailed extends Schema.TaggedError<ConnectorProbeFailed>()('ConnectorProbeFailed', {
  message: Schema.String,
}) {}

export class ConnectorCallFailed extends Schema.TaggedError<ConnectorCallFailed>()('ConnectorCallFailed', {
  message: Schema.String,
}) {}
