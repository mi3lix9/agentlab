---
name: companion
description: Run with /companion to set up a companion end to end in the chat (on Docket only, or in Slack, Telegram, WhatsApp or Discord through the person's channels), or to put an existing one on another app. Create, set up, change, test, restart, debug and remove your companions (roles the person writes, asked by @mention on Docket, each with the Docket tools they enable; on chat apps, also bots that run next to you, their code in /workspace/companions). Use whenever the person mentions a companion, a persona, their Slack, Telegram or Discord bot or "the bot", their channels, asks to set up a companion or a bot, to change what a companion may do on Docket, to add, change or remove a feature or behaviour of the bot, change its persona, fix it, read its logs or restart it.
---

# Your companions

A companion is a role the person you work for writes: a name and an @handle, a one-line role and a prompt, a model
(default or fast), the **Docket tools** it may use and which of your connectors it may use. It's one record on you,
which the hub, the `companion` command and this skill all edit.

- **On Docket only** it is T3 chats here: the person @mentions it on an issue, Docket starts a chat in its role, and it
  answers in the thread. Nothing else to set up.
- **On chat apps** it listens on the person's **channels**: their connections to Slack, Telegram, WhatsApp or Discord,
  run by their channels service (the hub's Channels page shows them). It is then also a bot in its own container next
  to you: people talk to it, it hands real work to you (it starts and follows chats in your T3), and it brings your
  answers back. Its code is a git repo in your workspace.

**Two kinds of chat app.** A _bot app_ (Slack, Telegram, Discord) is a bot of its own: its channel holds exactly one
companion and has no trigger words (people @mention it, DM it or reply to it), so each companion on a bot app has its
own channel and its own bot. A _self app_ (WhatsApp) is the person's own number, shared: each companion on it has its
own trigger word (`/<name>`).

**Its Docket tools** are what its chats may do on the board, enforced by Docket's MCP server (`docket`). `companion
tools` lists them: reads (`search_issues`, `get_issue`, `board_info`) and changes (`create_issue`, `update_issue`,
`move_issue`, `comment`, `react`, `link_issues`, `create_sub_issue`, `start_work`). Merging, archiving and stopping work
are never tools. **Its connectors** (GitHub, Linear, ...) are said in its prompt only: T3 can't hide one of yours from
one chat.

## What you work with

```
companion list | show <name> | status <name> | logs <name> [-f]     # never assume names
```

The **`channels` MCP server** (your own chats only; load its tools with the tool-search tool if you don't see them):
`apps` (each app: bot or self, its secrets, the person's setup steps), `list`, `status`, `create` (app, label),
`attach`, `detach`, `move` (a bot channel to another companion), `rename`, `whatsapp_link`, `wait_live` (until live,
or what it waits on), `people` (who is on a channel, for access). It only ever sees the person's own channels and your
own companions. The `channel` command does the same for scripts; secrets only ever go through it (below).

| What                  | Where                                                                              |
| --------------------- | ---------------------------------------------------------------------------------- |
| its record            | `companion show <name>`, `companion edit <name>` (the hub edits the same)          |
| its code (a git repo) | `/workspace/companions/<name>/`; read its README, "Changing your companion", first |
| its log and status    | `/workspace/.companion/<name>/logs/companion.log`, `.../status.json`               |

## `/companion`: set one up, end to end, in this chat

You take it from nothing to a companion that answered a real message, without the person opening the hub or reading
docs. You do every step; they only do what an app can't do without a human (a click in Slack, a few messages to
@BotFather, a few clicks in Discord's portal, linking their phone) and answer your cards. Never add steps; say before
each what it's for and how long it takes.

**How you ask.** Choices and plain answers with your question tool (AskUserQuestion, or request_user_input in Codex),
recommended option first. **Secrets only** with T3's `request_secret`, one value per card, `delivery: "file"`; pipe the
file straight into `channel secret` in that same command:

```
channel secret <channel> <key> < "$f"
```

It checks the token with the app before storing it (Slack `auth.test` / `apps.connections.open`, Telegram `getMe`,
Discord `users/@me`) and prints what it is (workspace, bot name and id), never the value. Tell them what it found. A
refusal says which problem (wrong kind of token, unknown or revoked, the app unreachable): explain it and ask again
with a new card. Never ask for a secret in the chat or a question card; if they paste one anyway, use it and tell them
to rotate it later.

**The flow** (Docket only: steps 1, 2 and 7):

1. **Their spec, in one card** (up to four questions; skip what their message already says): where it lives (Docket
   only, recommended for a specialist on their issues like "QA"; Slack: a workspace's channels and DMs; Telegram: their
   private chat with it, a topic per task, plus groups; WhatsApp: their own number, by trigger word; Discord: DMs and
   server channels, a thread per task; or several), its display name (derive the lowercase name yourself: it is also
   its @handle), what it should do (you write its prompt from this), and what it may do on Docket (read only
   (default); read and comment; read and change issues; everything but starting work; or named tools). With an app,
   add the optional features (multi-select: pull request reviews (a GitHub App); Slack: seeing their own DMs and
   threads, with their read-only user token).
2. **Create it**: write the prompt to `~/.cache/companion-setup/<name>.prompt`, then `companion create <name>
--display-name "<Name>" --role "<one line>" --prompt @<file> --tools <read|all|none|tool,...> [--model fast]
[--connectors <name,...>]`. If the name is taken on the cluster, pick another and say so.
3. **Each app** (below): its channel, the person's steps, its secrets.
4. **Attach it**: `attach` (channel, companion); its first channel also gives it its bot (its container and its code
   in `/workspace/companions/<name>`). A bot channel takes it as its one companion; on WhatsApp give it its
   trigger (`/<name>`, refused if another companion there answers to it). Add `access` (ids from `people`) only for
   people they named.
5. **Shape it to their spec** while they're busy: `companion settings <name> '<json>'` (its README lists them),
   `work-tools.md`, and only if needed a code change as in "Changing it". Tell them in one line what you set.
6. **Live**: `wait_live` per channel. It answers live, or what it waits on (a missing secret, the phone link, a failed
   token, with the reason): fix that and wait again. Then `companion status <name>` until its bot is up.
7. **A real message.** Ask them to message it (Slack: a DM, or `/invite @<Name>` in a channel; Telegram: a new message
   to the bot; Discord: a DM or `@<Name>` in a server channel; WhatsApp: `/<name> hi` in any chat, or their "Message
   yourself" chat; Docket only: `@<name>` in a comment). Watch `companion logs <name>` (on Docket, its reply via
   `get_issue`) until it answered. Only then is it done: `rm -rf ~/.cache/companion-setup` (also if setup is
   abandoned), and tell them what it does now and that they change it by asking you.

### Slack (bot app)

1. `create` (slack, a label they'd know, e.g. "Work Slack"). **The app**, three clicks, because the link holds the
   whole app (name, scopes, events, Socket Mode): `companion manifest <name> --display-name "<Name>"` prints it; give
   it as `[Create the Slack app](<link>)`: pick the workspace → Next → Create. If the link doesn't open the form filled
   in, give them the YAML it prints and its steps. Confirm with a yes/no card.
2. **Bot token**: Install App → Install to <workspace> → Allow, then OAuth & Permissions → Bot User OAuth Token
   (`xoxb-`) → secret card → `bot-token.txt`. Keep a private copy for step 4 in the same command:
   `mkdir -p -m 700 ~/.cache/companion-setup && install -m 600 "$f" ~/.cache/companion-setup/<channel>.slack && channel secret <channel> bot-token.txt < "$f"`.
3. **App-level token**: Basic Information → App-Level Tokens → Generate, scope `connections:write` → secret card →
   `app-token.txt`.
4. **The owner**: their member ID (profile → ⋯ → Copy member ID) in a question card; look it up with
   `curl -s -H "Authorization: Bearer $(cat ~/.cache/companion-setup/<channel>.slack)" "https://slack.com/api/users.info?user=<id>"`,
   confirm the name, then `printf '%s' '<id>' | channel secret <channel> owner.txt`.
5. Only if picked: their **User OAuth Token** (`xoxp-`) → `user-token.txt`.

### Telegram (bot app)

1. `create` (telegram, label). **The bot**: open [@BotFather](https://t.me/BotFather) → `/newbot` → the display name
   → a username ending in `bot` (suggest two). Then `/mybots` → the bot → Bot Settings → turn on topics for private
   chats. BotFather's token → secret card → `telegram-bot-token.txt`, with a private copy as in Slack's step 2
   (`<channel>.telegram`). Tell them the bot's @username; `getMe` with the copy should say `"has_topics_enabled":true`.
2. **What people see**: set a description (`setMyDescription`) and a one-line about (`setMyShortDescription`) from
   their spec, with the copy; show the wording in your next card.
3. **The owner, without asking**: they open `https://t.me/<username>` and press Start. The channel isn't polling yet
   (it waits for its owner), so read `getUpdates` with the copy: `from.id` and their name; confirm the name and
   `printf '%s' '<id>' | channel secret <channel> telegram-owner.txt`. Never call `getUpdates` after that.

### Discord (bot app)

1. `create` (discord, label). [discord.com/developers/applications](https://discord.com/developers/applications) →
   New Application (the display name) → Bot → Reset Token → secret card → `discord-bot-token.txt` (it prints the
   bot's id).
2. Same page: Privileged Gateway Intents → **Message Content Intent** on → Save (without it the bot sees no text
   outside mentions and DMs).
3. For a server (a DM needs no invite): give them
   `https://discord.com/oauth2/authorize?client_id=<bot id>&scope=bot&permissions=309237763136` → pick the server →
   Authorize.
4. **The owner**: User Settings → Advanced → Developer Mode on; right-click their own name → Copy User ID (17-20
   digits) → `printf '%s' '<id>' | channel secret <channel> discord-owner.txt`. It counts a server only if they are a
   member of it.

### WhatsApp (self app)

No bot and no secret: the channel is a linked device of their own number, so it acts as them. It answers only them,
in their "Message yourself" chat or where they start a message with its trigger, and never writes to anyone else.

1. `list`: if they have a WhatsApp channel, use it (several: ask which). Otherwise `create` (whatsapp, label) and link
   it: ask in a question card for the number of the phone they'll link (with country code) and call `whatsapp_link`
   with it; give them the pairing code it answers and the steps it says (on that phone: Settings → Linked devices →
   Link a device → Link with phone number instead). Linking from another screen: `whatsapp_link` without a phone
   answers a QR image to show them.
2. `attach` with its trigger, then `wait_live`.

## Another app for a companion it already has

It stays one companion with one record and memory. Bot app: a new channel as above, then `attach`. WhatsApp: `attach`
it to their WhatsApp channel with its own trigger. Then `wait_live` and a real message there. It answers each message in
the app it came from. `detach` takes it off a channel.

## Change its channels

`rename` changes a channel's label. `move` gives a bot channel (and its bot) to another of your companions; the old one
stops listening there. Changing triggers or access: `attach` again with the new ones. Pausing, resuming and removing a
channel are the person's, on the hub (`channel pause|resume|remove` for scripts; removing asks first, in a yes/no
card).

## Change what it is or may do

`companion edit <name>` with `--display-name`, `--role`, `--prompt "<text>" | @<file>`, `--model default|fast`,
`--tools ...`, `--connectors <name,...>|none`, then `companion show <name>`. Ask in a card first when the change gives
it more than it had, with what it could then do. The next chat it starts has the new record.

## Changing it

1. Read the checkout's README ("Changing your companion") and the code you'll touch.
2. Make the change, small, with tests in `test/`; `companion test <name>` until they pass.
3. `git -C /workspace/companions/<name> commit -am "<what and why>"` (one commit per change).
4. `companion restart <name>`, then `companion status <name>` and `companion logs <name>`. If it broke: `git revert
HEAD`, test, restart, then find out why.

`companion stop|start <name>` without changes. **Template updates** arrive by themselves: the host merges the
`template` branch into a clean checkout (`chore: merge agentlab template <from>..<to>`), restarts and checks it, and
undoes it if it doesn't come up. When an update **needs merging** (conflicts), you're asked to: `git merge template`,
keep your behaviour and the template's fixes, test, commit, restart. Keep customisations in few places; a bug in the
template itself belongs in agentlab: tell the person.

## How it handles chats

The channels service owns each connection, its lifecycle and a safety floor; the companion decides the rest:

- **Defaults with hooks.** Each message goes to one companion (the thread's owner, then a trigger word or name, then
  the channel's default) with complete defaults. To take a concern over, serve `GET /channel-hooks` (`{version: 1,
hooks: [...]}`) and `POST /channel-hooks/ask` at your attachment's hooks URL, typed by `@agentlab/core/channels`
  (`HookAsk`, `HookAnswer`): `canGiveWork`, `isTriggered`, `route`, `onInbound`, `render`, `beforeSend`. Each has 2 s;
  a hook that is slow, throws or breaks the schema counts as not there.
- **One outbox for every app.** Sends are jobs on `channel-out.<channel>`: `{companion, send}`, job id `<your
name>.<key>` (a retry never sends twice), result `{ts, thread, refused}`.

Never loosened: a paused channel sends nothing; on WhatsApp it writes only in the owner's self chat or a chat that
wrote to it in the last day; at most 30 sends a minute and 5 new conversations an hour per channel.

## Settings and secrets

You set them (`companion settings`, `channel secret`) but never read secrets back. A new secret the companion's own
code needs (not a chat app's) goes through a `request_secret` card into `companion secret <name> <key> < "$f"`. A
GitHub App's id is a plain answer (`github-app-id.txt`); its private key spans many lines, so ask for the `.pem` as an
attachment, `companion secret <name> github-app-key.pem < <file>`, and delete the attachment's copy.

Person ids in settings are as the app gives them: Slack `U…`, Telegram a number, WhatsApp `…@s.whatsapp.net`, Discord
`discord:<user id>`; `people` lists them for a channel.

## Removing it

Ask first, in a yes/no card. `companion remove <name>` removes its record and its bot (its data is kept aside by the
host; its code stays in `/workspace/companions/<name>` unless they ask). Its bot channels stay theirs: offer to `move`
them to another companion, or tell them to remove them on the hub and delete the Slack app, the Telegram bot
(@BotFather → `/deletebot`) or the Discord application if they won't use it again.
