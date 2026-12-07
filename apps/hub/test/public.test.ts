// An agent's public URLs on its page: the host watcher's view (<data>/rendered/public-routes.json), only its own.
import { expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { publicRoutesOf } from '../src/screens/home.ts';

test("an agent's page lists only its own public routes; a missing or broken file is none", () => {
  const dir = mkdtempSync(join(tmpdir(), 'hub-public-'));
  try {
    expect(publicRoutesOf(dir, 'sara')).toEqual([]);
    const sara = {
      agent: 'sara',
      name: 't3',
      port: 3773,
      path: '/api/hooks/',
      url: 'https://t3-sara.example.com/api/hooks/',
    };
    const omar = { agent: 'omar', name: 'demo', port: 8080, path: '', url: 'https://demo-omar.example.com' };
    writeFileSync(join(dir, 'public-routes.json'), JSON.stringify([sara, omar]));
    const { agent: _agent, ...shown } = sara;
    expect(publicRoutesOf(dir, 'sara')).toEqual([shown]);
    writeFileSync(join(dir, 'public-routes.json'), '{broken');
    expect(publicRoutesOf(dir, 'sara')).toEqual([]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
