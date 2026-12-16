// What a dependency run fails with: why it could not go on (a release it cannot read, a Bun it cannot verify, a run that
// ended as failed). The service's caller reads the words.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class DepsRunFailed extends Schema.TaggedError<DepsRunFailed>()('DepsRunFailed', { why: Schema.String }) {
  override get message(): string {
    return this.why;
  }
}
