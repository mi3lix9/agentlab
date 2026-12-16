// Host checks the install steps need, run before any change (doctor shows them too).
import { Context, Effect, Layer } from 'effect';
import { readdirSync, readFileSync } from 'node:fs';
import { machine, release } from 'node:os';
import type { Cluster } from '@/core/config.ts';
import { Util, type UtilApi } from '@/core/util.ts';
import type { Fails } from '@/core/utils/calling.ts';
import { BASE, JRES, kernelOf, older, SYSBOX_ARCH, type PreflightHost, type Problem } from './utils/preflight.ts';

export interface SetupPreflight {
  // whether apt has an installable version of the package
  candidate(pkg: string): Effect.Effect<boolean, Fails>;
  // the BASE packages this host lacks (a host installed before one joined BASE); none off apt hosts
  missingBase(): Effect.Effect<string[], Fails>;
  // the newest Java 17+ package apt has, or ''
  jre(): Effect.Effect<string, Fails>;
  // [id, message, fix] that would stop an install step; `refresh` updates apt's lists first
  problems(cfg: Cluster, refresh?: boolean): Effect.Effect<Problem[], Fails>;
}

export class SetupPreflightService extends Context.Service<SetupPreflightService, SetupPreflight>()(
  'agentlab/setup/SetupPreflightService',
) {
  static make(util: UtilApi, host: PreflightHost = SetupPreflightService.host(util)): SetupPreflight {
    const candidate = (pkg: string): Effect.Effect<boolean, Fails> =>
      Effect.map(util.run(['apt-cache', 'policy', pkg], { check: false }), ([, out]) => {
        const m = /Candidate:\s*(\S+)/.exec(out);
        return m !== null && m[1] !== '(none)';
      });

    const jre = (): Effect.Effect<string, Fails> =>
      Effect.gen(function* finding() {
        for (const pkg of JRES) if (yield* candidate(pkg)) return pkg;
        return '';
      });

    const problems = (cfg: Cluster, refresh = false): Effect.Effect<Problem[], Fails> =>
      Effect.gen(function* checking() {
        const out: Problem[] = [];
        if (!(yield* util.which('apt-get')) || !(yield* util.which('dpkg'))) {
          return [
            [
              'host-apt',
              'unsupported host: agentlab installs with apt (Debian or Ubuntu)',
              'use Debian 12/13 or Ubuntu 24.04',
            ],
          ];
        }
        if (refresh && (yield* host.listsEmpty)) yield* util.run(['apt-get', 'update', '-qq'], { check: false });
        if (yield* host.listsEmpty) {
          out.push(['host-packages', "apt's package lists are empty, so packages can't be checked", 'apt-get update']);
        } else {
          const missing: string[] = [];
          for (const p of BASE) if (!(yield* candidate(p))) missing.push(p);
          if (missing.length) {
            out.push([
              'host-packages',
              `unsupported host: apt has no ${missing.join(', ')}`,
              'enable the main repository',
            ]);
          }
        }
        if (cfg.isolation === 'sysbox') {
          const arch = yield* host.machine;
          const kernel = yield* host.release;
          if (yield* host.wsl) {
            out.push([
              'host-sysbox',
              'unsupported host: Sysbox cannot run on WSL',
              'isolation = "unconfined" (one person only)',
            ]);
          } else if (!SYSBOX_ARCH.has(arch)) {
            out.push([
              'host-sysbox',
              `unsupported host: Sysbox has no build for ${arch}`,
              'an x86_64 or arm64 machine',
            ]);
          } else if (older(kernelOf(kernel), [5, 12])) {
            out.push([
              'host-sysbox',
              `unsupported host: Sysbox needs Linux 5.12+, this is ${kernel}`,
              'upgrade the kernel',
            ]);
          }
        }
        if (cfg.android.enabled) {
          if (!(yield* host.kvm)) {
            out.push([
              'host-android',
              'unsupported host: no /dev/kvm for the Android emulator',
              'bare metal or nested virtualization, or [android] enabled = false',
            ]);
          }
          if (!(yield* host.listsEmpty) && !(yield* jre())) {
            out.push([
              'host-android',
              'unsupported host: apt has no Java 17+ for the Android tools',
              'enable a repository with openjdk-21/25/17, or [android] enabled = false',
            ]);
          }
          if (!(yield* host.listsEmpty) && !(yield* candidate('unzip'))) {
            out.push(['host-android', 'unsupported host: apt has no unzip', 'enable the main repository']);
          }
        }
        return out;
      });

    return {
      candidate,
      missingBase: () =>
        Effect.gen(function* missing() {
          if (!(yield* util.which('dpkg'))) return [];
          const lacking: string[] = [];
          for (const p of BASE) {
            const [, out] = yield* util.run(['dpkg', '-s', p], { check: false });
            if (!out.includes('Status: install ok installed')) lacking.push(p);
          }
          return lacking;
        }),
      jre,
      problems,
    };
  }

  // The host as the checks read it.
  static host(util: UtilApi): PreflightHost {
    return {
      listsEmpty: Effect.sync(() => {
        try {
          return !readdirSync('/var/lib/apt/lists').some((n) => n.endsWith('Packages'));
        } catch {
          return true;
        }
      }),
      machine: Effect.sync(() => machine()),
      release: Effect.sync(() => release()),
      wsl: Effect.sync(() => {
        try {
          return readFileSync('/proc/version', 'utf8').toLowerCase().includes('microsoft');
        } catch {
          return false;
        }
      }),
      kvm: util.exists('/dev/kvm'),
    };
  }

  static layer: Layer.Layer<SetupPreflightService, never, Util> = Layer.effect(
    SetupPreflightService,
    Effect.gen(function* made() {
      return SetupPreflightService.of(SetupPreflightService.make(yield* Util));
    }),
  );
}
