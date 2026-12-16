// What the relay refuses a computer, each in the words it is told in. The controller maps each to its status.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

// The computer's id is not one the hub has (or it never paired).
export class UnknownComputer extends Schema.TaggedError<UnknownComputer>()('UnknownComputer', {
  message: Schema.String,
}) {}

// The bearer is not the computer's token.
export class WrongToken extends Schema.TaggedError<WrongToken>()('WrongToken', { message: Schema.String }) {}

// The pairing code is wrong, spent or expired.
export class WrongCode extends Schema.TaggedError<WrongCode>()('WrongCode', { message: Schema.String }) {}

// Too many wrong codes or tokens within a minute.
export class TooManyTries extends Schema.TaggedError<TooManyTries>()('TooManyTries', { message: Schema.String }) {}

// The computer's tunnel did not answer.
export class Unreachable extends Schema.TaggedError<Unreachable>()('Unreachable', { message: Schema.String }) {}
