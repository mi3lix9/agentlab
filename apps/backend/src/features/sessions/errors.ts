import { Schema } from 'effect';

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError makes the class; it throws nothing
export class TokenError extends Schema.TaggedError<TokenError>()('TokenError', { why: Schema.String }) {
  override get message(): string {
    return this.why;
  }
}

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError makes the class; it throws nothing
export class NetbirdUnavailable extends Schema.TaggedError<NetbirdUnavailable>()('NetbirdUnavailable', {
  why: Schema.String,
}) {
  override get message(): string {
    return this.why;
  }
}

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError makes the class; it throws nothing
export class SignInError extends Schema.TaggedError<SignInError>()('SignInError', { why: Schema.String }) {
  override get message(): string {
    return this.why;
  }
}
