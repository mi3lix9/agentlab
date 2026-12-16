// `agentctl channel add|remove|list|attach|detach|move|rename`: each one change to <data>/state/channels.json (the
// source of truth), then an apply of the stacks it touches. The service picks a changed attachment up from its rendered file.
import type { ClusterChannel } from '@agentlab/platform/cluster';
import { Context, Effect, Layer } from 'effect';
import { dirname } from 'node:path';
import { Config, type Cluster, type ConfigApi } from '@/core/config.ts';
import { Failed, Plan, Util, type UtilApi } from '@/core/util.ts';
import { ApplyCommand, type Apply } from '@/features/apply/command.ts';
import { CompanionsArchiveService, type CompanionsArchive } from '@/features/companions/index.ts';
import { channels, StacksDeployService, type StacksDeploy } from '@/features/stacks/index.ts';
import { worked, type Fails } from '@/core/utils/calling.ts';
import { ChannelsService, type Channels } from './service.ts';
import {
  attached,
  channelOf,
  detached,
  DONE,
  listLine,
  moved,
  newChannel,
  personFor,
  renamed,
  stacksOf,
  type AttachOptions,
  type Event,
} from './utils/channels.ts';

export interface ChannelOps {
  // the person a channel is for: an agent owner's email, an agent (its owner), or the person's name itself
  readonly personFor: (cfg: Cluster, owner: string) => Effect.Effect<string, Failed>;
  readonly add: (
    configPath: string,
    id: string,
    app: string,
    owner: string,
    label?: string,
  ) => Effect.Effect<{ channel: string; app: string; owner: string }, Fails>;
  // the service drops the channel first, then it is archived: its secrets and its WhatsApp session, kept like a
  // removed companion's data
  readonly remove: (configPath: string, id: string) => Effect.Effect<{ channel: string }, Fails>;
  readonly attach: (
    configPath: string,
    id: string,
    companion: string,
    o: AttachOptions,
  ) => Effect.Effect<{ channel: string; companion: string }, Fails>;
  readonly detach: (
    configPath: string,
    id: string,
    companion: string,
  ) => Effect.Effect<{ channel: string; companion: string }, Fails>;
  readonly move: (
    configPath: string,
    id: string,
    companion: string,
  ) => Effect.Effect<{ channel: string; from: string; companion: string }, Fails>;
  // a channel's name on the hub; its WhatsApp bridge, named after it, reconnects with its session
  readonly rename: (
    configPath: string,
    id: string,
    label: string,
  ) => Effect.Effect<{ channel: string; label: string }, Fails>;
  readonly control: (
    configPath: string,
    id: string,
    event: Event,
  ) => Effect.Effect<{ channel: string; state: string }, Fails>;
  readonly list: (configPath: string) => Effect.Effect<{ channels: ClusterChannel[] }, Failed>;
}

