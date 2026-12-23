// Which commands need root; host-changing ones re-run through sudo -n, exit 2 when a password is needed. The re-run
// goes through the launcher (cli/agentctl), never Bun directly, so the environment is rebuilt the same way.
import { Context, Effect, Layer } from 'effect';
import { accessSync, constants, statSync } from 'node:fs';
import { dirname } from 'node:path';
import { Config, type Cluster, type ConfigApi } from '@/core/config.ts';
import { LAUNCHER, Util, type Failed, type TimeoutExpired, type UtilApi } from '@/core/util.ts';
import type { Args } from '@/core/utils/args.ts';
import { backup } from '@/features/backups/index.ts';
import { needsSudo, quote, sudoCommand } from './utils/sudo.ts';

// Replaces this process with the command: the child inherits the terminal, and its exit is ours.
export type Exec = (cmd: string[]) => Effect.Effect<void>;

export interface Privileges {
  readonly dockerOk: Effect.Effect<boolean>;
  readonly readable: (path: string) => Effect.Effect<boolean>;
  // whether a dry run needs root: only when the caller can't read the config, Docker or the Cloudflare token
  readonly dryRunNeedsRoot: (args: Args) => Effect.Effect<boolean, Failed>;
  // true when this command must run as root
  readonly needsRoot: (args: Args) => Effect.Effect<boolean, Failed>;
  readonly interactive: (args: Args) => Effect.Effect<boolean>;
  readonly sudoArgv: (args: Args, argv: string[]) => Effect.Effect<string[]>;
  // Bun has no exec: the environment is passed as it is now (without `env`, Bun hands the child the one this process
  // started with)
  readonly exec: (cmd: string[]) => Effect.Effect<never>;
  // re-run through sudo when needed; fails with Needs when sudo would prompt and nobody can type
  readonly elevate: (args: Args, argv: string[], execute?: Exec) => Effect.Effect<void, Failed | TimeoutExpired>;
}

export class PrivilegesService extends Context.Service<PrivilegesService, Privileges>()(
  'agentlab/privileges/PrivilegesService',
) {
  static make(util: UtilApi, config: ConfigApi, isatty: Effect.Effect<boolean>): Privileges {
    const can = (path: string, mode: number): boolean => {
      try {
        accessSync(path, mode);
        return true;
      } catch {
        return false;
      }
    };

    const folderOf = (path: string): boolean => {
      try {
        return statSync(path).isDirectory();
      } catch {
        return false;
      }
    };

    const present = (path: string): boolean => {
      try {
        statSync(path);
        return true;
      } catch {
        return false;
      }
    };

    const dockerOk = Effect.gen(function* checking() {
      if (!(yield* util.which('docker'))) return false;
      const [rc] = yield* util.run(['docker', 'info', '--format', '{{.ID}}'], { check: false, timeout: 15 });
      return rc === 0;
    }).pipe(Effect.catch(() => Effect.succeed(false)));

    const readable = (path: string): Effect.Effect<boolean> => Effect.sync(() => !path || can(path, constants.R_OK));

    const interactive = (args: Args): Effect.Effect<boolean> => Effect.map(isatty, (tty) => !args.json && tty);

    // the cluster, or 'denied' when the caller may not read it
    const loadOrDenied = (path: string): Effect.Effect<Cluster | 'denied', Failed> =>
      config
        .load(path)
        .pipe(
          Effect.catchDefect((defect) =>
            (defect as NodeJS.ErrnoException).code === 'EACCES'
              ? Effect.succeed('denied' as const)
              : Effect.die(defect),
          ),
        );

    const dryRunNeedsRoot = (args: Args): Effect.Effect<boolean, Failed> =>
      Effect.gen(function* dryRunning() {
        if (!(yield* readable(args.config))) return true;
        const cfg = yield* loadOrDenied(args.config);
        if (cfg === 'denied') return true;
        if (!(yield* dockerOk)) return true;
        const token = cfg.cloudflare.api_token_file;
        const folder = dirname(token);
        const unreadable = yield* Effect.sync(() => folderOf(folder) && !can(folder, constants.R_OK | constants.X_OK));
        if (unreadable) return true;
        return present(token) && !(yield* readable(token));
      });

    const backupsReadable = (args: Args): Effect.Effect<boolean, Failed> =>
      Effect.gen(function* reading() {
        const cfg = yield* loadOrDenied(args.config);
        if (cfg === 'denied') return false;
        const folder = backup.root(cfg);
        if (!present(folder)) return true;
        return can(folder, constants.R_OK | constants.X_OK);
      });

    const needsRoot = (args: Args): Effect.Effect<boolean, Failed> =>
      Effect.gen(function* deciding() {
        const { cmd, action } = args;
        if (cmd === 'doctor' || cmd === 'status' || cmd === 'config') return false;
        if ((cmd === 'agent' || cmd === 'disk') && action === 'list') return false;
        if (cmd === 'backup' && action === 'list') return !(yield* backupsReadable(args));
        if (cmd === 'images') return !(yield* dockerOk);
        if (args.flag('dry_run'))
          return cmd === 'apply' ? yield* dryRunNeedsRoot(args) : !(yield* readable(args.config));
        if (cmd === 'agent' && action === 'remove' && !(args.flag('yes') || args.flag('keep_data')))
          return !(yield* readable(args.config));
        return true;
      });

    const sudoArgv = (args: Args, argv: string[]): Effect.Effect<string[]> =>
      Effect.map(interactive(args), (tty) => sudoCommand(args.config, argv, tty));

    const exec = (cmd: string[]): Effect.Effect<never> =>
      Effect.sync(() => {
        const p = Bun.spawnSync(cmd, { env: process.env, stdin: 'inherit', stdout: 'inherit', stderr: 'inherit' });
        return process.exit(p.success ? 0 : p.exitCode || 1);
      });

    const elevate = (args: Args, argv: string[], execute: Exec = exec): Effect.Effect<void, Failed | TimeoutExpired> =>
      Effect.gen(function* elevating() {
        if ((yield* util.isRoot) || !(yield* needsRoot(args))) return;
        const shown = `sudo agentctl ${argv.map(quote).join(' ')}`;
        if (!(yield* util.which('sudo'))) return yield* needsSudo(shown, 'sudo is not installed');
        // asked of the launcher itself, not `true`: a sudoers that allows only agentctl refuses `true`
        if (!(yield* interactive(args)) && (yield* util.run(['sudo', '-n', '-l', LAUNCHER], { check: false }))[0]) {
          return yield* needsSudo(shown, 'it needs root and sudo asks for a password');
        }
        yield* execute(yield* sudoArgv(args, argv));
      });

    return { dockerOk, readable, dryRunNeedsRoot, needsRoot, interactive, sudoArgv, exec, elevate };
  }

  static layer: Layer.Layer<PrivilegesService, never, Util | Config> = Layer.effect(
    PrivilegesService,
    Effect.gen(function* made() {
      return PrivilegesService.of(
        PrivilegesService.make(
          yield* Util,
          yield* Config,
          Effect.sync(() => process.stdin.isTTY),
        ),
      );
    }),
  );
}
