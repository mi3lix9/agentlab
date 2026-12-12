// Each agent's own writable copy of the iOS runtime. The golden runtime is never mounted: a simulator writes into its
// runtime, so every agent boots from a copy-on-write clone (a full ~27 GB copy where the filesystem can't share data).
import { Effect } from 'effect';
import { dirname } from 'node:path';
import type { AgentCfg, Cluster } from '@/core/config.ts';
import { AGENT_UID, type Failed, type Plan, type TimeoutExpired, type UtilApi } from '@/core/util.ts';
import { cloneOf, COW, goldenOf } from './ios.ts';

// Plans the clone for `a` when iOS is on, the runtime is installed and the agent has none yet; true when it planned one.
export const cloneRuntime = (
  util: UtilApi,
  cfg: Cluster,
  a: AgentCfg,
  plan: Plan,
): Effect.Effect<boolean, Failed | TimeoutExpired> =>
  Effect.gen(function* cloning() {
    if (!cfg.ios.enabled) return false;
    const dst = cloneOf(a, cfg.ios.runtime);
    if (yield* util.isDir(dst)) return false;
    const golden = goldenOf(cfg);
    if (!(yield* util.isDir(golden))) {
      yield* util.warn(`iOS is on but ${golden} is missing: run agentctl ios install, then agentctl apply`);
      return false;
    }
    const [, fs] = yield* util.run(['stat', '-f', '-c', '%T', a.path], { check: false });
    if (!COW.includes(fs.trim()))
      yield* util.warn(
        `${a.path} is on ${fs.trim() || 'an unknown filesystem'}, which can't share data: ${a.id}'s iOS runtime is a full copy (~27 GB)`,
      );
    // copied beside the target and renamed, so a stopped copy is never taken for a runtime
    const partial = `${dst}.partial`;
    yield* plan.change(
      `clone the iOS runtime for ${a.id} into ${dst}`,
      null,
      Effect.gen(function* copying() {
        yield* util.run(['mkdir', '-p', dirname(dst)]);
        yield* util.run(['rm', '-rf', partial]);
        yield* util.run(['cp', '-a', '--reflink=auto', golden, partial], { timeout: 7200 });
        yield* util.run(['chown', '-R', `${AGENT_UID}:${AGENT_UID}`, partial]);
        yield* util.run(['mv', partial, dst]);
      }),
    );
    return true;
  });
