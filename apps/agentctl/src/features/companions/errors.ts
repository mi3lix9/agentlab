// What a companion's checkout fails with when git cannot be run in it safely.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

// The checkout, or a folder above it, is a link or a file: nothing runs through it.
export class CompanionsNotPlain extends Schema.TaggedError<CompanionsNotPlain>()('CompanionsNotPlain', {
  message: Schema.String,
}) {}

// There is no checkout (or no .git in it) yet.
export class CompanionsNoCheckout extends Schema.TaggedError<CompanionsNoCheckout>()('CompanionsNoCheckout', {
  message: Schema.String,
}) {}