export class ChannelsCommand extends Context.Service<ChannelsCommand, ChannelOps>()(
  'agentlab/channels/ChannelsCommand',
) {
  static make(
    util: UtilApi,
    config: ConfigApi,
    apply: Apply,
    deploy: StacksDeploy,
    service: Channels,
    archives: CompanionsArchive,
  ): ChannelOps {
    // write the state with `id`'s record replaced (null: removed), then apply what it touches
    const change = (
      configPath: string,
      cfg: Cluster,
      id: string,
      next: ClusterChannel | null,
      touched: string[],
    ): Effect.Effect<Cluster, Fails> =>
      Effect.gen(function* changing() {
        const state = yield* config.loadChannels(cfg.data);
        const at = state.channels.findIndex((c) => c['id'] === id);
        if (next && at >= 0) state.channels[at] = next;
        else if (next) state.channels.push(next);
        else if (at >= 0) state.channels.splice(at, 1);
        yield* config.saveChannels(cfg.data, state);
        const after = yield* config.load(configPath);
        yield* apply.apply(after, configPath, false, null, false, new Set(touched));
        return after;
      });

    const add = (
      configPath: string,
      id: string,
      app: string,
      owner: string,
      label = '',
    ): Effect.Effect<{ channel: string; app: string; owner: string }, Fails> =>
      Effect.gen(function* adding() {
        yield* util.needRoot('agentctl channel add');
        const cfg = yield* config.load(configPath);
        const channel = yield* worked(() => newChannel(cfg, id, app, owner, label));
        yield* change(configPath, cfg, id, channel, [channels.stackName(channel.owner)]);
        yield* util.say(`channel ${id} added for ${channel.owner}: set its secrets, then attach a companion`);
        return { channel: id, app, owner: channel.owner };
      });

    const remove = (configPath: string, id: string): Effect.Effect<{ channel: string }, Fails> =>
      Effect.gen(function* removing() {
        yield* util.needRoot('agentctl channel remove');
        const cfg = yield* config.load(configPath);
        const c = yield* worked(() => channelOf(cfg, id));
        const plan = new Plan(false, util);
        const base = yield* service.serviceBase(cfg, c.owner);
        if (base) yield* service.drop(cfg, c, base);
        const after = yield* change(configPath, cfg, id, null, stacksOf(cfg, c));
        yield* archives.archive(dirname(channels.secretsOf(cfg, id)), id, plan);
        if (c.app === 'whatsapp') yield* archives.archive(dirname(channels.sessionOf(cfg, c.owner, id)), id, plan);
        if (!channels.people(after).includes(c.owner)) {
          yield* deploy.remove(after, channels.stackName(c.owner), plan);
          yield* deploy.removeNetwork(channels.networkOf(c.owner), plan);
        }
        yield* util.say(`channel ${id} removed; its secrets and session are archived`);
        return { channel: id };
      });

    const attach = (
      configPath: string,
      id: string,
      companion: string,
      o: AttachOptions,
    ): Effect.Effect<{ channel: string; companion: string }, Fails> =>
      Effect.gen(function* attaching() {
        yield* util.needRoot('agentctl channel attach');
        const cfg = yield* config.load(configPath);
        const c = yield* worked(() => channelOf(cfg, id));
        const list = yield* worked(() => attached(cfg, c, id, companion, o));
        yield* change(configPath, cfg, id, { ...c, attach: list }, [
          channels.stackName(c.owner),
          `agentlab-companion-${companion}`,
        ]);
        yield* util.say(`${companion} listens on ${id}`);
        return { channel: id, companion };
      });

    const detach = (
      configPath: string,
      id: string,
      companion: string,
    ): Effect.Effect<{ channel: string; companion: string }, Fails> =>
      Effect.gen(function* detaching() {
        yield* util.needRoot('agentctl channel detach');
        const cfg = yield* config.load(configPath);
        const c = yield* worked(() => channelOf(cfg, id));
        const list = yield* worked(() => detached(c, id, companion));
        yield* change(configPath, cfg, id, { ...c, attach: list }, [
          channels.stackName(c.owner),
          `agentlab-companion-${companion}`,
        ]);
        yield* util.say(`${companion} no longer listens on ${id}`);
        return { channel: id, companion };
      });

    const move = (
      configPath: string,
      id: string,
      companion: string,
    ): Effect.Effect<{ channel: string; from: string; companion: string }, Fails> =>
      Effect.gen(function* moving() {
        yield* util.needRoot('agentctl channel move');
        const cfg = yield* config.load(configPath);
        const c = yield* worked(() => channelOf(cfg, id));
        const { was, next } = yield* worked(() => moved(cfg, c, id, companion));
        yield* change(configPath, cfg, id, { ...c, attach: [next] }, [
          channels.stackName(c.owner),
          `agentlab-companion-${was.companion}`,
          `agentlab-companion-${companion}`,
        ]);
        yield* util.say(`${id} moved from ${was.companion} to ${companion}`);
        return { channel: id, from: was.companion, companion };
      });

    const rename = (
      configPath: string,
      id: string,
      label: string,
    ): Effect.Effect<{ channel: string; label: string }, Fails> =>
      Effect.gen(function* renaming() {
        yield* util.needRoot('agentctl channel rename');
        const cfg = yield* config.load(configPath);
        const c = yield* worked(() => channelOf(cfg, id));
        const name = yield* worked(() => renamed(cfg, c, id, label));
        if (name !== c.label) yield* change(configPath, cfg, id, { ...c, label: name }, [channels.stackName(c.owner)]);
        yield* util.say(`${id} is named ${name}`);
        return { channel: id, label: name };
      });

    const control = (
      configPath: string,
      id: string,
      event: Event,
    ): Effect.Effect<{ channel: string; state: string }, Fails> =>
      Effect.gen(function* controlling() {
        yield* util.needRoot(`agentctl channel ${event.toLowerCase()}`);
        const cfg = yield* config.load(configPath);
        const c = yield* worked(() => channelOf(cfg, id));
        const base = yield* service.serviceBase(cfg, c.owner);
        if (!base) return yield* new Failed(`${c.owner}'s channels service is not running (agentctl apply starts it)`);
        const state = yield* service.control(cfg, c, base, event);
        yield* util.say(`${id} is ${DONE[event]}`);
        return { channel: id, state };
      });

    const list = (configPath: string): Effect.Effect<{ channels: ClusterChannel[] }, Failed> =>
      Effect.gen(function* listing() {
        const cfg = yield* config.load(configPath);
        if (!cfg.channels.length) yield* util.say('no channels');
        for (const c of cfg.channels) yield* util.say(listLine(c));
        return { channels: cfg.channels };
      });

    return {
      personFor: (cfg, owner) => worked(() => personFor(cfg, owner)),
      add,
      remove,
      attach,
      detach,
      move,
      rename,
      control,
      list,
    };
  }

  static layer: Layer.Layer<
    ChannelsCommand,
    never,
    Util | Config | ApplyCommand | StacksDeployService | ChannelsService | CompanionsArchiveService
  > = Layer.effect(
    ChannelsCommand,
    Effect.gen(function* made() {
      return ChannelsCommand.of(
        ChannelsCommand.make(
          yield* Util,
          yield* Config,
          yield* ApplyCommand,
          yield* StacksDeployService,
          yield* ChannelsService,
          yield* CompanionsArchiveService,
        ),
      );
    }),
  );
}
