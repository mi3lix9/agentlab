// [updates] signers_file: an update takes only a commit signed by a key in that allowed-signers file.
import { afterAll, describe, expect, test } from 'bun:test';
import { mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Effect } from 'effect';
import { ONE, problems } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, type Answer } from '#tests/agentctl/support/layers.ts';
import { cluster, failureOf } from '#tests/agentctl/support/update-stack.ts';
import { updatesWith } from '#tests/agentctl/support/update-parts.ts';

const dir = mkdtempSync(join(tmpdir(), 'signers-'));
const SIGNERS = join(dir, 'allowed_signers');
writeFileSync(SIGNERS, 'releaser@example.com ssh-ed25519 AAAAexample\n');
afterAll(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe('the setting', () => {
  test('an absolute path loads, empty (and an older file without it) loads, a relative path is refused', () => {
    expect(problems(ONE, { updates__signers_file: SIGNERS })).toBe('');
    expect(problems(ONE, { updates__signers_file: '' })).toBe('');
    expect(problems(ONE)).toBe('');
    expect(problems(ONE, { updates__signers_file: 'allowed_signers' })).toContain(
      '[updates] signers_file must be an absolute path',
    );
  });
});

describe('Pull with signers_file', () => {
  const on = (file = SIGNERS) => `\n[updates]\nsigners_file = "${file}"\n`;

  const RAW = {
    ssh: 'tree 1\nauthor a\ngpgsig -----BEGIN SSH SIGNATURE-----\n U1NIU0lH\n -----END SSH SIGNATURE-----\n\nmsg\n',
    gpg: 'tree 1\nauthor a\ngpgsig -----BEGIN PGP SIGNATURE-----\n iQEz\n -----END PGP SIGNATURE-----\n\nmsg\n',
    none: 'tree 1\nauthor a\n\nmsg\n',
    // a message that only quotes the header is not a signature
    quoted: 'tree 1\nauthor a\n\ngpgsig -----BEGIN SSH SIGNATURE-----\n',
  };

  // the checkout is at `head`, origin/main at `tip` (its raw commit is `raw`); verify-commit exits with `verifyRc`
  function pullWith(opts: { extra?: string; head?: string; tip?: string; verifyRc?: number; raw?: string }) {
    const { extra = on(), head = 'aaa1111', tip = 'bbb2222', verifyRc = 0, raw = RAW.ssh } = opts;
    const calls: string[][] = [];
    const run = fakeRun((cmd): Answer => {
      const args = cmd.slice(3);
      if (args[0] === 'rev-parse' && args[1] === '--short') return [0, head];
      if (args[0] === 'rev-parse' && args[1] === 'HEAD') return [0, `${head}\n`];
      if (args[0] === 'rev-parse' && args[1] === 'origin/main') return [0, `${tip}\n`];
      if (args[0] === 'cat-file' && args[1] === 'commit') return [0, raw];
      if (args.includes('verify-commit')) {
        return [verifyRc, verifyRc ? 'error: No signature\n' : 'Good "git" signature for releaser@example.com\n'];
      }
      return [0, ''];
    }, calls);
    const { command } = updatesWith({ util: { run } });
    return { calls: () => calls.map((c) => c.join(' ')), pull: command.pull('main', cluster('/srv/agentlab', extra)) };
  }

  const merged = (calls: string[]) => calls.some((c) => c.includes('merge --ff-only'));

  test('an SSH-signed commit by an allowed key is taken, checked as SSH against that file', async () => {
    const { calls, pull } = pullWith({});
    await Effect.runPromise(pull);
    expect(
      calls().some((c) =>
        c.includes(`-c gpg.format=ssh -c gpg.ssh.allowedSignersFile=${SIGNERS} verify-commit origin/main`),
      ),
    ).toBe(true);
    expect(merged(calls())).toBe(true);
  });

  test.each([
    ['a GPG-signed', RAW.gpg],
    ['an unsigned', RAW.none],
    ['an unsigned (its message only quotes the header)', RAW.quoted],
  ])('%s commit is refused before verify-commit runs, saying SSH only, and nothing is merged', async (_, raw) => {
    const { calls, pull } = pullWith({ raw });
    const message = await failureOf(pull);
    expect(message).toContain('origin/main (bbb2222) has no SSH signature');
    expect(message).toContain('SSH-signed commits only');
    expect(message).toContain('GPG signatures');
    expect(calls().some((c) => c.includes('verify-commit'))).toBe(false);
    expect(merged(calls())).toBe(false);
  });

  test('an SSH-signed commit that does not verify against the file is refused before anything is merged', async () => {
    const { calls, pull } = pullWith({ verifyRc: 1 });
    const message = await failureOf(pull);
    expect(message).toContain(`origin/main (bbb2222) is not signed by a key in ${SIGNERS}`);
    expect(message).toContain('nothing was updated');
    expect(message).toContain('No signature');
    expect(merged(calls())).toBe(false);
  });

  test('a signers file that cannot be read fails the update, saying so, before anything is merged', async () => {
    const missing = join(dir, 'nope');
    const { calls, pull } = pullWith({ extra: on(missing) });
    expect(await failureOf(pull)).toContain(`signers_file ${missing} cannot be read`);
    expect(merged(calls())).toBe(false);
  });

  test('nothing to move to needs no signature', async () => {
    const { calls, pull } = pullWith({ head: 'bbb2222', tip: 'bbb2222', verifyRc: 1 });
    await Effect.runPromise(pull);
    expect(calls().some((c) => c.includes('verify-commit'))).toBe(false);
  });

  test('without the setting no signature is checked, as before', async () => {
    const { calls, pull } = pullWith({ extra: '', verifyRc: 1, raw: RAW.gpg });
    await Effect.runPromise(pull);
    expect(calls().some((c) => c.includes('verify-commit') || c.includes('cat-file'))).toBe(false);
    expect(merged(calls())).toBe(true);
  });
});
