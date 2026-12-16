// What the owner sets for a companion on its attachments: which app is home (where what belongs to no conversation
// reaches them; one a companion), which apps are turned off and the values of its features. The rules live here, so the
// hub asks and never decides.
import { Context, Effect, Layer } from 'effect';
import { withLogger, set } from 'evlog/effect';
import type { ChannelSetting } from '@agentlab/core/channels';
import type { ChatApp } from '@agentlab/core/chat-apps';
import { ChannelRefused } from './errors.ts';
import { ChannelsRepository } from './repository.ts';
import { refusalOf, type SettingChange } from '@agentlab/core/channel-settings';
import { isFeature } from './utils/features.ts';

export class ChannelsSettingsService extends Context.Service<
  ChannelsSettingsService,
  {
    readonly list: (companion?: string) => ChannelSetting[];
    // the companion's settings after the change, or why it is refused
    readonly change: (
      companion: string,
      app: ChatApp,
      change: SettingChange,
      by: string,
    ) => Effect.Effect<ChannelSetting[], ChannelRefused>;
    // a companion with attachments and no home gets its first channel's app (the default channel's, else by id)
    readonly seed: () => Effect.Effect<void>;
  }
>()('agentlab/channels/ChannelsSettingsService', {
  make: Effect.gen(function* make() {
    const repo = yield* ChannelsRepository;
    return {
      list: (companion) => repo.settings(companion),
      change: (companion, app, change, by) =>
        Effect.gen(function* changing() {
          yield* set({ setting: { companion, app, change: change.set, by } });
          const why = refusalOf(repo.settings(companion), app, change);
          if (why) return yield* Effect.fail(ChannelRefused.of(why));
          if (change.set === 'feature' && !isFeature(companion, change.key))
            return yield* Effect.fail(ChannelRefused.of('There is no such feature.'));
          if (change.set === 'home') repo.makeHome(companion, app, by, Date.now());
          else if (change.set === 'paused') repo.setPaused(companion, app, change.paused, by, Date.now());
          else repo.setFeature(companion, app, change.key, change.value, by, Date.now());
          return repo.settings(companion);
        }).pipe(withLogger('channels.setting')),
      seed: () =>
        Effect.sync(() => {
          const channels = repo.all();
          const byCompanion = new Map<string, ChannelSetting[]>();
          for (const s of repo.settings()) byCompanion.set(s.companion, [...(byCompanion.get(s.companion) ?? []), s]);
          for (const [companion, own] of byCompanion) {
            if (own.some((s) => s.home)) continue;
            const main = channels.find((c) => c.attach.some((a) => a.companion === companion && a.default))?.id;
            const first = own.find((s) => s.channel === main) ?? own[0];
            if (first) repo.makeHome(companion, first.app, '', Date.now());
          }
        }),
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(ChannelsRepository.layer));
}
