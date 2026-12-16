// What a command or check fails with: the exit code says what the person does next.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export const OK = 0;
export const FAILED = 1;
export const NEEDS = 2;

class FailedFields extends Schema.TaggedError<FailedFields>()('Failed', {
  message: Schema.String,
  code: Schema.Number,
}) {}

// A command or check failed in a way the user must fix; printed without a stack trace.
export class Failed extends FailedFields {
  result: Record<string, unknown> = {}; // the --json result to report with the error

  constructor(message: string, code: number = FAILED) {
    super({ message, code });
  }
}

// Stopped before doing anything: re-run with --yes, or do the manual step in the message first.
export class Needs extends Failed {
  constructor(message: string) {
    super(message, NEEDS);
  }
}

// A command that ran past its timeout.
export class TimeoutExpired extends Schema.TaggedError<TimeoutExpired>()('TimeoutExpired', {
  message: Schema.String,
}) {
  constructor(message: string) {
    super({ message });
  }
}
