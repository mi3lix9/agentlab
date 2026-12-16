// What the Accounts page's sign-ins and buttons refuse.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

// A sign-in the agent does not have (the hub asked for a flow or connector that is not there).
export class NoSuchSignIn extends Schema.TaggedError<NoSuchSignIn>()('NoSuchSignIn', { message: Schema.String }) {}

// An action or target the Accounts page does not have (a 400, never a message to show).
export class UnknownAction extends Schema.TaggedError<UnknownAction>()('UnknownAction', {
  message: Schema.String,
}) {}
