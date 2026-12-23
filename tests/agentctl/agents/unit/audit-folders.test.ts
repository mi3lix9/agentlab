// apply makes the admin audit log's folders root's alone (the gate's is its uid's alone) and the edge's access log
// folder only when the cluster asks for that log.
import { afterEach, beforeEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { statSync } from 'node:fs';
import { Plan } from '#agentctl/src/core/util.ts';
import type { Cluster } from '#agentctl/src/core/config.ts';
import { dataFolders } from '#agentctl/src/features/apply/utils/applied.ts';
import { render } from '#agentctl/src/features/stacks/index.ts';
import { applyWith } from '#tests/agentctl/support/applysteps.ts';
import { BASE, quiet, resolve, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith } from '#tests/agentctl/support/layers.ts';

let tmp: string;
let done: () => void;
let cfg: Cluster;

const ME = process.getuid?.() ?? 0;
const mode = (path: string): number => statSync(path).mode & 0o777;

beforeEach(() => {
  [tmp, done] = tempDir();
  quiet();
  cfg = resolve(BASE.replace('data = "/srv/agentlab"', `data = "${tmp}"`));
});

afterEach(() => {
  done();
});

const folders = (c: Cluster): Promise<void> => {
  const util = utilWith({ run: fakeRun(() => [0, 'ext2/ext3'], []) });
  return Effect.runPromise(applyWith(util).files.folders(c, new Plan(false, util)));
};

describe('the admin audit log folders', () => {
  test('are private, one per service', async () => {
    const { priv } = dataFolders(cfg);
    for (const name of ['audit', 'audit/hub', 'audit/gate']) expect(priv).toContain(`${tmp}/${name}`);
    await folders(cfg);
    for (const name of ['audit', 'audit/hub', 'audit/gate']) expect(mode(`${tmp}/${name}`)).toBe(0o700);
  });

  test("the gate's is given to the gate's uid, as the gate cannot write a root's", async () => {
    await folders(cfg);
    const gate = statSync(`${tmp}/${render.AUDIT_DIR}/gate`);
    if (ME === 0) expect([gate.uid, gate.gid, gate.mode & 0o777]).toEqual([render.GATE_UID, render.GATE_UID, 0o700]);
    expect(statSync(`${tmp}/audit/hub`).uid).toBe(ME);
    expect(statSync(`${tmp}/audit`).uid).toBe(ME);
  });
});

describe("the edge's access log folder", () => {
  test('is made only with [cluster] access_log', async () => {
    expect(dataFolders(cfg).priv.some((p) => p.includes('/logs'))).toBe(false);
    const on = resolve(BASE.replace('data = "/srv/agentlab"', `data = "${tmp}"`), { cluster__access_log: true });
    for (const name of ['logs', 'logs/edge']) expect(dataFolders(on).priv).toContain(`${tmp}/${name}`);
    await folders(on);
    expect(mode(`${tmp}/logs/edge`)).toBe(0o700);
  });
});
