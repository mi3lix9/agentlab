// The Slack transport itself, for the Slack-only features (errands, team mode, the requests channel's raw reads): set
// by main.ts when the companion runs Slack.
import type { SlackTransport } from '@agentlab/platform/chat/slack/transport';

let current: SlackTransport | null = null;

export function useSlack(transport: SlackTransport | null): void {
  current = transport;
}

export function slackOrNull(): SlackTransport | null {
  return current;
}

export function slack(): SlackTransport {
  if (!current) throw new Error('Slack is not connected to this companion');
  return current;
}
