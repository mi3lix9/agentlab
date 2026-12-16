// What setting a handle refuses.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class NotInCluster extends Schema.TaggedError<NotInCluster>()('NotInCluster', { message: Schema.String }) {}

export class BadHandle extends Schema.TaggedError<BadHandle>()('BadHandle', { message: Schema.String }) {}

export class HandleTaken extends Schema.TaggedError<HandleTaken>()('HandleTaken', { message: Schema.String }) {}

export type HandleRefused = NotInCluster | BadHandle | HandleTaken;
