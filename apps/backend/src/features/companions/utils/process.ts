// What the companion process tells the features it runs: the settings service it reads its settings through, the GitHub
// App's, the bridge client and routing of the agent's chats, and the chat apps (channels' chat), each on what its config
// says. Once, when the companion starts, after its config is made.
import { adapter, isChatApp } from '@agentlab/core/chat-apps';
import { refuse } from '@agentlab/platform/rpc/fastify';
import { Effect, Layer } from 'effect';
import { useService, serve } from '@/core/companion-runtime.ts';
import { Runner } from '@/core/runner.ts';
import type { CompanionConfigApi, CompanionConfigOptions } from '@/core/companion-config.ts';
import { chat } from '@/features/channels/index.ts';
import { bridgeClient, projects } from '@/features/chats/index.ts';
import { GithubSecrets, GithubService } from '@/features/github/index.ts';
import { CompanionsSettingsRepository } from '@/features/companions/settings.repository.ts';
import { CompanionsSettingsService } from '@/features/companions/settings.service.ts';

// How a companion's settings are kept: its settings service, over its companion.db.
export const settingsAccess: CompanionConfigOptions['settings'] = {
  value: (key) => useService(CompanionsSettingsService, (s) => s.value(key)),
  set: (values) => {
    useService(CompanionsSettingsService, (s) => s.set(values, 'companion'));
  },
  stored: (key) => useService(CompanionsSettingsService, (s) => s.stored(key)),
  retire: (keys) => {
    useService(CompanionsSettingsService, (s) => s.retire(keys, 'companion'));
  },
  patch: (change) => {
    const done = useService(CompanionsSettingsService, (s) =>
      s.patch(change).pipe(
        Effect.match({
          onSuccess: (version) => ({ version }) as const,
          onFailure: (error) => ({ error }) as const,
        }),
      ),
    );
    if ('version' in done) return done.version;
    throw refuse(done.error._tag === 'CompanionSettingsChanged' ? 409 : 422, done.error.message);
  },
};

export function attach(config: CompanionConfigApi): void {
  // the chat app the settings' refusals name: its first channel's
  const first = config.appOfKey(config.KEYS[0] ?? '');
  const app = isChatApp(first) ? adapter(first).name : undefined;
  serve((opts) =>
    CompanionsSettingsService.layer({ dir: opts.dir, schema: opts.schema, ...(app ? { app } : {}) }).pipe(
      Layer.provide(CompanionsSettingsRepository.layer),
    ),
  );
  serve((opts) =>
    GithubService.layer.pipe(
      Layer.provide(Layer.succeed(GithubSecrets, opts.github)),
      Layer.provide(Runner.layer(Effect)),
    ),
  );
  bridgeClient.configure({
    base: config.BRIDGE,
    id: config.ID,
    key: () => config.secret('agent-key.txt'),
    log: config.log,
    restartMs: config.AGENT_RESTART_MS,
  });
  projects.configure({ name: config.NAME, defaultProject: () => config.defaultProject() });
  // the companion lives in its chat apps (channels' chat) on what its config says; each function is called through it
  chat.configure({
    ID: config.ID,
    NAME: config.NAME,
    log: config.log,
    SECRET: config.SECRET,
    FILES: config.FILES,
    AGENT_FILES: config.AGENT_FILES,
    COMP: config.COMP,
    GUEST_HOLD_MS: config.GUEST_HOLD_MS,
    CHANNELS: config.CHANNELS,
    CHANNELS_URL: config.CHANNELS_URL,
    CHANNELS_KEY: config.CHANNELS_KEY,
    CHANNELS_QUEUE_KEY: config.CHANNELS_QUEUE_KEY,
    SPOOL: config.SPOOL,
    KEYS: config.KEYS,
    FEATURES: config.FEATURES,
    keyFor: (c) => config.keyFor(c),
    appOfKey: (key) => config.appOfKey(key),
    ownerIn: (app) => config.ownerIn(app),
    learnOwner: (app, uid) => {
      config.learnOwner(app, uid);
    },
    home: () => config.home(),
    paused: () => config.paused(),
    useSettings: (list) => {
      config.useSettings(list);
    },
    useSetting: (channel, isHome, isPaused, features) => {
      config.useSetting(channel, isHome, isPaused, features);
    },
    feature: (channelKey, key) => config.feature(channelKey, key),
    dryRun: () => config.dryRun(),
    accessList: () => config.accessList(),
    hasAccess: (user) => config.hasAccess(user),
    giveAccess: (user, on) => config.giveAccess(user, on),
    replaceChannel: (old, next) => config.replaceChannel(old, next),
  });
}
