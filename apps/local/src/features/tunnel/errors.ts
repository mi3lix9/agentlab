// What the tunnel fails with.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

// The tunnel's program could not be fetched or started, or it did not say where it answers.
export class TunnelFailed extends Schema.TaggedError<TunnelFailed>()('TunnelFailed', { message: Schema.String }) {}
