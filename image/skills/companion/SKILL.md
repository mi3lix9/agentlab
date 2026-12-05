---
name: companion
description: Run with /companion to set up a companion end to end in the chat (on Docket only, or in Slack, Telegram, WhatsApp or Discord), or to put an existing one on another app. Create, set up, change, test, restart, debug and remove your companions (roles the person writes, asked by @mention on Docket, each with the Docket tools they enable; with apps, also bots that run next to you, their code in /workspace/companions). Use whenever the person mentions a companion, a persona, their Slack, Telegram or Discord bot or "the bot", asks to set up a companion, a Slack, Telegram or Discord bot, to change what a companion may do on Docket, to add, change or remove a feature or behaviour of the bot, change its persona, fix it, read its logs or restart it.
---

# Your companions

A companion is a role the person you work for writes: a name and an @handle, a one-line role and a prompt, a model
(default or fast), the **Docket tools** it may use, which of your connectors it may use, and, optionally, chat apps
(Slack, Telegram, WhatsApp, Discord). It's one record on you, which the hub, the `companion` command and this skill all edit.

- **Without apps** it is only T3 chats here: the person @mentions it on an issue in Docket, Docket starts a chat in
  its role, and it answers in the thread. Nothing else to set up: no bot, no container, no secrets.
- **With apps** it is also a bot in its own container next to you, their partner in those chat apps. People talk to
  it, it hands real work to you (it starts and follows chats in your T3 through the companion bridge), and it brings
  your answers back to the chat. Its code is a git repo in your workspace. You have no network path to the host or to
  the companion's container; the command works through request files the host answers.

**Its Docket tools** are what its chats may do on the board, enforced by Docket's MCP server (`docket`): a chat Docket
started for a companion is offered only that companion's tools, and a call of any other is refused. `companion tools`
lists them: reads (`search_issues`, `get_issue`, `board_info`) and changes (`create_issue`, `update_issue`,
`move_issue`, `comment`, `react`, `link_issues`, `create_sub_issue`, `start_work`). Each turns on MCP tools named as
Linear's are (`search_issues` gives `list_issues` and `list_my_issues`; `get_issue` gives `get_issue`, which returns the
whole issue, and `list_comments`; `board_info` gives `list_boards`, `list_statuses` and the other lists; `comment` gives
`create_comment` and `resolve_thread`; `link_issues` gives `add_relation` and `remove_relation`; `move_issue` gives status changes and
`move_to_board`). Merging, archiving and stopping work are never tools. Your own chats get the set the person chose for you, on the hub. **Its connectors** (GitHub,
Linear, Sentry, ...) are said in its prompt only: T3 can't hide one of your connectors from one chat.

## Find out what you have

Never assume names:

```
companion list                 # your companions: those with a bot, how each is doing; those without, their tools
companion show <name>          # its record: role, prompt, model, tools, connectors, apps
companion status <name>        # a bot's heartbeat, version, last error
```

## Where things are

| What | Where |
|---|---|
| its record (role, prompt, model, tools) | kept by your Accounts app: `companion show <name>`, `companion edit <name>` (the hub edits the same) |
| its code (a git repo), with apps | `/workspace/companions/<name>/` |
| how to change it | `/workspace/companions/<name>/README.md`, section "Changing your companion" (read it first) |
| its log | `/workspace/.companion/<name>/logs/companion.log` (`companion logs <name>`, `-f` to follow) |
| its status | `/workspace/.companion/<name>/status.json` (`companion status <name>`) |
| template updates | the `template` branch (merged in for you; see below) |

## `/companion`: set one up, end to end, in this chat

When the person types `/companion` (or asks for a companion, a persona, a Slack, Telegram or Discord bot) and has none
yet, or wants another, you take it from nothing to a companion that answered a real message, without them opening the
hub or reading docs. You do every step yourself; they only do the few things an app can't do without a human (a click
in Slack, a few messages to @BotFather, a few clicks in Discord's developer portal) and answer your cards. Keep the number of their steps as low as below, never
add any, and say before each one what it's for and roughly how long it takes.

