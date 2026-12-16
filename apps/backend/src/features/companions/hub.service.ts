// What a companion publishes (its folder in <data>/companions: heartbeat, companion.db with its settings) and what the hub
// writes for it (its settings through the companion's API, config.db), as one view per companion.
import { adapter } from '@agentlab/core/chat-apps';
import type { SettingsPatch } from '@agentlab/core/hub-companion';
import { errorText } from '@agentlab/core/text-rules';
import { isPersonJid } from '@agentlab/platform/chat/whatsapp/transport';
import { companions, displayName, type ClusterJson } from '@agentlab/platform/cluster';
import { normalise, type Field, type Heartbeat, type RunnerStatus } from '@agentlab/platform/companion';
import { asRecord } from '@agentlab/platform/utils/json';
import { Context, Effect, Layer } from 'effect';
import { join } from 'node:path';
import { readJson, readObject } from '@/core/files.ts';
import { featureTable } from '@/core/utils/companion-schema.ts';
import { agentDir, APPS, app, apps } from '@/features/agents/index.ts';
import type { ChannelsSettingsClientApi, Settings } from '@/features/channels/index.ts';
import type { SecretStore } from '@/features/secrets/index.ts';
import { CompanionRefused } from './errors.ts';
import { CompanionsReaderRepository, type CompanionReads } from './reader.repository.ts';
import type { Board } from './utils/companion-db.ts';
import { tail } from './utils/log.ts';
import {
  checked,
  connectionOf,
  stateOf,
  withoutWorkspaceModes,
  WORKSPACE_CHOICES,
  type AppLink,
  type Companion,
  type Setting,
  type State,
  type TemplateUpdate,
} from './utils/view.ts';

export interface HubCompanionsOptions {
  root: string; // <data>/companions
  cluster: () => ClusterJson;
  agentsDir: string;
  secrets: SecretStore;
  channelSettings: ChannelsSettingsClientApi;
  rendered: string; // agentctl's rendered folder
  // changes a companion's settings through its API (the only way they are written); -> their new version
  patchSettings: (name: string, change: SettingsPatch) => Promise<number | 'changed'>;
}

export interface HubCompanionsApi {
  readonly root: string;
  // which of its apps the owner made home, and which they turned off (the channels service's, as last asked)
  readonly settingsOf: (name: string) => Settings;
  readonly folder: (name: string) => string;
  readonly db: (name: string) => CompanionReads;
  readonly apps: (name: string) => string[];
  readonly heartbeat: (name: string) => Heartbeat;
  // the launcher's status.json in the agent's workspace (state, last error), or {}
  readonly status: (name: string) => RunnerStatus;
  // the last template update agentctl applied (its one record, companions-template.json, by companion), or {}
  readonly templateUpdate: (name: string) => TemplateUpdate;
  // every app it runs on (agentctl's list), each in its channel state
  readonly appLinks: (name: string, heartbeat: Heartbeat, runner: RunnerStatus) => AppLink[];
  // what the companion's files say; list screens read it without `detail`: its tasks without their ledger items and
  // conversation, the bulk of the database
  readonly companion: (name: string, detail?: boolean) => Companion;
  readonly url: (name: string) => string;
  // [(field, current value)] from settings-schema.json and the companion's settings table, without what its chat apps
  // can't do
  readonly settings: (name: string) => Setting[];
  // validates against the schema and sends the change to the companion; the field
  readonly setSetting: (name: string, key: string, value: unknown) => Effect.Effect<Field, CompanionRefused>;
  // adds one person to a people setting, or takes them off, in the list as the companion has it now
  readonly setPerson: (
    name: string,
    key: string,
    person: string,
    on: boolean,
  ) => Effect.Effect<Field, CompanionRefused>;
  // [{id, name, member}] the companion offers for asks, or undefined when it takes no asks
  readonly channels: (name: string) => Heartbeat['channels'];
  // (end of the companion's log, mtime); ('', 0) before it ever ran
  readonly logTail: (name: string) => { text: string; at: number };
  // sets one of the companion's own secrets (created when missing); false if unchanged
  readonly saveSecret: (name: string, file: string, value: string) => Effect.Effect<boolean, CompanionRefused>;
  // gives one WhatsApp person access, or takes it back, in the one `access` setting
  readonly setWhatsappAccess: (name: string, person: string, on: boolean) => Effect.Effect<void, CompanionRefused>;
}

