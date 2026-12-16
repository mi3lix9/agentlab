// What a secret change is refused with, in words for the person.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class SecretRefused extends Schema.TaggedError<SecretRefused>()('SecretRefused', { message: Schema.String }) {}

// A step of applying a secret that did not finish (a file not read or written, a command not run), as the text it ends
// the rule's line on the activity log with.
export class SecretApplyFailed extends Schema.TaggedError<SecretApplyFailed>()('SecretApplyFailed', {
  why: Schema.String,
}) {
  override get message(): string {
    return this.why;
  }
}
