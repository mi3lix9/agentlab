// agentctl update in a terminal: whole runs rendered to strings on a fake terminal at 80 and 60 columns, in color,
// with 24-bit color, and with NO_COLOR. Escapes show as ⎋ in the snapshots so a change to a frame reads in review.
import { afterEach, describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import * as look from '#agentctl/src/core/utils/look.ts';
import { Steps, type Sink, type StepsApi } from '#agentctl/src/core/steps.ts';
import { Failed, OUT, Util } from '#agentctl/src/core/util.ts';
import { quiet } from '#tests/agentctl/support/helpers.ts';

const BASIC: look.Style = { color: true, truecolor: false, light: false };
const TRUE: look.Style = { color: true, truecolor: true, light: false };

const util = Util.make();

function terminal(columns: number, style: look.Style): Sink & { text: () => string } {
  const out: string[] = [];
  let ms = 0;
  const now = (): number => (ms += 1_500); // each step line shows a time
  return { tty: true, write: (t) => out.push(t), columns: () => columns, style, text: () => out.join(''), now };
}

const shown = (text: string): string => text.replaceAll('\u001B', '⎋');
const plain = (text: string): string => text.replace(look.ANSI, '');

async function success(steps: StepsApi): Promise<void> {
  await Effect.runPromise(
    Effect.gen(function* running() {
      yield* steps.title('agentctl update');
      yield* steps.run('build images', Effect.succeed(['agent']), () => '6/6 built');
      yield* steps.run('apply', Effect.succeed(5), (n) => `${n} stacks deployed`);
      yield* steps.mark('companion templates', '1 merged');
      yield* steps.run('agents', Effect.succeed(4), (n) => `${n}/4 healthy`);
      yield* steps.mark('dependencies', '38 upgraded');
      yield* steps.done('rolled out in 41s · rollback armed');
    }),
  );
}

async function warnings(steps: StepsApi): Promise<void> {
  await Effect.runPromise(
    Effect.gen(function* running() {
      yield* steps.title('agentctl update');
      yield* steps.run(
        'apply',
        util.warn('the sara disk conversion did not start: btrfs-progs is missing'),
        () => '5 stacks deployed',
      );
      yield* steps.mark('companion templates', '1 agent asked', true, [
        'pepper: template conflict: apps/companion/src/main.ts; its agent was asked to merge it (sara)',
      ]);
      yield* steps.run('agents', Effect.succeed(3), (n) => `${n}/4 healthy, 1 waits (busy)`);
      yield* steps.note('omar is busy (a T3 turn runs): its update waits for the next run');
      yield* steps.done('rolled out in 47s · rollback armed', [
        {
          what: 'sara was asked to merge its new template for pepper: check it went in',
          run: 'https://hub.example.com/companions/pepper',
        },
        {
          what: 'omar still busy: the update waits for the next run, or restart now',
          run: 'agentctl update --resume',
        },
      ]);
    }),
  );
}

async function failure(steps: StepsApi): Promise<boolean> {
  return await Effect.runPromise(
    Effect.gen(function* running() {
      yield* steps.title('agentctl update');
      yield* steps.run('pull code', Effect.succeed(0), () => 'bf25bcc → bc4e007');
      const error = new Failed(
        'docker build --progress=plain -t agentlab/hub:latest . failed (1): #14 [build 5/9] RUN bun install\n' +
          '#14 2.118 error: lockfile had changes, but lockfile is frozen\n------\n' +
          'ERROR: failed to solve: process "/bin/sh -c bun install --frozen-lockfile" did not complete successfully',
      );
      const failed = yield* Effect.flip(steps.run('build images', Effect.fail(error), () => ''));
      return yield* steps.failed(failed, '/var/lib/agentlab/state/update.log');
    }),
  );
}

afterEach(() => {
  quiet();
});

describe('frames', () => {
  for (const columns of [80, 60]) {
    for (const [name, style] of [
      ['color', BASIC],
      ['24-bit', TRUE],
      ['NO_COLOR', look.PLAIN],
    ] as const) {
      test(`success at ${columns} columns, ${name}`, async () => {
        OUT.json = false;
        const t = terminal(columns, style);
        await success(Steps.make(true, t));
        for (const l of t.text().trimEnd().split('\n').slice(1)) expect(look.visible(l)).toBe(columns);
        expect(shown(t.text())).toMatchSnapshot();
      });
    }

    test(`warnings and what to do next at ${columns} columns`, async () => {
      OUT.json = false;
      const t = terminal(columns, BASIC);
      await warnings(Steps.make(true, t));
      expect(plain(t.text())).toMatchSnapshot();
      expect(shown(t.text())).toMatchSnapshot();
      for (const l of plain(t.text()).split('\n')) expect(look.visible(l)).toBeLessThanOrEqual(columns);
    });

    test(`a failure at ${columns} columns: its panel, and the error not printed again`, async () => {
      OUT.json = false;
      const t = terminal(columns, TRUE);
      expect(await failure(Steps.make(true, t))).toBe(true);
      expect(plain(t.text())).toMatchSnapshot();
      expect(shown(t.text())).toMatchSnapshot();
    });
  }

  test('NO_COLOR has no escapes at all; the boxes stay', async () => {
    OUT.json = false;
    const t = terminal(80, look.styleFor({ NO_COLOR: '1', COLORTERM: 'truecolor' }));
    await warnings(Steps.make(true, t));
    expect(t.text()).not.toContain('\u001B');
    expect(t.text()).toContain('╭');
  });

  test('not a terminal: the plain lines as before, no title, no panels', async () => {
    OUT.json = false;
    const out: string[] = [];
    const steps = Steps.make(true, { tty: false, write: (x) => out.push(x), style: TRUE, now: () => 0 });
    await success(steps);
    expect(out.join('')).toBe(
      [
        '✓ build images         6/6 built · 0s',
        '✓ apply                5 stacks deployed · 0s',
        '✓ companion templates  1 merged · 0s',
        '✓ agents               4/4 healthy · 0s',
        '✓ dependencies         38 upgraded · 0s',
        '  rolled out in 41s · rollback armed',
        '',
      ].join('\n'),
    );
  });
});

describe('the running step', () => {
  test('a bar, the count, what it is on, and the time once it runs long', () => {
    const p = { done: 3, total: 6, item: 'agent' };
    expect(plain(look.activeLine(BASIC, 80, 0, 'build images', 72, p))).toBe(
      `⠋ build images         ${'━'.repeat(16)}${'─'.repeat(16)}       3/6 agent · 1m 12s`,
    );
    expect(plain(look.activeLine(BASIC, 60, 1, 'build images', 1, p))).toBe(
      `⠙ build images         ${'━'.repeat(6)}${'─'.repeat(6)}                3/6 agent`,
    );
  });

  test('a pull counts bytes', () => {
    const line = plain(
      look.activeLine(BASIC, 80, 0, 'pull images', 5, { done: 59e6, total: 9e7, item: 'gate', bytes: true }),
    );
    expect(line).toEndWith('59/90 MB gate · 5s');
    expect(look.visible(line)).toBe(80);
    expect(look.sizes(9.8e8, 1.2e9)).toBe('980 MB/1.20 GB');
  });

  test('without a count: the spinner, and the time on the right once it runs long', () => {
    expect(plain(look.activeLine(BASIC, 60, 2, 'services', 2))).toBe(`⠹ services${' '.repeat(50)}`);
    expect(plain(look.activeLine(BASIC, 60, 2, 'services', 64))).toEndWith(' 1m 04s');
  });

  test('every frame keeps to its width, even with a long item', () => {
    for (const w of [59, 60, 80]) {
      const line = look.activeLine(TRUE, w, 0, 'companion templates and more', 3600, {
        done: 1,
        total: 3,
        item: 'agent-with-a-very-long-name-indeed',
      });
      expect(look.visible(line)).toBeLessThanOrEqual(w);
    }
  });

  test('Steps.frame draws what the spinner thread draws, progress included', async () => {
    OUT.json = false;
    const steps = Steps.make(true, terminal(80, look.PLAIN));
    let frame = '';
    await Effect.runPromise(
      Effect.gen(function* running() {
        yield* steps.run(
          'apply',
          Effect.gen(function* applying() {
            yield* steps.progress({ done: 2, total: 5, item: 'docket' });
            frame = steps.frame();
          }),
          () => 'done',
        );
        yield* steps.done('ok');
      }),
    );
    expect(frame).toStartWith('⠋ apply');
    expect(frame).toEndWith('2/5 docket');
  });
});

describe('style', () => {
  test('NO_COLOR, TERM=dumb and FORCE_COLOR; 24-bit only when the terminal says so; a light background', () => {
    expect(look.styleFor({ NO_COLOR: '1' }).color).toBe(false);
    expect(look.styleFor({ TERM: 'dumb' }).color).toBe(false);
    expect(look.styleFor({ NO_COLOR: '1', FORCE_COLOR: '1' }).color).toBe(true);
    expect(look.styleFor({}).truecolor).toBe(false);
    expect(look.styleFor({ COLORTERM: 'truecolor' }).truecolor).toBe(true);
    expect(look.styleFor({ COLORFGBG: '0;15' }).light).toBe(true);
    expect(look.styleFor({ COLORFGBG: '15;0' }).light).toBe(false);
  });

  test('the width: the terminal, between 60 and 80 columns', () => {
    expect(look.width(200)).toBe(80);
    expect(look.width(72)).toBe(72);
    expect(look.width(40)).toBe(60);
    expect(look.width(undefined)).toBe(80);
  });

  test('a command failure is named by its first words, with its last lines and no rules', () => {
    const f = look.failureOf('docker build -t x . failed (2): one\n\n------\ntwo\nthree');
    expect(f).toEqual({ headline: 'docker build failed (exit 2)', lines: ['one', 'two', 'three'] });
    expect(look.failureOf('came up unhealthy: agentlab-core/hub exited')).toEqual({
      headline: 'came up unhealthy: agentlab-core/hub exited',
      lines: [],
    });
  });
});
