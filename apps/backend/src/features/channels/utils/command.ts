// The `channel` command: its words (usage, the checks of what is typed: a channel id, a companion's name, attach's
// flags), what each of its commands does and how a run of it ends.
import { adapter, CHAT_APPS, isChatApp } from '@agentlab/core/chat-apps';
import { COMPANION_NAME } from '@agentlab/core/names';
import { ChannelId, triggerProblem } from '@agentlab/core/channels';
import { newRequestId, type ChannelRequest } from '@agentlab/platform/requests';
import { Exit } from '@/core/utils/exit.ts';
import type { Deps } from '@/features/companions/index.ts';
import { APIS, check, type Apis } from './tokens.ts';

export const USAGE = `channel: your owner's chat-app connections (channels), run by their channels service, and which of your
companions listen on each. The hub's Channels page shows them all with their state.
  channel add <id> <${CHAT_APPS.join('|')}> [--label "Name"]
                                                  a new channel (id: lowercase letters, digits and dashes); then set
                                                  its secrets and attach a companion
  channel secret <id> <key>                       set one of its secrets (the value is read from stdin, never the
                                                  command line): checked with the app first (it says what the
                                                  token is, or why it is refused), then stored, then it reconnects
  channel attach <id> <companion> [--name "Name"] [--default] [--trigger /word]... [--access <person id>]...
                                                  a companion of yours listens there: --default answers what addresses
                                                  nobody, --trigger calls it (default /<companion>), --access lets
                                                  that person give it work; again to change them
  channel detach <id> <companion>                 it stops listening there
  channel pause|resume|restart <id>               stop listening, listen again, or reconnect
  channel remove <id>                             remove it (a WhatsApp one logs its phone out; secrets are archived)
`;

export function fail(message: string): never {
  throw new Exit(`channel: ${message}`);
}

export function channelId(id: string): string {
  if (!ChannelId.safeParse(id).success) fail(`'${id}': a channel id is 2-41 lowercase letters, digits and dashes`);
  return id;
}

export function companionName(name: string): string {
  if (!COMPANION_NAME.test(name)) fail(`'${name}' is no companion name`);
  return name;
}

export interface AttachFlags {
  name: string;
  default: boolean;
  triggers: string[];
  access: string[];
}

// attach's flags; an unknown one or one without its value prints the usage.
export function attachFlags(rest: readonly string[]): AttachFlags {
  const out: AttachFlags = { name: '', default: false, triggers: [], access: [] };
  for (let i = 0; i < rest.length; i++) {
    const flag = rest[i] ?? '';
    if (flag === '--default') {
      out.default = true;
      continue;
    }
    const value = rest[++i];
    if (value === undefined) throw new Exit(USAGE);
    if (flag === '--name') out.name = value;
    else if (flag === '--trigger') out.triggers.push(value);
    else if (flag === '--access') out.access.push(value);
    else throw new Exit(USAGE);
  }
  const bad = triggerProblem(out.triggers);
  if (bad) fail(bad);
  return out;
}

// How a change reaches the host: the `companion` command's request file and its answer, and naming a new bot.
export interface HostAsker {
  request(request: ChannelRequest, waitMs: number): Promise<unknown>;
  botMade(name: string): Promise<void>;
}

export class ChannelCommand {
  private readonly d: Deps;
  private readonly asker: HostAsker;
  private readonly apis: Apis;
  private readonly fetcher: typeof fetch;

  constructor(deps: Deps, asker: HostAsker, apis = APIS, fetcher: typeof fetch = fetch) {
    this.d = deps;
    this.asker = asker;
    this.apis = apis;
    this.fetcher = fetcher;
  }

  private base(id: string): { id: string; channel: string; at: number } {
    return { id: newRequestId(), channel: channelId(id), at: Date.now() };
  }

  private async ask(request: ChannelRequest, waitMs = this.d.waitMs): Promise<void> {
    await this.asker.request(request, waitMs);
  }

  async add(id: string, app: string, label: string): Promise<void> {
    if (!isChatApp(app)) fail(`app must be one of ${CHAT_APPS.join(', ')}`);
    await this.ask({ ...this.base(id), action: 'channel-create', app, label: label || app }, this.d.createWaitMs);
    const link = app === 'slack' ? '(`companion manifest <companion>` prints the one-click link)' : '';
    const steps = adapter(app).setup(id, label || adapter(app).name, link);
    if (steps) this.d.out(`${steps}\n\n`);
    this.d.out(
      `Next: \`channel secret ${id} <key>\` for each of its secrets, then \`channel attach ${id} <companion>\`.\n`,
    );
  }

  // Checked with its app first; what it learned is said, never the value.
  async secret(id: string, key: string): Promise<void> {
    if (this.d.stdinIsTTY) this.d.err(`paste the value for ${key}, then press Ctrl-D:\n`);
    const value = (await this.d.readStdin()).trim();
    if (!value) fail('empty value; nothing was set');
    const checked = await check(key, value, this.apis, this.fetcher);
    if (!checked.ok) fail(`${key} refused: ${checked.why}; nothing was set`);
    this.d.out(`${key}: ${checked.said}\n`);
    await this.ask({ ...this.base(id), action: 'channel-secret', key, value });
    await this.ask({ ...this.base(id), action: 'channel-restart' });
  }

  async main(argv: readonly string[]): Promise<number> {
    const [command = '', id = '', ...rest] = argv;
    switch (command) {
      case 'add': {
        const [app = '', flag, label = ''] = rest;
        if (!id || !app || (flag !== undefined && (flag !== '--label' || !label)) || rest.length > 3) break;
        await this.add(id, app, label);
        return 0;
      }
      case 'secret':
        if (argv.length !== 3) break;
        await this.secret(id, rest[0] ?? '');
        return 0;
      case 'attach': {
        const [companion = '', ...flags] = rest;
        if (!id || !companion) break;
        const name = companionName(companion);
        await this.ask(
          { ...this.base(id), action: 'channel-attach', companion: name, ...attachFlags(flags) },
          this.d.createWaitMs,
        );
        await this.asker.botMade(name);
        return 0;
      }
      case 'detach':
        if (argv.length !== 3) break;
        await this.ask(
          { ...this.base(id), action: 'channel-detach', companion: companionName(rest[0] ?? '') },
          this.d.createWaitMs,
        );
        return 0;
      case 'pause':
      case 'resume':
      case 'restart':
        if (argv.length !== 2) break;
        await this.ask({ ...this.base(id), action: `channel-${command}` });
        return 0;
      case 'remove':
        if (argv.length !== 2) break;
        await this.ask({ ...this.base(id), action: 'channel-remove' }, this.d.createWaitMs);
        return 0;
      default:
        break;
    }
    this.d.err(USAGE);
    return 2;
  }
}

// What a run of the command exits with: an Exit's code (its message on stderr), 0, or the usage's 2.
export async function run(
  command: ChannelCommand,
  argv: readonly string[],
  err: (text: string) => void,
): Promise<number> {
  try {
    return await command.main(argv);
  } catch (error) {
    if (error instanceof Exit) {
      err(`${error.message.trimEnd()}\n`);
      return error.code;
    }
    throw error;
  }
}
