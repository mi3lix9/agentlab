// `agentctl ios install`: simbox, the x86sim engine, Apple's simulator parts and the iOS runtime, then a clone of the
// runtime for every agent. The parts that need a person (an Xcode.xip or an Apple ID) run with the terminal attached.
// Safe to rerun: each step skips what is already there.
import { Context, Effect, Layer } from 'effect';
import { mkdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Cluster } from '@/core/config.ts';
import type { Fails } from '@/core/utils/calling.ts';
import { Failed, Plan, REPO, Util, type UtilApi } from '@/core/util.ts';
import { cloneRuntime } from './utils/clone.ts';
import {
  buildOf,
  cloneOf,
  goldenOf,
  MIN_PYTHON,
  pathsOf,
  pythonVersion,
  simboxPin,
  tooOld,
  x86simPin,
} from './utils/ios.ts';

const HOURS = 3600;

export interface InstallOptions {
  xip: string | null; // Xcode.xip (or Xcode.app) to take Apple's simulator parts from; null: sign in with an Apple ID
  runtime: string | null; // the runtime to fetch (default [ios] runtime)
}

export interface IosInstall {
  readonly install: (cfg: Cluster, opts: InstallOptions) => Effect.Effect<{ runtime: string; clones: string[] }, Fails>;
}

