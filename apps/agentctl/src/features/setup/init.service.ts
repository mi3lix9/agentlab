// `agentctl init`: PATH, the `agentlab` group and a starter cluster.toml; never overwrites a config.
import { Context, Effect, Layer } from 'effect';
import {
  accessSync,
  chmodSync,
  constants,
  lstatSync,
  mkdirSync,
  readFileSync,
  realpathSync,
  statSync,
  symlinkSync,
  unlinkSync,
} from 'node:fs';
import { dirname, join } from 'node:path';
import { Config, type ConfigApi } from '@/core/config.ts';
import { Failed, Needs } from '@/core/errors.ts';
import { LAUNCHER, Plan, REPO, Util, type UtilApi } from '@/core/util.ts';
import type { Fails } from '@/core/utils/calling.ts';
import { limitedSudo } from '@/features/privileges/index.ts';
import {
  GROUP,
  parseGroup,
  type EditOptions,
  type EditResult,
  type GetGroup,
  type Group,
  type InitOptions,
  type InitResult,
} from './utils/init.ts';

export interface SetupInit {
  // the group as getent has it, null when there is none
  getGroup(name: string): Effect.Effect<Group | null, Fails>;
  // /usr/local/bin/agentctl -> the launcher, unless it already is
  link(plan: Plan, binDir: string, target: string): Effect.Effect<void, Fails>;
  // true when the user was added to the group (they must log in again)
  group(plan: Plan, name: string, user: string, get?: GetGroup): Effect.Effect<boolean, Fails>;
  // the starter cluster.toml; an existing one only gets its group and mode, never its content
  configFile(plan: Plan, path: string, example: string, name: string, get?: GetGroup): Effect.Effect<void, Fails>;
  init(configPath: string, opts?: InitOptions): Effect.Effect<InitResult, Fails>;
  // edit the config in $VISUAL / $EDITOR (via sudoedit when not writable), then check it
  edit(configPath: string, opts?: EditOptions): Effect.Effect<EditResult, Fails>;
}

