// Agents' companion and channel requests, from ~/.agentlab/requests on each agent's own disk (read through SafeFolder: an agent's
// symlink never sends root elsewhere). Each file is taken at once; a secret is written here and now, so its value never
// reaches a job, a result, an event or a log; everything else becomes a `request` job, answered in ~/.agentlab/results.
import { join } from 'node:path';
import { adapter, isChatApp } from '@agentlab/core/chat-apps';
import { COMPANION_NAME } from '@agentlab/core/names';
import { person, type ClusterJson } from '@agentlab/platform/cluster';
import { CHANNELS_UID } from '@agentlab/core/channels';
import { SafeFolder } from '@agentlab/platform/files/safe';
import { asTrimmedScalar as str } from '@agentlab/platform/utils/json';
import { MINUTE_MS } from '@agentlab/platform/utils/time';
import {
  MAX_PER_TICK,
  MAX_REQUEST_BYTES,
  newRequestId,
  parseRequest,
  isChannelRequest,
  Request,
  REQUESTS_DIR,
  RESULTS_DIR,
  resultFile,
  subjectOf,
  type ChannelRequest,
} from '@agentlab/platform/requests';
import { makeFolder, pathExists } from '@/core/files.ts';
import type { Host } from '@/core/host-context.ts';
import { dockerReach, reads, type Reach } from '@/features/channels/index.ts';
import { companionKeys, readMap } from '@/features/secrets/index.ts';
import { normalise, type FieldRule } from '@agentlab/platform/companion/settings-rule';
import { errorText } from '@agentlab/core/text-rules';
import { settingsCall, type SettingsCall } from './settings-call.ts';

export type Answer = [ok: boolean, message: string, data?: unknown];

// The agent's companions: {name: the apps of the channels it is attached to, its default channels' first}.
export function companionsOf(cfg: ClusterJson, agent: string): Map<string, string[]> {
  const appsOf = (name: string): string[] => {
    const on = cfg.channels.flatMap((c) => c.attach.filter((a) => a.companion === name).map((a) => [c.app, a.default]));
    return [...new Set([...on.filter(([, d]) => d), ...on.filter(([, d]) => !d)].map(([app]) => String(app)))];
  };
  return new Map(cfg.companions.filter((c) => c.agent === agent).map((c) => [c.name, appsOf(c.name)]));
}

// The answer an agent finds in ~/.agentlab/results: the new form, or for a request of the old form, that form.
export function writeResult(home: string, request: Shown, answer: Answer, legacy?: string): void {
  const [ok, message, data] = answer;
  const { id, action, companion, channel = '' } = request; // one by one: a secret request's value is never copied
  using results = new SafeFolder(home, RESULTS_DIR, { create: true });
  if (legacy) results.writeJsonFile(`${legacy}.json`, { at: Date.now() / 1000, action, companion, ok, message });
  else
    results.writeJsonFile(resultFile(id), {
      id,
      action,
      companion,
      channel,
      ok,
      message,
      ...(data === undefined ? {} : { data }),
      at: Date.now(),
    });
}

// A request as its answer names it.
export interface Shown {
  id: string;
  action: string;
  companion: string;
  channel?: string;
}

export function shownOf(request: Request): Shown {
  return { id: request.id, action: request.action, ...subjectOf(request) };
}

// The answer to the agent and on the hub's feed. A results folder the agent broke (a link, a file) is noted on the feed
// and never throws: it must not stop other agents' requests, nor make a finished job run again.
export function answerAgent(
  host: Host,
  agent: string,
  home: string,
  request: Shown,
  answer: Answer,
  legacy?: string,
): void {
  const [ok, said] = answer;
  let message = said;
  try {
    writeResult(home, request, answer, legacy);
  } catch (error) {
    message += ` (result not written: ${(error as NodeJS.ErrnoException).code ?? (error as Error).name})`;
  }
  const kind = request.channel ? 'channel' : 'companion';
  host.events.record(kind, `${agent}: ${request.action} ${request.channel || request.companion}`, message, ok);
}