export class CompanionsHubService extends Context.Service<CompanionsHubService, HubCompanionsApi>()(
  'agentlab/companions/CompanionsHubService',
) {
  static make(opts: HubCompanionsOptions) {
    return Effect.gen(function* make() {
      const reader = yield* CompanionsReaderRepository;
      const { root, cluster, agentsDir, secrets, channelSettings, rendered } = opts;
      const folder = (name: string): string => join(root, name);
      const appsOf = (name: string): string[] => apps(cluster(), name);
      const settingsOf = (name: string): Settings => channelSettings.read(name, appsOf(name));
      const heartbeat = (name: string): Heartbeat => readObject(join(folder(name), 'heartbeat.json'));
      const workspaceOf = (name: string): string => {
        const c = cluster();
        return join(agentDir(c, agentsDir, companions(c).get(name) ?? ''), 'workspace', '.companion', name);
      };
      const status = (name: string): RunnerStatus => readObject(join(workspaceOf(name), 'status.json'));
      const url = (name: string): string => `/agents/${companions(cluster()).get(name) ?? ''}/${name}`;

      const templateUpdate = (name: string): TemplateUpdate => {
        const r = asRecord(readObject(join(rendered, 'companions-template.json'))[name]);
        if (!Object.keys(r).length) return {};
        const s = (k: string): string => (typeof r[k] === 'string' ? r[k] : '');
        return {
          state: s('result'),
          detail: s('detail'),
          from: s('template_from'),
          to: s('template_to'),
          at: s('at'),
        };
      };

      // paused when the owner turned it off (before the restart lands too), else the channels service's word on the
      // channel while the companion runs; else what the secrets, runner and heartbeat say
      const appLinks = (name: string, hb: Heartbeat, runner: RunnerStatus) => {
        const conns = hb.connections ?? {};
        const running = stateOf(hb) !== 'offline' && runner.state !== 'not configured';
        const chosen = settingsOf(name);
        const table = Object.values(featureTable(displayName(cluster(), name), name));
        return appsOf(name).map((a) => {
          const channel = channelSettings.status(name, a);
          const row = channel && channel.state !== 'unconfigured' ? connectionOf(channel) : undefined;
          const values = channelSettings.features(name, a);
          const link: AppLink = {
            id: a,
            name: APPS[a] ?? a,
            connected: conns[a] ?? null,
            state: 'connecting',
            detail: '',
            since: null,
            link: '',
            home: a === chosen.home,
            paused: chosen.paused.includes(a),
            features: table
              .filter((f) => channel?.features.includes(f.key))
              .map((f) => ({ ...f, value: normalise(f, values[f.key] ?? f.default)[0] })),
          };
          const missing = secrets.missingRequired(name, a);
          if (link.paused) {
            link.state = 'paused';
            link.since = channel?.state === 'paused' ? (row?.since ?? null) : null; // kept from when it was paused
          } else if (running && row) {
            link.state = row.state;
            link.detail = row.detail;
            link.since = row.since;
            link.link = row.link;
          } else if (missing.length) {
            link.state = 'unconfigured';
            link.detail = `missing ${missing.join(', ')}`;
          } else if (!running) {
            link.state = 'offline';
            link.detail = runner.error || 'the companion is not running';
            link.since = hb.at ?? null;
          } else if (conns[a] !== undefined) {
            link.state = conns[a] ? 'live' : 'offline';
          }
          return link;
        });
      };

      const companion = (name: string, detail = false): Companion => {
        const c = cluster();
        const hb = heartbeat(name);
        const board: Board = reader.open(folder(name)).board(detail);
        const runner = status(name);
        const state: State = runner.state === 'not configured' ? 'unconfigured' : stateOf(hb);
        const owner = companions(c).get(name);
        return {
          name,
          app: app(c, name),
          app_name: APPS[app(c, name)] ?? '',
          apps: appLinks(name, hb, runner),
          profile: owner ?? String(hb.agent ?? ''),
          display: displayName(c, name),
          url: url(name),
          problem: runner.error ?? '',
          heartbeat: hb,
          state,
          tasks: board.tasks,
          task_count: board.taskCount,
          asks: board.decisions.filter((d) => !d.task).length,
          decisions: board.decisions,
          events: board.events,
          vacation: board.vacation,
          sent: board.sent,
          polls: board.polls,
          pulls: board.pulls,
          template_update: templateUpdate(name),
        };
      };

      const settings = (name: string): Setting[] => {
        const raw: unknown = readJson(join(folder(name), 'settings-schema.json'), []);
        let schema = (Array.isArray(raw) ? raw : []) as Field[];
        const current = reader.open(folder(name)).settings().values;
        if (!appsOf(name).some((a) => adapter(a).workspace)) {
          // with a workspace app among its apps, its owner-acting modes work there
          schema = schema.map(withoutWorkspaceModes);
          schema = schema.filter((f) => !(Object.hasOwn(WORKSPACE_CHOICES, f.key) && (f.options ?? []).length < 2));
        }
        return schema.map((f) => [f, Object.hasOwn(current, f.key) ? current[f.key] : f.default]);
      };

      // The setting's field, for a companion the cluster has; refused otherwise.
      const fieldOf = (name: string, key: string): Effect.Effect<Field, CompanionRefused> =>
        Effect.gen(function* fielding() {
          if (!companions(cluster()).has(name)) return yield* Effect.fail(CompanionRefused.of('Unknown companion.'));
          const field = settings(name).find(([f]) => f.key === key)?.[0];
          if (!field) return yield* Effect.fail(CompanionRefused.of('Unknown setting.'));
          return field;
        });

      // The settings rule refuses a value that is not one of the field's, with its reason; the companion checks it again.
      const send = (name: string, field: Field, value: (current: unknown) => unknown, tries = 1) =>
        Effect.tryPromise({
          try: async () => {
            for (let attempt = 1; attempt <= tries; attempt += 1) {
              const { values, version } = reader.open(folder(name)).settings();
              const kept = checked(field, value(values[field.key]), APPS[app(cluster(), name)] ?? 'Slack');
              const done = await opts.patchSettings(name, {
                values: { [field.key]: kept },
                by: 'hub',
                ifVersion: version,
              });
              if (done !== 'changed') return;
            }
            return 'changed' as const;
          },
          catch: (error) => CompanionRefused.of(errorText(error)),
        }).pipe(
          Effect.flatMap((left) =>
            left === 'changed'
              ? Effect.fail(CompanionRefused.of('The settings changed meanwhile; try again.'))
              : Effect.void,
          ),
        );

      const setSetting = (name: string, key: string, value: unknown): Effect.Effect<Field, CompanionRefused> =>
        Effect.gen(function* setting() {
          const field = yield* fieldOf(name, key);
          yield* send(name, field, () => value);
          return field;
        });

      // the companion changes it too (the owner's "/allow" on WhatsApp), so a page shown before brings no one back and
      // drops no one it didn't show: the person is added to or taken off the list as the companion has it now, and tried
      // again over its newer version if it changed meanwhile
      const setPerson = (
        name: string,
        key: string,
        person: string,
        on: boolean,
      ): Effect.Effect<Field, CompanionRefused> =>
        Effect.gen(function* setting() {
          const field = yield* fieldOf(name, key);
          const people = (stored: unknown): unknown[] =>
            Array.isArray(stored) ? stored.filter((p: unknown) => p !== person) : [];
          yield* send(name, field, (stored) => (on ? [...people(stored), person] : people(stored)), 3);
          return field;
        });

      const api: HubCompanionsApi = {
        root,
        settingsOf,
        folder,
        db: (name) => reader.open(folder(name)),
        apps: appsOf,
        heartbeat,
        status,
        templateUpdate,
        appLinks,
        companion,
        url,
        settings,
        setSetting,
        setPerson,
        channels: (name) => heartbeat(name).channels,
        logTail: (name) => tail(join(workspaceOf(name), 'logs', 'companion.log')),
        saveSecret: (name, file, value) =>
          Effect.gen(function* savingSecret() {
            const path = `companions/${name}/${file}`;
            if (!Object.hasOwn(secrets.secretsMap(), path))
              return yield* Effect.fail(CompanionRefused.of('Not one of its secrets.'));
            const exists = secrets.all().some((s) => s.name === path);
            return secrets.save(path, value, !exists);
          }),
        setWhatsappAccess: (name, person, on) =>
          Effect.gen(function* allowing() {
            if (!appsOf(name).some((a) => adapter(a).byNumber))
              return yield* Effect.fail(CompanionRefused.of(`${displayName(cluster(), name)} is not on WhatsApp.`));
            if (!isPersonJid(person)) return yield* Effect.fail(CompanionRefused.of('That is not a WhatsApp person.'));
            yield* setPerson(name, 'access', person, on);
          }),
      };
      return api;
    });
  }

  static layer(opts: HubCompanionsOptions): Layer.Layer<CompanionsHubService, never, CompanionsReaderRepository> {
    return Layer.effect(this, this.make(opts));
  }
}
