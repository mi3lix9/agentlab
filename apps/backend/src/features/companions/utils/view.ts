// What the hub shows of one companion, and the rules for the settings it writes: the shapes of its view, how a
// heartbeat reads, which choices a companion without a workspace app cannot have, and the limits on a value written.
import { ADAPTERS } from '@agentlab/core/chat-apps';
import {
  VACATION_MATTERS,
  VACATION_MATTERS_MAX,
  VACATION_ROUTES,
  VACATION_ROUTES_MAX,
} from '@agentlab/core/vacation-rules';
import { normalise, type DecisionRow, type Field, type Heartbeat } from '@agentlab/platform/companion';
import { isDownish, type ChannelState, type ChannelStatus } from '@agentlab/core/channels';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { Refusal } from '@/core/answer.ts';
import { now } from '@/core/utils/clock.ts';
import { text } from '@/core/utils/shapes.ts';
import type { EventRow, Json, SentRow, Task } from './companion-db.ts';

export const LOG_TAIL = 200_000; // bytes
export const LIVE_WITHIN_MS = 45 * SECOND_MS;
// where its owner talks to it one to one, in each app
export const DMS: Readonly<Record<string, string>> = Object.fromEntries(ADAPTERS.map((a) => [a.id, a.words.dmShort]));
// Choices that act as the owner (their Slack user token) or need a workspace: errands and team mode, dry run, and
// "everyone on the team" review requests. Only an app with `workspace` has them.
export const WORKSPACE_CHOICES: Readonly<Record<string, readonly string[]>> = {
  mode: ['team', 'owner'],
  review_requests: ['team'],
};

export type State = 'live' | 'disconnected' | 'offline' | 'unconfigured';

export interface Feature extends Field {
  value: unknown; // the owner's choice, else the default
}

// One chat app a companion runs on, and where its connection stands: derived once, here.
export interface AppLink {
  id: string;
  name: string;
  connected: boolean | null; // the heartbeat's word (null: the companion has not said)
  state: ChannelState;
  detail: string; // why it is down, connecting or waiting ('' when all is well)
  since: number | null;
  link: string; // the bot's own address (https://t.me/<bot>, the Slack workspace), or ''
  home: boolean;
  paused: boolean;
  features: Feature[];
}

export interface TemplateUpdate {
  state?: string;
  detail?: string;
  from?: string;
  to?: string;
  at?: string;
}

export interface Companion {
  name: string;
  app: string; // its first app
  app_name: string;
  apps: AppLink[];
  profile: string;
  display: string;
  url: string;
  problem: string;
  heartbeat: Heartbeat;
  state: State;
  tasks: Task[];
  task_count: number;
  asks: number; // requests and drafts waiting on the owner's OK with no task of their own
  decisions: DecisionRow[]; // on the owner now, oldest first: for their eyes only (screens decide)
  events: EventRow[]; // the activity feed (none of vacation mode's or the team watch's)
  vacation: EventRow[]; // vacation mode's and the team watch's events
  sent: SentRow[]; // what went to people and channels, newest first
  polls: Json[];
  pulls: Json[];
  template_update: TemplateUpdate;
}

export type Setting = [Field, unknown];

export function stateOf(heartbeat: Heartbeat): State {
  if (now() - (heartbeat.at ?? 0) >= LIVE_WITHIN_MS) return 'offline';
  return heartbeat.connected ? 'live' : 'disconnected';
}

export function withoutWorkspaceModes(field: Field): Field {
  const drop = WORKSPACE_CHOICES[field.key];
  if (!drop || field.type !== 'choice') return field;
  const options = (field.options ?? []).filter((o) => !drop.includes(o.value));
  const first = options[0];
  const fallback = drop.includes(String(field.default)) && first ? first.value : field.default;
  return { ...field, options, default: fallback };
}

// The value as the companion will read it, refused whole if any of it was refused; then the hub's own limits on what
// it writes: text cut to 500 characters, each person once (100 at most), one pair per GitHub login, whatever its case
// (200 at most).
export function checked(field: Field, value: unknown, appName = 'Slack'): unknown {
  const [kept, refused] = normalise(field, value, appName);
  if (refused.length) throw new Refusal(refused[0]);
  if (field.type === 'text') {
    const cap = { [VACATION_MATTERS]: VACATION_MATTERS_MAX, [VACATION_ROUTES]: VACATION_ROUTES_MAX }[field.key] ?? 500;
    return (kept === undefined || kept === null ? 'None' : text(kept)).slice(0, cap);
  }
  if (field.type === 'people') return [...new Set(kept as string[])].slice(0, 100);
  if (field.type === 'links') {
    const byLogin = new Map<string, { github: string; slack: string }>();
    for (const p of kept as { github: string; slack: string }[]) {
      byLogin.set(p.github.toLowerCase(), p); // the first login's place, the last pair
    }
    return [...byLogin.values()].slice(0, 200);
  }
  return kept;
}

// A channel as the channels service says it, as one app's connection on the companion page (its since in epoch ms). One
// that is offline, failed or removed shows as connecting until the service's grace ends, then as down since then.
export function connectionOf(s: ChannelStatus, at = Date.now()): Pick<AppLink, 'state' | 'detail' | 'since' | 'link'> {
  const grace = isDownish(s.state) && at < s.graceUntilMs;
  return {
    state: grace ? 'connecting' : s.state,
    detail: s.detail || s.reason || '',
    since: isDownish(s.state) && !grace ? Math.max(s.sinceMs, s.graceUntilMs) : s.sinceMs,
    link: s.workspace,
  };
}
