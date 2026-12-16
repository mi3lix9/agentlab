// The tools of the `channels` MCP server (mcp.ts): the agent's own chats set up its owner's channels (their chat-app
// connections, run by their channels service) and which of its companions listen on each. The agent has no network
// path to the host, so every tool is a request file the host's watcher answers (@agentlab/platform/requests), and the
// host decides whose channels: always the agent's owner's.
import { join } from 'node:path';
import { ADAPTERS, isChatApp } from '@agentlab/core/chat-apps';
import type { PoolAccount } from '@agentlab/core/accounts';
import { triggerProblem } from '@agentlab/core/channels';
import { pause } from '@agentlab/platform/io/time';
import { newRequestId, Result, RESULTS_DIR, writeRequest, type ChannelRequest } from '@agentlab/platform/requests';
import type { CallToolResult } from '@modelcontextprotocol/sdk/types.js';
import { fileText, removeTree } from '@/core/files.ts';
import {
  accountOf,
  CHANGE_WAIT_MS,
  isBot,
  Listed,
  newChannelId,
  READ_WAIT_MS,
  say,
  secretsOf,
  shown,
  WAIT_LIVE_MAX_MS,
  type One,
} from './setup.ts';
import { usageOf } from './usage.ts';

// One request to the host and its answer; tests give a fake.
export type Ask = (request: ChannelRequest, waitMs: number) => Promise<Result>;

// The request as a file in the agent's home, its answer read (and removed: it may hold a QR code or the directory).
export function fileAsk(home: string, sleep = pause): Ask {
  return async (request, waitMs) => {
    const path = writeRequest(home, request);
    const answer = join(home, RESULTS_DIR, `${request.id}.json`);
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      let text: string;
      try {
        text = fileText(answer);
      } catch {
        await sleep(250);
        continue;
      }
      removeTree(answer);
      return Result.parse(JSON.parse(text));
    }
    removeTree(path); // not taken: it never will be now
    return {
      id: request.id,
      action: request.action,
      companion: '',
      channel: request.channel,
      ok: false,
      message: `no answer from the host after ${Math.round(waitMs / 1000)} s (its watcher may be down)`,
      at: Date.now(),
    };
  };
}
type Out = CallToolResult;

function ok(text: string, data?: unknown): Out {
  return { content: [{ type: 'text', text: data === undefined ? text : `${text}\n${JSON.stringify(data, null, 2)}` }] };
}

function refused(text: string): Out {
  return { content: [{ type: 'text', text }], isError: true };
}

export class ChannelTools {
  private readonly ask: Ask;
  private readonly sleep: (ms: number) => Promise<void>;
  private readonly now: () => number;
  private readonly botMade: (companion: string) => void;
  private readonly pool: () => Promise<PoolAccount[]>;

  // botMade: a companion's first channel gave it its bot on the host; its record names that bot. pool: the agent's own
  // account pool, as the hub's Accounts page reads it.
  constructor(
    ask: Ask,
    sleep = pause,
    now = () => Date.now(),
    botMade: (companion: string) => void = () => undefined,
    pool: () => Promise<PoolAccount[]> = () => Promise.resolve([]),
  ) {
    this.ask = ask;
    this.sleep = sleep;
    this.now = now;
    this.botMade = botMade;
    this.pool = pool;
  }

  async usage(): Promise<Out> {
    let accounts: PoolAccount[];
    try {
      accounts = await this.pool();
    } catch (e) {
      return refused(`could not read the account pool: ${e instanceof Error ? e.message : String(e)}`);
    }
    if (!accounts.length) return ok('No accounts in the pool, so no usage to show.');
    return ok(`${accounts.length} accounts in the pool:`, usageOf(accounts, this.now()));
  }

  private base(channel: string): { id: string; channel: string; at: number } {
    return { id: newRequestId(), channel, at: Date.now() };
  }

  private async change(request: ChannelRequest, done: string): Promise<Out> {
    const answer = await this.ask(request, CHANGE_WAIT_MS);
    if (!answer.ok) return refused(answer.message);
    if (request.action === 'channel-attach' || request.action === 'channel-move') this.botMade(request.companion);
    return ok(`${done} ${answer.message}`.trim());
  }

