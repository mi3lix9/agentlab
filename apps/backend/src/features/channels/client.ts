// Each person's channels service (contracts' `channels`, on their channels network as channels-<person>), called with
// that person's control key: what the hub shows of their chat-app connections, and what the person does to them.
import { Context, Layer } from 'effect';
import { client, CallError, type Client, type ClientOptions } from '@agentlab/core';
import type { SettingChange } from '@agentlab/core/channel-settings';
import { channels, CHANNELS_PORT, type ChannelSetting, type ChannelStatus } from '@agentlab/core/channels';
import type { ChatApp } from '@agentlab/core/chat-apps';
import type { PeopleAct } from '@agentlab/core/hub-people';
import { people as peopleCalls, type PeopleView } from '@agentlab/core/people';
import { readFileSync } from 'node:fs';
import { join } from 'node:path';
import { Refusal } from '@/core/answer.ts';

export const NO_SERVICE = 'The channels service is not answering right now.';

export interface ChannelsClientApi {
  // every channel of the person and its state, or null while their service doesn't answer
  list(person: string): Promise<ChannelStatus[] | null>;
  // every attachment's home, paused and feature settings, or null while their service doesn't answer
  settings(person: string): Promise<ChannelSetting[] | null>;
  // The owner makes `app` home for the companion, turns it off or on there, or sets one of its features; the service's
  // refusal is theirs to read.
  setting(person: string, companion: string, app: ChatApp, change: SettingChange, by: string): Promise<void>;
  control(person: string, channel: string, event: 'PAUSE' | 'RESUME' | 'RESTART'): Promise<ChannelStatus>;
  link(person: string, channel: string, phone: string): Promise<void>;
  // the person's own people list (who is who across their chat apps), or null while their service doesn't answer
  people(person: string, find?: string): Promise<PeopleView | null>;
  // what the person does to their people list; the service's refusal is theirs to read
  peopleAct(person: string, act: PeopleAct): Promise<void>;
}

export class ChannelsClient extends Context.Service<ChannelsClient, ChannelsClientApi>()(
  'agentlab/channels/ChannelsClient',
) {
  static make(secrets: string, fetcher?: typeof fetch): ChannelsClientApi {
    // The person's control key (agentctl writes it), read at each call; '' before it exists.
    const key = (person: string): string => {
      try {
        return readFileSync(join(secrets, 'channels-keys', person, 'control.key'), 'utf8').trim();
      } catch {
        return '';
      }
    };

    const options = (person: string, timeoutMs: number): ClientOptions => ({
      base: `http://channels-${person}:${CHANNELS_PORT}`,
      headers: { authorization: `Bearer ${key(person)}` },
      timeoutMs,
      ...(fetcher ? { fetch: fetcher } : {}),
    });
    const api = (person: string, timeoutMs: number): Client<typeof channels> =>
      client(channels, options(person, timeoutMs));
    const peopleApi = (person: string, timeoutMs: number): Client<typeof peopleCalls> =>
      client(peopleCalls, options(person, timeoutMs));

    // A refusal the service gave is the person's to read; a service that doesn't answer says so.
    const call = async <T>(make: () => Promise<T>): Promise<T> => {
      try {
        return await make();
      } catch (error) {
        if (error instanceof CallError && error.status >= 400 && error.status < 500) {
          throw new Refusal(error.message, { cause: error });
        }
        throw new Refusal(NO_SERVICE, { cause: error });
      }
    };

    return {
      list: async (person) => {
        try {
          return await api(person, 4_000).list({});
        } catch {
          return null;
        }
      },
      settings: async (person) => {
        try {
          return await api(person, 4_000).settings({});
        } catch {
          return null;
        }
      },
      setting: async (person, companion, app, change, by) => {
        await call(() => api(person, 15_000).setting({ companion, app, change, by }));
      },
      control: (person, channel, event) => call(() => api(person, 15_000).control({ channel, event })),
      link: async (person, channel, phone) => {
        await call(() => api(person, 30_000).link({ channel, phone }));
      },
      people: async (person, find) => {
        try {
          return await peopleApi(person, 4_000).list(find ? { find } : {});
        } catch {
          return null;
        }
      },
      peopleAct: async (person, act) => {
        await call(() => peopleApi(person, 15_000).act(act));
      },
    };
  }

  static layer(secrets: string, fetcher?: typeof fetch): Layer.Layer<ChannelsClient> {
    return Layer.succeed(this, this.make(secrets, fetcher));
  }
}
