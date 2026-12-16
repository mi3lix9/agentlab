// What the rest of the hub calls the display through: plain calls over the Effect service (entry/hub/layers.ts).
import type { ClusterJson } from '@agentlab/platform/cluster';
import type { Effect } from 'effect';
import type { UnknownSetting } from '@/features/display/errors.ts';
import type { Display } from './items.ts';

export interface DisplayApi {
  load(): Display;
  setMode(c: ClusterJson, key: string, value: unknown): Effect.Effect<void, UnknownSetting>;
  setPresenting(on: boolean): void;
}
