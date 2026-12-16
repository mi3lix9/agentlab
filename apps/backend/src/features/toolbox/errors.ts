// What a program of the toolbox fails with: which step, and what it said.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class ToolboxFailed extends Schema.TaggedError<ToolboxFailed>()('ToolboxFailed', {
  step: Schema.String,
  why: Schema.String,
}) {
  override get message(): string {
    return this.why;
  }
}
