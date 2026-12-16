// companion: create, change and look after the owner's companions. Each is one record on this agent (kept by the
// Accounts app, edited the same from the hub); one with a bot also runs in its own container, whose code is
// /workspace/companions/<name>, and is reached in chat apps through the owner's channels (`channel`). The agent has
// no network path to the host, so every change to a bot is a request file the host's watcher acts on
// (@agentlab/platform/requests).
import { join } from 'node:path';
import { pause } from '@agentlab/platform/io/time';
import { fileText, pathExists, removeTree } from '@/core/files.ts';
import { COMPANION_NAME } from '@agentlab/core/names';
import { companionKeys } from '@agentlab/platform/cluster';
import type { CompanionInput } from '@agentlab/core/accounts';
import { READ_TOOLS, TOOLS } from '@agentlab/core/docket-model';
import {
  isChannelRequest,
  newRequestId,
  Result,
  RESULTS_DIR,
  subjectOf,
  writeRequest,
  type Request,
} from '@agentlab/platform/requests';
import type { z } from 'zod';
import { errorText } from '@agentlab/platform/utils/text';
import { SECOND_MS } from '@agentlab/platform/utils/time';
import {
  fail,
  options,
  RECORD_FLAGS,
  SLACK_MANIFEST,
  SLACK_NEW_APP,
  TEMPLATE,
  title,
  USAGE,
  type BotAction,
  type Deps,
  type Options,
  type Rec,
} from './command.ts';
import { Exit } from '@/core/utils/exit.ts';
import { names } from './live.ts';

export class Command {
  private readonly d: Deps;

  constructor(deps: Deps) {
    this.d = deps;
  }

  private say(line = ''): void {
    this.d.out(`${line}\n`);
  }

  private names(): string[] {
    return names(this.d.live);
  }

  // A companion with a bot (what the bot commands act on).
  private async known(name: string): Promise<string> {
    if (this.names().includes(name)) return name;
    if (await this.record(name, true)) {
      fail(
        `${name} has no bot: it runs as T3 chats here, asked by @mention on Docket ` +
          `(\`companion bot ${name}\` gives it one)`,
      );
    }
    const listed = this.names().join(', ') || 'none';
    fail(`no companion "${name}" here (yours: ${listed}; \`companion create\` makes one)`);
  }

  // A companion's record by handle or bot name (undefined if it has none).
  private async record(name: string, quiet = false): Promise<Rec | undefined> {
    let every: Rec[];
    try {
      every = (await this.d.records.list()).companions;
    } catch (error) {
      if (quiet) return undefined;
      throw error;
    }
    return every.find((p) => p.handle === name || p.container === name);
  }

  // Adds or changes a record -> it as kept.
  private async save(values: z.input<typeof CompanionInput>): Promise<Rec> {
    const saved = await this.d.records.save(values);
    return (await this.d.records.list()).companions.find((p) => p.id === saved.id) ?? saved;
  }

  // The record fields the flags set.
  private recordValues(opts: Options): z.input<typeof CompanionInput> {
    const out: z.input<typeof CompanionInput> = {};
    if (opts.displayName) out.name = opts.displayName;
    if (opts.role !== undefined) out.role = opts.role;
    if (opts.model !== undefined) out.model = opts.model;
    if (opts.prompt !== undefined) {
      const spec = opts.prompt;
      out.prompt = spec.startsWith('@') ? fileText(spec.slice(1)) : spec;
    }
    if (opts.tools !== undefined) {
      const spec = opts.tools;
      if (spec === 'all') out.tools = [...TOOLS];
      else if (spec === 'read') out.tools = [...READ_TOOLS];
      else if (spec === 'none') out.tools = [];
      else {
        const tools = spec
          .split(',')
          .map((t) => t.trim())
          .filter(Boolean);
        const unknown = tools.filter((t) => !(TOOLS as readonly string[]).includes(t)).toSorted();
        if (unknown.length) fail(`no tool ${unknown.join(', ')} (\`companion tools\` lists them)`);
        out.tools = tools;
      }
    }
    if (opts.connectors !== undefined) {
      out.connectors =
        opts.connectors === 'none'
          ? []
          : opts.connectors
              .split(',')
              .map((c) => c.trim())
              .filter(Boolean);
    }
    return out;
  }

  describe(p: Rec): string {
    const bot = p.container && this.names().includes(p.container);
    return (
      `@${p.handle} (${p.name}${p.role ? `, ${p.role}` : ''}) · model ${p.model}\n` +
      `  tools: ${p.tools.join(', ') || 'none'}\n` +
      `  connectors: ${p.connectors.join(', ') || 'none'}\n` +
      `  bot: ${bot ? `${p.container} (in chat apps through the channels it listens on)` : 'none: T3 chats here, asked by @mention on Docket'}`
    );
  }