export class IosInstallService extends Context.Service<IosInstallService, IosInstall>()(
  'agentlab/ios/IosInstallService',
) {
  static make(util: UtilApi, root: string = REPO): IosInstall {
    const install = (cfg: Cluster, opts: InstallOptions): Effect.Effect<{ runtime: string; clones: string[] }, Fails> =>
      Effect.gen(function* installing() {
        yield* util.needRoot('agentctl ios install');
        const p = pathsOf(cfg);
        const runtime = opts.runtime ?? cfg.ios.runtime;
        const build = buildOf(runtime);
        if (!build) return yield* new Failed(`${runtime} is not a runtime name like ios-27.2-24B8117-arm64`);
        if (opts.xip !== null && !(yield* util.exists(opts.xip))) {
          return yield* new Failed(`${opts.xip} does not exist`);
        }
        const versions = yield* util.readText(join(root, 'versions.json'));
        const sha = simboxPin(versions);
        const tag = x86simPin(versions);
        if (!sha || !tag)
          return yield* new Failed(`${root}/versions.json needs builds.simbox (a commit) and builds.x86sim`);
        yield* Effect.sync(() => {
          mkdirSync(p.root, { recursive: true, mode: 0o755 });
          mkdirSync(p.home, { recursive: true, mode: 0o700 }); // the Apple sign-in lives here
          mkdirSync(join(p.xdg), { recursive: true, mode: 0o755 });
        });

        // 1. simbox, pinned, in its own venv
        const [, py] = yield* util.run(['python3', '--version'], { check: false });
        const version = pythonVersion(py);
        if (!version || tooOld(version)) {
          return yield* new Failed(
            `simbox needs Python ${MIN_PYTHON.join('.')} or newer, and python3 here is ${py.trim() || 'not installed'}: install a newer python3 and run this again`,
          );
        }
        const pip = join(p.venv, 'bin', 'pip');
        const marker = join(p.venv, '.agentlab-simbox');
        if ((yield* util.readText(marker))?.trim() !== sha || !(yield* util.exists(join(p.venv, 'bin', 'simbox')))) {
          yield* util.say(`installing simbox ${sha.slice(0, 12)} into ${p.venv}`);
          yield* util.run(['python3', '-m', 'venv', p.venv]);
          yield* util.run([pip, 'install', '--quiet', `git+https://github.com/anshpay/simbox@${sha}`], {
            timeout: 1800,
          });
          yield* util.writeIfChanged(marker, `${sha}\n`);
        }

        // 2. the x86sim engine, as simbox installs it, copied where agents mount it
        const engine = join(p.root, '.agentlab-x86sim'); // the tag installed, so a bumped pin installs again
        if ((yield* util.readText(engine))?.trim() !== tag || !(yield* util.isFile(p.appimage))) {
          yield* util.say(`installing the x86sim engine ${tag}`);
          yield* util.run([join(p.venv, 'bin', 'simbox'), 'engine', 'install', '--backend', 'x86sim', '--tag', tag], {
            env: { ...process.env, SIMBOX_HOME: p.simbox },
            timeout: 1800,
            capture: false,
          });
          const managed = join(p.simbox, 'engine', 'x86sim', 'current', 'x86sim.AppImage');
          if (!(yield* util.isFile(managed))) return yield* new Failed(`simbox did not leave ${managed}`);
          yield* util.run(['install', '-m', '0755', managed, p.appimage]);
          yield* util.writeIfChanged(engine, `${tag}\n`);
        }

        // x86sim keeps everything under X86SIM_DATA (the root); its device models resolve from XDG_DATA_HOME/x86sim
        const x86sim = (args: string[], hours = 1, check = true) =>
          util.run([p.appimage, ...args], {
            env: {
              ...process.env,
              HOME: p.home,
              XDG_DATA_HOME: p.xdg,
              X86SIM_DATA: p.root,
              APPIMAGE_EXTRACT_AND_RUN: '1',
            },
            timeout: hours * HOURS,
            check,
            capture: false, // the terminal is attached: prompts, sign-in, progress
          });
        yield* util.run(['ln', '-sfn', '..', join(p.xdg, 'x86sim')]);

        // 3. Apple's simulator parts, from the owner's own Xcode
        if (!(yield* util.isDir(p.applesim))) {
          if (opts.xip !== null) {
            yield* util.say(`taking the simulator parts from ${opts.xip}`);
            yield* x86sim(['ctl', 'xip', 'applesim', opts.xip], 2);
            // the 3D device models are optional
            yield* x86sim(['ctl', 'xip', 'devicemodels', opts.xip], 2, false);
          } else {
            yield* util.say('sign in with your Apple ID (agentlab keeps it only in x86sim-home, never in an agent)');
            yield* x86sim(['account', 'login']);
            yield* x86sim(['account', 'download-xcode'], 4);
          }
          if (!(yield* util.isDir(p.applesim))) {
            return yield* new Failed(`x86sim did not leave ${p.applesim}: check its output above`);
          }
        }

        // the 3D models are optional, but agents mount the folder
        yield* Effect.sync(() => {
          mkdirSync(p.devicemodels, { recursive: true, mode: 0o755 });
        });

        // 4. the runtime, with x86sim itself (simbox gives up on it after an hour and leaves the download running)
        const golden = goldenOf(cfg, runtime);
        if (yield* util.isDir(golden)) yield* util.say(`runtime ${runtime} is already installed`);
        else {
          yield* util.say(`fetching runtime ${runtime} (build ${build}, a large download)`);
          yield* x86sim(['runtime', 'fetch', build], 6);
          if (!(yield* util.isDir(golden))) return yield* new Failed(`x86sim did not leave ${golden}`);
        }

        // agents mount these read-only; the sign-in in p.home stays private
        yield* util.run(['chmod', '-R', 'a+rX', p.appimage, p.applesim, p.runtimes]);
        yield* util.run(['chmod', '-R', 'a+rX', p.devicemodels], { check: false });

        // 5. every agent's own clone
        if (!cfg.ios.enabled)
          yield* util.warn(
            '[ios] enabled is false: set it to true, then run agentctl apply to give agents the runtime',
          );
        if (runtime !== cfg.ios.runtime)
          yield* util.warn(
            `agents run [ios] runtime ${cfg.ios.runtime}: set it to ${runtime}, then agentctl apply, to use this one`,
          );
        const plan = new Plan(false, util);
        const clones: string[] = [];
        for (const a of cfg.agents) {
          if (yield* cloneRuntime(util, cfg, a, plan)) clones.push(cloneOf(a, cfg.ios.runtime));
        }
        return { runtime, clones };
      });
    return { install };
  }

  static layer: Layer.Layer<IosInstallService, never, Util> = Layer.effect(
    IosInstallService,
    Effect.gen(function* made() {
      return IosInstallService.of(IosInstallService.make(yield* Util));
    }),
  );
}
