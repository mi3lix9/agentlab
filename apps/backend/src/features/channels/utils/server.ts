// How the `channels` MCP server presents itself to the agent: the instructions it gives, and the tools it registers (each
// one calls a ChannelTools method, which asks the host).
import { ADAPTERS } from '@agentlab/core/chat-apps';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import type { ChannelTools } from '@/features/channels/utils/channel-tools.ts';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import { WAIT_LIVE_MAX_MS } from './setup.ts';

export const INSTRUCTIONS = [
  "Your owner's channels: their connections to chat apps (Slack, Telegram, WhatsApp, Discord), run by their channels " +
    'service. Companions listen on channels; the hub’s Channels page shows the same.',
  '- A bot app (Slack, Telegram, Discord) is a bot of its own: its channel holds exactly one companion and has no ' +
    'trigger words (people @mention it, DM it or reply to it). A new companion on a bot app gets a new channel.',
  '- A self app (WhatsApp) is the owner’s own account, shared: each companion on it has its own trigger word.',
  '- Secrets never go through you or a tool argument: ask with request_secret (delivery file) and pipe the file to ' +
    '`channel secret <channel> <key> < "$file"`, which checks the token with the app before it stores it.',
  '- After create and attach, wait_live says when the channel is live, or why not.',
  '- When anyone asks about your usage, limits or how much you have left, call usage: it reads your account pool.',
].join('\n');

const channelArg = z.string().describe('the channel id (list shows them)');
const companionArg = z.string().describe('one of your companions (its bot name)');

export function server(tools: ChannelTools): McpServer {
  const s = new McpServer({ name: 'channels', version: '1' }, { instructions: INSTRUCTIONS });
  const read = { readOnlyHint: true, destructiveHint: false };
  const write = { readOnlyHint: false, destructiveHint: false };
  s.registerTool(
    'apps',
    {
      description:
        'Each chat app: bot or self account, what it does, the secrets a channel of it needs and the setup steps the ' +
        'person follows. Give the companion to have its name in the steps.',
      inputSchema: { companion: z.string().optional(), display_name: z.string().optional() },
      annotations: read,
    },
    ({ companion, display_name }) => tools.apps(companion, display_name),
  );
  s.registerTool(
    'list',
    { description: "Your owner's channels: app, state, companions on each, secrets set.", annotations: read },
    () => tools.list(),
  );
  s.registerTool(
    'status',
    { description: "One channel's state and why.", inputSchema: { channel: channelArg }, annotations: read },
    ({ channel }) => tools.status(channel),
  );
  s.registerTool(
    'create',
    {
      description: 'A new channel on a chat app, named for the person (its label). Answers its id.',
      inputSchema: {
        app: z.enum(ADAPTERS.map((a) => a.id) as [string, ...string[]]),
        label: z.string().min(1).max(60).describe('the name the person knows it by, e.g. "Work Slack"'),
      },
      annotations: write,
    },
    ({ app, label }) => tools.create(app, label),
  );
  s.registerTool(
    'attach',
    {
      description:
        'A companion of yours listens on a channel. A bot channel takes one companion, no triggers. A shared (self) ' +
        'channel: its own trigger words (default /<companion>), optionally the default for what addresses nobody. ' +
        'access: people ids (people) who may give it work besides the owner. Again to change them.',
      inputSchema: {
        channel: channelArg,
        companion: companionArg,
        name: z.string().max(60).optional().describe('how it signs its messages where the app shows no sender'),
        triggers: z.array(z.string()).max(5).optional(),
        default: z.boolean().optional(),
        access: z.array(z.string()).max(200).optional(),
      },
      annotations: write,
    },
    ({ channel, companion, ...opts }) =>
      tools.attach(channel, companion, {
        ...(opts.name === undefined ? {} : { name: opts.name }),
        ...(opts.triggers === undefined ? {} : { triggers: opts.triggers }),
        ...(opts.default === undefined ? {} : { default: opts.default }),
        ...(opts.access === undefined ? {} : { access: opts.access }),
      }),
  );
  s.registerTool(
    'detach',
    {
      description: 'A companion stops listening on a channel.',
      inputSchema: { channel: channelArg, companion: companionArg },
      annotations: write,
    },
    ({ channel, companion }) => tools.detach(channel, companion),
  );
  s.registerTool(
    'move',
    {
      description: "A bot channel's one companion swapped for another of yours.",
      inputSchema: { channel: channelArg, companion: companionArg },
      annotations: write,
    },
    ({ channel, companion }) => tools.move(channel, companion),
  );
  s.registerTool(
    'rename',
    {
      description: "A channel's label (the person's name for it).",
      inputSchema: { channel: channelArg, label: z.string().min(1).max(40) },
      annotations: write,
    },
    ({ channel, label }) => tools.rename(channel, label),
  );
  s.registerTool(
    'whatsapp_link',
    {
      description:
        'Link a WhatsApp channel to the person’s phone: with phone (full number, country code), a pairing code they ' +
        'type on that phone; without, a QR image to scan from another screen.',
      inputSchema: { channel: channelArg, phone: z.string().max(32).optional() },
      annotations: write,
    },
    ({ channel, phone }) => tools.whatsappLink(channel, phone),
  );
  s.registerTool(
    'wait_live',
    {
      description: `Waits until the channel is live, or says what it waits on (secrets, a phone link, a failure). At most ${WAIT_LIVE_MAX_MS / SECOND_MS} s a call.`,
      // the agent's argument is in seconds: converted here, at the tool's edge
      inputSchema: {
        channel: channelArg,
        timeout_s: z
          .number()
          .int()
          .min(5)
          .max(WAIT_LIVE_MAX_MS / SECOND_MS)
          .optional(),
      },
      annotations: read,
    },
    ({ channel, timeout_s }) => tools.waitLive(channel, timeout_s === undefined ? undefined : timeout_s * SECOND_MS),
  );
  s.registerTool(
    'people',
    {
      description: "Who is on a channel (its app's directory), for access picks; query filters by name.",
      inputSchema: { channel: channelArg, query: z.string().optional() },
      annotations: read,
    },
    ({ channel, query }) => tools.people(channel, query),
  );
  s.registerTool(
    'usage',
    {
      description:
        'Your own usage: each account in your pool (account 1, 2, ...) with each window (5 hours, week): percent used ' +
        'and left, and when it resets (ISO time and "in 2h 10m").',
      annotations: read,
    },
    () => tools.usage(),
  );
  return s;
}
