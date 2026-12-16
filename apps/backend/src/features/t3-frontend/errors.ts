// What keeps the T3 frontend from being served or built.
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';
import { NOT_IN_RELEASE } from './utils/build.ts';

// The signing key's file could not be read or made.
export class KeyUnreadable extends Schema.TaggedError<KeyUnreadable>()('KeyUnreadable', {
  path: Schema.String,
  why: Schema.String,
}) {
  override get message(): string {
    return `the frontend's signing key ${this.path}: ${this.why}`;
  }
}

// This release has no T3 frontend overlay to build (part of the release, not of every one).
export class OverlayMissing extends Schema.TaggedError<OverlayMissing>()('OverlayMissing', {}) {
  override get message(): string {
    return NOT_IN_RELEASE;
  }
}

// A build ran and did not produce a frontend: why, in one line.
export class BuildFailed extends Schema.TaggedError<BuildFailed>()('BuildFailed', { why: Schema.String }) {
  override get message(): string {
    return this.why;
  }
}
