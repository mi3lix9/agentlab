// The GitHub App's client: a JWT from the App's id and key, cached installation tokens, REST and GraphQL calls. Each
// call is an Effect that fails with a GitHubError (GitHub answered with one) or a GitHubCallFailed (no answer); `plain` is
// the same client for the code that runs on promises, which rejects with the same errors (a GitHubCallFailed as the error
// that caused it).
import type { GithubUser } from '@agentlab/platform/companion';
import { fromIso, HOUR_MS, MINUTE_MS, SECOND_MS } from '@agentlab/platform/utils/time';
import { Clock, Context, Effect, Layer } from 'effect';
import { createSign } from 'node:crypto';
import { Runner } from '@/core/runner.ts';
import { GitHubError, GitHubCallFailed } from './errors.ts';

export const API = 'https://api.github.com';
const READ_TRIES = 3; // a GET whose connection drops mid-answer is asked again

export interface Installation {
  id: number;
  account: string;
}

export interface Repo {
  name: string;
  private: boolean;
}

export interface CallOptions {
  auth?: string;
  installation?: number;
}

// What the reviewer asks of the App as promises (the tests' fake GitHub has the same).
export interface GitHub {
  slug(): Promise<string>;
  installations(): Promise<Installation[]>;
  token(installation: number): Promise<string>;
  installationFor(repo: string): Promise<number | null>;
  call<T = unknown>(method: string, path: string, body?: unknown, opts?: CallOptions): Promise<T>;
  pages<T = unknown>(path: string, installation: number | null, limit?: number): Promise<T[]>;
  assignees(repo: string, limit?: number): Promise<GithubUser[]>;
  repositories(limit?: number): Promise<Repo[]>;
  graphql<T = unknown>(query: string, installation: number, variables?: Record<string, unknown>): Promise<T>;
}

type Fault = GitHubError | GitHubCallFailed;

// The same asks as Effects.
export interface GithubApp {
  readonly appId: string;
  // the App's slug: its bot is <slug>[bot] in REST and <slug> in GraphQL
  readonly slug: Effect.Effect<string, Fault>;
  // where the App is installed (cached 10 minutes)
  readonly installations: Effect.Effect<Installation[], Fault>;
  readonly token: (installation: number) => Effect.Effect<string, Fault>;
  // the installation that covers owner/repo (by its account), or null
  readonly installationFor: (repo: string) => Effect.Effect<number | null, Fault>;
  // one REST call, signed with `installation`'s token when given
  readonly call: <T = unknown>(
    method: string,
    path: string,
    body?: unknown,
    opts?: CallOptions,
  ) => Effect.Effect<T, Fault>;
  // every item of a paginated list (per_page=100), up to `limit`
  readonly pages: <T = unknown>(path: string, installation: number | null, limit?: number) => Effect.Effect<T[], Fault>;
  // who can be assigned in owner/repo: its collaborators, in practice
  readonly assignees: (repo: string, limit?: number) => Effect.Effect<GithubUser[], Fault>;
  // every repo the App is installed on, as owner/repo
  readonly repositories: (limit?: number) => Effect.Effect<Repo[], Fault>;
  readonly graphql: <T = unknown>(
    query: string,
    installation: number,
    variables?: Record<string, unknown>,
  ) => Effect.Effect<T, Fault>;
  readonly plain: GitHub;
}

const b64url = (data: string | Buffer): string => Buffer.from(data).toString('base64url');
const INSTALLATIONS_TTL_MS = 10 * MINUTE_MS;
const TOKEN_MARGIN_MS = 5 * MINUTE_MS;
const nowMs = Clock.currentTimeMillis;

interface Answer {
  ok: boolean;
  status: number;
  statusText: string;
  text: string;
}

// Builds the App's client from its id and key.
export class GithubAppClient extends Context.Service<
  GithubAppClient,
  { readonly connect: (appId: string | number, key: string) => GithubApp }
