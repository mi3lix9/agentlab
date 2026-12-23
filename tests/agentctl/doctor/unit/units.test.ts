// Doctor's check of the host's units: a unit that is not running says what state it is in and where its log is.
import { describe, expect, test } from 'bun:test';
import { Effect } from 'effect';
import { Checks } from '#agentctl/src/features/stacks/utils/health.ts';
import { doctorWith } from '#tests/agentctl/support/doctor-with.ts';
import { byId } from '#tests/agentctl/support/helpers.ts';

describe('DoctorCommand units', () => {
  async function units(running: (unit: string) => boolean) {
    const c = new Checks();
    const { command } = doctorWith({
      probe: {
        active: (unit) => Effect.succeed(running(unit)),
        show: (_unit, prop) => Effect.succeed(prop === 'SubState' ? 'auto-restart' : ''),
      },
    });
    await Effect.runPromise(command.unitChecks(c));
    return byId(c.items);
  }

  test('a unit that is running is active', async () => {
    const got = await units(() => true);
    expect([got['unit-agentlab-throttle.service']?.ok, got['unit-agentlab-throttle.service']?.message]).toEqual([
      true,
      'agentlab-throttle.service active',
    ]);
  });

  test('a unit stuck restarting says so, and where to read why', async () => {
    const got = (await units((unit) => unit !== 'agentlab-throttle.service'))['unit-agentlab-throttle.service'];
    expect([got?.ok, got?.message, got?.fix]).toEqual([
      false,
      'agentlab-throttle.service auto-restart (journalctl -u agentlab-throttle.service)',
      'agentctl install',
    ]);
  });
});
