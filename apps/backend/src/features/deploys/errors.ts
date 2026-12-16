// What an agentctl run in its unit fails with: the unit would not start, or it went away with no exit code.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class UnitNotStarted extends Schema.TaggedError<UnitNotStarted>()('UnitNotStarted', { why: Schema.String }) {
  override get message(): string {
    return `could not start: ${this.why}`;
  }
}

export class UnitLost extends Schema.TaggedError<UnitLost>()('UnitLost', {}) {
  override get message(): string {
    return 'stopped without an exit code (did the host restart?); check the log, then try again';
  }
}
