// Ported from cli/tests/test_cli.py's Privileges: which commands need root, and how they get it through sudo.
import { afterEach, beforeEach, describe, expect, mock, spyOn, test } from 'bun:test';
import { Effect } from 'effect';
import { writeFileSync } from 'node:fs';
import { resolve as resolvePath } from 'node:path';
import { Config } from '#agentctl/src/core/config.ts';
import { HelpShown, ParseError } from '#agentctl/src/core/utils/args.ts';
import { globalFirst, main, parseArgs } from '#agentctl/src/main.ts';
import { PrivilegesService } from '#agentctl/src/features/privileges/index.ts';
import { LAUNCHER, NEEDS, Needs, Util } from '#agentctl/src/core/util.ts';
import { BASE, quiet, tempDir } from '#tests/agentctl/support/helpers.ts';
import { fakeLock, fakeRun, utilWith } from '#tests/agentctl/support/layers.ts';

let tmp: string;
let done: () => void;
let path: string;
let sudoOk: boolean; // whether sudo lets this user run the launcher without a password (the one-rule sudoers: only that)
let asRoot: boolean;
let dockerUp: boolean;
let tty: boolean;
let asked: string[][]; // the commands the service ran

// The service over a host that is not root, with Docker and sudo installed, and no terminal.
const service = (): typeof PrivilegesService.Service => {
  const fake = utilWith({
    isRoot: Effect.sync(() => asRoot),
    which: (program) => Effect.succeed(`/usr/bin/${program}`),
    run: fakeRun((cmd) => {
      const line = cmd.join(' ');
      if (line.startsWith('docker info')) return [dockerUp ? 0 : 1, ''];
      return [line === `sudo -n -l ${LAUNCHER}` && sudoOk ? 0 : 1, ''];
    }, asked),
  });
  return PrivilegesService.make(
    fake,
    Config.make(Util.make()),
    Effect.sync(() => tty),
  );
};

beforeEach(() => {
  [tmp, done] = tempDir();
  path = `${tmp}/cluster.toml`;
  writeFileSync(path, BASE.replace('data = "/srv/agentlab"', `data = "${tmp}"`));
  asRoot = false;
  dockerUp = true;
  tty = false;
  sudoOk = false;
  asked = [];
  quiet();
});

afterEach(() => {
  mock.restore();
  done();
  quiet();
});

const args = (...argv: string[]): ReturnType<typeof parseArgs> => parseArgs(globalFirst(['--config', path, ...argv]));

const needsRoot = (...argv: string[]): boolean => Effect.runSync(service().needsRoot(args(...argv)));

// elevate with an exec that records the sudo command line instead of running it
function elevate(...argv: string[]): string[] | null {
  let ran: string[] | null = null;
  Effect.runSync(
    service().elevate(args(...argv), argv, (cmd) =>
      Effect.sync(() => {
        ran = cmd;
      }),
    ),
  );
  return ran;
}

