// Agents' public URLs: requests in ~/.agentlab/expose, taken by the watcher for the agent whose disk they are on.
import { beforeEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdirSync, readFileSync, symlinkSync, writeFileSync } from 'node:fs';
import { join } from 'node:path';
import { newRequestId } from '@agentlab/requests';
import { EXPOSE_DIR, writeExposeRequest, type ExposeRequest } from '@agentlab/requests/expose';
import { exposeIntake, loadRoutes } from '../src/watch/expose.ts';
import { fakeHost, type Fake } from './helpers.ts';

let fake: Fake;

beforeEach(() => {
  fake = fakeHost();
  fake.cfg = { ...fake.cfg, public: { enabled: true, zone: 'example.com', hostname: '{name}-{agent}.example.com' } };
});

function home(agent: string): string {
  return join(fake.cfg.agents.find((a) => a.id === agent)?.path ?? '', 'home');
}

interface Answer {
  ok: boolean;
  message: string;
  url?: string;
}

function ask(agent: string, request: Omit<ExposeRequest, 'id' | 'at'>): Answer {
  const id = newRequestId();
  writeExposeRequest(home(agent), { ...request, id, at: Date.now() } as ExposeRequest);
  exposeIntake(fake.host);
  return JSON.parse(readFileSync(join(home(agent), '.agentlab', 'results', `${id}.json`), 'utf8')) as Answer;
}

const edgeFile = (): Record<string, Record<string, Record<string, unknown>>> => {
  const text = readFileSync(join(fake.host.paths.rendered, 'edge', 'public.yml'), 'utf8');
  return JSON.parse(text.slice(text.indexOf('\n') + 1)) as Record<string, Record<string, Record<string, unknown>>>;
};

describe('expose intake', () => {
  test('expose: the route is live on the edge, in the hub view and the agent list, then answered with its URL', () => {
    const got = ask('sara', { action: 'expose', name: 't3', port: 3773 });
    expect(got).toMatchObject({ ok: true, url: 'https://t3-sara.example.com/api/hooks/' });
    expect(Object.keys(edgeFile()['http']?.['routers'] ?? {})).toEqual(['public-sara_t3']);
    const view = JSON.parse(readFileSync(join(fake.host.paths.rendered, 'public-routes.json'), 'utf8')) as unknown[];
    expect(view).toEqual([
      { agent: 'sara', name: 't3', port: 3773, path: '/api/hooks/', url: 'https://t3-sara.example.com/api/hooks/' },
    ]);
    const mine = JSON.parse(readFileSync(join(home('sara'), '.agentlab', 'exposed.json'), 'utf8')) as {
      routes: unknown[];
    };
    expect(mine.routes).toEqual(view);
    const theirs = JSON.parse(readFileSync(join(home('omar'), '.agentlab', 'exposed.json'), 'utf8')) as {
      routes: unknown[];
    };
    expect(theirs.routes).toEqual([]);
    expect(existsSync(join(home('sara'), EXPOSE_DIR, 'x.json'))).toBe(false);
    expect(loadRoutes(fake.host).map((r) => r.agent)).toEqual(['sara']);
  });

  test('routes persist across watcher restarts (state file) and are rewritten from it', () => {
    ask('sara', { action: 'expose', name: 'app', port: 8080 });
    writeFileSync(join(fake.host.paths.rendered, 'edge', 'public.yml'), 'broken');
    // the next round (or a new watcher process) writes it again from the state
    exposeIntake(fake.host);
    expect(Object.keys(edgeFile()['http']?.['routers'] ?? {})).toEqual(['public-sara_app']);
  });

  test("an agent can't name another agent: the request's agent is the disk it is on", () => {
    // a request smuggling an agent field is refused by the schema; the route is always the writer's
    const id = newRequestId();
    mkdirSync(join(home('omar'), EXPOSE_DIR), { recursive: true });
    writeFileSync(
      join(home('omar'), EXPOSE_DIR, `${id}.json`),
      JSON.stringify({ id, action: 'expose', name: 'app', port: 8080, at: 1, agent: 'sara' }),
    );
    exposeIntake(fake.host);
    expect(loadRoutes(fake.host).map((r) => [r.agent, r.name])).toEqual([['omar', 'app']]);
  });

  test("an agent can't remove or take over another's route", () => {
    expect(ask('sara', { action: 'expose', name: 'app', port: 8080 }).ok).toBe(true);
    expect(ask('omar', { action: 'unexpose', name: 'app' })).toMatchObject({ ok: false });
    expect(ask('omar', { action: 'expose', name: 'app', port: 9000 })).toMatchObject({
      ok: true,
      url: 'https://app-omar.example.com',
    });
    expect(loadRoutes(fake.host).map((r) => [r.agent, r.port])).toEqual([
      ['sara', 8080],
      ['omar', 9000],
    ]);
    expect(ask('sara', { action: 'unexpose', name: 'app' }).ok).toBe(true);
    expect(loadRoutes(fake.host).map((r) => r.agent)).toEqual(['omar']);
  });

  test('refusals: internal ports, bad names, public off', () => {
    expect(ask('sara', { action: 'expose', name: 'term', port: 7681 }).message).toContain('never public');
    expect(ask('sara', { action: 'expose', name: 'Bad_Name', port: 8080 }).ok).toBe(false);
    expect(ask('sara', { action: 'expose', name: 'x', port: 3773, path: '/' }).ok).toBe(false);
    fake.cfg = { ...fake.cfg, public: { ...fake.cfg.public, enabled: false } };
    expect(ask('sara', { action: 'expose', name: 'app', port: 8080 }).message).toContain('off');
    expect(loadRoutes(fake.host)).toEqual([]);
  });

  test('a link in place of the expose folder is refused, never followed', () => {
    mkdirSync(join(home('sara'), '.agentlab'), { recursive: true });
    mkdirSync(join(fake.host.paths.data, 'elsewhere'));
    symlinkSync(join(fake.host.paths.data, 'elsewhere'), join(home('sara'), EXPOSE_DIR));
    expect(() => {
      exposeIntake(fake.host);
    }).not.toThrow();
  });
});
