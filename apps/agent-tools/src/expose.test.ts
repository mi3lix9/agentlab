import { afterEach, beforeEach, expect, test } from 'bun:test';
import { mkdirSync, mkdtempSync, readdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { EXPOSE_DIR } from '@agentlab/requests/expose';
import { run, type Deps } from './expose.ts';

let home: string;
let said: string[];
// stands in for the host: answers the request it finds with `reply`
let reply: ((request: Record<string, unknown>) => Record<string, unknown>) | null;

function deps(): Deps {
  return {
    home,
    say: (t) => said.push(t),
    waitS: 1,
    sleep: async () => {
      await Promise.resolve();
      const dir = join(home, EXPOSE_DIR);
      for (const f of readdirSync(dir)) {
        const request = JSON.parse(readFileSync(join(dir, f), 'utf8')) as Record<string, unknown>;
        if (!reply) continue;
        mkdirSync(join(home, '.agentlab', 'results'), { recursive: true });
        const answer = {
          id: request['id'],
          action: request['action'],
          name: request['name'],
          at: 1,
          ...reply(request),
        };
        writeFileSync(join(home, '.agentlab', 'results', f), JSON.stringify(answer));
      }
    },
  };
}

beforeEach(() => {
  home = mkdtempSync(join(tmpdir(), 'expose-'));
  said = [];
  reply = null;
});

afterEach(() => {
  rmSync(home, { recursive: true, force: true });
});

test('expose writes a request for the port and prints the URL the host answers with', async () => {
  let seen: Record<string, unknown> = {};
  reply = (r) => {
    seen = r;
    return { ok: true, message: 'port 3773 is public', url: 'https://t3-me.example.com/api/hooks/' };
  };
  expect(await run(deps(), ['expose', '3773', 't3'])).toBe(0);
  expect(seen).toMatchObject({ action: 'expose', name: 't3', port: 3773 });
  expect(seen['agent']).toBeUndefined(); // the host knows the agent by the disk the file is on
  expect(said[0]).toBe('https://t3-me.example.com/api/hooks/');
});

test('the name defaults to the port; --path is passed along; a refusal exits 1 with why', async () => {
  let seen: Record<string, unknown> = {};
  reply = (r) => {
    seen = r;
    return { ok: false, message: 'port 7681 is the terminal, which is never public' };
  };
  expect(await run(deps(), ['expose', '7681', '--path', '/x'])).toBe(1);
  expect(seen).toMatchObject({ name: '7681', port: 7681, path: '/x' });
  expect(said).toEqual(['port 7681 is the terminal, which is never public']);
});

test('unexpose; no answer is a clear error', async () => {
  reply = () => ({ ok: true, message: 'app is no longer public' });
  expect(await run(deps(), ['unexpose', 'app'])).toBe(0);
  reply = null;
  expect(await run(deps(), ['unexpose', 'app'])).toBe(1);
  expect(said.at(-1)).toContain('no answer from the host');
});

test('exposed lists the routes the host keeps in ~/.agentlab/exposed.json', async () => {
  expect(await run(deps(), ['exposed'])).toBe(0);
  expect(said).toEqual(['nothing is public']);
  mkdirSync(join(home, '.agentlab'), { recursive: true });
  writeFileSync(
    join(home, '.agentlab', 'exposed.json'),
    JSON.stringify({
      enabled: true,
      routes: [{ name: 't3', port: 3773, url: 'https://t3-me.example.com/api/hooks/' }],
    }),
  );
  said = [];
  expect(await run(deps(), ['exposed'])).toBe(0);
  expect(said).toEqual(['t3\tport 3773\thttps://t3-me.example.com/api/hooks/']);
});

test('bad usage prints the usage and exits 2', async () => {
  expect(await run(deps(), [])).toBe(2);
  expect(await run(deps(), ['expose', 'abc'])).toBe(2);
  expect(await run(deps(), ['expose', '80', '--path'])).toBe(2);
  expect(await run(deps(), ['help'])).toBe(0);
});
