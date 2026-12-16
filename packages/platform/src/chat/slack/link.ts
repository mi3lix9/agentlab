// Slack's raw connection: the Socket Mode session with the app token, the Web API clients with the bot and the
// owner's user tokens. No handling: who the events are for and what to answer is the transport's (the companion's).
import { App, LogLevel, SocketModeReceiver } from '@slack/bolt';
import { WebClient } from '@slack/web-api';
import { after } from '../../io/time.ts';
import type { Logger } from '../../log/index.ts';
import type { Secret } from '../secret.ts';

export const PING_TIMEOUT = 15_000; // ms Slack's pong may take: a busy moment is not a dead socket
export const RESEND_FOR = 60_000; // ms a send made while the socket reconnects waits for the new connection
const NOT_READY = new Set([
  'slack_socket_mode_send_while_not_ready_error',
  'slack_socket_mode_send_while_disconnected_error',
]);

// The part of Socket Mode's client a send goes through (Bolt's acks of events).
export interface SocketSender {
  send(id: string, body?: object, socket?: unknown): Promise<void>;
  websocket?: { isActive(): boolean };
  once(event: 'connected', fn: () => void): unknown;
  off(event: 'connected', fn: () => void): unknown;
}

function code(error: unknown): string {
  const c = typeof error === 'object' && error !== null ? (error as Record<string, unknown>)['code'] : undefined;
  return typeof c === 'string' ? c : '';
}

// A send made while the socket reconnects (an ack, say) waits for the new connection and goes out on it, instead of
// failing unhandled and leaving Slack to deliver the event again.
export function resendWhenReady(client: SocketSender, waitMs = RESEND_FOR, log?: Logger): void {
  const send = client.send.bind(client);
  client.send = async (id, body, socket) => {
    try {
      await send(id, body, socket);
    } catch (error) {
      if (!NOT_READY.has(code(error))) throw error;
      if (!client.websocket?.isActive()) await reconnected(client, waitMs);
      log?.info('Slack socket back: sending what waited for it');
      await send(id, body); // on the new connection
    }
  };
}

function reconnected(client: SocketSender, waitMs: number): Promise<void> {
  return new Promise((resolve, reject) => {
    const back = (): void => {
      timer.cancel();
      resolve();
    };
    const timer = after(waitMs, () => {
      client.off('connected', back);
      reject(new Error(`the Slack socket was not back within ${waitMs / 1000} s`));
    });
    client.once('connected', back);
  });
}

// The Socket Mode session of one Slack app install (bot-token.txt, app-token.txt): events in, the bot's Web API client
// as app.client, Bolt's event and action routing for the transport.
export function slackApp(secret: Secret, log: Logger): App {
  const clientOptions = apiOptions(secret);
  const receiver = new SocketModeReceiver({
    appToken: secret.optional('app-token.txt') || 'xapp-missing',
    logLevel: LogLevel.WARN,
    clientPingTimeout: PING_TIMEOUT,
    installerOptions: { clientOptions },
  });
  resendWhenReady(receiver.client as unknown as SocketSender, RESEND_FOR, log);
  return new App({
    token: secret.required('bot-token.txt'),
    receiver,
    logLevel: LogLevel.WARN,
    tokenVerificationEnabled: false,
    clientOptions,
  });
}

// The install's Web API base, when it isn't slack.com's (api-url.txt: GovSlack's https://slack-gov.com/api/).
export function apiUrl(secret: Secret): string {
  return secret.optional(API_URL_FILE).trim();
}

export const API_URL_FILE = 'api-url.txt';

function apiOptions(secret: Secret): { slackApiUrl?: string } {
  const url = apiUrl(secret);
  return url ? { slackApiUrl: url } : {};
}

// The owner's own Web API client (user-token.txt), or null without one.
export function ownerClient(secret: Secret): WebClient | null {
  const token = secret.optional('user-token.txt');
  return token ? new WebClient(token, apiOptions(secret)) : null;
}