// Why an agent may not make this channel request, or '': channel requests follow the companion policy; a channel is
// its owner's (the agent's owner's), and only the agent's own companions attach to it.
// Reads follow ownership only. Another person's channel is refused in the same words as one that doesn't exist.
export function channelRefusal(cfg: ClusterJson, agent: string, request: ChannelRequest): string {
  if (request.action === 'channel-list') return ''; // answers with the owner's channels alone
  const read = request.action === 'channel-people';
  if (!read && !cfg.companion_policy.self_service)
    return 'agents may not change channels here ([companion_policy] self_service = false): ask your owner to use the hub';
  const owner = cfg.agents.find((a) => a.id === agent)?.owner ?? '';
  const channel = cfg.channels.find((c) => c.id === request.channel);
  const ours = channel !== undefined && owner !== '' && channel.owner === person(owner);
  if (request.action === 'channel-create') {
    if (!channel) return '';
    return ours
      ? `you have a channel ${request.channel} already`
      : `the channel id ${request.channel} is not available; pick another`;
  }
  if (!ours) return `${request.channel} is not one of your owner's channels`;
  if (request.action === 'channel-detach' && !companionsOf(cfg, agent).has(request.companion))
    return `${request.companion} is not one of your companions`;
  // attaching or moving to a companion that has no bot yet gives it one; a bot of another agent's is never theirs
  if (
    (request.action === 'channel-attach' || request.action === 'channel-move') &&
    cfg.companions.some((c) => c.name === request.companion && c.agent !== agent)
  )
    return `${request.companion} is not one of your companions`;
  return '';
}

// A secret of one of the owner's channels, into that channel's secrets folder (0600, the channels service's uid). The
// channel reconnects with it on `channel restart`.
export function saveChannelSecret(host: Host, id: string, app: string, key: string, value: string): Answer {
  const files = isChatApp(app) ? [...adapter(app).secrets.required, ...adapter(app).secrets.optional] : [];
  const map = readMap(host.secretsMap);
  const known = files.filter((f) => map[`channels/{channel}/${f}`]?.['generated'] !== true); // bridge keys: agentctl's
  if (!known.includes(key))
    return [false, `unknown secret '${key.slice(0, 60)}' for a ${app} channel; known: ${known.join(', ') || 'none'}`];
  if (!value.trim()) return [false, 'the secret value must be a non-empty string'];
  const base = join(host.paths.secrets, 'channels');
  makeFolder(base, 0o700);
  using folder = new SafeFolder(base, id, { create: true, uid: CHANNELS_UID });
  folder.write(key, `${value.trim()}\n`, { mode: 0o600, uid: CHANNELS_UID });
  return [true, `${key} saved for ${id}; \`channel restart ${id}\` reconnects it with it`];
}

// A secret for one of the agent's companions, into that companion's own secrets folder (0600, the companion's uid).
export function saveSecret(host: Host, name: string, key: string, value: string): Answer {
  const known = companionKeys(readMap(host.secretsMap));
  if (!known.includes(key)) {
    return [false, `unknown secret '${key.slice(0, 60)}' for a companion; known: ${known.join(', ')}`];
  }
  if (!value.trim()) return [false, 'the secret value must be a non-empty string'];
  const base = join(host.paths.secrets, 'companions');
  makeFolder(base, 0o700);
  using folder = new SafeFolder(base, name, { create: true });
  folder.write(key, `${value.trim()}\n`, { mode: 0o600 });
  return [true, `${key} saved for ${name}; it restarts within a minute to pick it up`];
}

// Each value checked by the settings rule; with the companion's settings-schema.json (written once it ran), only its
// keys are taken. A key with anything refused is left as it was and named in the answer. What is taken goes to the
// companion's API, which keeps it in its settings table; a companion that is not running takes nothing.
export async function saveSettings(
  host: Host,
  name: string,
  apps: readonly string[],
  payload: Record<string, unknown>,
  call: SettingsCall,
  agent: string,
): Promise<Answer> {
  const first = apps[0] ?? 'slack';
  const homeApp = isChatApp(first) ? adapter(first).name : first; // 'whatsapp' -> 'WhatsApp', as the hub names it
  makeFolder(host.paths.companions);
  using folder = new SafeFolder(host.paths.companions, name, { create: true });
  const schema = folder.readJson('settings-schema.json');
  const fields = Array.isArray(schema)
    ? new Map(
        (schema as unknown[])
          .filter((d): d is FieldRule & { key?: unknown } => typeof d === 'object' && d !== null)
          .map((d) => [String(d.key), d] as const),
      )
    : undefined;
  const taken: Record<string, unknown> = {};
  const refused: string[] = [];
  for (const [key, value] of Object.entries(payload)) {
    if (fields && !fields.has(key)) {
      refused.push(`${key} (not one of its settings)`);
      continue;
    }
    const [kept, why] = normalise(fields?.get(key) ?? {}, value, homeApp); // no schema: taken as it is
    if (why.length) refused.push(`${key} (${why[0] ?? ''})`);
    else taken[key] = kept;
  }
  if (Object.keys(taken).length) {
    try {
      await call(host, name, { values: taken, by: `agent:${agent}` });
    } catch (error) {
      return [false, `settings of ${name} not changed: ${errorText(error)}`];
    }
  }
  const message = `settings of ${name} updated: ${Object.keys(taken).sort().join(', ') || 'nothing'}`;
  return [!refused.length, refused.length ? `${message}; refused: ${refused.join(', ')}` : message];
}

