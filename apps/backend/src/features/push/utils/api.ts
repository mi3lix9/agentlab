// What the rest of the hub calls the push feature through: plain calls over the Effect services (entry/hub/layers.ts).
import type { Effect } from 'effect';
import type { NotASubscription } from '@/features/push/errors.ts';
import type { KeyState, Result } from './bark.ts';
import type { BarkSettings, Reregister } from './settings.ts';
import type { Message, Ping, Sent, Subscription } from './types.ts';

export interface PushApi {
  people(): string[]; // everyone with a web push subscription
  subscriptions(email: string): Subscription[];
  // adds this browser's subscription to the person's own (the newest MAX_SUBSCRIPTIONS)
  subscribe(email: string, sub: unknown): Effect.Effect<string, NotASubscription>;
  unsubscribe(email: string, endpoint: string): string;
  settings(email: string): BarkSettings; // made with its encryption key the first time
  reregister(email: string): Reregister | null; // read without making the person's settings
  update(email: string, change: Partial<BarkSettings>): BarkSettings;
  history(email: string): Sent[]; // newest first
  record(p: Ping, result: Result): void;
  // a refusal for want of a push token marks the person's phone for re-registration; a push that went clears it
  note(email: string, result: Result): void;
}

export interface Mark {
  runs: string; // the ISO time of the last finished run seen
  requests: string; // and of the last request
}

export interface SentApi {
  webPushSeen(email: string): string[]; // the cases that waited at the person's last look
  setWebPushSeen(email: string, cases: readonly string[]): void;
  pingMark(agent: string, nowMs: number): Mark | undefined; // undefined: none, or too old to catch up from
  setPingMark(agent: string, mark: Mark): void;
  pingedAt(thread: string): number | undefined; // epoch ms
  setPingedAt(thread: string, atMs: number): void;
  alertsSent(): { at: number | undefined; ids: Set<string> }; // `at`: the newest notice sent (epoch ms)
  addAlerts(sent: readonly { id: string; at: number }[]): void; // notice ids with their times (epoch ms)
}

export interface BarkApi {
  readonly url: string;
  unsendable(s: BarkSettings): string; // why this person can't be sent anything at all ('' when they can)
  payload(p: Ping, s: BarkSettings): Record<string, unknown>;
  post(payload: Record<string, unknown>): Promise<Result>;
  check(key: string): Promise<KeyState>;
  serverUp(): Promise<boolean>;
}

export interface WebPushApi {
  publicKey(): string; // what the browser subscribes with (applicationServerKey)
  vapid(endpoint: string, at?: number): string; // the Authorization header for a push to the endpoint
  send(sub: Subscription, message: Message, caseKey: string, fetcher?: typeof fetch): Promise<number>;
}
