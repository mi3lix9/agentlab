// Building, pulling and looking at the agentlab images on the host; what they are named and made of is utils/images.ts.
import { workspaceMembers } from '@agentlab/platform/workspace';
import { Context, Effect, Exit, Layer, type Cause } from 'effect';
import { readdirSync } from 'node:fs';
import { join } from 'node:path';
import type { Cluster } from '@/core/config.ts';
import { progress, Steps, type StepsApi } from '@/core/steps.ts';
import { Treehash, type TreehashApi } from '@/core/treehash.ts';
import { Failed, REPO, Util, type Plan, type TimeoutExpired, type UtilApi } from '@/core/util.ts';
import { StacksBuilderService, type StacksBuilder } from './builder.service.ts';
import { StacksPinsService, type StacksPins } from './pins.service.ts';
import { codeIndexVersion as pinnedCodeIndexVersion, names as namesVersion } from './utils/pins.ts';
import { COMMAND_ENTRIES } from './utils/layout.ts';
import {
  BUILD_TIMEOUT_S,
  BUILDS_AT_ONCE,
  BUILDS_LABEL,
  buildArgsOf,
  buildStep,
  CODE_INDEX_IN_IMAGE,
  codeIndexVersionCommand,
  commandNamesOf,
  DOCKER_SOCKET,
  DOCKERFILES,
  inputsOf,
  KEEP,
  local,
  memberDirsOf,
  needed,
  needsLogin,
  parseBuiltFrom,
  parseOnHost,
  PREVIOUS_AGENT,
  PullProgress,
  RUNS,
  ref,
  refreshWeek,
  SOURCE_LABEL,
  splitRef,
  TEMPLATE,
  valkeyImageOf,
  valkeyVersionOf,
  type ImageName,
} from './utils/images.ts';

export interface StacksImages {
  // whether `image` is on the host
  present(image: string): Effect.Effect<boolean, Failed | TimeoutExpired>;
  // the Bun the repo names (.bun-version)
  bunVersion(): Effect.Effect<string>;
  // the Valkey version the stacks' image names; the agent image builds the same one
  valkeyVersion(cfg: Cluster): Effect.Effect<string>;
  // the build pins an image was built from (its label), or null for an image without them
  builtFrom(image: string): Effect.Effect<Record<string, string> | null, Failed | TimeoutExpired>;
  // keep the agent image about to be replaced as agentlab/agent:previous (a rollback re-tags it); its build pins
  keepPrevious(cfg: Cluster): Effect.Effect<Record<string, string> | null, Failed | TimeoutExpired>;
  // the member folders an image's code is made of: those it runs and every one they depend on, transitively
  memberDirs(repo: string, runs: readonly string[]): Effect.Effect<string[]>;
  // the repo paths an image is built from
  inputs(name: ImageName, repo?: string): Effect.Effect<string[]>;
  // the label value for an image: a hash of its build arguments and the content of every file it is built from, so a
  // release that changes none of them builds (and so deploys) nothing new
  sourceKey(name: ImageName, args: readonly string[], repo?: string): Effect.Effect<string>;
  // the id of each image the cluster needs ('' for one not on the host), in the order of needed(): what a deploy runs
  ids(cfg: Cluster): Effect.Effect<string[], Failed | TimeoutExpired>;
  // the agent commands (their entry files in apps/backend/src/entry/agent-tools), whose bundles in the release the agent
  // image links into /usr/local/bin: the image is rebuilt when one is added or removed, never when one changes
  agentCommands(repo?: string): Effect.Effect<string[]>;
  // the images (of `names`, else those the cluster needs) that are not on the host at all
  absent(cfg: Cluster, names?: ImageName[]): Effect.Effect<ImageName[], Failed | TimeoutExpired>;
  // the tag an image of the cluster runs under (the registry's, else the local one)
  ref(cfg: Cluster, name: ImageName): Effect.Effect<string>;
  // the images (of `names`, else those the cluster needs) not built from this code yet
  stale(cfg: Cluster, names?: ImageName[]): Effect.Effect<ImageName[], Failed | TimeoutExpired>;
  // agentlab/valkey:<version>: Valkey built from source, static (host/valkey/Dockerfile); the agent image copies it
  buildValkey(cfg: Cluster, plan: Plan): Effect.Effect<string, Failed | TimeoutExpired>;
  // what the image's codebase-memory-mcp prints for --version, or null when it has none or it does not run
  codeIndexVersion(image: string): Effect.Effect<string | null, Failed>;
  // the same, side by side with other places' checks
  codeIndexVersionAsync(image: string): Effect.Effect<string | null, Failed>;
  // build the images: those missing (force false), every one (true), or those not built from this code ('stale'), up to
  // BUILDS_AT_ONCE at a time; the images it built, in the order asked; the first failure once the builds running end
  build(
    cfg: Cluster,
    plan: Plan,
    names?: ImageName[],
    force?: boolean | 'stale',
  ): Effect.Effect<ImageName[], Failed | TimeoutExpired>;
  pull(cfg: Cluster, plan: Plan, names?: ImageName[]): Effect.Effect<void, Failed | TimeoutExpired>;
  // one pull, through the Docker socket so its bytes show as it goes; a registry that wants a login, or no socket, goes
  // through `docker pull`
  pullOne(image: string, item: string, socket?: string): Effect.Effect<void, Failed | TimeoutExpired>;
  // build (local images) or pull (the registry's) what the cluster needs and is not on the host
  ensure(cfg: Cluster, plan: Plan, force?: boolean): Effect.Effect<void, Failed | TimeoutExpired>;
}

