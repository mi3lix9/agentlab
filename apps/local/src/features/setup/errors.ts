// What pairing and starting this computer fails with.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

// The command is missing something, or a folder to share is a file: the message says what to do.
export class SetupFailed extends Schema.TaggedError<SetupFailed>()('SetupFailed', { message: Schema.String }) {}
