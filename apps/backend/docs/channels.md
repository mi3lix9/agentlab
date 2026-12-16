# Channels

A person's chat-app connections as a service of their own: each **channel** is one connection to one app account (a
Slack app install, a Telegram or Discord bot, a WhatsApp device through GOWA), run by an actor with its lifecycle
machine, and serves the companions **attached** to it. agentctl renders and starts one per person with a channel; a
companion talks to its chat apps only through it.

- **Adapters**: each app's transport comes from `@agentlab/platform/chat` (loaded by id from the registry in
  `@agentlab/core/chat-apps`), built from a context this service makes: the channel's secrets folder, its rows in
  `channels.db`, and default handling made from its attachments. The adapters stay in `@agentlab/platform/chat`: the companion uses its Slack transport, the remote transport and the text helpers too, and its tests drive all four adapters with fakes.
- **Lifecycle** (`src/features/channels/machine.ts`): `unconfigured → connecting → live`, `pairing`, `offline` (retry n of 8, backoff to
  5 min), `failed` (typed reason), `paused`, `removing → removed`. An illegal move throws; the snapshot is persisted.
- **Inbound**: what a channel hears is routed to one attached companion (the thread's owner, then a trigger word or
  name, then the channel's default for a DM or bare mention, else nobody) and queued on `channel-in.<companion>` with
  job id `<channel>.<conversation>.<event ts>`, so a re-delivery never queues twice.
- **Outbound**: a companion's sends on `channel-out.<channel>` (job id `<companion>.<key>`, one at a time); its
  `beforeSend` and `render` hooks run, then the safety floor (`utils/floor.ts`), which nothing can loosen.
- **Hooks** (`utils/hooks.ts`): a companion may take over `canGiveWork`, `isTriggered`, `route`, `onInbound`, `render`
  and `beforeSend` by serving `@agentlab/core/channels` `hooks` at its attachment's URL; a slow, failing or
  wrong-version hook counts as not there and the default decides.
- **Settings**: which of a companion's apps is its home, which the owner turned off and the values of its features
  (errands, topics, the word that calls it and the rest) live on each attachment (`home`, `paused`, the
  `attachment_features` table), and the service's rules decide what is allowed (`@agentlab/core/channel-settings`,
  which the hub's tests' fake service shares). A feature value is set for the companion's attachments on every channel
  of that app. The hub reads them (`GET /api/channels/settings`, a companion's key its own) and changes them
  (`POST /api/channels/setting`); the companion asks at start and is told of each change as a `setting` event. The
  hub shows where each channel stands from `GET /api/channels` (its state, detail, since, workspace address and the
  features its transport offers); the companion keeps no copy of either. An older hub's `channel_settings` and
  `channel_features` in a companion's `config.db` are handed to the service once (only what it does not hold), then
  dropped, a copy kept in `.pre-channels-v2` and `.pre-channels-features`.
- **Storage** (`channels.db`, Drizzle, `drizzle/`): channels, attachments (with their trigger words, access and feature values), policies,
  threads, contacts, the adapters' store, WhatsApp links and the watch buttons, in tables with foreign keys that
  cascade (a channel or attachment the cluster drops takes everything on it), times in milliseconds. Starting on an
  older database converts it once, a copy kept in `backups/` first; what pointed at nothing is logged and left out.
- **API** (`src/features/channels/controller.ts`, :8794): `GET /api/channels`, `GET /api/channels/settings`,
  `POST /api/channels/query` and `/policy` (a companion's key, through channels it is attached to),
  `POST /api/channels/apply`, `/setting`, `/link` and `/control` (the control key). Attachments that collide on one
  channel (a trigger word for two companions, two defaults) are refused whole. GOWA's webhook (`/whatsapp/<channel>`,
  :8791, on each WhatsApp channel's own network) goes through the same controller.

Env: `CHANNELS_DATA` (/data: channels.db, files/, spool/), `CHANNELS_SECRETS` (/secrets/<channel id>/),
`CHANNELS_KEYS` (/keys: control.key, companions/<name>.key), `AGENTLAB_QUEUE` (the person's Valkey socket).

## Secrets (`<data>/secrets/channels/<channel id>/`, mounted read-only at `/secrets/<channel id>/`)

Set with the agent's `channel secret` or on the hub's Channels page; a channel
reconnects when one changes. The file names are its app's (the registry in `@agentlab/core/chat-apps`):

| File                                           |                                                                                                                                                                                                                                                                                                                                |
| ---------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------ |
| `owner.txt`                                    | The owner's Slack user id (`U…`).                                                                                                                                                                                                                                                                                              |
| `bot-token.txt`                                | Bot token (`xoxb-…`).                                                                                                                                                                                                                                                                                                          |
| `app-token.txt`                                | App-level token with `connections:write` (`xapp-…`), for Socket Mode.                                                                                                                                                                                                                                                          |
| `user-token.txt`                               | The owner's user token (`xoxp-…`), read-only scopes. Optional: without it, tags in the owner's own DMs and team mode don't work. Vacation mode also needs its `search:read` scope (reinstall the app from the manifest to get it).                                                                                             |
| `discord-owner.txt`, `discord-bot-token.txt`   | On Discord: the owner's user id (a snowflake, kept raw here) and the bot's token from the Developer Portal.                                                                                                                                                                                                                    |
| `telegram-owner.txt`, `telegram-bot-token.txt` | On Telegram: the owner's numeric user id and the bot's token from @BotFather.                                                                                                                                                                                                                                                  |
| `whatsapp-gowa.env`                            | On WhatsApp: written by agentctl, never by a person: `APP_BASIC_AUTH=channels:<random>` (the service's password with the channel's bridge) and `WHATSAPP_WEBHOOK_SECRET=<random>` (the key the bridge signs its webhook with). The bridge reads the same file as its `.env`. No owner file: the account linked is the owner's. |
