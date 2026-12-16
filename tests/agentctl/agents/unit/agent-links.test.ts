// apply runs as root and makes folders in each agent's files: a link the agent put there is never followed, the place
// it points at stays as it was, and the other agents' steps still run.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { mkdirSync, readdirSync, readFileSync, statSync, symlinkSync } from 'node:fs';
import { AGENT_UID, OUT, Plan } from '#agentctl/src/core/util.ts';
import type { AgentCfg, Cluster, CompanionCfg } from '#agentctl/src/core/config.ts';
import { render } from '#agentctl/src/features/stacks/index.ts';
import { applyWith } from '#tests/agentctl/support/applysteps.ts';
import { BASE, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith, type Answer } from '#tests/agentctl/support/layers.ts';

let tmp: string;
let done: () => void;
let cfg: Cluster;
let outside: string;

const ME = process.getuid?.() ?? 0;

beforeEach(() => {
  [tmp, done] = tempDir();
  quiet();
  cfg = resolve(
    BASE.replace('data = "/srv/agentlab"', `data = "${tmp}"`) + '\n[[companions]]\nname = "leafy"\nagent = "sara"\n',
  );
  for (const a of cfg.agents) mkdirSync(`${a.path}/home`, { recursive: true });
  outside = `${tmp}/outside`;
  mkdirSync(outside);
});

afterEach(() => {
  done();
});

// the apply files over a host whose commands answer by `answer` (not btrfs: no chattr)
function over(answer: (cmd: string[]) => Answer = () => [0, 'ext2/ext3'], calls: string[][] = []) {
  const util = utilWith({ run: fakeRun(answer, calls) });
  const { files } = applyWith(util);
  const plan = (): Plan => new Plan(false, util);
  return {
    folders: () => Effect.runPromise(files.folders(cfg, plan())),
    agentFiles: (a: AgentCfg) => Effect.runPromise(files.agentFiles(cfg, a, plan())),
    companionFiles: (c: CompanionCfg) => Effect.runPromise(files.companionFiles(cfg, c, plan())),
  };
}

const [sara, omar] = ['sara', 'omar'];
function agent(id: string): AgentCfg {
  const found = cfg.agents.find((a) => a.id === id);
  if (!found) throw new Error(`no agent ${id}`);
  return found;
}

function leafy(): CompanionCfg {
  const [found] = cfg.companions;
  if (!found) throw new Error('no companion');
  return found;
}

const path = (id: string): string => agent(id).path;

function untouched(): void {
  expect(readdirSync(outside)).toEqual([]);
  expect(statSync(outside).uid).toBe(ME);
}

describe("an agent's files", () => {
  test('a symlinked ~/.t3 pointing outside: nothing made there, a warning, the other agent still set up', async () => {
    const apply = over();
    symlinkSync(outside, `${path(sara)}/home/.t3`);
    await apply.folders();
    for (const a of cfg.agents) await apply.agentFiles(a);
    untouched();
    expect(OUT.warnings.join('\n')).toContain(`${path(sara)}/home/.t3 is a symlink`);
    expect(OUT.warnings.join('\n')).toContain('remove or rename');
    const userdata = statSync(`${path(omar)}/home/.t3/userdata`);
    expect(userdata.isDirectory()).toBe(true);
    if (ME === 0) expect(userdata.uid).toBe(AGENT_UID);
  });

  test("with iOS on, the simulator's mount points are made in the home (Docker would make them root's)", async () => {
    cfg = { ...cfg, ios: { ...cfg.ios, enabled: true } };
    mkdirSync(`${tmp}/files`); // folders() makes it, as root
    await over().agentFiles(agent(sara));
    for (const rel of ['applesim', 'devicemodels', `runtimes/${cfg.ios.runtime}`]) {
      const dir = statSync(`${path(sara)}/home/.local/share/x86sim/${rel}`);
      expect(dir.isDirectory()).toBe(true);
      if (ME === 0) expect(dir.uid).toBe(AGENT_UID);
    }
  });

  test('on btrfs, a symlinked ~/.local is never flagged or made through', async () => {
    const calls: string[][] = [];
    const apply = over((cmd) => [0, cmd[0] === 'stat' ? 'btrfs' : '---------------------- .'], calls);
    symlinkSync(outside, `${path(sara)}/home/.local`);
    await apply.folders();
    await apply.agentFiles(agent(sara));
    untouched();
    expect(OUT.warnings.join('\n')).toContain(`${path(sara)}/home/.local is a symlink`);
    expect(calls.map((c) => c.join(' ')).filter((c) => c.startsWith('chattr'))).toEqual(['chattr +C .']); // ~/.t3/userdata only
  });

  test("File Browser's folder swapped for a link: its config is not written through it", async () => {
    const apply = over();
    await apply.folders();
    symlinkSync(outside, render.filesData(cfg, agent(sara)));
    await apply.agentFiles(agent(sara));
    untouched();
    expect(OUT.warnings.join('\n')).toContain('is a symlink');
    await apply.agentFiles(agent(omar));
    const config = `${render.filesData(cfg, agent(omar))}/config.yaml`;
    expect(readFileSync(config, 'utf8')).toBe(render.filesConfig());
    expect(statSync(config).mode & 0o777).toBe(0o600);
    expect(statSync(`${tmp}/files`).uid).toBe(ME); // the folder of every agent's is root's, not the agent's
  });

  test("a companion's folders in its agent's files are never made through a link", async () => {
    const apply = over();
    symlinkSync(outside, `${path(sara)}/workspace`);
    symlinkSync(`${tmp}/outside`, `${path(sara)}/home/.config`);
    await apply.companionFiles(leafy()).catch(() => undefined);
    untouched();
    expect(OUT.warnings.join('\n')).toContain(`${path(sara)}/workspace is a symlink`);
  });
});