  private readStatus(name: string): Record<string, unknown> | undefined {
    try {
      const status: unknown = JSON.parse(fileText(join(this.d.state, name, 'status.json')));
      return typeof status === 'object' && status !== null ? (status as Record<string, unknown>) : undefined;
    } catch {
      return undefined;
    }
  }

  // '42 s ago' for an epoch ms or ISO (UTC) time; '' if unreadable.
  ago(stamp: unknown): string {
    let at = typeof stamp === 'number' ? stamp : Number(stamp);
    if (typeof stamp !== 'number' && (typeof stamp !== 'string' || !stamp.trim() || Number.isNaN(at))) {
      at = Date.parse(`${String(stamp).slice(0, 19)}Z`);
      if (Number.isNaN(at)) return '';
    }
    const s = Math.floor((this.d.now() - at) / SECOND_MS);
    if (s < 120) return `${s} s ago`;
    return s < 7200 ? `${Math.floor(s / 60)} min ago` : `${Math.floor(s / 3600)} h ago`;
  }

  oneLine(name: string): string {
    const st = this.readStatus(name);
    if (!st) return `${name}: no status yet (not started, or it never got far enough to write one)`;
    const beat = st['heartbeat'] || st['at']; // an empty or zero heartbeat falls back to the write time
    const state = typeof st['state'] === 'string' && st['state'] ? st['state'] : beat ? 'running' : 'unknown';
    const error = typeof st['error'] === 'string' && st['error'] ? ` · last error: ${st['error']}` : '';
    const ago = beat ? this.ago(beat) : '';
    return `${name}: ${state}${ago ? ` · heartbeat ${ago}` : ''}${error}`;
  }

  async list(): Promise<void> {
    let every: Rec[] = [];
    try {
      every = (await this.d.records.list()).companions;
    } catch (error) {
      this.say(`(their records are not readable right now: ${errorText(error)})`);
    }
    const bots = this.names();
    if (!bots.length && !every.length) {
      this.say('No companions belong to this agent yet (`companion create <name>` makes one).');
    }
    for (const name of bots) {
      const p = every.find((r) => r.container === name);
      this.say(`${this.oneLine(name)} · ${p ? `@${p.handle} on Docket` : 'no record yet (`companion edit` makes it)'}`);
    }
    for (const p of every) {
      if (!bots.includes(p.container)) {
        this.say(`@${p.handle} (${p.name}): no bot, T3 chats here · tools: ${p.tools.join(', ') || 'none'}`);
      }
    }
  }

  async show(name: string): Promise<void> {
    const p = await this.record(name);
    if (!p) fail(`${name} has no record (\`companion edit ${name}\` makes one for a bot)`);
    this.say(this.describe(p));
    if (p.prompt) {
      const lines = p.prompt.replace(/\r?\n$/, '').split(/\r?\n/); // no empty line after the last newline
      this.say(`  prompt:\n${lines.map((line) => `    ${line}`).join('\n')}`);
    }
  }

  async tools(): Promise<void> {
    const got = await this.d.records.list();
    this.say('Docket tools (enforced by the Docket service):');
    for (const t of TOOLS) {
      this.say(`  ${t.padEnd(17)} ${(READ_TOOLS as readonly string[]).includes(t) ? 'reads ' : 'writes'}`);
    }
    this.say(`The agent's own chats: ${got.own.join(', ') || 'none'}`);
    const named = got.connectors.map((c) => c.name).join(', ') || 'none set up';
    this.say(`The agent's connectors a companion may be told to use (said in its prompt): ${named}`);
  }

  // Changes a record; a bot without one gets it (its handle is its name).
  async edit(name: string, opts: Options): Promise<void> {
    const p = await this.record(name);
    if (!p && !this.names().includes(name)) fail(`no companion "${name}" here (\`companion create\` makes one)`);
    const base = p ? { id: p.id } : { name: title(name), handle: name, container: name };
    this.say(this.describe(await this.save({ ...base, ...this.recordValues(opts) })));
  }

  status(name: string): void {
    this.say(this.oneLine(name));
    const st = this.readStatus(name);
    if (st) this.say(JSON.stringify(st, null, 2));
  }

  async logs(name: string, follow: boolean): Promise<number> {
    const log = join(this.d.state, name, 'logs', 'companion.log');
    if (!pathExists(log) && !follow) fail(`no log yet at ${log}`);
    return this.d.spawn(['tail', '-n', '200', ...(follow ? ['-F'] : []), log]);
  }

