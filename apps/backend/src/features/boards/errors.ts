// What boards refuse: no such board (or one the person may not know of), too little access, and a change that can't be.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class BoardNotFound extends Schema.TaggedError<BoardNotFound>()('BoardNotFound', { message: Schema.String }) {}

export class BoardForbidden extends Schema.TaggedError<BoardForbidden>()('BoardForbidden', {
  message: Schema.String,
}) {}

export class BoardRefused extends Schema.TaggedError<BoardRefused>()('BoardRefused', { message: Schema.String }) {}

// A board without a status for a role every board has: its statuses were broken outside the service.
export class StatusMissing extends Schema.TaggedError<StatusMissing>()('StatusMissing', { message: Schema.String }) {}