export class SetupInitService extends Context.Service<SetupInitService, SetupInit>()(
  'agentlab/setup/SetupInitService',
) {
  static make(util: UtilApi, config: ConfigApi): SetupInit {
    const isLink = (path: string): boolean => {
      try {
        return lstatSync(path).isSymbolicLink();
      } catch {
        return false;
      }
    };

    const realpath = (path: string): string => {
      try {
        return realpathSync(path);
      } catch {
        return path;
      }
    };

    const writable = (path: string): boolean => {
      try {
        accessSync(path, constants.W_OK);
        return true;
      } catch {
        return false;
      }
    };

    const getGroup = (name: string): Effect.Effect<Group | null, Fails> =>
      Effect.map(util.run(['getent', 'group', name], { check: false }), ([rc, out]) => parseGroup(rc, out));

    const link = (plan: Plan, binDir: string, target: string): Effect.Effect<void, Fails> =>
      Effect.gen(function* linking() {
        const path = join(binDir, 'agentctl');
        if (isLink(path) && realpath(path) === realpath(target)) return;
        if ((yield* util.exists(path)) && !isLink(path)) {
          return yield* new Failed(
            `${path} exists and is not a link to agentlab: move it away, then re-run agentctl init`,
          );
        }
        yield* plan.change(
          `link ${path} -> ${target}`,
          null,
          Effect.sync(() => {
            mkdirSync(binDir, { recursive: true });
            if (isLink(path)) unlinkSync(path);
            symlinkSync(target, path);
          }),
        );
      });

    const group = (plan: Plan, name: string, user: string, get: GetGroup = getGroup): Effect.Effect<boolean, Fails> =>
      Effect.gen(function* grouping() {
        if ((yield* get(name)) === null) yield* plan.change(`create group ${name}`, ['groupadd', '--system', name]);
        if (user && user !== 'root') {
          const g = yield* get(name);
          if (!g?.members.includes(user)) {
            yield* plan.change(`add ${user} to group ${name}`, ['usermod', '-aG', name, user]);
            return true;
          }
        }
        return false;
      });

    const configFile = (
      plan: Plan,
      path: string,
      example: string,
      name: string,
      get: GetGroup = getGroup,
    ): Effect.Effect<void, Fails> =>
      Effect.gen(function* configuring() {
        if (yield* util.exists(path)) {
          yield* util.say(`  kept ${path} (init never overwrites it)`);
          // a pre-existing config must stay readable by the group; only ownership and mode change, never content
          const g = yield* get(name);
          const st = statSync(path);
          if (g && (st.gid !== g.gid || (st.mode & 0o777) !== 0o640)) {
            yield* plan.change(
              `set ${path} to root:${name} 0640`,
              null,
              Effect.gen(function* owning() {
                yield* util.chown(path, 0, g.gid);
                yield* Effect.sync(() => {
                  chmodSync(path, 0o640);
                });
              }),
            );
          }
          return;
        }
        yield* plan.change(
          `create ${path} from cluster.example.toml (root:${name} 0640)`,
          null,
          Effect.gen(function* creating() {
            yield* Effect.sync(() => {
              mkdirSync(dirname(path), { recursive: true, mode: 0o755 });
            });
            const g = yield* get(name);
            const text = yield* Effect.sync(() => readFileSync(example, 'utf8'));
            yield* util.writeAtomic(path, text, 0o640, { uid: 0, gid: g ? g.gid : 0 });
          }),
        );
      });

    return {
      getGroup,
      link,
      group,
      configFile,
      init: (configPath, opts = {}) =>
        Effect.gen(function* initializing() {
          const plan = opts.plan ?? new Plan(false, util);
          const get = opts.get ?? getGroup;
          const user = opts.user ?? process.env['SUDO_USER'] ?? '';
          yield* link(plan, opts.binDir ?? '/usr/local/bin', LAUNCHER);
          const joined = yield* group(plan, GROUP, user, get);
          yield* configFile(plan, configPath, join(REPO, 'cluster.example.toml'), GROUP, get);
          const steps = [
            'agentctl setup             # a few questions, then everything is installed and started',
            `(or edit ${configPath} yourself, then: agentctl install && agentctl apply)`,
          ];
          if (joined)
            steps.unshift(`log out and back in (or run \`newgrp ${GROUP}\`) so ${user} is in the ${GROUP} group`);
          yield* util.say('next:');
          for (const s of steps) yield* util.say(`  ${s}`);
          return { next: steps };
        }),
      edit: (configPath, opts = {}) =>
        Effect.gen(function* editing() {
          // under a limited sudo the editor would run as root (and nano's ^T runs a shell), and root-owned config is
          // writable here: what they save is root's config. sudoedit edits a copy as them, then apply vets it.
          if (yield* limitedSudo(util)) {
            return yield* new Failed(
              `config edit would run an editor as root, which this sudo rule does not allow: run \`sudoedit ${configPath}\` ` +
                'yourself (not through sudo agentctl), then `sudo agentctl apply`',
            );
          }
          if (!(opts.isatty ?? process.stdin.isTTY)) {
            return yield* new Needs(
              `config edit opens an editor and needs a terminal: edit ${configPath} directly instead`,
            );
          }
          if (!(yield* util.exists(configPath)))
            return yield* new Failed(`${configPath} not found: run agentctl init first`);
          const editor = opts.editor || process.env['VISUAL'] || process.env['EDITOR'] || 'nano';
          const runner = opts.runner ?? ((cmd, runOpts) => util.run(cmd, runOpts));
          if (writable(configPath)) {
            yield* runner(['sh', '-c', `${editor} "$1"`, 'editor', configPath], { check: false, capture: false });
          } else {
            yield* runner(['sudoedit', configPath], {
              check: false,
              capture: false,
              env: { ...process.env, SUDO_EDITOR: editor },
            });
          }
          const cfg = yield* config.load(configPath).pipe(
            Effect.map((loaded) => loaded as typeof loaded | null),
            Effect.catchDefect((error) =>
              (error as NodeJS.ErrnoException).code === 'EACCES' ? Effect.succeed(null) : Effect.die(error),
            ),
          );
          if (cfg === null) {
            yield* util.say(
              `saved; you cannot read ${configPath} to check it: run agentctl doctor (as a member of ${GROUP})`,
            );
            return { checked: false };
          }
          yield* util.say(`${configPath} is valid: ${cfg.agents.length} agents, auth ${cfg.auth.mode}`);
          return { checked: true, agents: cfg.agents.length };
        }),
    };
  }

  static layer: Layer.Layer<SetupInitService, never, Util | Config> = Layer.effect(
    SetupInitService,
    Effect.gen(function* made() {
      return SetupInitService.of(SetupInitService.make(yield* Util, yield* Config));
    }),
  );
}
