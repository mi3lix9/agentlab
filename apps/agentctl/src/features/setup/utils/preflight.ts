// Host checks the install steps need: what they name and how a kernel reads (the service asks the host).
import type { Effect } from 'effect';

export type Problem = [id: string, message: string, fix: string];

// The packages host/install/*.sh install from the distro (Docker and cloudflared come from their own repositories).
export const BASE = [
  'ca-certificates',
  'curl',
  'gnupg',
  'nftables',
  'jq',
  'sqlite3',
  'e2fsprogs',
  'btrfs-progs',
  'rsync',
  'git',
  'psmisc',
];
// Java 17+ for Android tools, newest first; keep in step with host/install/65-android-sdk.sh.
export const JRES = ['openjdk-21-jre-headless', 'openjdk-25-jre-headless', 'openjdk-17-jre-headless'];
export const SYSBOX_ARCH = new Set(['x86_64', 'aarch64']);
// The Sysbox CE agentlab installs (host/install/20-sysbox.sh gets it as AGENTLAB_SYSBOX_VERSION), and the oldest one a
// Docker major runs with: Docker 29 asks for a time namespace, which Sysbox 0.6 lacks.
export const SYSBOX_VERSION = '0.7.1';
export const SYSBOX_FOR_DOCKER: readonly [dockerMajor: number, sysbox: string][] = [[29, '0.7.0']];

// What the checks read of the host; a test hands its own.
export interface PreflightHost {
  listsEmpty: Effect.Effect<boolean>;
  machine: Effect.Effect<string>;
  release: Effect.Effect<string>;
  wsl: Effect.Effect<boolean>;
  kvm: Effect.Effect<boolean>;
}

// [major, minor] of a kernel release ('6.12.0-generic'), [0, 0] when it does not read as one.
export const kernelOf = (release: string): [number, number] => {
  const m = /^(\d+)\.(\d+)/.exec(release);
  return m ? [Number(m[1]), Number(m[2])] : [0, 0];
};

export const older = (a: [number, number], b: [number, number]): boolean =>
  a[0] < b[0] || (a[0] === b[0] && a[1] < b[1]);
