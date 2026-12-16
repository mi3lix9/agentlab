// Where the iOS Simulator's host files are, and the rules over them. The simulator (x86sim) is installed and driven by
// simbox; Apple's parts are never distributed, each owner brings their own Xcode or Apple ID (`agentctl ios install`).
import { join } from 'node:path';
import type { AgentCfg, Cluster } from '@/core/config.ts';

export const MIN_PYTHON: [number, number] = [3, 12]; // simbox needs it
// `ios-27.2-24B8117-arm64`: platform, version, build, architecture
const RUNTIME = /^[a-z]+-\d+(?:\.\d+)*-([A-Za-z0-9]+)-[a-z0-9_]+$/;

export interface Paths {
  root: string; // <data>/shared/ios
  appimage: string; // the x86sim binary agents mount
  applesim: string;
  devicemodels: string;
  runtimes: string;
  simbox: string; // SIMBOX_HOME
  venv: string;
  home: string; // x86sim's HOME: holds the Apple sign-in, so private
  xdg: string; // XDG_DATA_HOME of x86sim, whose x86sim/ is the root itself (devicemodels resolves from it)
}

export const pathsOf = (cfg: Cluster): Paths => {
  const root = join(cfg.data, 'shared', 'ios');
  return {
    root,
    appimage: join(root, 'x86sim.AppImage'),
    applesim: join(root, 'applesim'),
    devicemodels: join(root, 'devicemodels'),
    runtimes: join(root, 'runtimes'),
    simbox: join(root, 'simbox'),
    venv: join(root, 'simbox', 'venv'),
    home: join(root, 'x86sim-home'),
    xdg: join(root, 'xdg'),
  };
};

// An agent's own writable clone of a runtime (beside its home folder, which is mounted at /home/agent), one per runtime
// name, so a changed [ios] runtime is cloned afresh instead of mounting the old one under the new name.
export const cloneOf = (a: AgentCfg, runtime: string): string => join(a.path, 'ios-runtime', runtime);

export const goldenOf = (cfg: Cluster, runtime = cfg.ios.runtime): string => join(pathsOf(cfg).runtimes, runtime);

// The build of a runtime name (`ios-27.2-24B8117-arm64` -> `24B8117`), undefined when the name is not one.
export const buildOf = (runtime: string): string | undefined => RUNTIME.exec(runtime)?.[1];

// [major, minor] of `python3 --version`'s output, undefined when it is not a version.
export const pythonVersion = (out: string): [number, number] | undefined => {
  const m = /Python (\d+)\.(\d+)/.exec(out);
  return m ? [Number(m[1]), Number(m[2])] : undefined;
};

export const tooOld = ([major, minor]: [number, number]): boolean =>
  major < MIN_PYTHON[0] || (major === MIN_PYTHON[0] && minor < MIN_PYTHON[1]);

// What versions.json pins under builds: simbox's commit and the x86sim release it installs (the image reads neither, so
// a change never needs an image rebuild). Undefined when missing or malformed.
const pin = (text: string | undefined, key: string, shape: RegExp): string | undefined => {
  if (text === undefined) return undefined;
  const got: unknown = JSON.parse(text);
  const builds = typeof got === 'object' && got !== null ? (got as { builds?: Record<string, unknown> }).builds : {};
  const value = builds?.[key];
  return typeof value === 'string' && shape.test(value) ? value : undefined;
};
export const simboxPin = (text: string | undefined): string | undefined => pin(text, 'simbox', /^[0-9a-f]{40}$/);
export const x86simPin = (text: string | undefined): string | undefined => pin(text, 'x86sim', /^v\d+\.\d+\.\d+$/);

// Filesystems where `cp --reflink` shares the data instead of copying it.
export const COW = ['btrfs', 'xfs'];
