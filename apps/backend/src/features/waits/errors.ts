// What a resume job fails with: T3 did not take the "continue" (the job is tried again, then given up).
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class NudgeRefused extends Schema.TaggedError<NudgeRefused>()('NudgeRefused', { message: Schema.String }) {}
