// How the host reaches a person's channels service: its address on their channels network.
import { describe, expect, test } from 'bun:test';
import { CHANNELS_PORT } from '@agentlab/core/channels';
import { Effect } from 'effect';
import { ChannelsService } from '#agentctl/src/features/channels/service.ts';
import type { StacksDeploy } from '#agentctl/src/features/stacks/index.ts';
import { ONE, resolve } from '#tests/agentctl/support/helpers.ts';
import { fakeRun, utilWith } from '#tests/agentctl/support/layers.ts';

const cfg = resolve(ONE);

// the service over a Docker that names the container (or none) and answers `inspect` with `address`
function serving(containers: string[], address: [number, string], calls: string[][] = []) {
  const deploy: Partial<StacksDeploy> = { containers: () => Effect.succeed(containers) };
  return ChannelsService.make(utilWith({ run: fakeRun(() => address, calls) }), deploy as StacksDeploy);
}

describe('The channels service address', () => {
  test("is the container's address on the person's channels network", () => {
    const calls: string[][] = [];
    const base = Effect.runSync(serving(['c1'], [0, '10.0.0.7\n'], calls).serviceBase(cfg, 'sara'));
    expect(base).toBe(`http://10.0.0.7:${CHANNELS_PORT}`);
    expect(calls[0]?.slice(0, 3)).toEqual(['docker', 'inspect', '-f']);
    expect(calls[0]?.at(-1)).toBe('c1');
  });

  test('is empty when the container is not running, Docker fails or the network has no address', () => {
    expect(Effect.runSync(serving([], [0, '10.0.0.7']).serviceBase(cfg, 'sara'))).toBe('');
    expect(Effect.runSync(serving(['c1'], [1, '']).serviceBase(cfg, 'sara'))).toBe('');
    expect(Effect.runSync(serving(['c1'], [0, '<no value>']).serviceBase(cfg, 'sara'))).toBe('');
  });
});