  async listed(): Promise<Listed | string> {
    const answer = await this.ask({ ...this.base(''), action: 'channel-list', channel: '' }, READ_WAIT_MS);
    if (!answer.ok) return answer.message;
    const parsed = Listed.safeParse(answer.data);
    return parsed.success ? parsed.data : 'the host answered with something else than a channel list';
  }

  private async one(channel: string): Promise<One | string> {
    const all = await this.listed();
    if (typeof all === 'string') return all;
    return all.find((c) => c.id === channel) ?? `${channel} is not one of your owner's channels (list shows them)`;
  }

  apps(companion = 'companion', displayName = 'Companion'): Out {
    return ok(
      'The chat apps (setup: what the person does; secrets: set each with `channel secret <channel> <key>`, which ' +
        'checks it first; Slack: `companion manifest <companion>` gives the one-click app link):',
      ADAPTERS.map((a) => ({
        app: a.id,
        name: a.name,
        account: accountOf(a.id),
        about: a.words.about,
        secrets: secretsOf(a.id),
        setup: a.setup(companion, displayName),
      })),
    );
  }

  async list(): Promise<Out> {
    const all = await this.listed();
    return typeof all === 'string' ? refused(all) : ok(`${all.length} channels:`, all.map(shown));
  }

  async status(channel: string): Promise<Out> {
    const c = await this.one(channel);
    return typeof c === 'string' ? refused(c) : ok(say(c), shown(c));
  }

  async create(app: string, label: string): Promise<Out> {
    if (!isChatApp(app)) return refused(`app must be one of ${ADAPTERS.map((a) => a.id).join(', ')}`);
    const id = newChannelId(label, app);
    const answer = await this.ask({ ...this.base(id), action: 'channel-create', app, label }, CHANGE_WAIT_MS);
    if (!answer.ok) return refused(answer.message);
    const keys = secretsOf(app).filter((s) => s.required);
    const next = keys.length
      ? `Next: its secrets (${keys.map((s) => s.key).join(', ')}) with \`channel secret ${id} <key>\`, then attach.`
      : app === 'whatsapp'
        ? 'Next: whatsapp_link to link the phone, then attach.'
        : 'Next: attach.';
    return ok(`Created ${id} (${label}). ${next}`, { id, app, label, account: accountOf(app) });
  }

  async attach(
    channel: string,
    companion: string,
    opts: { name?: string; triggers?: string[]; default?: boolean; access?: string[] },
  ): Promise<Out> {
    const c = await this.one(channel);
    if (typeof c === 'string') return refused(c);
    const triggers = opts.triggers ?? [];
    if (isBot(c.app)) {
      if (triggers.length)
        return refused(`${c.id} is a bot channel: it has no trigger words (people @mention, DM or reply to it)`);
      const other = c.attached.find((a) => a.companion !== companion);
      if (other)
        return refused(
          `${c.id} is a bot channel and ${other.companion} is on it: one companion per bot channel ` +
            '(move swaps it; a new companion gets a new channel)',
        );
    }
    const bad = triggerProblem(triggers);
    if (bad) return refused(bad);
    const request: ChannelRequest = {
      ...this.base(c.id),
      action: 'channel-attach',
      companion,
      name: opts.name ?? '',
      default: isBot(c.app) ? true : (opts.default ?? false),
      triggers,
      access: opts.access ?? [],
    };
    return this.change(request, `${companion} listens on ${c.id}.`);
  }

  async detach(channel: string, companion: string): Promise<Out> {
    return this.change({ ...this.base(channel), action: 'channel-detach', companion }, `${companion} left ${channel}.`);
  }

  async move(channel: string, companion: string): Promise<Out> {
    const c = await this.one(channel);
    if (typeof c === 'string') return refused(c);
    if (!isBot(c.app))
      return refused(`${c.id} is shared (the owner's own account): attach and detach companions there instead`);
    return this.change({ ...this.base(c.id), action: 'channel-move', companion }, `${c.id} is ${companion}'s now.`);
  }

