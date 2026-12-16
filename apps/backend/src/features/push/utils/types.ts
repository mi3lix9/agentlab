// What the push feature's senders and pages pass around.
export interface Ping {
  person: string;
  title: string;
  body: string;
  subtitle: string;
  level: string; // active | timeSensitive
  group: string;
  kind: string; // question, approval, reply, failed, done, stopped, test
  profile: string; // the agent it is about
  url: string;
}

export interface Sent {
  at: number;
  kind: string;
  profile: string;
  title: string;
  subtitle: string;
  body: string;
  ok: boolean;
  detail: string;
}

export interface Subscription {
  endpoint: string;
  keys: { p256dh: string; auth: string };
  at: number; // ms
}

// {title, body, url} and what the pusher adds (tag, badge): one notification
export type Message = Record<string, unknown>;