**How you ask.** Everything goes through cards, which reach them in T3 and as a phone push:
- *Choices and plain answers* with your question tool (AskUserQuestion, or request_user_input in Codex), as options
  with your recommended default first.
- *Secrets only* with T3's `request_secret` (load it with the tool-search tool if you don't have it): a private card
  they type into; you never see the value and it never lands in this chat's history. Ask for one value per card and
  take it with `delivery: "file"`: you get a file readable only in the command you run it in, so check it and store it
  in that one command (below). Never ask for a secret in the chat or in a question card, and if they paste one in the
  chat anyway, use it, then tell them to rotate it later.

**The flow** (the app's own steps follow; with no app it ends at step 2, then step 6 on Docket):
1. **Their spec, in one card.** Ask everything up front in a single question card (up to four questions), so the rest
   runs without interruptions: where it lives (Docket only, recommended when they want a specialist on their issues
   like "QA" or "Release": no bot and nothing to set up; Slack: a workspace's channels and DMs, can act for them with
   their own read-only token; Telegram: their private chat with it, a topic per task, plus groups; WhatsApp: their own
   number; Discord: their DM with it and the server channels it joins, a thread per task; or several, one companion answering each message in the app it came from; an app can be added later), its
   name (the display name people tag; derive the short lowercase name yourself: it is also its @handle), what it
   should do for them (free text: its role, what kinds of work, tone: you write its prompt from this), and what it
   may do on Docket (options: read only (default); read and comment; read and change issues (`update_issue`,
   `move_issue`, `create_sub_issue`, `link_issues`, `comment`); everything but starting work; or let them name tools).
   Only with an app, add the optional features (multi-select: pull request reviews (a GitHub App); Slack only: seeing
   their own DMs and threads (their read-only user token)). If what they want is clear from their message, don't ask
   it again.
   Answering without a tag (auto-reply) is not yours to set up: an admin turns it on in `cluster.toml` `[auto_reply]`
   (the companion's README, "Auto-reply"), then the owner picks channels on the hub card.
2. **Create it**: `companion create <name> --display-name "<Name>" --role "<one line>" --prompt @<file>
   --tools <read|all|none|tool,tool,...> [--model fast]`, plus `--app slack [--app telegram|whatsapp|discord]` when it has apps (the
   first is its home app: where what belongs to no conversation, like hub asks, reaches them). Write the prompt to a
   file first (in `~/.cache/companion-setup/`), from their words: who it is, what it does, how it answers. Add
   `--connectors <name,...>` only if they asked for some (`companion tools` lists yours). If the host refuses (the
   name is taken elsewhere on the cluster), pick another yourself and tell them. **No app:** tell them in one line it
   is ready, then go to step 6.
3. **Each app's steps** (below): the bot itself, its tokens, and who the owner is.
4. **Shape it to their spec** while they're busy in Slack, Telegram or Discord: settings (`companion settings <name> '<json>'`;
   the README lists them, choose from what they said), `work-tools.md` written from what they told you, and, only if
   their spec needs behaviour the template doesn't have, a change as in "Changing it" (tests, commit). Tell them in one
   line what you set.
5. **Start it**: `companion restart <name>`, then `companion status <name>` and `companion logs <name>` until it's up.
6. **A real message.** Ask them to message it (Slack: a DM, or `/invite @<Name>` in a channel; Telegram: a message
   to the bot, and add it to any group it should post in; Discord: a DM, or `@<Name>` in a server channel (it
   answers in a thread); Docket only: `@<name>` and a question in a comment on any
   issue). Watch until it arrives and the companion answers (`companion logs <name>`; on Docket, its reply in the
   thread, read with your own `get_issue` tool). Only then is it done: remove the setup copy
   (`rm -rf ~/.cache/companion-setup`) and tell them what it does now and how to change it (just ask you).

**Checking a secret as you store it** (`$f` is the file `request_secret` gave you; say what the check found, never
the value). A failed check means a wrong token type, an app not installed yet or a revoked token: say which and ask
again with a new card.
```
# Slack bot token (xoxb-): the workspace and bot name it shows go back to them; a private copy (B) for the later
# setup calls, because the card's file is only readable in this one command
B=~/.cache/companion-setup/<name>.slack; mkdir -p -m 700 "${B%/*}"
curl -s -H "Authorization: Bearer $(cat "$f")" https://slack.com/api/auth.test | tee /dev/stderr | grep -q '"ok":true' \
  && companion secret <name> bot-token.txt < "$f" && install -m 600 "$f" "$B"
# Slack app-level token (xapp-)
curl -s -X POST -H "Authorization: Bearer $(cat "$f")" https://slack.com/api/apps.connections.open | grep -q '"ok":true' \
  && companion secret <name> app-token.txt < "$f"
# Telegram bot token: its @username goes back to them; the same private copy (B) for the later setup calls
B=~/.cache/companion-setup/<name>.telegram; mkdir -p -m 700 "${B%/*}"
curl -s "https://api.telegram.org/bot$(cat "$f")/getMe" | tee /dev/stderr | grep -q '"ok":true' \
  && companion secret <name> telegram-bot-token.txt < "$f" && install -m 600 "$f" "$B"
# Discord bot token: the bot's name and id go back to them; the same private copy (B)
B=~/.cache/companion-setup/<name>.discord; mkdir -p -m 700 "${B%/*}"
curl -s -H "Authorization: Bot $(cat "$f")" https://discord.com/api/v10/users/@me | tee /dev/stderr | grep -q '"id"' \
  && companion secret <name> discord-bot-token.txt < "$f" && install -m 600 "$f" "$B"
```
The later calls read the copy, `$(cat ~/.cache/companion-setup/<name>.<app>)`, never print it, and the flow's last step
removes it: `rm -rf ~/.cache/companion-setup` (also when setup is abandoned).
Slack's read-only user token (`xoxp-`) checks with `auth.test` like the bot token and goes to `user-token.txt`. A
GitHub App's id is a plain answer (`github-app-id.txt`); its private key is a secret, but it spans many lines, so ask
for it as a `.pem` file attachment in the chat instead, store it with
`companion secret <name> github-app-key.pem < <file>`, and delete the attachment's copy.

### Slack's steps

1. **The app**, three clicks, because the link holds the whole app (name, scopes, events, Socket Mode). Give it as a
   Markdown link, `[Create the Slack app](<link from create>)`, and say what they'll see: pick the workspace → Next →
   a summary of what the bot can read and do → Create. Some chat views break a link this long: if it doesn't open the
   form filled in, run `companion manifest <name> --display-name "<Name>"` and give them its YAML in a code block with
   the steps it prints. Ask them to confirm it's created (a yes/no card).
2. **Install it and the bot token.** In the app's settings: Install App → Install to <workspace> → Allow, then OAuth &
   Permissions → copy the Bot User OAuth Token → into your secret card. Check and store it (above).
3. **The app-level token.** Basic Information → App-Level Tokens → Generate Token and Scopes, any name, scope
   `connections:write` → Generate → copy → into your secret card. Check and store it.
4. **The owner.** Their member ID (their profile → ⋯ → Copy member ID, like `U01ABCDEF`) in a question card (it isn't a
   secret). Look it up with the bot token, `curl -s -H "Authorization: Bearer $(cat ~/.cache/companion-setup/<name>.slack)"
   "https://slack.com/api/users.info?user=<id>"`, confirm the name with them, and store it:
   `printf '%s' '<id>' | companion secret <name> owner.txt`.
5. **Their read-only user token**, only if they picked it: OAuth & Permissions → User OAuth Token (`xoxp-`) → into a
   secret card; check with `auth.test`, store as `user-token.txt`.

### Telegram's steps

1. **The bot.** Give them the exact messages, so they only copy and paste: open [@BotFather](https://t.me/BotFather) →
   `/newbot` → the display name → a username ending in `bot` (suggest one, e.g. `<their-name>_<name>_bot`, and a
   second in case it's taken). Then, still in BotFather: `/mybots` → the bot → Bot Settings → turn on topics (threaded
   mode) for private chats, so each task gets a topic of its own. BotFather's answer to `/newbot` holds the token →
   into your secret card. Check and store it (above), tell them the bot's @username, and check topics took: `getMe`
   answers `"has_topics_enabled":true` (if not, walk them through that one setting again).
2. **What people see**, set by you with the token, not in BotFather: a description shown before Start
   (`setMyDescription`) and a one-line about (`setMyShortDescription`), from their spec: whose companion it is and
   what to send it. Show the wording in your next card.
3. **The owner, without asking.** Ask them to open `https://t.me/<username>` and press Start. The companion isn't
   running yet, so read it yourself with the setup copy of the token:
   `curl -s "https://api.telegram.org/bot$(cat ~/.cache/companion-setup/<name>.telegram)/getUpdates"` shows `from.id`
   and their name; confirm the name in a card and store the id as `telegram-owner.txt`. Don't call `getUpdates` once
   the companion runs: only one reader can poll a bot. Their /start was read by you, so in the flow's last step they
   send it a new message.

Telegram has no app-level or user token, so errands and team mode need Slack among its apps; on a Telegram-only
companion the `mode` setting's team and dry-run choices do nothing.

### Discord's steps

1. **The bot.** Walk them through the developer portal, one card per screen they need:
   [discord.com/developers/applications](https://discord.com/developers/applications) → New Application (the display
   name) → Bot → Reset Token → the token goes into your secret card. Check and store it (above) and tell them the
   bot's name.
2. **Message Content Intent.** Same page, Bot → Privileged Gateway Intents → turn on Message Content Intent. Without
   it the bot sees no text outside its mentions and DMs. Save changes.
3. **Add it to their server** (skip for DMs only; a DM with the bot needs no invite). Build the invite yourself from
   the bot's id (`users/@me` above): `https://discord.com/oauth2/authorize?client_id=<id>&scope=bot&permissions=<n>`
   with View Channels, Send Messages, Send Messages in Threads, Create Public Threads, Read Message History, Attach
   Files, Add Reactions and Embed Links (`permissions=309237763136`). They open it, pick the server, Authorize.
4. **The owner: they copy their own id.** Discord can't show it without a setting, so say exactly: User Settings →
   Advanced → Developer Mode on; then right-click their own name (in a server's member list or a message) → **Copy
   User ID** (17 to 20 digits) → into your secret card as `discord-owner.txt`. Check it is digits only. Unlike Telegram
   there is no /start to read it from, and never ask for their username.
5. The companion answers its owner and the people the owner allows, and counts a server only if the owner is a member
   of it; say that if they add it to a server they aren't in.

Discord has no workspace token or user token, so errands and team mode need Slack among its apps.

### WhatsApp

On WhatsApp the companion is not a bot: it becomes a linked device of the person's own number (like WhatsApp Web), so
it acts as them. It answers only them, in their "Message yourself" chat or in a chat where they start a message with
`/<name>`, and never writes to anyone else. There is nothing to create and no secret to set: agentctl runs its bridge
and writes the bridge's keys (`whatsapp-gowa.env`; never ask for it). After `companion connect <name> whatsapp` (or
`--app whatsapp`), the person links their phone themselves on the hub: the companion's page → Channels → WhatsApp →
**Show a QR code** (scan it from another screen) or **Link with a code** (on the phone itself). Say so in a card; you
can't do it for them, and only they see the code.

## Change what it is or may do

`companion edit <name>` with any of `--display-name`, `--role`, `--prompt "<text>" | @<file>`, `--model default|fast`,
`--tools read|all|none|<tool,...>`, `--connectors <name,...>|none`, then `companion show <name>`. Ask in a card when
the change gives it more than it had (a tool that changes the board, a connector), with what it could then do. The
next chat it starts has the new record; a running one keeps the tools it was listed. A bot made before records (it is
in `companion list` with "no record yet") gets its record from its first `companion edit`.

## Add a channel to a companion it already has

When the person wants their companion reachable in another app too (e.g. "put Leafy on Telegram", or "QA on Slack"),
it stays one companion with one record and one memory: `companion list`, pick it (ask in a card only if there are
several), then
1. `companion connect <name> <slack|telegram|whatsapp|discord>`: the host adds the app and prints its setup. A companion with
   no apps gets its bot here (its container and its checkout), with the same record: from then on it is also as in
   the flow's steps 3 to 6 (the app's steps, shape it, start it, a real message).
2. That app's steps above, with that app's secrets only (Slack: `bot-token.txt`, `app-token.txt`, `owner.txt`;
   Telegram: `telegram-bot-token.txt`, `telegram-owner.txt`; Discord: `discord-bot-token.txt`,
   `discord-owner.txt`), each through a `request_secret` card and checked as you
   store it. Nothing of the other app is asked again.
3. `companion restart <name>`, then a real message in the new app, watched in `companion logs <name>` as in the flow.
   Tell them: it answers each message in the app it came from and never echoes it to the other one; what concerns
   a conversation reaches them in that conversation's app.

`companion disconnect <name> <app>` takes an app off again (never its last; `companion remove` removes the companion).

## Changing it

1. Read the checkout's README ("Changing your companion") and the code you are about to touch.
2. Make the change. Keep it small; add or update tests in `test/`.
3. `companion test <name>`: runs its tests here (`bun install --frozen-lockfile`, then `bun test`). Fix until they
   pass.
4. Commit: `git -C /workspace/companions/<name> commit -am "<what and why>"` (one commit per change, so it can be
   reviewed and rolled back).
5. `companion restart <name>`: the host restarts it with your code (a restart also installs changed dependencies from `bun.lock`).
6. Check it came up: `companion status <name>` and `companion logs <name>`. A companion whose code fails to start
   stays down until it's fixed.
7. If it broke: `git revert HEAD`, `companion test <name>`, `companion restart <name>`, then find out what went wrong.

`companion stop <name>` / `companion start <name>` stop and start it without changing anything.

**Template updates arrive on their own.** When agentlab improves the companion template (fixes, security updates),
the host commits it to the checkout's `template` branch and merges that into your branch as a commit named
`chore: merge agentlab template <from>..<to>`, then restarts the companion and checks it comes up (if it doesn't, that
merge is undone). It only does this when your checkout has no uncommitted changes and the merge has no conflicts, so
your work is never touched; commit your changes to get updates. When the hub or `agentctl status` says the template
update **needs merging** (conflicts), the host starts a chat asking you to merge it: `git merge template`, resolve
each conflict keeping your behaviour and the template's fixes (where both fix the same thing, take the template's
version, so later updates merge cleanly), `companion test <name>`, commit, `companion restart <name>`, check status
and logs.