>()('agentlab/github/GithubAppClient', {
  make: Effect.gen(function* make() {
    const run = (yield* Runner).promise;
    // a promise's rejection as the plain form's: a GitHubCallFailed is the error that caused it
    const unwrapped = <A>(work: Effect.Effect<A, Fault>): Promise<A> =>
      run(Effect.mapError(work, (error) => (error._tag === 'GitHubCallFailed' ? error.cause : error)));

    function connect(appIdIn: string | number, key: string): GithubApp {
      const appId = String(appIdIn).trim();
      const tokens = new Map<number, [string, number]>(); // installation id -> [token, expires epoch ms]
      let installs: [number, Installation[]] = [0, []];
      let slugName = '';

      const jwt = Effect.gen(function* jwt() {
        const at = Math.floor((yield* nowMs) / SECOND_MS); // a JWT's iat and exp are epoch seconds
        const head = b64url(JSON.stringify({ alg: 'RS256', typ: 'JWT' }));
        const claims = b64url(JSON.stringify({ iat: at - 60, exp: at + 540, iss: appId }));
        const signature = yield* Effect.try({
          try: () => createSign('RSA-SHA256').update(`${head}.${claims}`).sign(key),
          catch: (cause) => new GitHubCallFailed({ cause }),
        });
        return `${head}.${claims}.${b64url(signature)}`;
      });

      const send = (url: string, init: RequestInit) =>
        Effect.tryPromise({
          try: async (): Promise<Answer> => {
            const res = await fetch(url, { ...init, signal: AbortSignal.timeout(30_000) });
            const text = res.ok ? await res.text() : await res.text().catch(() => '');
            return { ok: res.ok, status: res.status, statusText: res.statusText, text };
          },
          catch: (cause) => new GitHubCallFailed({ cause }),
        });

      // a read whose connection dropped is asked again after 2 s, then 4 s
      const answered = (
        url: string,
        init: RequestInit,
        tries: number,
        attempt = 1,
      ): Effect.Effect<Answer, GitHubCallFailed> =>
        send(url, init).pipe(
          Effect.catchTag('GitHubCallFailed', (error) =>
            attempt >= tries
              ? Effect.fail(error)
              : Effect.flatMap(Effect.sleep(attempt * 2000), () => answered(url, init, tries, attempt + 1)),
          ),
        );

      const call = <T = unknown>(
        method: string,
        path: string,
        body?: unknown,
        opts: CallOptions = {},
      ): Effect.Effect<T, Fault> =>
        Effect.gen(function* call() {
          const auth = opts.installation === undefined ? (opts.auth ?? '') : `token ${yield* token(opts.installation)}`;
          const headers: Record<string, string> = {
            Accept: 'application/vnd.github+json',
            'X-GitHub-Api-Version': '2022-11-28',
            'User-Agent': 'agentlab-companion',
            Authorization: auth,
          };
          if (body !== undefined) headers['Content-Type'] = 'application/json';
          const url = path.startsWith('http') ? path : API + path;
          const init: RequestInit = { method, headers, ...(body !== undefined ? { body: JSON.stringify(body) } : {}) };
          // a write is never sent twice
          const res = yield* answered(url, init, method === 'GET' ? READ_TRIES : 1);
          if (!res.ok) {
            let detail = res.statusText;
            try {
              detail = ((JSON.parse(res.text) as { message?: string }).message ?? '') || detail;
            } catch {
              // not JSON: the status text says it
            }
            return yield* Effect.fail(new GitHubError({ status: res.status, detail }));
          }
          return (res.text ? (JSON.parse(res.text) as unknown) : {}) as T;
        });

      const asApp = Effect.flatMap(jwt, (signed) => Effect.succeed({ auth: `Bearer ${signed}` }));

      const slug = Effect.gen(function* slug() {
        if (!slugName) {
          const app = yield* Effect.flatMap(asApp, (opts) => call<{ slug: string }>('GET', '/app', undefined, opts));
          slugName = app.slug;
        }
        return slugName;
      });

      const installations = Effect.gen(function* installations() {
        let [at, cached] = installs;
        if ((yield* nowMs) - at > INSTALLATIONS_TTL_MS) {
          const found = yield* Effect.flatMap(asApp, (opts) =>
            call<{ id: number; account: { login: string } }[]>(
              'GET',
              '/app/installations?per_page=100',
              undefined,
              opts,
            ),
          );
          cached = found.map((i) => ({ id: i.id, account: i.account.login }));
          at = yield* nowMs;
          installs = [at, cached];
        }
        return cached;
      });

      const token = (installation: number): Effect.Effect<string, Fault> =>
        Effect.gen(function* token() {
          let [tok, until] = tokens.get(installation) ?? ['', 0];
          if ((yield* nowMs) > until - TOKEN_MARGIN_MS) {
            const r = yield* Effect.flatMap(asApp, (opts) =>
              call<{ token: string; expires_at?: string }>(
                'POST',
                `/app/installations/${installation}/access_tokens`,
                undefined,
                opts,
              ),
            );
            tok = r.token;
            until = r.expires_at ? fromIso(r.expires_at) : (yield* nowMs) + HOUR_MS;
            tokens.set(installation, [tok, until]);
          }
          return tok;
        });

      const installationFor = (repo: string) =>
        Effect.map(installations, (found) => {
          const owner = (repo.split('/')[0] ?? '').toLowerCase();
          return found.find((i) => i.account.toLowerCase() === owner)?.id ?? null;
        });

      const pages = <T = unknown>(path: string, installation: number | null, limit = 3000): Effect.Effect<T[], Fault> =>
        Effect.gen(function* pages() {
          const out: T[] = [];
          const sep = path.includes('?') ? '&' : '?';
          for (let page = 1; out.length < limit; page++) {
            const batch = yield* call<T[]>(
              'GET',
              `${path}${sep}per_page=100&page=${page}`,
              undefined,
              installation === null ? {} : { installation },
            );
            out.push(...batch);
            if (batch.length < 100) break;
          }
          return out.slice(0, limit);
        });

      const assignees = (repo: string, limit = 300) =>
        Effect.gen(function* assignees() {
          const inst = yield* installationFor(repo);
          const found = yield* pages<{ login: string; avatar_url?: string }>(`/repos/${repo}/assignees`, inst, limit);
          return found.map((u): GithubUser => ({ login: u.login, avatar: u.avatar_url ?? '' }));
        });

      const repositories = (limit = 1000) =>
        Effect.gen(function* repositories() {
          const out: Repo[] = [];
          for (const inst of yield* installations) {
            for (let page = 1; out.length < limit; page++) {
              const r = yield* call<{ repositories?: { full_name: string; private?: boolean }[] }>(
                'GET',
                `/installation/repositories?per_page=100&page=${page}`,
                undefined,
                { installation: inst.id },
              );
              const found = r.repositories ?? [];
              out.push(...found.map((x) => ({ name: x.full_name, private: Boolean(x.private) })));
              if (found.length < 100) break;
            }
          }
          return out.slice(0, limit);
        });

      const graphql = <T = unknown>(query: string, installation: number, variables: Record<string, unknown> = {}) =>
        Effect.gen(function* graphql() {
          const r = yield* call<{ data: T; errors?: { message?: string }[] }>(
            'POST',
            '/graphql',
            { query, variables },
            { installation },
          );
          if (r.errors?.length) {
            const detail = r.errors
              .map((e) => e.message ?? '')
              .join('; ')
              .slice(0, 300);
            return yield* Effect.fail(new GitHubError({ status: 200, detail }));
          }
          return r.data;
        });

      return {
        appId,
        slug,
        installations,
        token,
        installationFor,
        call,
        pages,
        assignees,
        repositories,
        graphql,
        plain: {
          slug: () => unwrapped(slug),
          installations: () => unwrapped(installations),
          token: (installation) => unwrapped(token(installation)),
          installationFor: (repo) => unwrapped(installationFor(repo)),
          call: (method, path, body, opts) => unwrapped(call(method, path, body, opts)),
          pages: (path, installation, limit) => unwrapped(pages(path, installation, limit)),
          assignees: (repo, limit) => unwrapped(assignees(repo, limit)),
          repositories: (limit) => unwrapped(repositories(limit)),
          graphql: (query, installation, variables) => unwrapped(graphql(query, installation, variables)),
        },
      };
    }
    return { connect };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