  // Hands one request to the host watcher and waits for its result; exits when none comes or it is not ok.
  async request(request: Request, waitMs = this.d.waitMs): Promise<Result> {
    const command = isChannelRequest(request) ? 'channel' : 'companion';
    const { companion, channel } = subjectOf(request);
    const path = writeRequest(this.d.home, request);
    const result = join(this.d.home, RESULTS_DIR, `${request.id}.json`);
    this.d.err(
      `asked the host to ${request.action} ${channel || companion}; waiting up to ${waitMs / SECOND_MS} s...\n`,
    );
    const deadline = Date.now() + waitMs;
    while (Date.now() < deadline) {
      let out: Result | undefined;
      try {
        out = Result.parse(JSON.parse(fileText(result)));
      } catch {
        await pause(250);
        continue;
      }
      this.say(JSON.stringify(out, null, 2));
      if (!out.ok) throw new Exit(`${command}: ${out.message || `the host could not ${request.action} it`}`);
      return out;
    }
    if (request.action === 'secret' || request.action === 'channel-secret') {
      removeTree(path); // don't leave the value on disk
      throw new Exit(`${command}: no answer from the host after ${waitMs / SECOND_MS} s; the secret was not set`);
    }
    throw new Exit(
      `${command}: no answer from the host after ${waitMs / SECOND_MS} s (the request stays queued: ${path})`,
    );
  }

  private base(name: string): { id: string; companion: string; at: number } {
    return { id: newRequestId(), companion: name, at: Date.now() };
  }

  async action(action: BotAction, name: string): Promise<void> {
    await this.request({ ...this.base(name), action });
    if (action !== 'stop') this.say(`check it came up: companion status ${name}; companion logs ${name}`);
  }

  // The Slack app manifest (the checkout's, else the template's: a companion with no bot yet has no checkout), renamed
  // to the display name, comments dropped.
  slackManifest(name: string, displayName: string): string {
    let manifest: string = TEMPLATE;
    try {
      manifest = fileText(join(this.d.code, name, SLACK_MANIFEST));
    } catch {
      // no checkout yet
    }
    manifest = manifest
      .replace(/\r?\n$/, '') // its lines, without an empty one after the last newline
      .split(/\r?\n/)
      .filter((line) => !line.trimStart().startsWith('#'))
      .join('\n');
    const quoted = JSON.stringify(displayName); // a JSON string is a valid YAML scalar
    // the first of each: display_information.name, bot_user.display_name
    for (const key of ['name', 'display_name']) {
      manifest = manifest.replace(new RegExp(`^(\\s*${key}:).*$`, 'm'), (_m, head: string) => `${head} ${quoted}`);
    }
    return `${manifest}\n`;
  }

  slackLink(name: string, displayName: string): string {
    return SLACK_NEW_APP + encodeURIComponent(this.slackManifest(name, displayName));
  }

  // The Slack app's one-click link, and the same manifest as YAML for "Create New App -> From a manifest" when a chat
  // mangles the long link. Any companion of this agent's, before it is on Slack or has a bot.
  async manifest(name: string, displayName: string): Promise<void> {
    const p = await this.record(name, true);
    if (!p && !this.names().includes(name)) fail(`no companion "${name}" here (\`companion create\` makes one)`);
    const shown = displayName || p?.name || title(name);
    const manifest = this.slackManifest(name, shown);
    this.say('One click (opens Slack with everything filled in):');
    this.say(this.slackLink(name, shown));
    this.say('\nOr: https://api.slack.com/apps → Create New App → From a manifest → the workspace → YAML → paste:\n');
    this.d.out(manifest);
  }

  private printBot(name: string): void {
    this.say(`\ncheckout: ${this.d.code}/${name} (a git repo; read its README, "Changing your companion")`);
    this.say(
      `\nNext: \`channel attach <id> ${name}\` puts it on one of your owner's channels (\`channel add\` makes one).`,
    );
  }

  // A new companion: its record, and with --bot its bot (asked of the host first: a name taken on the cluster leaves
  // no record behind).
  async create(name: string, opts: Options): Promise<void> {
    if (!COMPANION_NAME.test(name)) {
      fail('a name is 2-30 lowercase letters, digits and dashes, not starting or ending with a dash');
    }
    if (this.names().includes(name) || (await this.record(name))) fail(`"${name}" already exists here`);
    const displayName = opts.displayName || title(name);
    // reads only, unless told
    const values = { tools: [...READ_TOOLS], ...this.recordValues(opts), name: displayName, handle: name };
    if (!opts.bot) {
      this.say(this.describe(await this.save(values)));
      this.say(`\nMention it on an issue as @${name}: it answers in the thread, from a T3 chat here.`);
      return;
    }
    await this.request({ ...this.base(name), action: 'create', displayName }, this.d.createWaitMs);
    await this.save({ ...values, container: name });
    this.printBot(name);
  }

