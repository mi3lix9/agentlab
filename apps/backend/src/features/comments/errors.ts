// What comments refuse: no such comment or thread, a comment that is not the person's to change, and words that can't be
// written; a refusal one tap clears carries the offer that does.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

// The person gives their agent this level on the board, then tries again (contracts' GrantOffer).
const GrantOffer = Schema.Struct({
  kind: Schema.Literal('grant'),
  board: Schema.String,
  key: Schema.String,
  agent: Schema.String,
  name: Schema.String,
  level: Schema.Literals(['read', 'work']),
});

export class CommentNotFound extends Schema.TaggedError<CommentNotFound>()('CommentNotFound', {
  message: Schema.String,
}) {}

export class CommentForbidden extends Schema.TaggedError<CommentForbidden>()('CommentForbidden', {
  message: Schema.String,
}) {}

export class CommentRefused extends Schema.TaggedError<CommentRefused>()('CommentRefused', {
  message: Schema.String,
  offer: Schema.optional(GrantOffer),
}) {}