describe('Privileges', () => {
  test("companion create takes no chat app: a companion's apps are its channels", () => {
    expect(args('companion', 'create', 'sara', 'h').action).toBe('create');
    expect(() => args('companion', 'create', 'sara', 'h', '--app', 'telegram')).toThrow(ParseError);
    expect(() => args('companion', 'connect', 'sara', 'h', 'telegram')).toThrow(ParseError);
    expect(args('channel', 'attach', 'work-slack', 'h').action).toBe('attach');
    let help = '';
    try {
      parseArgs(['companion', 'create', '--help']);
    } catch (error) {
      if (!(error instanceof HelpShown)) throw error;
      help = error.text;
    }
    expect(help).not.toContain('--app');
  });

  test('argument errors name the command they are about, like argparse', () => {
    const error = (...argv: string[]): [string, string] => {
      try {
        parseArgs(argv);
      } catch (e) {
        if (!(e instanceof ParseError)) throw e;
        return [e.prog, e.message];
      }
      throw new Error('parsed');
    };
    expect(error('agent', 'bogus')[0]).toBe('agentctl agent');
    expect(error('agent', 'remove')).toEqual(['agentctl agent remove', 'the following arguments are required: id']);
    // what no level knows is named once, by agentctl itself
    expect(error('agent', 'remove', 'omar', 'more', '--bogus')).toEqual([
      'agentctl',
      'unrecognized arguments: more --bogus',
    ]);
  });

  test('which commands elevate', () => {
    const root = [
      ['init'],
      ['install'],
      ['apply'],
      ['cloudflare', 'setup'],
      ['backup', 'run'],
      ['backup', 'restore', '2026-01-01', 'sara'],
      ['agent', 'add', 'kim', 'kim@example.com'],
      ['agent', 'remove', 'omar', '--yes'],
      ['agent', 'adopt', 'sara'],
      ['companion', 'create', 'sara', 'helper'],
      ['companion', 'remove', 'sara', 'helper'],
    ];
    const plain = [
      ['doctor'],
      ['status'],
      ['config'],
      ['config', 'edit'],
      ['agent', 'list'],
      ['backup', 'list'],
      ['apply', '--dry-run'],
      ['agent', 'add', 'kim', 'kim@example.com', '--dry-run'],
      ['agent', 'remove', 'omar'],
      ['images', 'build'],
    ];
    for (const argv of root) expect([argv, needsRoot(...argv)]).toEqual([argv, true]);
    for (const argv of plain) expect([argv, needsRoot(...argv)]).toEqual([argv, false]);
  });

  test('a dry run and images elevate when they cannot read Docker', () => {
    dockerUp = false;
    expect(needsRoot('apply', '--dry-run')).toBe(true);
    expect(needsRoot('images', 'build')).toBe(true);
  });

  test('root and read-only commands never call sudo', () => {
    expect(elevate('doctor')).toBeNull();
    asRoot = true;
    expect(elevate('apply')).toBeNull();
    expect(asked.filter((cmd) => cmd[0] === 'sudo')).toEqual([]);
  });

  test('agents get exit 2 instead of a password prompt', () => {
    let error: unknown;
    try {
      elevate('--json', 'apply');
    } catch (e) {
      error = e;
    }
    expect(error).toBeInstanceOf(Needs);
    expect((error as Needs).result).toEqual({ needs: 'sudo', command: 'sudo agentctl --json apply' });
    // the sudoers line it suggests says what such a one-rule sudoers needs of the checkout and the config
    expect((error as Needs).message).toContain(`NOPASSWD: ${LAUNCHER} *`);
    expect((error as Needs).message).toContain("root's and closed to writes by others");
  });

  test('needing sudo is exit 2 JSON from main', async () => {
    let printed = '';
    spyOn(process.stdout, 'write').mockImplementation((s) => {
      printed += String(s);
      return true;
    });
    const seams = {
      util: utilWith({
        isRoot: Effect.succeed(false),
        which: (program: string) => Effect.succeed(`/usr/bin/${program}`),
        run: fakeRun(() => [1, '']),
      }),
      lock: fakeLock(),
    };
    const code = await main(['--config', path, '--json', 'install'], seams);
    const data = JSON.parse(printed) as { result: { needs: string }; error: string };
    expect(code).toBe(NEEDS);
    expect(data.result.needs).toBe('sudo');
    expect(data.error).toContain('sudo agentctl');
  });

  test('allowed sudo reruns the same command non-interactively, through the launcher', () => {
    sudoOk = true;
    const cmd = elevate('--json', 'apply') ?? [];
    expect(cmd.slice(0, 3)).toEqual(['sudo', '-n', LAUNCHER]);
    expect(cmd.slice(-4)).toEqual(['--config', resolvePath(path), '--json', 'apply']);
  });

  test('a sudoers that allows only the launcher is asked about the launcher, not `true`, which it would refuse', () => {
    sudoOk = true;
    elevate('--json', 'apply');
    expect(asked.filter((cmd) => cmd[0] === 'sudo').map((cmd) => cmd.join(' '))).toEqual([`sudo -n -l ${LAUNCHER}`]);
    sudoOk = false;
    expect(() => elevate('--json', 'apply')).toThrow(Needs);
  });

  test('a person at a terminal gets the password prompt', () => {
    tty = true;
    expect(elevate('apply')).not.toContain('-n');
  });
});
