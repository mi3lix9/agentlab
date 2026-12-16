// The cleanup of what agentlab itself left on the host (utils/leftovers.ts says what and by which labels): containers,
// networks, volumes, images and the build cache, and agentctl's temporary folders.
import { existsSync, readFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { sizeBytes } from '@agentlab/platform/cluster';
import type { CleanupItem } from '@agentlab/core/host';
import { caps, gb, WARN_AT, type Disk } from '@agentlab/core/storage';
import { rm } from '@agentlab/platform/files/fs';
import {
  BUILDER,
  BUILT_DANGLING,
  gcPlan,
  isAgentlabVolume,
  pruneCache,
  prunedBytes,
  SystemDf,
} from '@agentlab/platform/storage/docker';
import { buildCache, diskAt } from '@agentlab/platform/storage/measure';
import { Context, Effect, Layer } from 'effect';
import { failing, type CheckFailed } from '@/core/errors.ts';
import { HostContext, type Host } from '@/core/host-context.ts';
import { labels, stacks } from '@/features/stacks/index.ts';
import { MOUNTS } from '@/features/storage/index.ts';
import { DAY_MS, HOUR_MS } from '@agentlab/platform/utils/time';
import { ageText } from '@agentlab/core/text-rules';
import {
  CHECK,
  CHECK_HOURS,
  epochMs,
  DOCKER_OLD_HOURS,
  FINISHED,
  item,
  LEFTOVER_HOURS,
  mountPointsOf,
  NETWORK,
  PROJECT,
  refusal,
  RENDERED,
  rows,
  SERVICE,
  TEMP,
  TEMP_DAYS,
  TEST_RUN_HOURS,
  testRunPid,
} from './utils/leftovers.ts';
import { inside } from './utils/walk.ts';
import { CleanupWalkService, type Walk } from './walk.service.ts';

const pidAlive = (pid: number): boolean => existsSync(`/proc/${pid}`);

export interface CleanupLeftovers {
  // `alive` says whether a pid is a running process: a test run's Valkey (agentlab-check-tests-<pid>-<n>) goes
  // after TEST_RUN_HOURS once its run's pid is gone
  readonly containers: (dry: boolean, now?: number, alive?: (pid: number) => boolean) => Effect.Effect<CleanupItem[]>;
  readonly networks: (dry: boolean, now?: number) => Effect.Effect<CleanupItem[]>;
  // agentlab's volumes (isAgentlabVolume) nothing uses, once CHECK_HOURS old: a check's may be about to be mounted
  readonly volumes: (dry: boolean, now?: number) => Effect.Effect<CleanupItem[]>;
  // agentlab's images nothing uses (the tags the stacks run and a rollback needs stay) and the build cache past its cap
  // ([storage] budget's share), by the same rules agentctl applies after each build and deploy
  readonly images: (dry: boolean) => Effect.Effect<CleanupItem[]>;
  // agentlab's temporary folders (utils/leftovers.ts TEMP) untouched TEMP_DAYS; never one with a disk mounted in it (a peek
  // in progress) or a process working in it (`live`: the processes' working folders, /proc's by default)
  readonly temps: (
    dry: boolean,
    now?: number,
    dir?: string,
    mounts?: string,
    live?: readonly string[],
  ) => Effect.Effect<CleanupItem[], CheckFailed>;
  // While the host's disk is above its warning level: BuildKit's cache and untagged images unused for DOCKER_OLD_HOURS
  // (the cap's prune, in `images`, runs always). Nothing else in Docker is touched.
  readonly dockerFull: (dry: boolean) => Effect.Effect<CleanupItem[]>;
  readonly all: (dry: boolean) => Effect.Effect<CleanupItem[], CheckFailed>;
}

export class CleanupLeftoversService extends Context.Service<CleanupLeftoversService, CleanupLeftovers>()(
  'agentlab/cleanup/CleanupLeftoversService',
) {
  static make(
    host: Host,
    walk: Walk = CleanupWalkService.make(),
    usage: (path: string) => Disk | null = diskAt,
  ): CleanupLeftovers {
    const mountPoints = (mounts: string): string[] => {
      try {
        return mountPointsOf(readFileSync(mounts, 'utf8'));
      } catch {
        return [];
      }
    };

    const run = (cmd: string[], timeoutMs?: number) =>
      Effect.promise(() => host.run(cmd, timeoutMs === undefined ? undefined : { timeoutMs }));

    // Removes it unless `dry`; the item says how that went.
    const remove = (dry: boolean, cmd: string[], done: CleanupItem): Effect.Effect<CleanupItem> =>
      Effect.gen(function* removing() {
        if (dry) return done;
        const { code, out } = yield* run(cmd);
        return code === 0 ? done : { ...done, outcome: 'failed' as const, why: refusal(out) };
      });

    const containers = (
      dry: boolean,
      now = Date.now(),
      alive: (pid: number) => boolean = pidAlive,
    ): Effect.Effect<CleanupItem[]> =>
      Effect.gen(function* looking() {
        const listed = rows((yield* run(['docker', 'ps', '-a', '--no-trunc', '--format', '{{json .}}'])).out)
          .map((r) => ({
            id: r['ID'] ?? '',
            name: r['Names'] ?? '',
            state: r['State'] ?? '',
            labels: labels(r['Labels']),
          }))
          .map((c) => ({ ...c, check: CHECK in c.labels || testRunPid(c.name) !== undefined }))
          .filter((c) => c.id && (c.check || RENDERED in c.labels));
        const ended = listed.filter((c) => FINISHED.has(c.state));
        if (!ended.length && !listed.some((c) => c.check)) return [];
        const runningChecks = listed.filter((c) => c.check && c.state === 'running');
        // when each stopped (or, never started or still running, was made)
        const times = new Map<string, number>();
        if (ended.length || runningChecks.length) {
          const fmt = '{{.Id}} {{.State.FinishedAt}} {{.Created}}';
          const inspected = yield* run([
            'docker',
            'inspect',
            '-f',
            fmt,
            ...[...ended, ...runningChecks].map((c) => c.id),
          ]);
          for (const line of inspected.out.split('\n')) {
            const [id, finished, created] = line.trim().split(' ');
            if (id) times.set(id, epochMs(finished) || epochMs(created));
          }
        }
        const known = new Set(stacks(host.paths.compose).flatMap((s) => [s.id, s.uuid].filter(Boolean)));
        const running = new Set(
          listed.filter((c) => c.state === 'running').map((c) => `${c.labels[PROJECT]}/${c.labels[SERVICE]}`),
        );
        const out: CleanupItem[] = [];
        for (const c of ended) {
          const at = times.get(c.id);
          if (at === undefined) continue; // gone meanwhile
          const age = now - at;
          const rm = ['docker', 'rm', '-v', c.id];
          if (c.check) {
            out.push(
              age < CHECK_HOURS * HOUR_MS
                ? item(
                    'container',
                    c.name,
                    'skipped',
                    `a check's, finished ${ageText(age)} ago; goes after ${CHECK_HOURS} h`,
                  )
                : yield* remove(
                    dry,
                    rm,
                    item('container', c.name, 'cleaned', `a check's, finished ${ageText(age)} ago`),
                  ),
            );
            continue;
          }
          const project = c.labels[PROJECT] ?? '';
          const replaced = running.has(`${project}/${c.labels[SERVICE]}`);
          if (!replaced && known.has(project)) {
            out.push(item('container', c.name, 'skipped', "a stopped service of the cluster's; apply starts it again"));
          } else if (age < LEFTOVER_HOURS * HOUR_MS) {
            out.push(
              item('container', c.name, 'skipped', `stopped ${ageText(age)} ago; goes after ${LEFTOVER_HOURS} h`),
            );
          } else {
            const why = replaced ? 'a newer container replaced it' : 'its stack is no longer in the cluster';
            out.push(
              yield* remove(dry, rm, item('container', c.name, 'cleaned', `${why}; stopped ${ageText(age)} ago`)),
            );
          }
        }
        // a run that outlived CHECK_HOURS was killed before its trap ran; its named volume goes with the volumes rule
        for (const c of runningChecks) {
          const at = times.get(c.id);
          if (at === undefined) continue; // gone meanwhile
          const age = now - at;
          const owner = testRunPid(c.name);
          if (owner !== undefined && age >= TEST_RUN_HOURS * HOUR_MS && !alive(owner)) {
            out.push(
              yield* remove(
                dry,
                ['docker', 'rm', '-f', '-v', c.id],
                item(
                  'container',
                  c.name,
                  'cleaned',
                  `a test run's container, its run (pid ${owner}) is gone; made ${ageText(age)} ago`,
                ),
              ),
            );
            continue;
          }
          out.push(
            age < CHECK_HOURS * HOUR_MS
              ? item('container', c.name, 'skipped', `a check's, running; made ${ageText(age)} ago`)
              : yield* remove(
                  dry,
                  ['docker', 'rm', '-f', '-v', c.id],
                  item('container', c.name, 'cleaned', `a check's, still running ${ageText(age)} after it was made`),
                ),
          );
        }
        return out;
      });

    const networks = (dry: boolean, now = Date.now()): Effect.Effect<CleanupItem[]> =>
      Effect.gen(function* looking() {
        const cfg = host.cluster();
        const keep = new Set(['agentlab-edge', 'agentlab-docket', ...cfg.agents.map((a) => `agentlab-${a.id}`)]);
        const found = rows((yield* run(['docker', 'network', 'ls', '--no-trunc', '--format', '{{json .}}'])).out)
          .map((r) => ({ name: r['Name'] ?? '', created: epochMs(r['CreatedAt']), labels: labels(r['Labels']) }))
          .filter((n) => (n.labels[NETWORK] === cfg.name && n.name.startsWith('agentlab-')) || CHECK in n.labels)
          .filter((n) => !keep.has(n.name));
        const out: CleanupItem[] = [];
        if (!found.length) return out;
        const using = new Map<string, number>(); // network -> how many containers use it, all asked at once
        const fmt = '{{.Name}} {{len .Containers}}';
        const inspected = yield* run(['docker', 'network', 'inspect', '-f', fmt, ...found.map((n) => n.name)]);
        for (const line of inspected.out.split('\n')) {
          const [name, count] = line.trim().split(' ');
          if (name) using.set(name, Number(count));
        }
        for (const n of found) {
          const grace = (CHECK in n.labels ? CHECK_HOURS : LEFTOVER_HOURS) * HOUR_MS;
          const why = CHECK in n.labels ? "a check's" : 'its agent is no longer in the cluster';
          const users = using.get(n.name) ?? Number.NaN;
          if (!Number.isFinite(users) || users > 0)
            out.push(item('network', n.name, 'skipped', `${why}, but containers still use it`));
          else if (now - n.created < grace)
            out.push(item('network', n.name, 'skipped', `${why}; made ${ageText(now - n.created)} ago`));
          else
            out.push(yield* remove(dry, ['docker', 'network', 'rm', n.name], item('network', n.name, 'cleaned', why)));
        }
        return out;
      });

    const volumes = (dry: boolean, now = Date.now()): Effect.Effect<CleanupItem[]> =>
      Effect.gen(function* looking() {
        const ls = ['docker', 'volume', 'ls', '--filter', 'dangling=true', '--format', '{{json .}}'];
        const names = rows((yield* run(ls)).out)
          .filter((r) => isAgentlabVolume({ Name: r['Name'] ?? '', Labels: r['Labels'] ?? '' }))
          .map((r) => r['Name'] ?? '');
        if (!names.length) return [];
        const created = new Map<string, number>();
        const inspected = yield* run(['docker', 'volume', 'inspect', '-f', '{{.Name}} {{.CreatedAt}}', ...names]);
        for (const line of inspected.out.split('\n')) {
          const [name, at] = line.trim().split(' ');
          if (name) created.set(name, epochMs(at));
        }
        const out: CleanupItem[] = [];
        for (const name of names) {
          const age = now - (created.get(name) ?? now);
          out.push(
            age < CHECK_HOURS * HOUR_MS
              ? item('volume', name, 'skipped', `agentlab's, unused; made ${ageText(age)} ago`)
              : yield* remove(
                  dry,
                  ['docker', 'volume', 'rm', name],
                  item('volume', name, 'cleaned', "agentlab's, nothing uses it"),
                ),
          );
        }
        return out;
      });

    const images = (dry: boolean): Effect.Effect<CleanupItem[]> =>
      Effect.gen(function* looking() {
        const { code, out } = yield* run(['docker', 'system', 'df', '-v', '--format', 'json'], 120_000);
        let df: SystemDf;
        try {
          df = SystemDf.parse(JSON.parse(out.split('\n').find((l) => l.startsWith('{')) ?? ''));
        } catch {
          return code === 0
            ? [item('docker', "agentlab's images", 'failed', "docker system df's answer did not parse")]
            : [];
        }
        const built = new Set<string>();
        for (const cmd of BUILT_DANGLING) {
          const got = yield* run(cmd);
          if (got.code === 0) for (const id of got.out.split('\n')) if (id.trim()) built.add(id.trim());
        }
        const cap = caps(sizeBytes(host.cluster().storage.budget || '100G'))['build-cache'];
        const cache = buildCache(host.cluster(), df);
        const p = gcPlan(df, cap, built, cache.bytes);
        const items: CleanupItem[] = [];
        for (const r of p.images) {
          const done = {
            ...item('docker', r.name, 'cleaned', "agentlab's image, no container uses it"),
            bytes: r.bytes,
          };
          items.push(yield* remove(dry, ['docker', 'rmi', r.name], done));
        }
        if (p.cacheOver) {
          const why = `the build cache, ${gb(p.cacheOver)} past its ${gb(cap)} cap`;
          const done = { ...item('docker', 'build cache', 'cleaned', why), bytes: p.cacheOver };
          if (dry) items.push(done);
          else {
            let got = yield* run(pruneCache(cap, false, cache.builder), 600_000);
            if (got.code && got.out.includes('unknown flag'))
              got = yield* run(pruneCache(cap, true, cache.builder), 600_000);
            items.push(
              got.code
                ? { ...done, outcome: 'failed', why: refusal(got.out) }
                : { ...done, bytes: prunedBytes(got.out) || p.cacheOver },
            );
          }
        }
        return items;
      });

    const temps = (
      dry: boolean,
      now = Date.now(),
      dir = tmpdir(),
      mounts = MOUNTS,
      live: readonly string[] = walk.cwds(),
    ): Effect.Effect<CleanupItem[], CheckFailed> =>
      Effect.gen(function* looking() {
        const mounted = mountPoints(mounts);
        const out: CleanupItem[] = [];
        for (const e of walk.entries(dir).filter((x) => x.dir && TEMP.test(x.name))) {
          if (mounted.some((m) => m === e.path || m.startsWith(`${e.path}/`))) {
            out.push(item('temp', e.name, 'skipped', 'a disk is mounted in it'));
            continue;
          }
          if (live.some((cwd) => inside(e.path, cwd))) {
            out.push(item('temp', e.name, 'skipped', 'a process is running in it'));
            continue;
          }
          const age = now - walk.newest(e.path);
          if (age < TEMP_DAYS * DAY_MS) {
            out.push(item('temp', e.name, 'skipped', `in use ${ageText(age)} ago; goes after ${TEMP_DAYS} days`));
            continue;
          }
          const bytes = walk.size(e.path);
          if (!dry) yield* rm(e.path, { recursive: true, force: true }).pipe(Effect.mapError(failing('cleanup')));
          out.push({ ...item('temp', e.name, 'cleaned', `agentctl's, untouched ${ageText(age)}`), bytes });
        }
        return out;
      });

    const dockerFull = (dry: boolean): Effect.Effect<CleanupItem[]> =>
      Effect.gen(function* pruning() {
        if ((usage('/')?.level ?? 'ok') === 'ok') return [];
        const age = ['-f', '--filter', `until=${DOCKER_OLD_HOURS}h`];
        // the build cache of agentlab's own builder (a cluster without it answers with an error, which is no failure) and Docker's
        const steps: [string, string[], boolean][] = [
          ['build cache', ['docker', 'builder', 'prune', ...age], true],
          ['build cache of agentlab', ['docker', 'buildx', 'prune', '--builder', BUILDER, ...age], false],
          ['untagged images', ['docker', 'image', 'prune', ...age], true],
        ];
        const out: CleanupItem[] = [];
        for (const [name, cmd, expected] of steps) {
          const why = `unused for ${DOCKER_OLD_HOURS} h, while the disk is above ${WARN_AT} %`;
          const done = item('docker', name, 'cleaned', why);
          if (dry) {
            if (expected) out.push(done);
            continue;
          }
          const got = yield* run(cmd, 600_000);
          if (got.code && expected) out.push({ ...done, outcome: 'failed', why: refusal(got.out) });
          else if (!got.code && prunedBytes(got.out)) out.push({ ...done, bytes: prunedBytes(got.out) });
        }
        return out;
      });

    return {
      containers,
      networks,
      volumes,
      images,
      temps,
      dockerFull,
      all: (dry) =>
        Effect.gen(function* all() {
          return [
            ...(yield* containers(dry)),
            ...(yield* networks(dry)),
            ...(yield* volumes(dry)),
            ...(yield* images(dry)),
            ...(yield* dockerFull(dry)),
            ...(yield* temps(dry)),
          ];
        }),
    };
  }

  static readonly layer: Layer.Layer<CleanupLeftoversService, never, HostContext | CleanupWalkService> = Layer.effect(
    CleanupLeftoversService,
    Effect.gen(function* make() {
      const host = yield* HostContext;
      const walk = yield* CleanupWalkService;
      return CleanupLeftoversService.of(CleanupLeftoversService.make(host, walk));
    }),
  );
}