Conflicts come from editing the template's own code. Keep your customisations in as few places as you can, and when
you fix a bug in the template itself (not something you customised), tell the person: it belongs in agentlab, so
every companion gets it and the next update doesn't collide with your copy.

## Settings and secrets

You can set them (`companion settings`, `companion secret`) but never read secrets back; the person can also edit both
in their hub (their agent's page → the companion). If a change needs a new setting or secret, add code that reads it
with a clear error when it's missing, then set it yourself: a secret through a `request_secret` card, checked and
stored in one command as in the setup above.

A person id in a setting (who may use it, GitHub pairs) is written as that app gives it: Slack `U…`, Telegram a
number, WhatsApp `…@s.whatsapp.net`, and Discord always `discord:<user id>` (a bare Discord id reads as Telegram's).
Only the secret file `discord-owner.txt` holds the bare number.

## Removing it

Ask first, in a yes/no card. `companion remove <name>` removes its record (Docket no longer asks it, and its chats
lose their Docket tools) and, if it has a bot, stops it and removes it from the cluster (its data is kept aside by
the host). Its code stays in `/workspace/companions/<name>`; delete that folder only if the person asks. Also tell
them to delete the Slack app (api.slack.com → the app → "Delete App") or the Telegram bot (@BotFather → `/deletebot`) or the Discord application (developer portal → the app → Delete App)
if they won't use it again.
