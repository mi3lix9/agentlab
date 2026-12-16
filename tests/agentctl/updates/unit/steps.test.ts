// agentctl update's quiet output: a line per step, the details in a log, warnings and failures always in full.
import { afterEach, describe, expect, spyOn, test } from 'bun:test';
import { Effect } from 'effect';
import type { Cluster } from '#agentctl/src/core/config.ts';
import { hubUrls } from '@agentlab/platform/cluster';
import { line, Steps, verbose, WIDTH, type Sink } from '#agentctl/src/core/steps.ts';
import { summaryLine, templatesLine } from '#agentctl/src/features/updates/utils/update.ts';
import { OUT, Util } from '#agentctl/src/core/util.ts';
import { BASE, quiet, resolve } from '#tests/agentctl/support/helpers.ts';
import { updatesWith } from '#tests/agentctl/support/update-parts.ts';

const util = Util.make();

function sink(tty = false, now = (): number => 0): Sink & { text: () => string } {
  const out: string[] = [];
  return { tty, write: (t) => out.push(t), text: () => out.join(''), now };
}

afterEach(() => {
  quiet();
});

describe('Steps', () => {
  test('quiet: one line per step with its result and time, the details only in the log, then the summary', async () => {
    OUT.json = false;
    let ms = 0;
    const s = sink(false, () => ms);
    const steps = Steps.make(true, s);
    ms = 2_000; // before the step: not its time
    const got = await Effect.runPromise(
      steps.run(
        'build images',
        Effect.gen(function* building() {
          yield* util.say('  build agentlab/hub:latest from apps/hub/Dockerfile');
          ms += 72_000;
          return ['hub'];
        }),
        (b) => `${b.length}/6 built`,
      ),
    );
    expect(got).toEqual(['hub']);
    ms += 3_000; // a marked step: the time since the line before
    await Effect.runPromise(steps.mark('dependencies', 'up to date'));
    await Effect.runPromise(steps.done('rolled out in 41s'));
    expect(s.text()).toBe(
      '✓ build images         1/6 built · 1m 12s\n✓ dependencies         up to date · 3s\n  rolled out in 41s\n',
    );
    expect(OUT.log).toEqual(['  build agentlab/hub:latest from apps/hub/Dockerfile']);
    expect(OUT.quiet).toBe(false); // the detailed output is back on after the summary
  });

  test('a failing step is marked and its error goes on up, to be printed in full', async () => {
    OUT.json = false;
    const s = sink();
    const steps = Steps.make(true, s);
    const thrown = await Effect.runPromise(
      steps.run('apply', Effect.die(new Error('coolify said no')), () => ''),
    ).catch((error: unknown) => (error as Error).message);
    expect(thrown).toBe('coolify said no');
    expect(s.text()).toBe('✗ apply                failed · 0s\n');
  });

  test('warnings print in full while the steps are quiet', async () => {
    OUT.json = false;
    const written: string[] = [];
    spyOn(process.stderr, 'write').mockImplementation((t: string | Uint8Array) => {
      written.push(String(t));
      return true;
    });
    const steps = Steps.make(true, sink());
    const long = `pepper: could not ask the alex agent to merge the template ${'x'.repeat(120)}`;
    await Effect.runPromise(steps.run('apply', util.warn(long), () => 'done'));
    expect(written).toEqual([`! ${long}\n`]);
  });

  test('verbose, or --json, prints no step lines and keeps every detail', async () => {
    const s = sink();
    OUT.json = true;
    OUT.messages = [];
    const steps = Steps.make(true, s);
    expect(steps.on).toBe(false);
    await Effect.runPromise(steps.run('apply', util.say('  deploy agentlab-core'), () => 'done'));
    expect(s.text()).toBe('');
    expect(OUT.messages).toEqual(['deploy agentlab-core']);
    OUT.json = false;
    expect(Steps.make(false, s).on).toBe(false);
  });

  test('--verbose or AGENTLAB_VERBOSE turns it on', () => {
    expect(verbose(true, {})).toBe(true);
    expect(verbose(false, { AGENTLAB_VERBOSE: '1' })).toBe(true);
    expect(verbose(false, { AGENTLAB_VERBOSE: 'no' })).toBe(false);
    expect(verbose(false, {})).toBe(false);
  });

  test('every line fits 80 columns', () => {
    const l = line('✓', 'companion templates', `2 merged, ${'1 agent asked, '.repeat(10)}`);
    expect(l.length).toBeLessThanOrEqual(WIDTH); // ✓ and … are one unit each
    expect(l.endsWith('…')).toBe(true);
    const timed = line('✓', 'companion templates', `2 merged, ${'1 agent asked, '.repeat(10)}`, '2m 07s');
    expect(timed.length).toBeLessThanOrEqual(WIDTH);
    expect(timed.endsWith('… · 2m 07s')).toBe(true);
  });
});

describe('Lines', () => {
  test('the summary claims a rollback only when one was armed, and says when nothing changed', () => {
    expect(summaryLine(41, true, true)).toBe('rolled out in 41s · rollback armed');
    expect(summaryLine(150, true, false)).toBe('rolled out in 2m 30s');
    expect(summaryLine(12, false, false)).toBe('nothing changed, checked in 12s');
  });

  test('agents and templates', async () => {
    const cfg: Cluster = resolve();
    const { command } = updatesWith({
      health: { state: (_c, a) => Effect.succeed([a.id === 'sara' ? 'healthy' : 'starting', ''] as const) as never },
    });
    const waited = { updated: [], deferred: ['omar'], resumed: {} };
    expect(await Effect.runPromise(command.agentsLine(cfg, waited))).toBe(
      `1/${cfg.agents.length} healthy, 1 waits (busy)`,
    );
    const r = { template_from: 'a', template_to: 'b', detail: '' };
    expect(
      templatesLine({
        leafy: { ...r, result: 'up-to-date' },
        pepper: { ...r, result: 'conflict', asked_agent: 'b' },
        basil: { ...r, result: 'merged' },
      }),
    ).toBe('1 agent asked, 1 merged');
    expect(templatesLine({ leafy: { ...r, result: 'up-to-date' } })).toBe('');
  });
});

describe('Next', () => {
  test('nothing when all is well; else each thing left with its command or link', async () => {
    const cfg: Cluster = resolve(`${BASE}\n[[companions]]\nname = "pepper"\nagent = "sara"\n`);
    const { command } = updatesWith({
      deps: { read: () => Effect.succeed({ checked_at: 1, upgraded: 0, held: [] }) },
    });
    expect(await Effect.runPromise(command.nextSteps(cfg, { result: 'ok', agents_deferred: [] }))).toEqual([]);
    const r = { template_from: 'a', template_to: 'b', detail: '' };
    const next = await Effect.runPromise(
      command.nextSteps(cfg, {
        result: 'deferred',
        agents_deferred: ['omar'],
        companion_templates: { pepper: { ...r, result: 'conflict', asked_agent: 'b' } },
      }),
    );
    expect(next.map((n) => n.run)).toEqual([`${hubUrls(cfg).url}/companions/pepper`, 'agentctl update --resume']);
    expect(next[0]?.what).toBe('sara was asked to merge its new template for pepper: check it went in');
    const held = await Effect.runPromise(command.nextSteps(cfg, { result: 'held', release: 'abc-none' }));
    expect(held.map((n) => n.run)).toEqual(['agentctl update --force']);
  });
});
