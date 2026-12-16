// What setup learns of this machine, the cluster.toml it writes and the secrets the cluster cannot run without.
import { Context, Effect, Layer } from 'effect';
import { hostname } from 'node:os';
import type { Cluster } from '@/core/config.ts';
import { Needs } from '@/core/errors.ts';
import { Util, type UtilApi } from '@/core/util.ts';
import type { Fails } from '@/core/utils/calling.ts';
import { DoctorProbeService, type DoctorProbe } from '@/features/doctor/index.ts';
import { neededPermissions, PERMISSIONS } from '@/features/network/index.ts';
import { known, SecretsService, type Secrets } from '@/features/secrets/index.ts';
import { netbirdOf, tailnetOf, type Asker, type Facts } from './utils/setup.ts';

export interface SetupConfig {
  // the machine's name, its tailnet name, whether it has KVM and whether it is WSL
  facts(): Effect.Effect<Facts, Fails>;
  // true when cluster.toml was written; a different existing one is replaced only after a yes, keeping a backup
  writeConfig(path: string, text: string, asker: Asker, force: boolean | undefined): Effect.Effect<boolean, Fails>;
  // secrets this cluster can't run without that aren't saved yet: [name, why]
  neededSecrets(cfg: Cluster): Effect.Effect<[string, string][]>;
  gatherSecrets(cfg: Cluster, asker: Asker): Effect.Effect<void, Fails>;
}

export class SetupConfigService extends Context.Service<SetupConfigService, SetupConfig>()(
  'agentlab/setup/SetupConfigService',
) {
  static make(util: UtilApi, probe: DoctorProbe, secrets: Secrets): SetupConfig {
    const tailnetName = (): Effect.Effect<string, Fails> =>
      Effect.gen(function* naming() {
        const cli = yield* probe.tailscaleCli;
        if (!cli) return '';
        const [rc, out] = yield* util.run([cli, 'status', '--json'], { check: false });
        if (rc) return '';
        return tailnetOf(out);
      });

    const netbirdFacts = (): Effect.Effect<Facts['netbird'], Fails> =>
      Effect.gen(function* naming() {
        const cli = yield* probe.netbirdCli;
        if (!cli) return { fqdn: '', address: '' };
        const [rc, out] = yield* util.run([cli, 'status', '--json'], { check: false });
        return rc ? { fqdn: '', address: '' } : netbirdOf(out);
      });

    const neededSecrets = (cfg: Cluster): Effect.Effect<[string, string][]> =>
      Effect.gen(function* needing() {
        const out: [string, string][] = [];
        if (cfg.auth.mode === 'cloudflare-access' || cfg.auth.ingress === 'cloudflared') {
          out.push([
            'cloudflare-api',
            'a Cloudflare API token (My Profile → API Tokens → Create Token → Custom) with ' +
              neededPermissions(cfg)
                .map((key) => PERMISSIONS[key])
                .join('; '),
          ]);
        }
        if (cfg.auth.mode === 'netbird') {
          out.push([
            'netbird-token',
            "a NetBird API token: a service user's with the Auditor role (the gate reads peers and users with it)",
          ]);
        }
        if (cfg.auth.mode === 'tinyauth') {
          const why = `a Google OAuth client (redirect https://${cfg.tinyauth.domain}/api/oauth/callback/google)`;
          out.push(['tinyauth-google-id', `the client id of ${why}`], ['tinyauth-google-secret', 'its client secret']);
        }
        const files = known(cfg);
        const missing: [string, string][] = [];
        for (const [name, why] of out) if (!(yield* util.isFile(files.get(name)?.[1] ?? ''))) missing.push([name, why]);
        return missing;
      });

    return {
      facts: () =>
        Effect.gen(function* gathering() {
          return {
            name: (hostname().split('.')[0] ?? '').toLowerCase(),
            tailnet: yield* tailnetName(),
            netbird: yield* netbirdFacts(),
            kvm: yield* util.exists('/dev/kvm'),
            wsl: yield* probe.isWsl,
          };
        }),
      writeConfig: (path, text, asker, force) =>
        Effect.gen(function* writing() {
          const old = yield* util.readText(path);
          if (old === text) {
            yield* util.say(`${path} already matches`);
            return false;
          }
          if (old !== undefined) {
            if (!(
              force || (yield* asker.yes(`Replace ${path}? (the current one is kept as ${path}.before-setup)`, false))
            )) {
              return yield* new Needs(
                `${path} already exists and differs: re-run with --yes to replace it, or edit it directly`,
              );
            }
            yield* util.writeIfChanged(`${path}.before-setup`, old, 0o640);
          }
          yield* util.writeIfChanged(path, text, 0o640);
          yield* util.say(`wrote ${path}`);
          return true;
        }),
      neededSecrets,
      gatherSecrets: (cfg, asker) =>
        Effect.gen(function* gathering() {
          for (const [name, why] of yield* neededSecrets(cfg)) {
            if (!asker.interactive) {
              return yield* new Needs(
                `needed: ${why}. Save it with \`agentctl secret set ${name}\`, then run agentctl setup again`,
              );
            }
            yield* util.say(`agentlab needs ${why}.`);
            yield* secrets.setSecret(cfg, name);
          }
        }),
    };
  }

  // The doctor imports this feature's index, so the index leaves this service out: the setup command imports it by path.
  static layer: Layer.Layer<SetupConfigService, never, Util | DoctorProbeService | SecretsService> = Layer.effect(
    SetupConfigService,
    Effect.gen(function* made() {
      return SetupConfigService.of(
        SetupConfigService.make(yield* Util, yield* DoctorProbeService, yield* SecretsService),
      );
    }),
  );
}