// Why a request file that didn't parse was refused, in words the agent can act on.
function refusal(bytes: Uint8Array, why: string): string {
  try {
    const raw = JSON.parse(new TextDecoder().decode(bytes)) as { companion?: unknown };
    if (typeof raw.companion === 'string' && !COMPANION_NAME.test(raw.companion)) {
      return `'${raw.companion.slice(0, 40)}' is no companion name: 2-30 lowercase letters, digits and dashes`;
    }
  } catch {
    // not JSON: why says so
  }
  return why;
}

// What happens to one request at intake: answered at once, or a job; never both.
export async function take(
  host: Host,
  agent: string,
  home: string,
  request: Request,
  queue: (request: Request) => Promise<unknown>,
  legacy?: string,
  reach: Reach = dockerReach,
  settings: SettingsCall = settingsCall(),
): Promise<void> {
  if (isChannelRequest(request)) {
    const cfg = host.cluster();
    const why = channelRefusal(cfg, agent, request);
    const shown = shownOf(request);
    if (why) {
      answerAgent(host, agent, home, shown, [false, why], legacy);
    } else if (request.action === 'channel-secret') {
      const app = cfg.channels.find((c) => c.id === request.channel)?.app ?? '';
      const answer = saveChannelSecret(host, request.channel, app, request.key, request.value);
      answerAgent(host, agent, home, shown, answer, legacy);
    } else if (request.action === 'channel-list') {
      answerAgent(host, agent, home, shown, await reads.list(host, agent, reach), legacy);
    } else if (request.action === 'channel-people') {
      answerAgent(host, agent, home, shown, await reads.people(host, agent, request, reach), legacy);
    } else if (request.action === 'channel-link') {
      answerAgent(host, agent, home, shown, await reads.link(host, request, reach), legacy);
    } else {
      await queue(request);
    }
    return;
  }
  const mine = companionsOf(host.cluster(), agent);
  const apps = mine.get(request.companion);
  const shown = shownOf(request);
  let answer: Answer | undefined;
  if (request.action !== 'create' && !apps) answer = [false, `${request.companion} is not one of your companions`];
  else if (request.action === 'secret') answer = saveSecret(host, request.companion, request.key, request.value);
  else if (request.action === 'settings')
    answer = await saveSettings(host, request.companion, apps ?? [], request.settings, settings, agent);
  if (!answer) {
    await queue(request);
    return;
  }
  answerAgent(host, agent, home, shown, answer, legacy);
}

// take() for one file an agent wrote; anything that goes wrong is the agent's answer by its kind only, never with what
// the request held.
async function takeFile(
  host: Host,
  agent: string,
  home: string,
  request: Request,
  queue: (request: Request) => Promise<unknown>,
  legacy?: string,
  reach: Reach = dockerReach,
  settings: SettingsCall = settingsCall(),
): Promise<void> {
  try {
    await take(host, agent, home, request, queue, legacy, reach, settings);
  } catch (error) {
    const failed: Answer = [false, `${request.action} failed: ${(error as Error).name}`];
    answerAgent(host, agent, home, shownOf(request), failed, legacy);
  }
}

// What an agent on the Python image (until its update, which waits for it to be idle) still writes: the old
// <action>~companion~<name> form. Answered as the new form is, the answer in the old form, where the old `companion`
// command waits. `text` is the file's first bytes; the caller removes the file.
export const OLD_REQUEST = /^(create|remove|secret|settings|restart|stop|start)~companion~(.+)$/;

