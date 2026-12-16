import { Schema } from 'effect';

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError makes the class; it throws nothing
export class UnknownCompanionSetting extends Schema.TaggedError<UnknownCompanionSetting>()('UnknownCompanionSetting', {
  key: Schema.String,
}) {
  override get message(): string {
    return `no setting is called ${this.key}`;
  }
}

// A change of settings the settings rule refused (or one of a key that is no setting of the companion), with why.
// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError makes the class; it throws nothing
export class CompanionSettingsRefused extends Schema.TaggedError<CompanionSettingsRefused>()(
  'CompanionSettingsRefused',
  { reason: Schema.String },
) {
  override get message(): string {
    return this.reason;
  }
}

// A change made over settings that changed since the caller read them (its `ifVersion` is behind).
// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError makes the class; it throws nothing
export class CompanionSettingsChanged extends Schema.TaggedError<CompanionSettingsChanged>()(
  'CompanionSettingsChanged',
  { version: Schema.Number },
) {
  override get message(): string {
    return `the settings changed meanwhile (version ${this.version})`;
  }
}

// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError makes the class; it throws nothing
export class CompanionInvalid extends Schema.TaggedError<CompanionInvalid>()('CompanionInvalid', {
  reason: Schema.String,
}) {
  override get message(): string {
    return this.reason;
  }
}

// What the owner asked of a companion that can't be done, and why, in words for them.
// oxlint-disable-next-line unicorn/throw-new-error -- Schema.TaggedError makes the class; it throws nothing
export class CompanionRefused extends Schema.TaggedError<CompanionRefused>()('CompanionRefused', {
  message: Schema.String,
}) {
  static of(message: string): CompanionRefused {
    return new CompanionRefused({ message });
  }
}
