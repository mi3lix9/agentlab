// The Slack-only features (errands, team mode, the requests channel, the mirror's copies, polls' voters) through the
// channels service: a Slack transport of the companion's own whose Web API clients send each call to the companion's
// Slack channel there (contracts/channels SLACK_READS as queries, SLACK_WRITES as sends the floor checks). Nothing here
// holds a token or opens a connection; what Slack answers comes back as Slack's own answer.
import { basename, join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { SlackTransport } from '@agentlab/platform/chat/slack/transport';
import type { ChannelContext, Json, Transport } from '@agentlab/platform/chat';
import { SLACK_READS, SLACK_WRITES, type Send } from '@agentlab/core/channels';
import { App, type Receiver } from '@slack/bolt';
import { WebClient, type FilesUploadV2Arguments } from '@slack/web-api';
import type { ChannelLink } from '@agentlab/platform/chat/remote';
import { copyFileTo, makeFolder, removeTree } from '@/core/files.ts';

const BASE = 'http://channel.invalid/api/';
type Read = (typeof SLACK_READS)[number];
type Write = (typeof SLACK_WRITES)[number];

function isRead(method: string): method is Read {
  return (SLACK_READS as readonly string[]).includes(method);
}

function isWrite(method: string): method is Write {
  return (SLACK_WRITES as readonly string[]).includes(method);
}

// A form-encoded Web API body back to its arguments (nested ones travel as JSON).
function argsOf(body: unknown): Json {
  const params = new URLSearchParams(typeof body === 'string' ? body : '');
  const out: Json = {};
  for (const [k, v] of params) {
    if (k === 'token') continue;
    try {
      out[k] = /^[[{]/.test(v) ? (JSON.parse(v) as unknown) : v;
    } catch {
      out[k] = v;
    }
  }
  return out;
}

// What the companion holds as `<channel>/<id>` goes to Slack bare.
function bare(value: unknown, prefix: string): unknown {
  if (typeof value === 'string') return value.startsWith(prefix) ? value.slice(prefix.length) : value;
  if (Array.isArray(value)) return value.map((v) => bare(v, prefix));
  if (value && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([k, v]) => [k, bare(v, prefix)]));
  }
  return value;
}

function answer(body: unknown): Response {
  return Response.json(body, { status: 200 });
}

export interface RemoteSlackOptions {
  prefix: string | null; // what the companion's ids of this channel start with (`<channel>/`), null for bare ids
  link: ChannelLink;
  spool: string; // the companion's spool folder, as mounted here
}

export interface RemoteSlackIds {
  botUser: () => string; // the bot's Slack user id, as Slack has it
  dmOwner: () => string; // the owner's DM with the bot, as the companion holds ids
  files: Pick<Transport, 'fetchFile' | 'fetchRef' | 'download'>; // the channel's, which holds the bot token
}

// One call through the channel: a read as a query, a write as a send; a refusal reads as Slack's own `ok: false`.
async function call(o: RemoteSlackOptions, method: string, raw: Json, owner: boolean): Promise<Json> {
  const args = o.prefix ? (bare(raw, o.prefix) as Json) : raw;
  if (isRead(method)) {
    const { result } = await o.link.query({ op: 'slackApi', method, args, owner });
    return (result ?? {}) as Json;
  }
  if (isWrite(method) && !owner) {
    const target = args['channel'] ?? args['channel_id'];
    const conversation = typeof target === 'string' ? target : '';
    const send: Send = { op: 'slackApi', conversation, method, args };
    const got = await o.link.send(send);
    if (got.refused) return { ok: false, error: got.refused };
    return got.answer ?? { ok: true, ts: got.ts };
  }
  return { ok: false, error: `${method} is not one the channel makes for a companion` };
}

class RemoteWebClient extends WebClient {
  private readonly o: RemoteSlackOptions;

  constructor(o: RemoteSlackOptions, owner: boolean) {
    super(owner ? 'remote-owner' : 'remote-bot', {
      slackApiUrl: BASE,
      retryConfig: { retries: 0 },
      fetch: async (input, init) => {
        const method = String(input instanceof Request ? input.url : input).slice(BASE.length);
        return answer(await call(o, method, argsOf(init?.body), owner));
      },
    });
    this.o = o;
  }

  // The files go through the spool: copied in, uploaded by the channel, cleared.
  override async filesUploadV2(options: FilesUploadV2Arguments): ReturnType<WebClient['filesUploadV2']> {
    const batch = join('out', randomUUID());
    const dir = join(this.o.spool, batch);
    makeFolder(dir);
    try {
      const raw = options as unknown as Json;
      const uploads = (Array.isArray(raw['file_uploads']) ? raw['file_uploads'] : []) as Json[];
      const file_uploads = uploads.map((u, i) => {
        const name = `${i}-${basename(String(u['file']))}`;
        copyFileTo(String(u['file']), join(dir, name));
        return { ...u, file: join(batch, name) };
      });
      const got = await call(this.o, 'files.uploadV2', { ...raw, file_uploads }, false);
      if (got['ok'] === false) throw new Error(String(got['error']));
      return got as unknown as Awaited<ReturnType<WebClient['filesUploadV2']>>;
    } finally {
      removeTree(dir);
    }
  }
}

// Bolt wants a receiver; this transport never serves (the channel hears Slack for it).
const NO_RECEIVER: Receiver = {
  init: () => undefined,
  start: () => Promise.resolve(),
  stop: () => Promise.resolve(),
};

// This transport never connects, so who the bot is and the owner's DM with it come from the channel's directory.
class RemoteSlackTransport extends SlackTransport {
  private readonly ids: RemoteSlackIds;

  constructor(ctx: ChannelContext, opts: ConstructorParameters<typeof SlackTransport>[1], ids: RemoteSlackIds) {
    super(ctx, opts);
    this.ids = ids;
  }

  override botUser(): string {
    return this.ids.botUser();
  }

  override dmOwner(): string {
    return this.ids.dmOwner();
  }

  // Files are downloaded by the channels service (the bot token is its secret, not the companion's).
  override fetchFile(f: Json, folder: string): Promise<[string, string]> {
    return this.ids.files.fetchFile(f, folder);
  }

  override fetchRef(ref: string, folder: string): Promise<[string, string]> {
    return this.ids.files.fetchRef(ref, folder);
  }

  override download(files: readonly Json[], folder: string): Promise<string[]> {
    return this.ids.files.download(files, folder);
  }
}

export function remoteSlack(
  ctx: ChannelContext,
  o: RemoteSlackOptions,
  ids: RemoteSlackIds,
  actsAsOwner: boolean,
): SlackTransport {
  const client = new RemoteWebClient(o, false);
  const app = new App({ token: 'remote-bot', receiver: NO_RECEIVER, tokenVerificationEnabled: false });
  return new RemoteSlackTransport(ctx, { client, user: actsAsOwner ? new RemoteWebClient(o, true) : null, app }, ids);
}
