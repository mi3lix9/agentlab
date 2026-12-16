// Coolify's API: the calls, and deploying one stack as one Coolify service.
import { Context, Effect, Layer } from 'effect';
import { writeFileSync } from 'node:fs';
import type { Cluster } from '@/core/config.ts';
import { Failed, isObject, str, Util, type UtilApi } from '@/core/util.ts';
import { DONE, environmentOf, list, logTail, uuidFile, type Fetch, type StackKind } from './utils/coolify.ts';

// One Coolify: its address, its token file and the project the stacks live in.
export interface CoolifyApi {
  readonly base: string;
  readonly tokenFile: string;
  readonly projectName: string;
  // the API token from its file
  token(): Effect.Effect<string, Failed>;
  // Coolify's answer: parsed JSON, or the raw text when it isn't JSON
  call(method: string, path: string, body?: unknown): Effect.Effect<unknown, Failed>;
  // the uuid of the server the stacks run on
  server(): Effect.Effect<string, Failed>;
  // the uuid of the project (made when it is not there yet)
  project(): Effect.Effect<string, Failed>;
  // make the environment `name` in the project when it is not there yet
  environment(project: string, name: string): Effect.Effect<void, Failed>;
}

export interface StacksCoolify {
  // the API of the Coolify `cfg` names (`fetcher` stands in for fetch in tests)
  api(cfg: Cluster, fetcher?: Fetch): CoolifyApi;
  // one call of that Coolify
  call(cfg: Cluster, method: string, path: string, body?: unknown): Effect.Effect<unknown, Failed>;
  // the uuid of the Coolify service a stack folder was deployed as, or null
  stackUuid(folder: string): Effect.Effect<string | null>;
  // create or update the stack's Coolify service from `text`, deploy it and wait for the deployment; the service's uuid
  deploy(
    api: CoolifyApi,
    cfg: Cluster,
    stack: string,
    kind: StackKind,
    key: string | null,
    folder: string,
    text: string,
  ): Effect.Effect<string, Failed>;
  // until Coolify finishes a queued deployment; its log tail when it fails
  wait(api: CoolifyApi, stack: string, deployment: string, timeoutS?: number): Effect.Effect<void, Failed>;
}

