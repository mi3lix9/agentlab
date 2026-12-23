// [volumes.<name>]: host folders mounted into agents. What cluster.toml accepts, what each agent's stack mounts, the
// folders apply makes, and that a writable volume counts as container-writable for the host agent.
import { afterAll, afterEach, beforeAll, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { mkdirSync, readdirSync, symlinkSync, writeFileSync } from 'node:fs';
import { applyWith } from '#tests/agentctl/support/applysteps.ts';
import * as config from '#tests/agentctl/support/config.ts';
import { hostagent } from '#agentctl/src/features/host-agent/index.ts';
import { OUT, Plan } from '#agentctl/src/core/util.ts';
import { BASE, problems, quiet, raw, tempDir } from '#tests/agentctl/support/helpers.ts';
import { utilWith } from '#tests/agentctl/support/layers.ts';
import { stacksOver } from '#tests/agentctl/support/stacks.ts';

beforeAll(() => {
  quiet();
});

afterEach(() => {
  quiet();
});

const [tmp, cleanup] = tempDir('agentctl-volumes-');
afterAll(cleanup);

const { files } = applyWith(utilWith());

// BASE (agents sara and omar, two people) with these [volumes] tables
function withVolumes(volumes: Record<string, unknown>, text = BASE): config.Cluster {
  return config.resolve({ ...raw(text), volumes });
}

function problemsOf(volumes: Record<string, unknown>, text = BASE): string {
  try {
    withVolumes(volumes, text);
  } catch (error) {
    return (error as Error).message;
  }
  return '';
}

function mounts(cfg: config.Cluster, id: string): string[] {
  const a = cfg.agents.find((x) => x.id === id);
  if (!a) throw new Error(`no agent ${id}`);
  const doc = Effect.runSync(rendering.agent(cfg, a));
  const svc = (doc['services'] as Record<string, Record<string, unknown>>)['agent'];
  const v = svc?.['volumes'];
  return Array.isArray(v) ? v.map(String) : [];
}

const rendering = stacksOver(utilWith()).render;

const SARA_ALONE = BASE.replace('owner = "omar@example.com"', 'owner = "sara@example.com"');

describe('Volumes: cluster.toml', () => {
  test('none by default, and nothing changes in an agent stack', () => {
    const cfg = withVolumes({});
    expect(cfg.volumes).toEqual([]);
    expect(mounts(cfg, 'sara')).toEqual([
      '/srv/agentlab/agents/sara/home:/home/agent',
      '/srv/agentlab/rendered/t3:/etc/t3code:ro', // T3's policy (tests/agentctl/stacks/unit/t3-connect.test.ts)
      '/srv/agentlab/agents/sara/workspace:/workspace',
      '/srv/agentlab/agents/sara/linuxbrew:/home/linuxbrew',
      '/srv/agentlab/approvers/sara:/etc/agentlab-approvers:ro',
      '/opt/agentlab/releases:/opt/agentlab/releases:ro',
    ]);
    expect(problems()).toBe('');
  });

  test('a volume: read-only, every agent, ~ is the home, the source under <data>/volumes', () => {
    const [v] = withVolumes({ skills: { target: '~/.agents' } }).volumes;
    expect(v).toEqual({
      name: 'skills',
      source: '/srv/agentlab/volumes/skills',
      target: '/home/agent/.agents',
      read_only: true,
      agents: ['sara', 'omar'],
      default_source: true,
    });
  });

  test('owners and agents narrow who gets it, together', () => {
    const three = `${BASE}\n[[agents]]\nid = "lina"\nowner = "lina@example.com"\n`;
    const pick = (sel: Record<string, unknown>): string[] =>
      withVolumes({ notes: { target: '/data/notes', ...sel } }, three).volumes[0]?.agents ?? [];
    expect(pick({ owners: ['Sara@Example.com'] })).toEqual(['sara']);
    expect(pick({ agents: ['omar'] })).toEqual(['omar']);
    expect(pick({ owners: ['sara@example.com'], agents: ['lina'] })).toEqual(['sara', 'lina']);
  });

  test('a writable volume goes to one person only; read-only ones cross people', () => {
    expect(problemsOf({ notes: { target: '~/notes', read_only: false } })).toContain(
      "goes to agents of 2 people (omar@example.com, sara@example.com): a writable volume may only go to one person's",
    );
    expect(problemsOf({ notes: { target: '~/notes', read_only: false, agents: ['sara', 'omar'] } })).toContain(
      'goes to agents of 2 people',
    );
    expect(problemsOf({ notes: { target: '~/notes', read_only: false, owners: ['sara@example.com'] } })).toBe('');
    expect(problemsOf({ notes: { target: '~/notes', read_only: false } }, SARA_ALONE)).toBe('');
    expect(problemsOf({ skills: { target: '~/.agents' } })).toBe('');
    expect(problemsOf({ n: { target: '~/n', read_only: false, cross_owner: true } })).toContain(
      "unknown key 'cross_owner'",
    );
  });

  test('targets stay out of the agent state and the image', () => {
    const bad = (target: string): string => problemsOf({ x: { target } });
    expect(bad('')).toContain('target is required');
    expect(bad('notes')).toContain('must be "~/..." or an absolute path');
    expect(bad('~/a:b')).toContain('must be "~/..." or an absolute path');
    expect(bad('~/../etc')).toContain('must be "~/..." or an absolute path');
    expect(bad('/home/agent')).toContain('inside ~/, /mnt, /srv, /data or /shared');
    expect(bad('/workspace/shared')).toContain('inside ~/, /mnt, /srv, /data or /shared');
    expect(bad('/etc/x')).toContain('inside ~/, /mnt, /srv, /data or /shared');
    expect(bad('/data')).toContain('inside ~/, /mnt, /srv, /data or /shared');
    expect(bad('~/.claude/skills')).toContain("would cover the agent's own ~/.claude");
    expect(bad('~/.config')).toContain("would cover the agent's own ~/.config");
    expect(bad('/data/sets')).toBe('');
    expect(bad('~/.agents/')).toBe('');
  });

  test('sources stay out of system folders and agentlab data', () => {
    const bad = (source: string): string => problemsOf({ x: { target: '~/x', source } });
    expect(bad('relative/path')).toContain('must be an absolute path');
    expect(bad('/')).toContain("source '/'");
    expect(bad('/var/run/docker.sock')).toContain('is a system folder');
    expect(bad('/opt/agentlab/releases')).toContain('is a system folder');
    expect(bad('/srv/agentlab/secrets')).toContain('only /srv/agentlab/volumes and /srv/agentlab/shared');
    expect(bad('/srv/agentlab/agents/omar/home')).toContain('only /srv/agentlab/volumes');
    expect(bad('/srv/agentlab')).toContain('only /srv/agentlab/volumes');
    expect(bad('/srv/agentlab/shared/skills')).toBe('');
    expect(bad('/mnt/nas/skills/')).toBe('');
    expect(withVolumes({ x: { target: '~/x', source: '/mnt/nas/' } }).volumes[0]?.default_source).toBe(false);
  });

  test('names, keys, types and overlaps are checked', () => {
    expect(problemsOf({ Skills: { target: '~/s' } })).toContain('the name must be lowercase');
    expect(problemsOf({ s: { target: '~/s', mode: 'ro' } })).toContain("[volumes.s] unknown key 'mode'");
    expect(problemsOf({ s: { target: '~/s', read_only: 'yes' } })).toContain('read_only must be true or false');
    expect(problemsOf({ s: { target: '~/s', owners: ['nobody@example.com'] } })).toContain(
      "owners: 'nobody@example.com' is not",
    );
    expect(problemsOf({ s: { target: '~/s', agents: ['ghost'] } })).toContain("agents: 'ghost' is not");
    expect(problemsOf({ a: { target: '~/x' }, b: { target: '~/x/y' } })).toContain('targets');
    expect(problemsOf({ a: { target: '~/a', source: '/mnt/n' }, b: { target: '~/b', source: '/mnt/n/b' } })).toContain(
      'sources',
    );
    expect(problemsOf('x' as unknown as Record<string, unknown>)).toContain('[volumes] must be tables');
  });

  test('volumes stay out of cluster.json', () => {
    const cfg = withVolumes({ skills: { target: '~/.agents' } });
    expect(JSON.parse(config.toJson(cfg))).not.toHaveProperty('volumes');
  });
});

describe('Volumes: rendering and apply', () => {
  test('each agent mounts its volumes, :ro unless writable', () => {
    const cfg = withVolumes({
      skills: { target: '~/.agents', source: '/mnt/nas/skills' },
      notes: { target: '~/notes', read_only: false, owners: ['sara@example.com'] },
    });
    expect(mounts(cfg, 'sara').slice(6)).toEqual([
      '/mnt/nas/skills:/home/agent/.agents:ro',
      '/srv/agentlab/volumes/notes:/home/agent/notes',
    ]);
    expect(mounts(cfg, 'omar').slice(6)).toEqual(['/mnt/nas/skills:/home/agent/.agents:ro']);
  });

  test('a writable volume is container-writable, so the host agent leaves it out', () => {
    const cfg = withVolumes({
      skills: { target: '~/.agents', source: '/mnt/nas/skills' },
      notes: { target: '~/notes', read_only: false, owners: ['sara@example.com'] },
    });
    const writable = Effect.runSync(rendering.writableMounts(cfg));
    expect(writable).toContain('/srv/agentlab/volumes/notes');
    expect(writable).not.toContain('/mnt/nas/skills');
    const inside = hostagent.insideWritable('/srv/agentlab/volumes/notes/CONTEXT.md', writable, (path) => path);
    expect(inside).toBe('/srv/agentlab/volumes/notes');
  });

  test('apply makes agentlab-owned sources and mount points in the home, never a source the admin named', async () => {
    const data = `${tmp}/data`;
    const text = BASE.replace('data = "/srv/agentlab"', `data = "${data}"`);
    const cfg = withVolumes(
      {
        skills: { target: '~/.agents' },
        nas: { target: '/mnt/nas', source: `${tmp}/not-mounted` },
        here: { target: '/data/here', source: `${tmp}/here` },
      },
      text,
    );
    mkdirSync(`${tmp}/here`, { recursive: true });
    const sara = cfg.agents.find((a) => a.id === 'sara');
    if (!sara) throw new Error('no sara');
    await Effect.runPromise(files.volumeFolders(cfg, sara, new Plan(true)));
    const changes = OUT.changes.map((c) => c.change);
    expect(changes).toEqual([
      `create ${data}/volumes/skills (volume skills)`,
      `create ${data}/agents/sara/home/.agents (where sara mounts volume skills)`,
    ]);
    expect(OUT.warnings.join('\n')).toContain(`[volumes.nas] source ${tmp}/not-mounted is missing`);
  });

  // The attack: the agent turns a parent of a mount point into a link to a host folder, so a root apply would make
  // and chown a folder there. It must be refused, and nothing created through the link.
  test('a link the agent planted in the mount point path is refused, nothing made through it', async () => {
    const data = `${tmp}/attack`;
    const victim = `${tmp}/victim`;
    mkdirSync(victim, { recursive: true });
    mkdirSync(`${data}/agents/sara/home`, { recursive: true });
    mkdirSync(`${data}/volumes/skills`, { recursive: true });
    symlinkSync(victim, `${data}/agents/sara/home/tools`);
    writeFileSync(`${data}/agents/sara/home/afile`, '');
    const text = BASE.replace('data = "/srv/agentlab"', `data = "${data}"`);
    const cfg = withVolumes(
      { skills: { target: '~/tools/skills' }, other: { target: '~/afile/x', source: `${data}/volumes/other` } },
      text,
    );
    mkdirSync(`${data}/volumes/other`);
    const sara = cfg.agents.find((a) => a.id === 'sara');
    if (!sara) throw new Error('no sara');
    await Effect.runPromise(files.volumeFolders(cfg, sara, new Plan(false)));
    expect(OUT.changes).toEqual([]);
    expect(readdirSync(victim)).toEqual([]);
    const warned = OUT.warnings.join('\n');
    expect(warned).toContain("volume skills: ~/tools/skills in sara's home is not a plain folder");
    expect(warned).toContain("volume other: ~/afile/x in sara's home is not a plain folder");
    expect(await Effect.runPromise(files.mountPoint(`${data}/agents/sara/home`, 'tools'))).toBe(
      'a link or a file is in its path',
    );
    expect(await Effect.runPromise(files.mountPoint(`${data}/agents/sara/home`, 'missing/deeper'))).toBe('missing');
  });
});
