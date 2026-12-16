// A channel that is not live yet (connecting, or its service restarting) is expected after a deploy: the one state of a
// channel, said once each way at info, and no error of a call to it is a failure for as long as a restart takes.
import { CallError } from '@agentlab/core';
import type { Logger } from '@agentlab/platform/log';
import { MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';

export const CHANNEL_CONNECT_MS = 5 * MINUTE_MS; // a channel is live again within this long of a restart, else it is an outage

// What a call to a channel throws while it is away: nothing logs it, and what made the call tries again on its next pass.
export class ChannelAway extends Error {
  readonly channel: string;

  constructor(channel: string) {
    super(`${channel} is not live yet`);
    this.channel = channel;
  }
}

// The channels service says 503 while a channel connects (NotLive), and nothing answers while the service restarts.
function notLive(error: unknown): boolean {
  if (!(error instanceof CallError)) return false;
  return error.status === 0 || (error.status === 503 && error.message.includes('try again once it is live'));
}

export class Connecting {
  private since: number | null = null;
  private readonly channel: string;
  private readonly log: Logger;
  private readonly windowMs: number;

  constructor(channel: string, log: Logger, windowMs = CHANNEL_CONNECT_MS) {
    this.channel = channel;
    this.log = log;
    this.windowMs = windowMs;
  }

  // The error a failed call of this channel is thrown as: ChannelAway while it connects within the window, else as it is.
  failed(error: unknown): unknown {
    if (!notLive(error)) return error;
    const now = Date.now();
    if (this.since === null) {
      this.since = now;
      this.log.info(`${this.channel} is not live yet: what needs it waits`);
    }
    return now - this.since < this.windowMs ? new ChannelAway(this.channel) : error;
  }

  // A call went through: the channel is live.
  worked(): void {
    if (this.since === null) return;
    this.log.info(`${this.channel} is live again after ${Math.round((Date.now() - this.since) / SECOND_MS)} s`);
    this.since = null;
  }
}
