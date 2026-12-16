// What the shared infrastructure fails with.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

// The saved setup cannot be read, or is not one that could be read back.
export class ConfigBroken extends Schema.TaggedError<ConfigBroken>()('ConfigBroken', { message: Schema.String }) {}

// A program could not be started.
export class ProgramFailed extends Schema.TaggedError<ProgramFailed>()('ProgramFailed', { message: Schema.String }) {}
