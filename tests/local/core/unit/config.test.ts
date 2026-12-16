import { afterAll, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { ConfigStore } from '#local/src/core/config.ts';
import { newToken, paired, type Config } from '#local/src/core/utils/config.ts';
import { configDir } from '#local/src/core/utils/paths.ts';

const root = mkdtempSync(join(tmpdir(), 'local-config-'));
afterAll(() => {
  rmSync(root, { recursive: true, force: true });
});

const config = (over: Partial<Config> = {}): Config => ({
  version: 2,
  name: 'laptop',
  level: 'files',
  folders: ['/home/sara/projects'],
  port: 8000,
  token: newToken(),
  hub: 'https://relay.example.com',
  id: '0123456789abcdef',
  ...over,
});

const store = <A, E>(use: (s: typeof ConfigStore.Service) => Effect.Effect<A, E>) =>
  Effect.runPromise(
    Effect.gen(function* using() {
      return yield* use(yield* ConfigStore);
    }).pipe(Effect.provide(ConfigStore.layer)),
  );
const load = (dir: string) => store((s) => s.load(dir));
const save = (c: Config, dir: string) => store((s) => s.save(c, dir));
// what a call failed with
const failure = (call: Promise<unknown>) =>
  call.then(
    () => undefined,
    (error: unknown) => error,
  );

describe('the saved setup', () => {
  test('comes back exactly as saved, so the address and token stay the same across restarts', async () => {
    const dir = join(root, 'same');
    const saved = config();
    await save(saved, dir);
    expect(await load(dir)).toEqual(saved);
  });

  test('is readable by its owner only: the folder 0700 and the file 0600', async () => {
    if (process.platform === 'win32') return;
    const dir = join(root, 'private');
    await save(config(), dir);
    expect(statSync(dir).mode & 0o777).toBe(0o700);
    expect(statSync(join(dir, 'config.json')).mode & 0o777).toBe(0o600);
    await save(config({ port: 8001 }), dir);
    expect(statSync(join(dir, 'config.json')).mode & 0o777).toBe(0o600);
  });

  test('a token is 32 random bytes in hex, a new one each time', () => {
    const a = newToken();
    expect(a).toMatch(/^[0-9a-f]{64}$/);
    expect(newToken()).not.toBe(a);
  });

  test('nothing saved reads as no setup; a broken file is an error, not a silent new setup', async () => {
    const dir = join(root, 'broken');
    expect(await load(dir)).toBeUndefined();
    await save(config(), dir);
    writeFileSync(join(dir, 'config.json'), JSON.stringify({ ...config(), token: 'short' }));
    expect(await failure(load(dir))).toBeDefined();
  });

  test('refuses to save what it could not read back', async () => {
    expect(await failure(save(config({ name: 'Not A Name' }), join(root, 'bad')))).toBeDefined();
  });

  test('an install from before the relay moves to version 2 with its token, folders and name, and no hub yet', async () => {
    const dir = join(root, 'moved');
    mkdirSync(dir, { recursive: true });
    const token = newToken();
    writeFileSync(
      join(dir, 'config.json'),
      JSON.stringify({
        version: 1,
        name: 'desk',
        level: 'files',
        folders: ['/home/sara/code'],
        way: 'ngrok',
        port: 8003,
        token,
        hub: 'https://hub.example.com/agents/sara/accounts',
        address: 'https://sara.ngrok-free.dev/mcp',
        ngrok: { authtoken: 'ngrok-secret' },
      }),
    );
    const moved = await load(dir);
    expect(moved).toEqual({
      version: 2,
      name: 'desk',
      level: 'files',
      folders: ['/home/sara/code'],
      port: 8003,
      token,
      hub: '',
      id: '',
    });
    expect(paired(moved as Config)).toBe(false);
    // saved as version 2: the old tunnel's secrets are gone from the file
    expect(readFileSync(join(dir, 'config.json'), 'utf8')).not.toContain('ngrok');
    expect(await load(dir)).toEqual(moved);
    expect(paired(config())).toBe(true);
  });

  test('forgetting removes the folder and everything in it', async () => {
    const dir = join(root, 'forget');
    await save(config(), dir);
    await store((s) => s.forget(dir));
    expect(() => readFileSync(join(dir, 'config.json'))).toThrow();
  });

  test('lives in each system’s per-user config folder, or where AGENTLAB_LOCAL_HOME says', () => {
    expect(configDir({ HOME: '/home/sara' }, 'linux')).toBe('/home/sara/.config/agentlab-local');
    expect(configDir({ HOME: '/home/sara', XDG_CONFIG_HOME: '/cfg' }, 'linux')).toBe('/cfg/agentlab-local');
    expect(configDir({ HOME: '/Users/sara' }, 'darwin')).toBe('/Users/sara/Library/Application Support/agentlab-local');
    expect(configDir({ HOME: '/x', APPDATA: 'C:/Users/sara/AppData/Roaming' }, 'win32')).toBe(
      join('C:/Users/sara/AppData/Roaming', 'agentlab-local'),
    );
    expect(configDir({ AGENTLAB_LOCAL_HOME: '/elsewhere' }, 'linux')).toBe('/elsewhere');
  });
});