// An old request file's action and JSON body as a request of the new form; [request] or [undefined, why].
export function requestOf(action: string, name: string, payload: unknown, at: number): [Request | undefined, string] {
  const body =
    typeof payload === 'object' && payload !== null && !Array.isArray(payload)
      ? (payload as Record<string, unknown>)
      : undefined;
  if (['create', 'secret', 'settings'].includes(action) && !body) {
    return [undefined, 'this request needs a JSON object in the file'];
  }
  const base = { id: newRequestId(), companion: name, at };
  const b = body ?? {};
  const fields: Record<string, unknown> =
    action === 'create'
      ? { displayName: (str(b['display_name']) || name).slice(0, 60) }
      : action === 'secret'
        ? { key: b['key'], value: b['value'] }
        : action === 'settings'
          ? { settings: b }
          : {};
  const checked = Request.safeParse({ ...base, action, ...fields });
  if (checked.success) return [checked.data, ''];
  if (action === 'secret') return [undefined, 'the secret value must be a non-empty string'];
  return [undefined, 'the request does not fit'];
}

export async function takeOld(
  host: Host,
  agent: string,
  home: string,
  filename: string,
  text: string,
  queue: (request: Request, legacy: string) => Promise<unknown>,
): Promise<void> {
  const match = OLD_REQUEST.exec(filename);
  const [, action = '', name = ''] = match ?? [];
  const shown = { id: '', action, companion: name };
  if (!COMPANION_NAME.test(name)) {
    // the agent's text, bounded and quoted on the hub's feed
    const quoted = `'${name.slice(0, 40)}'`;
    const why = `${quoted} is no companion name: 2-30 lowercase letters, digits and dashes`;
    try {
      writeResult(home, shown, [false, why], filename);
    } catch {
      // its results folder is broken: the feed still says why
    }
    host.events.record('companion', `${agent}: ${action} ${quoted}`, why, false);
    return;
  }
  if (Buffer.byteLength(text) > MAX_REQUEST_BYTES) {
    const why = `the request is larger than ${MAX_REQUEST_BYTES / 1024} KB`;
    answerAgent(host, agent, home, shown, [false, why], filename);
    return;
  }
  if (action !== 'create' && !companionsOf(host.cluster(), agent).has(name)) {
    answerAgent(host, agent, home, shown, [false, `${name} is not one of your companions`], filename);
    return;
  }
  let payload: unknown = {};
  if (text.trim()) {
    try {
      payload = JSON.parse(text);
    } catch {
      payload = undefined;
    }
  }
  const [request, why] = requestOf(action, name, payload, Date.now());
  if (!request) answerAgent(host, agent, home, shown, [false, why], filename);
  else await takeFile(host, agent, home, request, (r) => queue(r, filename), filename);
}

const TMP_KEPT_MS = MINUTE_MS; // a writer's temporary file this old was left behind, not still being written

// One round over every agent's request folder; `queue` gets a request that becomes a job (`legacy`: the old file name).
export async function intake(
  host: Host,
  queue: (agent: string, request: Request, legacy?: string) => Promise<unknown>,
  reach: Reach = dockerReach,
  settings: SettingsCall = settingsCall(),
): Promise<void> {
  for (const a of host.cluster().agents) {
    const home = join(a.path, 'home');
    if (!a.path || !pathExists(home)) continue;
    let folder: SafeFolder;
    try {
      folder = new SafeFolder(home, REQUESTS_DIR);
    } catch (error) {
      const code = (error as NodeJS.ErrnoException).code;
      if (code !== 'ENOENT' && code !== 'ENOTDIR') {
        host.events.record('agent', `${a.id}: request folder refused`, code ?? String(error), false);
      }
      continue;
    }
    using requests = folder;
    for (const name of requests.names().slice(0, MAX_PER_TICK)) {
      // a file still being written, renamed into place in a moment
      if (name.endsWith('.tmp') && Date.now() - requests.mtimeMs(name) < TMP_KEPT_MS) continue;
      const bytes = requests.isFile(name) ? requests.readBytes(name, MAX_REQUEST_BYTES + 1) : undefined;
      requests.remove(name); // first: it may hold a secret
      if (!bytes) continue;
      if (OLD_REQUEST.test(name) && !name.endsWith('.tmp')) {
        const text = new TextDecoder().decode(bytes);
        await takeOld(host, a.id, home, name, text, (r, legacy) => queue(a.id, r, legacy));
        continue;
      }
      const parsed = parseRequest(name, bytes);
      if (!parsed.ok) {
        if (parsed.id) {
          const why = refusal(bytes, parsed.why);
          try {
            writeResult(home, { id: parsed.id, action: '', companion: '' }, [false, why]);
          } catch {
            // its results folder is broken: the feed still says why
          }
          host.events.record('companion', `${a.id}: refused a request`, why, false);
        }
        continue;
      }
      await takeFile(host, a.id, home, parsed.request, (r) => queue(a.id, r), undefined, reach, settings);
    }
  }
}
