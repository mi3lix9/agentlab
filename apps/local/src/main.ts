// agentlab-local: lets an agentlab agent use this computer. The hub's command pairs it, fetches cloudflared, runs an
// MCP server here behind a token in the background, opens a quick tunnel, tells the hub where it is and checks the
// connector address end to end. No prompts: everything it needs is in the command.
import { Cause, Effect, Layer } from 'effect';
import { LOCAL_BIN } from '@agentlab/core/local-rules';
import { errorText } from '@agentlab/platform/utils/text';
import { InstanceCommand } from './features/instance/command.ts';
import { InstanceLayer } from './features/instance/index.ts';
import { SetupCommand } from './features/setup/command.ts';
import { SetupLayer, type Connect } from './features/setup/index.ts';
import { StatusCommand } from './features/status/command.ts';
import { StatusLayer } from './features/status/index.ts';
import { ConfigStore } from '@/core/config.ts';
import { Programs } from '@/core/programs.ts';
import { RunningStore } from '@/core/running.ts';
import { Say } from '@/core/say.ts';
import pkg from '@/package.json' with { type: 'json' };

const HELP = `${LOCAL_BIN} ${pkg.version}: let your agentlab agent use this computer

  ${LOCAL_BIN} --hub <address> --agent <name> --code <code>   pair, then run in the background (the hub shows this)
  ${LOCAL_BIN}             start what is saved (in the background)
  ${LOCAL_BIN} status      whether it runs, its address, its last check and its log
  ${LOCAL_BIN} show        the connector address and token again
  ${LOCAL_BIN} stop        stop it; it stays stopped until you start it
  ${LOCAL_BIN} rotate      a new token (the old one stops working)
  ${LOCAL_BIN} uninstall   remove the background service, the setup and this program

  --folder <path>    a folder the agent may read and change (repeat for more; default ~/agentlab)
  --terminal         files and the terminal: the agent runs commands as you
  --name <name>      this computer's name in the hub
  --foreground       run attached to this terminal instead, for debugging
`;

const COMMANDS = ['status', 'show', 'stop', 'rotate', 'uninstall'] as const;
type Command = (typeof COMMANDS)[number] | 'start';

const VALUE_FLAGS = new Set(['--hub', '--agent', '--code', '--folder', '--name']);
const SWITCHES = new Set(['--terminal', '--foreground', '--help', '-h', '--version']);

// what every feature stands on
export const CoreLayer = Layer.mergeAll(ConfigStore.layer, RunningStore.layer, Say.layer, Programs.layer);
const features = Layer.mergeAll(SetupLayer, StatusLayer, InstanceLayer);
const commands = Layer.mergeAll(SetupCommand.layer, StatusCommand.layer, InstanceCommand.layer).pipe(
  Layer.provide(features),
  Layer.provide(CoreLayer),
);

const program = (command: Command, args: Connect, foreground: boolean) =>
  Effect.gen(function* running() {
    if (foreground) return yield* (yield* InstanceCommand).foreground();
    switch (command) {
      case 'start':
        return yield* (yield* SetupCommand).connect(args);
      case 'status':
        return yield* (yield* StatusCommand).status();
      case 'show':
        return yield* (yield* StatusCommand).show();
      case 'stop':
        return yield* (yield* StatusCommand).stop();
      case 'rotate':
        return yield* (yield* StatusCommand).rotate();
      case 'uninstall':
        return yield* (yield* StatusCommand).uninstall();
    }
  });

export interface Parsed {
  command: Command;
  args: Connect;
  foreground: boolean;
  unknown: string[];
}

// `--flag value` or `--flag=value`; a flag's value is never mistaken for a command
export function parse(argv: string[]): Parsed {
  const values: Record<string, string[]> = {};
  const rest: string[] = [];
  const unknown: string[] = [];
  const on = new Set<string>();
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i] ?? '';
    const eq = arg.startsWith('--') ? arg.indexOf('=') : -1;
    const flag = eq < 0 ? arg : arg.slice(0, eq);
    if (VALUE_FLAGS.has(flag)) {
      const value = eq < 0 ? (argv[++i] ?? '') : arg.slice(eq + 1);
      (values[flag] ??= []).push(value);
    } else if (SWITCHES.has(flag)) on.add(flag);
    else if (arg.startsWith('-')) unknown.push(arg);
    else rest.push(arg);
  }
  const command = COMMANDS.find((c) => c === rest[0]) ?? 'start';
  const extra = rest.slice(command === 'start' ? 0 : 1);
  const one = (flag: string) => values[flag]?.[0] ?? '';
  return {
    command,
    args: {
      hub: one('--hub'),
      agent: one('--agent'),
      code: one('--code'),
      name: one('--name'),
      folders: values['--folder'] ?? [],
      terminal: on.has('--terminal'),
    },
    foreground: on.has('--foreground'),
    unknown: [...unknown, ...extra],
  };
}

async function main(argv: string[]): Promise<void> {
  if (argv.includes('--help') || argv.includes('-h') || argv[0] === 'help') {
    process.stdout.write(HELP);
    return;
  }
  if (argv.includes('--version')) {
    process.stdout.write(`${pkg.version}\n`);
    return;
  }
  const p = parse(argv);
  const needsCode = p.args.hub || p.args.agent || p.args.code;
  if (p.unknown.length || (needsCode && p.command !== 'start')) {
    process.stderr.write(`Unknown: ${p.unknown.join(' ') || argv.join(' ')}\n\n${HELP}`);
    process.exitCode = 2;
    return;
  }
  await Effect.runPromise(
    program(p.command, p.args, p.foreground).pipe(
      Effect.catchCause((cause) =>
        Effect.gen(function* failing() {
          yield* (yield* Say).fail(errorText(Cause.squash(cause)));
        }),
      ),
      Effect.provide(Layer.mergeAll(commands, Say.layer)),
    ),
  );
  // the instance ends here when a stop signal came: whatever else is still open does not keep it
  if (p.foreground) process.exit(process.exitCode ?? 0);
}

if (import.meta.main) await main(process.argv.slice(2));
