// The service's refusals: what a caller asked for that it may not (409 over HTTP), and a channel not live yet (503 over
// HTTP; a send's job tries again later).
/* oxlint-disable unicorn/throw-new-error -- Schema.TaggedError<Self>() makes a class, it throws nothing */
import { Schema } from 'effect';

export class ChannelRefused extends Schema.TaggedError<ChannelRefused>()('ChannelRefused', {
  message: Schema.String,
}) {
  static of(message: string): ChannelRefused {
    return new ChannelRefused({ message });
  }
}

// A send the channel's minute has no room for yet: it may go at `until` (epoch ms), its job waits till then.
export class Held extends Schema.TaggedError<Held>()('Held', { until: Schema.Number }) {
  override get message(): string {
    return `the channel's minute is full; the send waits until ${new Date(this.until).toISOString()}`;
  }
}

export class NotLive extends Schema.TaggedError<NotLive>()('NotLive', { state: Schema.String }) {
  override get message(): string {
    return `the channel is ${this.state}; try again once it is live`;
  }
}
