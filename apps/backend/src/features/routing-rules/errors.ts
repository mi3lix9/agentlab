import { Schema } from 'effect';

// What the owner asked for that the rules do not allow, in words for them (the hub answers 400 with it).
// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError makes the class; it throws nothing
export class Refused extends Schema.TaggedError<Refused>()('Refused', { message: Schema.String }) {}
