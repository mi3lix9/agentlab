import { afterEach, expect, mock, spyOn, test } from 'bun:test';
import { Effect, Exit, Fiber, Layer, ManagedRuntime } from 'effect';
import { TestClock } from 'effect/testing';
import { Runner } from '#backend/src/core/runner.ts';
import { GitHubError, GithubAppClient, GithubSecrets, GithubService } from '#backend/src/features/github/index.ts';

const KEY = 'not a real key: the client only signs when it calls GitHub';
const run = Runner.layer(Effect);
const client = GithubAppClient.layer.pipe(Layer.provide(run));
const runtimes: ManagedRuntime.ManagedRuntime<GithubService, never>[] = [];

afterEach(async () => {
  mock.restore();
  for (const runtime of runtimes.splice(0)) await runtime.dispose();
});

function serve(secrets: { id: string; key: string }) {
  const layer = GithubService.layer.pipe(
    Layer.provide(Layer.succeed(GithubSecrets, { appId: () => secrets.id, appKey: () => secrets.key })),
    Layer.provide(run),
  );
  const runtime = ManagedRuntime.make(layer);
  runtimes.push(runtime);
  return {
    app: () => runtime.runSync(Effect.flatMap(Effect.service(GithubService), (github) => github.app)),
    status: () => runtime.runSync(Effect.map(Effect.service(GithubService), (github) => ({ ...github.status }))),
  };
}

test('without the App set up there is no client, and the status says so', () => {
  const github = serve({ id: '', key: '' });
  expect(github.app()).toBeNull();
  expect(github.status()).toMatchObject({ ready: false, error: 'not set up' });
});

test('the client is built once from the secrets and again when they change', () => {
  const secrets = { id: '123', key: KEY };
  const github = serve(secrets);
  const first = github.app();
  expect(first).toHaveProperty('installationFor');
  expect(github.app()).toBe(first);
  secrets.id = '456';
  expect(github.app()).not.toBe(first);
});

test('a call answers with its JSON, and GitHub refusing it is a GitHubError with its status and message', async () => {
  const server = Bun.serve({
    port: 0,
    fetch: (req) => {
      const { pathname } = new URL(req.url);
      if (pathname === '/ok') return Response.json({ slug: 'leafy' });
      if (pathname === '/graphql') return Response.json({ errors: [{ message: 'bad query' }] });
      return Response.json({ message: 'Not Found' }, { status: 404 });
    },
  });
  try {
    const app = Effect.runSync(
      GithubAppClient.pipe(
        Effect.map((client) => client.connect(' 123 ', KEY)),
        Effect.provide(client),
      ),
    );
    const at = (path: string) => `http://127.0.0.1:${server.port}${path}`;
    expect(app.appId).toBe('123');
    expect(await app.plain.call('GET', at('/ok'), undefined, { auth: 'token x' })).toEqual({ slug: 'leafy' });
    const missing = await app.plain.call('GET', at('/nope'), undefined, { auth: 'token x' }).catch((e: unknown) => e);
    expect(missing).toBeInstanceOf(GitHubError);
    expect(missing).toMatchObject({ status: 404, message: 'GitHub 404: Not Found' });
    const exit = await Effect.runPromise(Effect.flip(app.call('GET', at('/nope'), undefined, { auth: 'token x' })));
    expect(exit).toMatchObject({ _tag: 'GitHubError', status: 404 });
  } finally {
    await server.stop(true);
  }
});

test('a key that cannot sign fails the call with the error that caused it, not a GitHubError', async () => {
  const app = Effect.runSync(
    GithubAppClient.pipe(
      Effect.map((client) => client.connect('123', KEY)),
      Effect.provide(client),
    ),
  );
  const error = await app.plain.slug().catch((e: unknown) => e);
  expect(error).toBeInstanceOf(Error);
  expect(error).not.toBeInstanceOf(GitHubError);
});

test('a read cut short is asked again but a write never twice', async () => {
  const answers: (Error | string)[] = [];
  spyOn(globalThis, 'fetch').mockImplementation((() => {
    const got = answers.shift();
    return got instanceof Error ? Promise.reject(got) : Promise.resolve(new Response(got ?? ''));
  }) as unknown as typeof fetch);
  const app = Effect.runSync(
    GithubAppClient.pipe(
      Effect.map((client) => client.connect('1', KEY)),
      Effect.provide(client),
    ),
  );
  const patiently = <A, E>(call: Effect.Effect<A, E>) =>
    Effect.gen(function* patiently() {
      const fiber = yield* Effect.forkChild(Effect.exit(call));
      yield* TestClock.adjust(10_000);
      return yield* Fiber.join(fiber);
    }).pipe(Effect.provide(TestClock.layer()));
  answers.push(new TypeError('the connection dropped'), '{"ok": true}');
  const read = await Effect.runPromise(
    patiently(app.call('GET', '/repos/o/r/pulls/1', undefined, { auth: 'token t' })),
  );
  expect(read).toEqual(Exit.succeed({ ok: true }));
  answers.length = 0;
  answers.push(new TypeError('the connection dropped'), '{"ok": true}');
  const write = await Effect.runPromise(
    patiently(app.call('POST', '/repos/o/r/issues/1/comments', { body: 'x' }, { auth: 'token t' })),
  );
  expect(Exit.isFailure(write)).toBe(true);
  expect(answers).toEqual(['{"ok": true}']);
});

test('an error that is not an HTTP answer (status 0) is only its detail', () => {
  expect(new GitHubError({ status: 0, detail: 'the GitHub App is not set up' }).message).toBe(
    'the GitHub App is not set up',
  );
  expect(new GitHubError({ status: 502, detail: 'Bad Gateway' }).message).toBe('GitHub 502: Bad Gateway');
});