export class StacksCoolifyService extends Context.Service<StacksCoolifyService, StacksCoolify>()(
  'agentlab/stacks/StacksCoolifyService',
) {
  static make(util: UtilApi): StacksCoolify {
    const api = (cfg: Cluster, fetcher?: Fetch): CoolifyApi => {
      const base = `${cfg.coolify.url.replace(/\/+$/, '')}/api/v1`;
      const tokenFile = cfg.coolify.token_file;
      const projectName = cfg.coolify.project;

      const token = (): Effect.Effect<string, Failed> =>
        Effect.gen(function* reading() {
          const text = yield* util.readText(tokenFile);
          if (text === undefined)
            return yield* new Failed(`Coolify token missing: ${tokenFile} (agentctl install creates it)`);
          return text.trim();
        });

      const call = (method: string, path: string, body?: unknown): Effect.Effect<unknown, Failed> =>
        Effect.gen(function* calling() {
          const init: RequestInit = {
            method,
            ...(body === undefined ? {} : { body: JSON.stringify(body) }),
            headers: {
              Authorization: `Bearer ${yield* token()}`,
              Accept: 'application/json',
              'Content-Type': 'application/json',
            },
            signal: AbortSignal.timeout(60_000),
          };
          const r = yield* Effect.tryPromise({
            try: () => (fetcher ? fetcher(base + path, init) : fetch(base + path, init)),
            catch: (error) => new Failed(`Coolify unreachable at ${base}: ${(error as Error).message}`),
          });
          const raw = (yield* Effect.promise(() => r.text())) || '{}';
          if (!r.ok) return yield* new Failed(`Coolify ${method} ${path}: HTTP ${r.status} ${raw.slice(0, 300)}`);
          return yield* Effect.sync((): unknown => {
            try {
              return JSON.parse(raw) as unknown;
            } catch {
              return raw.trim();
            }
          });
        });

      const server = (): Effect.Effect<string, Failed> =>
        Effect.gen(function* serving() {
          const servers = list(yield* call('GET', '/servers'));
          if (!servers.length) return yield* new Failed('Coolify has no server yet: finish its first-run setup');
          const local = servers.find((s) =>
            ['host.docker.internal', 'localhost', '127.0.0.1'].includes(String(s['ip'])),
          );
          return String((local ?? servers[0])?.['uuid']);
        });

      const project = (): Effect.Effect<string, Failed> =>
        Effect.gen(function* projecting() {
          const found = list(yield* call('GET', '/projects')).find((p) => p['name'] === projectName);
          if (found) return String(found['uuid']);
          const made = yield* call('POST', '/projects', { name: projectName });
          return String(isObject(made) ? made['uuid'] : '');
        });

      const environment = (projectId: string, name: string): Effect.Effect<void, Failed> =>
        Effect.gen(function* environing() {
          const envs = list(yield* call('GET', `/projects/${projectId}/environments`));
          if (!envs.some((e) => e['name'] === name))
            yield* call('POST', `/projects/${projectId}/environments`, { name });
        });

      return { base, tokenFile, projectName, token, call, server, project, environment };
    };

    const stackUuid = (folder: string): Effect.Effect<string | null> =>
      Effect.map(util.readText(uuidFile(folder)), (text) => text?.trim() || null);

    const wait = (
      coolify: CoolifyApi,
      stack: string,
      deployment: string,
      timeoutS = 20 * 60,
    ): Effect.Effect<void, Failed> =>
      Effect.gen(function* waiting() {
        const deadline = (yield* util.now) + timeoutS;
        let pause = 1; // most deployments finish in seconds: look again soon, then every 5 s
        while ((yield* util.now) < deadline) {
          const d = yield* coolify.call('GET', `/deployments/${deployment}`);
          const status = isObject(d) ? str(d['status']) : '';
          if (status === 'finished') return;
          if (DONE.has(status)) {
            return yield* new Failed(
              `Coolify could not deploy ${stack} (${status}): ${logTail(isObject(d) ? d['logs'] : undefined)}`,
            );
          }
          yield* util.sleep(pause);
          pause = Math.min(pause * 2, 5);
        }
        return yield* new Failed(`Coolify was still deploying ${stack} after ${Math.floor(timeoutS / 60)} min`);
      });

    const deploy = (
      coolify: CoolifyApi,
      cfg: Cluster,
      stack: string,
      kind: StackKind,
      key: string | null,
      folder: string,
      text: string,
    ): Effect.Effect<string, Failed> =>
      Effect.gen(function* deploying() {
        const raw = Buffer.from(text).toString('base64');
        let uuid = yield* stackUuid(folder);
        if (!uuid) {
          const project = yield* coolify.project();
          const env = environmentOf(kind, key, cfg);
          yield* coolify.environment(project, env);
          const body = {
            project_uuid: project,
            server_uuid: yield* coolify.server(),
            environment_name: env,
            name: stack,
            docker_compose_raw: raw,
            instant_deploy: false,
          };
          const made = yield* coolify.call('POST', '/services', body);
          uuid = String(isObject(made) ? made['uuid'] : '');
          yield* Effect.sync(() => {
            writeFileSync(uuidFile(folder), uuid ?? '');
          });
        } else {
          yield* coolify.call('PATCH', `/services/${uuid}`, { docker_compose_raw: raw });
        }
        const started = yield* coolify.call('POST', `/deploy?uuid=${uuid}`);
        for (const d of isObject(started) ? list(started['deployments']) : []) {
          if (d['deployment_uuid']) yield* wait(coolify, stack, str(d['deployment_uuid']));
        }
        return uuid;
      });

    return {
      api,
      call: (cfg, method, path, body) => api(cfg).call(method, path, body),
      stackUuid,
      deploy,
      wait,
    };
  }

  static layer: Layer.Layer<StacksCoolifyService, never, Util> = Layer.effect(
    StacksCoolifyService,
    Effect.gen(function* made() {
      return StacksCoolifyService.of(StacksCoolifyService.make(yield* Util));
    }),
  );
}