  // A companion without a bot gets one: the same record, now with a container.
  async bot(name: string): Promise<void> {
    const p = await this.record(name);
    if (!p) fail(`no companion "${name}" here (\`companion create\` makes one)`);
    if (p.container && this.names().includes(p.container)) fail(`${name} has a bot already`);
    if (!COMPANION_NAME.test(p.handle)) {
      fail(`a bot needs a name of lowercase letters, digits and dashes: @${p.handle} is not one`);
    }
    await this.request({ ...this.base(p.handle), action: 'create', displayName: p.name }, this.d.createWaitMs);
    await this.save({ id: p.id, container: p.handle });
    this.printBot(p.handle);
  }

  // After a first channel gave a companion its bot on the host: its record names that bot.
  async botMade(name: string): Promise<void> {
    const p = await this.record(name, true);
    if (p && !p.container) await this.save({ id: p.id, container: name });
  }

  async remove(name: string): Promise<void> {
    const p = await this.record(name);
    const hasBot = this.names().includes(name);
    if (!hasBot && !p) fail(`no companion "${name}" here`);
    if (hasBot) {
      await this.request({ ...this.base(name), action: 'remove' });
      this.say(`its bot is removed; its code stays in ${this.d.code}/${name}`);
    }
    if (p) {
      await this.d.records.remove(p.id);
      this.say(`@${p.handle} is removed: Docket no longer asks it, and its chats lose their tools`);
    }
  }

  async secret(name: string, key: string): Promise<void> {
    const known = companionKeys(this.d.secrets);
    if (!known.includes(key))
      fail(
        `"${key}" is not a secret of ${name} (known: ${known.join(', ')}; a chat app's secrets are its channel's: \`channel secret\`)`,
      );
    if (this.d.stdinIsTTY) this.d.err(`paste the value for ${key}, then press Ctrl-D:\n`);
    const read = await this.d.readStdin();
    const value = key.endsWith('.pem') ? read : read.trim();
    if (!value.trim()) fail('empty value; nothing was set');
    await this.request({ ...this.base(name), action: 'secret', key, value });
  }

  async settings(name: string, spec: string): Promise<void> {
    let settings: unknown;
    try {
      settings = JSON.parse(spec.startsWith('@') ? fileText(spec.slice(1)) : spec);
    } catch (error) {
      fail(`settings must be a JSON object or @file with one (${errorText(error)})`);
    }
    if (typeof settings !== 'object' || settings === null || Array.isArray(settings)) {
      fail('settings must be a JSON object');
    }
    await this.request({ ...this.base(name), action: 'settings', settings: settings as Record<string, unknown> });
  }

  // The checkout's tests, with its own lockfile's dependencies (the TypeScript companion: bun install, bun test).
  async test(name: string): Promise<number> {
    const src = join(this.d.code, name);
    if (!pathExists(src)) fail(`no checkout at ${src}`);
    const bun = process.execPath;
    if (pathExists(join(src, 'package.json'))) {
      const installed = await this.d.spawn([bun, 'install', '--frozen-lockfile'], src);
      if (installed !== 0) fail('installing the test dependencies failed');
    }
    return this.d.spawn([bun, 'test'], src);
  }

  async main(argv: readonly string[]): Promise<number> {
    const [command = 'list', name = '', ...rest] = argv;
    switch (command) {
      case 'list':
        if (argv.length > 1) break;
        await this.list();
        return 0;
      case 'show':
        if (argv.length !== 2) break;
        await this.show(name);
        return 0;
      case 'tools':
        if (argv.length !== 1) break;
        await this.tools();
        return 0;
      case 'edit':
        if (!name) break;
        await this.edit(name, options(rest, ['--display-name', ...Object.keys(RECORD_FLAGS)]));
        return 0;
      case 'status':
        if (argv.length !== 2) break;
        this.status(await this.known(name));
        return 0;
      case 'logs':
        if (!name || rest.some((r) => r !== '-f')) break;
        return this.logs(await this.known(name), rest.includes('-f'));
      case 'test':
        if (argv.length !== 2) break;
        return this.test(await this.known(name));
      case 'restart':
      case 'stop':
      case 'start':
        if (argv.length !== 2) break;
        await this.action(command, await this.known(name));
        return 0;
      case 'create':
        if (!name) break;
        await this.create(name, options(rest));
        return 0;
      case 'remove':
        if (argv.length !== 2) break;
        await this.remove(name);
        return 0;
      case 'bot':
        if (argv.length !== 2) break;
        await this.bot(name);
        return 0;
      case 'manifest':
        if (!name) break;
        await this.manifest(name, options(rest, ['--display-name']).displayName);
        return 0;
      case 'secret':
        if (argv.length !== 3) break;
        await this.secret(await this.known(name), rest[0] ?? '');
        return 0;
      case 'settings':
        if (argv.length !== 3) break;
        await this.settings(await this.known(name), rest[0] ?? '');
        return 0;
      default:
        break;
    }
    this.d.err(USAGE);
    return 2;
  }
}
