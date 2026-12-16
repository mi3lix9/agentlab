// The command line (the hub’s command and the flags that choose what to share) and what it shares by default.
import { afterAll, describe, expect, test } from 'bun:test';
import { Effect, Layer } from 'effect';
import { mkdtempSync, rmSync, statSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { CoreLayer, parse } from '#local/src/main.ts';
import { SetupLayer, SetupService, type Connect } from '#local/src/features/setup/index.ts';
import type { Config } from '#local/src/core/utils/config.ts';

const root = mkdtempSync(join(tmpdir(), 'local-args-'));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const none: Connect = { hub: '', agent: '', code: '', name: '', folders: [], terminal: false };

const shared = (was: Config | undefined, a: Connect, home?: string) =>
  Effect.runPromise(
    Effect.gen(function* sharing() {
      return yield* (yield* SetupService).shared(was, a, home);
    }).pipe(Effect.provide(SetupLayer.pipe(Layer.provide(CoreLayer)))),
  );

describe('the command line', () => {
  test('reads the hub’s command, with a flag’s value never taken for a command', () => {
    const p = parse(['--hub', 'https://relay.example.com', '--agent', 'sara', '--code', 'ABCD-2345']);
    expect(p).toEqual({
      command: 'start',
      args: { ...none, hub: 'https://relay.example.com', agent: 'sara', code: 'ABCD-2345' },
      foreground: false,
      unknown: [],
    });
    expect(parse(['--code=ABCD-2345', '--folder', 'stop']).command).toBe('start');
  });

  test('the commands stay: status, show, stop, rotate and uninstall; setup and the tunnel ways are gone', () => {
    for (const command of ['status', 'show', 'stop', 'rotate', 'uninstall'] as const)
      expect(parse([command]).command).toBe(command);
    expect(parse(['setup']).unknown).toEqual(['setup']);
    expect(parse(['--way', 'ngrok']).unknown).toEqual(['--way', 'ngrok']);
  });

  test('takes folders (several), the terminal level and a name', () => {
    const p = parse(['--folder', '~/a', '--folder=/b', '--terminal', '--name', 'desk']);
    expect(p.args).toMatchObject({ folders: ['~/a', '/b'], terminal: true, name: 'desk' });
    expect(p.unknown).toEqual([]);
  });
});

describe('what it shares', () => {
  const was = (over: Partial<Config> = {}): Config => ({
    version: 2,
    name: 'laptop',
    level: 'files',
    folders: [join(root, 'kept')],
    port: 8000,
    token: 'ab'.repeat(32),
    hub: '',
    id: '',
    ...over,
  });

  test('keeps what was saved, and changes it only when a flag says so', async () => {
    expect(await shared(was(), none)).toEqual({ level: 'files', folders: [join(root, 'kept')] });
    const more = join(root, 'more');
    expect(await shared(was(), { ...none, folders: [more] })).toEqual({ level: 'files', folders: [more] });
    expect(statSync(more).isDirectory()).toBe(true); // made when it didn't exist
    expect(await shared(was(), { ...none, terminal: true })).toEqual({ level: 'terminal', folders: [] });
    expect(await shared(was({ level: 'terminal', folders: [] }), none)).toEqual({ level: 'terminal', folders: [] });
  });

  test('with nothing saved and nothing said, files only in a folder of its own, made here', async () => {
    const fresh = await shared(undefined, none, root);
    expect(fresh).toEqual({ level: 'files', folders: [join(root, 'agentlab')] });
    expect(statSync(join(root, 'agentlab')).isDirectory()).toBe(true);
    expect((await shared(undefined, { ...none, folders: ['~/code'] }, root)).folders).toEqual([join(root, 'code')]);
  });
});