  async rename(channel: string, label: string): Promise<Out> {
    return this.change({ ...this.base(channel), action: 'channel-rename', label }, `${channel} is "${label}" now.`);
  }

  async people(channel: string, query = ''): Promise<Out> {
    const answer = await this.ask({ ...this.base(channel), action: 'channel-people' }, READ_WAIT_MS);
    if (!answer.ok) return refused(answer.message);
    const data = answer.data as { people?: { id: string; name: string }[] } | undefined;
    const q = query.trim().toLowerCase();
    const found = (data?.people ?? []).filter((p) => !q || p.name.toLowerCase().includes(q) || p.id === query.trim());
    return ok(`${found.length} of ${answer.message}:`, { ...data, people: found.slice(0, 100) });
  }

  // Starts linking, then waits for the code or QR the service shows.
  async whatsappLink(channel: string, phone = ''): Promise<Out> {
    const digits = phone.replace(/[\s()-]/g, '');
    if (digits && !/^\+?\d{6,20}$/.test(digits)) return refused('phone: the full number with its country code');
    const answer = await this.ask({ ...this.base(channel), action: 'channel-link', phone: digits }, READ_WAIT_MS);
    if (!answer.ok) return refused(answer.message);
    const want = digits ? 'code' : 'qr';
    const deadline = this.now() + 30_000;
    while (this.now() < deadline) {
      const c = await this.one(channel);
      if (typeof c === 'string') return refused(c);
      if (c.state === 'live') return ok(`${c.id} is linked and live.`);
      const l = c.linking;
      if (l?.state === 'failed') return refused(`linking ${c.id} failed: ${l.error || 'no reason given'}`);
      if (l?.state === 'code' && want === 'code' && l.code)
        return ok(
          `Pairing code for ${c.id}: ${l.code}\nOn the phone: WhatsApp -> Settings -> Linked devices -> Link a ` +
            'device -> Link with phone number instead, and type the code. Then wait_live.',
        );
      if (l?.state === 'qr' && want === 'qr' && l.qr.startsWith('data:image/png;base64,'))
        return {
          content: [
            {
              type: 'text',
              text:
                `QR code for ${c.id}: scan it in WhatsApp -> Settings -> Linked devices -> Link a device (it renews ` +
                'every minute: call again if it expired). Then wait_live.',
            },
            { type: 'image', data: l.qr.slice('data:image/png;base64,'.length), mimeType: 'image/png' },
          ],
        };
      await this.sleep(1_000);
    }
    return refused(`${channel} showed no ${want === 'code' ? 'pairing code' : 'QR code'} in 30 s; try again`);
  }

  // Until the channel is live, or a state that waits on someone (the reason given), or the timeout.
  async waitLive(channel: string, timeoutMs = 90_000): Promise<Out> {
    const deadline = this.now() + Math.min(Math.max(timeoutMs, 5_000), WAIT_LIVE_MAX_MS);
    let last: One | string = '';
    while (this.now() < deadline) {
      last = await this.one(channel);
      if (typeof last === 'string') return refused(last);
      const set = last.secrets;
      const missing = secretsOf(last.app)
        .filter((s) => s.required && !set[s.key])
        .map((s) => s.key);
      if (last.state === 'live') return ok(`${last.id} is live.`, shown(last));
      if (last.state === 'failed') return refused(`${last.id} failed (${last.reason ?? 'no reason'}): ${last.detail}`);
      if (last.state === 'paused') return refused(`${last.id} is paused: the owner resumes it on the hub.`);
      if (last.state === 'unconfigured' && missing.length)
        return refused(`${last.id} waits for its secrets: ${missing.join(', ')} (\`channel secret ${last.id} <key>\`)`);
      if (last.state === 'pairing' && last.app === 'whatsapp' && !last.linking)
        return refused(`${last.id} waits to be linked to the phone: whatsapp_link.`);
      await this.sleep(3_000);
    }
    if (typeof last === 'string') return refused(`${channel}: no answer in time`);
    return refused(`${last.id} is not live yet: ${say(last)} Call wait_live again to keep waiting.`);
  }
}
