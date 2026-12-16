// What the owner set for each companion on its channels (which app is home, which are turned off, the values of its
// features) and where each channel stands. The channels service keeps both (settings on each attachment, state in each
// channel's lifecycle) and decides what is allowed; the hub shows its last answers and asks it to change.
// The channel_settings and channel_features an older hub kept in each companion's config.db are handed to the service
// first, then dropped.
import { Context, Layer } from 'effect';
import type { SettingChange } from '@agentlab/core/channel-settings';
import type { ChannelSetting, ChannelStatus } from '@agentlab/core/channels';
import type { ChatApp } from '@agentlab/core/chat-apps';
import { companions, type ClusterJson } from '@agentlab/platform/cluster';
import type { Logger } from '@agentlab/platform/log';
import type { LegacyFeature, LegacySetting, RoutingRulesApi } from '@/features/routing-rules/index.ts';
import { NO_SERVICE, type ChannelsClientApi } from './client.ts';
import { chosenIn, ownerOfChannels } from './utils/settings.ts';

export interface Settings {
  home: string; // the app the owner made home, else the first of its apps
  paused: string[]; // the apps the owner turned off
}

export interface ChannelsSettingsClientApi {
  // The companion's settings as last asked; a home that is no longer among its apps reads as the first app.
  read(companion: string, apps: readonly string[]): Settings;
  // The values the owner gave the companion's features on `app`, by feature key, as last asked.
  features(companion: string, app: string): Record<string, unknown>;
  // Where the companion's channel of `app` stands as last asked (its default channel's, else the first); undefined
  // while the service has not answered.
  status(companion: string, app: string): ChannelStatus | undefined;
  // Asks every person's service again, and hands over what an older config.db kept first.
  refresh(): Promise<void>;
  // Asks every person's service where their channels stand.
  refreshStates(): Promise<void>;
  // The owner's change, made by the service (which refuses with why); what it now says is asked again at once.
  change(companion: string, app: ChatApp, change: SettingChange, by: string): Promise<void>;
}

export class ChannelsSettingsClient extends Context.Service<ChannelsSettingsClient, ChannelsSettingsClientApi>()(
  'agentlab/channels/ChannelsSettingsClient',
) {
  static make(
    api: ChannelsClientApi,
    cluster: () => ClusterJson,
    rules: RoutingRulesApi,
    folder: (companion: string) => string, // a companion's data folder, where its config.db is
    log: Logger,
  ): ChannelsSettingsClientApi {
    const known = new Map<string, readonly ChannelSetting[]>(); // person -> their service's last answer
    const states = new Map<string, readonly ChannelStatus[]>(); // person -> their service's last list of channels

    // Home rows first (a paused app can't be home), then the paused; a row the service refuses (the app is no longer
    // attached) is left out and said. False when the service did not answer: the table stays for the next round.
    const give = async (person: string, companion: string, rows: readonly LegacySetting[]): Promise<boolean> => {
      const changes = [
        ...rows.filter((r) => r.home).map((r) => ({ app: r.app, by: r.by, change: { set: 'home' } as const })),
        ...rows
          .filter((r) => r.paused)
          .map((r) => ({ app: r.app, by: r.by, change: { set: 'paused', paused: true } as const })),
      ];
      for (const { app, by, change } of changes) {
        try {
          await api.setting(person, companion, app as ChatApp, change, by);
        } catch (error) {
          if (error instanceof Error && error.message === NO_SERVICE) return false;
          log.warn(`${companion}: its old ${change.set} setting on ${app} was not kept:`, String(error));
        }
      }
      return true;
    };

    // The feature values of an older config.db given to the service, each only where the service has none yet (a value
    // already there is the owner's newer one); a value of none is not a setting. False when the service did not answer.
    const giveFeatures = async (
      person: string,
      companion: string,
      rows: readonly LegacyFeature[],
    ): Promise<boolean> => {
      const have = await api.settings(person);
      if (!have) return false;
      let kept = 0;
      let already = 0;
      let refused = 0;
      for (const { app, feature, value, by } of rows) {
        if (value === null) continue;
        if (have.some((s) => s.companion === companion && s.app === app && feature in s.features)) {
          already += 1;
          continue;
        }
        try {
          await api.setting(person, companion, app as ChatApp, { set: 'feature', key: feature, value }, by);
          kept += 1;
        } catch (error) {
          if (error instanceof Error && error.message === NO_SERVICE) return false;
          refused += 1;
          log.warn(`${companion}: its old ${feature} setting on ${app} was not kept:`, String(error));
        }
      }
      log.info(
        `${companion}: ${kept} feature values handed to the channels service, ${already} already there, ${refused} refused`,
      );
      return true;
    };

    // The legacy rows of every companion of `person` given to their service, then dropped; whether any were.
    const handOver = async (person: string, c: ClusterJson): Promise<boolean> => {
      let any = false;
      for (const name of companions(c).keys()) {
        if (ownerOfChannels(c, name) !== person) continue;
        const dir = folder(name);
        const rows = rules.legacySettings(dir);
        if (rows) {
          if (await give(person, name, rows)) rules.dropLegacySettings(dir);
          any = true;
        }
        const values = rules.legacyFeatures(dir);
        if (values) {
          if (await giveFeatures(person, name, values)) rules.dropLegacyFeatures(dir);
          any = true;
        }
      }
      return any;
    };

    return {
      read: (companion, apps) => {
        const person = ownerOfChannels(cluster(), companion);
        return chosenIn(
          (known.get(person) ?? []).filter((s) => s.companion === companion),
          apps,
        );
      },
      features: (companion, app) => {
        const person = ownerOfChannels(cluster(), companion);
        const out: Record<string, unknown> = {};
        for (const s of known.get(person) ?? []) {
          if (s.companion !== companion || s.app !== app) continue;
          for (const [key, value] of Object.entries(s.features)) if (!(key in out)) out[key] = value;
        }
        return out;
      },
      status: (companion, app) => {
        const c = cluster();
        const listed = states.get(ownerOfChannels(c, companion)) ?? [];
        const mine = c.channels.filter((ch) => ch.app === app && ch.attach.some((a) => a.companion === companion));
        const isDefault = (ch: (typeof mine)[number]): boolean =>
          ch.attach.some((a) => a.companion === companion && a.default);
        const ordered = [...mine.filter(isDefault), ...mine.filter((ch) => !isDefault(ch))];
        for (const ch of ordered) {
          const found = listed.find((s) => s.id === ch.id);
          if (found) return found;
        }
        return undefined;
      },
      refresh: async () => {
        const c = cluster();
        for (const person of new Set(c.channels.map((ch) => ch.owner))) {
          const answered = await api.settings(person);
          if (!answered) continue;
          known.set(person, answered);
          const handed = await handOver(person, c);
          if (handed) known.set(person, (await api.settings(person)) ?? answered);
        }
      },
      refreshStates: async () => {
        const people = new Set(cluster().channels.map((ch) => ch.owner));
        for (const person of people) {
          const answered = await api.list(person);
          if (answered) states.set(person, answered);
          else states.delete(person);
        }
      },
      change: async (companion, app, change, by) => {
        const person = ownerOfChannels(cluster(), companion);
        await api.setting(person, companion, app, change, by);
        const answered = await api.settings(person);
        if (answered) known.set(person, answered);
      },
    };
  }

  static layer(...made: Parameters<typeof ChannelsSettingsClient.make>): Layer.Layer<ChannelsSettingsClient> {
    return Layer.succeed(this, this.make(...made));
  }
}