export class StacksImagesService extends Context.Service<StacksImagesService, StacksImages>()(
  'agentlab/stacks/StacksImagesService',
) {
  static make(
    util: UtilApi,
    steps: StepsApi,
    treehash: TreehashApi,
    pins: StacksPins,
    builder: StacksBuilder,
  ): StacksImages {
    const present = (image: string): Effect.Effect<boolean, Failed | TimeoutExpired> =>
      Effect.map(util.run(['docker', 'image', 'inspect', image], { check: false }), ([rc]) => rc === 0);

    const bunVersion = (): Effect.Effect<string> =>
      Effect.map(util.readText(join(REPO, '.bun-version')), (text) => (text ?? '').trim());

    const valkeyVersion = (cfg: Cluster): Effect.Effect<string> =>
      Effect.map(pins.image(cfg, 'valkey'), valkeyVersionOf);

    const builtFrom = (image: string): Effect.Effect<Record<string, string> | null, Failed | TimeoutExpired> =>
      Effect.map(
        util.run(['docker', 'image', 'inspect', '-f', `{{index .Config.Labels "${BUILDS_LABEL}"}}`, image], {
          check: false,
        }),
        ([rc, out]) => (rc !== 0 ? null : parseBuiltFrom(out)),
      );

    const keepPrevious = (cfg: Cluster): Effect.Effect<Record<string, string> | null, Failed | TimeoutExpired> =>
      Effect.gen(function* keeping() {
        const current = ref(cfg, 'agent');
        if (!local(cfg) || !(yield* present(current))) return null;
        yield* util.run(['docker', 'tag', current, PREVIOUS_AGENT]);
        return (yield* builtFrom(PREVIOUS_AGENT)) ?? {};
      });

    const members = (repo: string): Effect.Effect<ReturnType<typeof workspaceMembers>> =>
      Effect.sync(() => workspaceMembers(repo));

    const memberDirs = (repo: string, runs: readonly string[]): Effect.Effect<string[]> =>
      Effect.map(members(repo), (all) => memberDirsOf(all, runs));

    const inputs = (name: ImageName, repo: string = REPO): Effect.Effect<string[]> =>
      Effect.gen(function* inputting() {
        const packages = join(repo, TEMPLATE, 'packages');
        const template =
          name === 'companion' && (yield* util.isDir(packages)) ? yield* Effect.sync(() => readdirSync(packages)) : [];
        return inputsOf(name, RUNS[name].length ? yield* members(repo) : [], template);
      });

    const sourceKey = (name: ImageName, args: readonly string[], repo: string = REPO): Effect.Effect<string> =>
      Effect.gen(function* keying() {
        return yield* treehash.hashTree(repo, yield* inputs(name, repo), [DOCKERFILES[name], args]);
      });

    const onHost = (
      images: readonly string[],
    ): Effect.Effect<Map<string, { id: string; label: string }>, Failed | TimeoutExpired> =>
      Effect.gen(function* looking() {
        const format = `{{join .RepoTags " "}}\t{{.Id}}\t{{index .Config.Labels "${SOURCE_LABEL}"}}`;
        const [, out] = yield* util.run(['docker', 'image', 'inspect', '-f', format, ...images], { check: false });
        return parseOnHost(out, images);
      });

    const ids = (cfg: Cluster): Effect.Effect<string[], Failed | TimeoutExpired> =>
      Effect.gen(function* listing() {
        const names = needed(cfg);
        const there = yield* onHost(names.map((n) => ref(cfg, n)));
        return names.map((n) => there.get(ref(cfg, n))?.id ?? '');
      });

    const agentCommands = (repo: string = REPO): Effect.Effect<string[]> =>
      Effect.sync(() => commandNamesOf(readdirSync(join(repo, COMMAND_ENTRIES))));

    // the build arguments an image builds with now
    const buildArgs = (cfg: Cluster, name: ImageName): Effect.Effect<string[]> =>
      Effect.gen(function* arguing() {
        const agent =
          name === 'agent'
            ? {
                builds: yield* pins.builds(cfg),
                valkey: valkeyImageOf(yield* valkeyVersion(cfg)),
                refresh: refreshWeek(),
                commands: yield* agentCommands(),
              }
            : undefined;
        return buildArgsOf(name, yield* bunVersion(), agent);
      });

    const absent = (cfg: Cluster, names?: ImageName[]): Effect.Effect<ImageName[], Failed | TimeoutExpired> =>
      Effect.gen(function* missing() {
        const all = names ?? needed(cfg);
        const there = yield* onHost(all.map((n) => ref(cfg, n)));
        return all.filter((n) => !there.has(ref(cfg, n)));
      });

    // an image is built from these files with today's build arguments (the agent image's weekly REFRESH among them, so
    // its system packages still renew once a week) when its label says so; the keys come from the files and one call
    // to Docker, so an image that is current costs no build
    const stale = (cfg: Cluster, names?: ImageName[]): Effect.Effect<ImageName[], Failed | TimeoutExpired> =>
      Effect.gen(function* checking() {
        const all = names ?? needed(cfg);
        const there = yield* onHost(all.map((n) => ref(cfg, n)));
        const old: ImageName[] = [];
        for (const n of all) {
          if (there.get(ref(cfg, n))?.label !== (yield* sourceKey(n, yield* buildArgs(cfg, n)))) old.push(n);
        }
        return old;
      });

    const buildValkey = (cfg: Cluster, plan: Plan): Effect.Effect<string, Failed | TimeoutExpired> =>
      Effect.gen(function* valkeying() {
        const version = yield* valkeyVersion(cfg);
        const image = valkeyImageOf(version);
        if (yield* present(image)) return image;
        const cmd = [
          'docker',
          'build',
          '--progress=plain', // a failure's log then ends with its cause, not only the step's command
          '-t',
          image,
          ...KEEP,
          '--build-arg',
          `VALKEY_VERSION=${version}`,
          join(REPO, 'host', 'valkey'),
        ];
        const what = `build ${image} from host/valkey/Dockerfile`;
        if (plan.dry) yield* plan.change(what, cmd);
        else {
          yield* plan.change(
            what,
            null,
            Effect.gen(function* building() {
              return yield* util.runAsync(cmd, { env: yield* builder.buildEnv(cfg), timeout: BUILD_TIMEOUT_S });
            }),
          );
        }
        return image;
      });

    // the companion template with its bun.lock (dist/companion-template): the launcher makes it with each release, and
    // the companion image installs from it; a checkout running agentctl from source makes it here
    const companionTemplate = (plan: Plan): Effect.Effect<void, Failed | TimeoutExpired> =>
      Effect.gen(function* templating() {
        if (yield* util.isDir(join(REPO, TEMPLATE))) return;
        yield* plan.change('build the companion template (dist/companion-template)', [
          process.execPath,
          join(REPO, 'apps', 'agentctl', 'src', 'features', 'companions', 'prebuild.cli.ts'),
        ]);
      });

    const imageId = (image: string): Effect.Effect<string, Failed | TimeoutExpired> =>
      Effect.map(util.run(['docker', 'image', 'inspect', '-f', '{{.Id}}', image], { check: false }), ([rc, out]) =>
        rc ? '' : out.trim(),
      );

    const codeIndexVersion = (image: string): Effect.Effect<string | null, Failed> =>
      util.run(codeIndexVersionCommand(image), { check: false, timeout: 120 }).pipe(
        Effect.map(([rc, out]) => (rc ? null : out.trim())),
        Effect.catchTag('TimeoutExpired', () => Effect.succeed(null)),
      );

    const codeIndexVersionAsync = (image: string): Effect.Effect<string | null, Failed> =>
      util.runAsync(codeIndexVersionCommand(image), { check: false, timeout: 120 }).pipe(
        Effect.map(([rc, out]) => (rc ? null : out.trim())),
        Effect.catchTag('TimeoutExpired', () => Effect.succeed(null)),
      );

    // every agent's chats ask the code index, so an agent image without the pinned codebase-memory-mcp never keeps the
    // tag: it goes back to the image before (if any) and the build fails (an update's build then holds the new pin)
    const checkCodeIndex = (
      cfg: Cluster,
      image: string,
      before: string,
    ): Effect.Effect<void, Failed | TimeoutExpired> =>
      Effect.gen(function* checking() {
        const want = pinnedCodeIndexVersion(yield* pins.builds(cfg));
        const got = yield* codeIndexVersion(image);
        if (namesVersion(got, want)) return;
        if (before) yield* util.run(['docker', 'tag', before, image], { check: false });
        return yield* new Failed(
          `${image} does not run codebase-memory-mcp ${want} (${CODE_INDEX_IN_IMAGE} --version: ${got ?? 'missing or failed'}); ` +
            `${before ? 'the tag is back on the image before' : 'no image before it to keep'}. See the build log above`,
        );
      });

    const build = (
      cfg: Cluster,
      plan: Plan,
      names?: ImageName[],
      force: boolean | 'stale' = false,
    ): Effect.Effect<ImageName[], Failed | TimeoutExpired> =>
      Effect.gen(function* building() {
        const all = names ?? needed(cfg);
        const todo = force === 'stale' ? yield* stale(cfg, all) : force ? all : yield* absent(cfg, all);
        const built = new Set<ImageName>();
        let next = 0;
        const failures: Cause.Cause<Failed | TimeoutExpired>[] = [];
        const one = (name: ImageName): Effect.Effect<void, Failed | TimeoutExpired> =>
          Effect.gen(function* oneImage() {
            const image = ref(cfg, name);
            const dockerfile = join(REPO, DOCKERFILES[name]);
            if (!(yield* util.isFile(dockerfile)))
              return yield* new Failed(`${dockerfile} missing: cannot build ${image}`);
            if (name === 'agent') yield* buildValkey(cfg, plan);
            if (name === 'companion') yield* companionTemplate(plan);
            const args = yield* buildArgs(cfg, name);
            args.push('--label', `${SOURCE_LABEL}=${yield* sourceKey(name, args)}`);
            const before = name === 'agent' ? yield* imageId(image) : '';
            const cmd = ['docker', 'build', '--progress=plain', '-t', image, '-f', dockerfile, ...KEEP, ...args, REPO];
            const what = `build ${image} from ${DOCKERFILES[name]}`;
            if (plan.dry) yield* plan.change(what, cmd);
            else {
              // the step Docker is at, so a long build shows it is going on
              const onLine = (line: string): void => {
                const step = buildStep(line);
                if (step)
                  progress({ done: built.size, total: todo.length, item: `${name} step ${step[0]}/${step[1]}` });
              };
              yield* plan.change(
                what,
                null,
                Effect.gen(function* running() {
                  return yield* util.runAsync(cmd, {
                    env: yield* builder.buildEnv(cfg),
                    timeout: BUILD_TIMEOUT_S,
                    onLine,
                  });
                }),
              );
            }
            if (name === 'agent' && !plan.dry) yield* checkCodeIndex(cfg, image, before);
            built.add(name);
            yield* steps.progress({ done: built.size, total: todo.length, item: name });
          });
        const worker = Effect.gen(function* working() {
          while (next < todo.length && !failures.length) {
            const name = todo[next++] as ImageName;
            const done = yield* Effect.exit(one(name));
            if (Exit.isFailure(done)) failures.push(done.cause);
          }
        });
        const [first] = todo;
        if (first) yield* steps.progress({ done: 0, total: todo.length, item: first });
        yield* Effect.all(
          Array.from({ length: Math.min(BUILDS_AT_ONCE, todo.length) }, () => worker),
          { concurrency: 'unbounded' },
        );
        if (failures[0]) return yield* Effect.failCause(failures[0]);
        return todo.filter((n) => built.has(n));
      });

    // the Engine API's pull, its progress streamed as JSON lines; null when the socket doesn't answer
    const engine = (image: string, socket: string): Effect.Effect<Response | null> => {
      const [from, tag] = splitRef(image);
      const query = `fromImage=${encodeURIComponent(from)}&tag=${encodeURIComponent(tag)}`;
      return Effect.promise(() =>
        fetch(`http://docker/images/create?${query}`, { method: 'POST', unix: socket }).catch(() => null),
      );
    };

    const pullOne = (
      image: string,
      item: string,
      socket: string = DOCKER_SOCKET,
    ): Effect.Effect<void, Failed | TimeoutExpired> =>
      Effect.gen(function* pulling() {
        const cli = Effect.asVoid(util.run(['docker', 'pull', '-q', image]));
        const res = (yield* util.exists(socket)) ? yield* engine(image, socket) : null;
        if (!res?.ok || !res.body) {
          yield* cli;
          return;
        }
        const p = new PullProgress();
        let rest = '';
        const decoder = new TextDecoder();
        const reader = res.body.getReader();
        for (;;) {
          const chunk = yield* Effect.promise(() => reader.read());
          if (chunk.done) break;
          const lines = (rest + decoder.decode(chunk.value as Uint8Array, { stream: true })).split('\n');
          rest = lines.pop() ?? '';
          for (const l of lines) {
            try {
              p.add(JSON.parse(l));
            } catch {
              // not a JSON line: Docker sends none, nothing to count
            }
          }
          yield* steps.progress({ done: p.done, total: p.total, item, bytes: true });
        }
        if (!p.error) return;
        if (!needsLogin(p.error)) return yield* new Failed(`docker pull ${image} failed: ${p.error}`);
        yield* cli;
      });

    const pull = (cfg: Cluster, plan: Plan, names?: ImageName[]): Effect.Effect<void, Failed | TimeoutExpired> =>
      Effect.gen(function* pulling() {
        if (local(cfg))
          return yield* new Failed('[images] registry is empty: images are built locally (agentctl images build)');
        for (const name of names ?? needed(cfg)) {
          const image = ref(cfg, name);
          if (plan.dry) yield* plan.change(`pull ${image}`, ['docker', 'pull', '-q', image]);
          else yield* plan.change(`pull ${image}`, null, pullOne(image, name));
        }
      });

    const ensure = (cfg: Cluster, plan: Plan, force = false): Effect.Effect<void, Failed | TimeoutExpired> =>
      Effect.gen(function* ensuring() {
        if (local(cfg)) {
          yield* build(cfg, plan, undefined, force);
          return;
        }
        const missing = force ? needed(cfg) : yield* absent(cfg);
        if (missing.length) yield* pull(cfg, plan, missing);
        else yield* util.say('  images present');
      });

    return {
      present,
      bunVersion,
      valkeyVersion,
      builtFrom,
      keepPrevious,
      memberDirs,
      inputs,
      sourceKey,
      ids,
      agentCommands,
      absent,
      stale,
      buildValkey,
      codeIndexVersion,
      codeIndexVersionAsync,
      build,
      pull,
      pullOne,
      ensure,
      ref: (cfg, name) => Effect.sync(() => ref(cfg, name)),
    };
  }

  static layer: Layer.Layer<
    StacksImagesService,
    never,
    Util | Steps | Treehash | StacksPinsService | StacksBuilderService
  > = Layer.effect(
    StacksImagesService,
    Effect.gen(function* made() {
      return StacksImagesService.of(
        StacksImagesService.make(
          yield* Util,
          yield* Steps,
          yield* Treehash,
          yield* StacksPinsService,
          yield* StacksBuilderService,
        ),
      );
    }),
  );
}
