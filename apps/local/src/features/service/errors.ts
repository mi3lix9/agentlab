// What starting or stopping the background service fails with.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

// The system's service manager would not take the registration, or its files could not be written.
export class ServiceFailed extends Schema.TaggedError<ServiceFailed>()('ServiceFailed', { message: Schema.String }) {}
