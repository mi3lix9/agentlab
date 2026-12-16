// What apply sets inside the host agent's own tools: the context file Claude Code and Codex read, T3's defaults and
// projects, git's safe folders, and the image's Codex requirements.
import { Context, Effect, Layer } from 'effect';
import { readFileSync } from 'node:fs';
import type { Cluster } from '@/core/config.ts';
import { Util, type Failed, type Plan, type TimeoutExpired, type UtilApi } from '@/core/util.ts';
import { HostAgentFilesService, type HostAgentFiles } from './files.service.ts';
import { HostAgentProbeService, type HostAgentProbe } from './probe.service.ts';
import {
  agentsMd,
  AGENTS_MD,
  claudeMd,
  CLAUDE_MD,
  codexRequirementsFrom,
  GITCONFIG,
  IMAGE_CODEX_REQUIREMENTS,
  mergeT3,
  ownsCodexRequirements,
  T3_SETTINGS,
  t3Defaults,
  type Applied,
} from './utils/hostagent.ts';

type Failure = Failed | TimeoutExpired;

export interface HostAgentSettings {
  // The image's Codex requirements with the hook at the host agent's link; undefined when the file there is somebody
  // else's.
  readonly codexRequirements: (current: string | undefined, hook: string) => Effect.Effect<string | undefined>;
  readonly contextFiles: (cfg: Cluster, plan: Plan) => Effect.Effect<void, Failure>;
  readonly t3Settings: (cfg: Cluster, plan: Plan, last: Applied) => Effect.Effect<void, Failure>;
  // Adds the configured projects T3 doesn't have; one agentctl added before and the person removed stays removed.
  readonly projects: (cfg: Cluster, plan: Plan, last: Applied) => Effect.Effect<string[], Failure>;
  // git refuses a repository root doesn't own (a Windows drive's, another user's) until it is a safe.directory.
  readonly safeDirectories: (cfg: Cluster, plan: Plan) => Effect.Effect<void, Failure>;
}

export class HostAgentSettingsService extends Context.Service<HostAgentSettingsService, HostAgentSettings>()(
  'agentlab/host-agent/HostAgentSettingsService',
) {
  static make(util: UtilApi, probe: HostAgentProbe, files: HostAgentFiles): HostAgentSettings {
    return {
      codexRequirements: (current, hook) =>
        Effect.sync(() =>
          ownsCodexRequirements(current)
            ? codexRequirementsFrom(hook, readFileSync(IMAGE_CODEX_REQUIREMENTS, 'utf8'))
            : undefined,
        ),

      contextFiles: (cfg, plan) =>
        Effect.gen(function* contexting() {
          const { home, context } = cfg.host_agent;
          if (!context) return;
          if (!(yield* util.isFile(context))) {
            yield* util.warn(`the host agent's context ${context} does not exist yet; its chats start without it`);
          }
          const claude = `${home}/${CLAUDE_MD}`;
          yield* files.write(
            plan,
            `make the host agent's Claude Code read ${context}`,
            claude,
            claudeMd(yield* util.readText(claude), context),
          );
          const codex = `${home}/${AGENTS_MD}`;
          yield* files.write(
            plan,
            `make the host agent's Codex read ${context}`,
            codex,
            agentsMd(yield* util.readText(codex), context),
          );
        }),

      t3Settings: (cfg, plan, last) =>
        Effect.gen(function* settings() {
          const path = `${cfg.host_agent.home}/${T3_SETTINGS}`;
          const merged = mergeT3(yield* util.loadObject(path), t3Defaults(cfg), last.t3);
          for (const key of merged.kept) yield* util.say(`  the host agent's T3 keeps its own ${key} (changed in T3)`);
          if (!merged.set.length) return;
          const text = `${JSON.stringify(merged.settings, null, 2)}\n`;
          yield* files.write(plan, `set the host agent's T3 ${merged.set.join(', ')}`, path, text);
        }),

      projects: (cfg, plan, last) =>
        Effect.gen(function* adding() {
          const inT3 = yield* probe.host.projects(cfg);
          const added: string[] = [];
          for (const p of cfg.host_agent.projects) {
            if (inT3.some((l) => l.path === p.path && !l.deleted)) {
              added.push(p.path);
              continue;
            }
            if (last.projects.includes(p.path)) {
              yield* util.say(`  the host agent's T3 keeps ${p.name} removed (${p.path} was removed in T3)`);
              added.push(p.path);
              continue;
            }
            if (!(yield* util.isDir(p.path))) {
              yield* util.warn(
                `the host agent's project ${p.name}: ${p.path} is not a folder, so T3 doesn't get it yet`,
              );
              continue;
            }
            yield* plan.change(
              `add the project ${p.name} (${p.path}) to the host agent's T3`,
              null,
              probe.host.addProject(cfg, p),
            );
            added.push(p.path);
          }
          return added;
        }),

      safeDirectories: (cfg, plan) =>
        Effect.gen(function* trusting() {
          const gitconfig = `${cfg.host_agent.home}/${GITCONFIG}`;
          const [, out] = yield* util.run(['git', 'config', '--file', gitconfig, '--get-all', 'safe.directory'], {
            check: false,
          });
          const trusted = new Set(out.split('\n').map((l) => l.trim()));
          for (const p of cfg.host_agent.projects) {
            if (
              !(yield* util.exists(`${p.path}/.git`)) ||
              (yield* probe.ownedByRoot(p.path)) ||
              trusted.has(p.path) ||
              trusted.has('*')
            ) {
              continue;
            }
            yield* plan.change(`let the host agent's git work in ${p.path} (safe.directory)`, [
              'git',
              'config',
              '--file',
              gitconfig,
              '--add',
              'safe.directory',
              p.path,
            ]);
          }
          yield* files.chmod(plan, gitconfig, 0o600);
        }),
    };
  }

  static layer: Layer.Layer<HostAgentSettingsService, never, Util | HostAgentProbeService | HostAgentFilesService> =
    Layer.effect(
      HostAgentSettingsService,
      Effect.gen(function* made() {
        return HostAgentSettingsService.of(
          HostAgentSettingsService.make(yield* Util, yield* HostAgentProbeService, yield* HostAgentFilesService),
        );
      }),
    );
}
