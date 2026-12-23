# Companion

A chat bot that is one person's agent in Slack, Telegram, WhatsApp or Discord. It lives in that person's agent environment:
every task it takes becomes a T3 chat in their agent, and the chat's progress and answer come back to the chat thread.
Only the owner gives it work; anyone else who addresses it gets one polite refusal.

What it does:

- **Tasks.** Tag it (`@Companion fix the flaky login test`) or DM it, and it starts a T3 chat with the whole thread
  as context. Reply in the thread to continue. It shows live progress, retries when the model is busy, and splits
  big work into T3 child threads. Replies and files (screenshots, documents) go into that thread. Settings →
  "People who can tag it" lets colleagues give it work too; their sensitive steps wait for your Approve.
- **Side answers.** A status question in a task's thread ("status?", "any update?", "what's going on") or anything
  starting with `btw` is answered on the side: the agent's quick tier (through the bridge's triage) reads a
  short digest of the chat (its latest steps, workers, PRs) and replies in two sentences at most. The chat is never
  messaged or interrupted.
- **Standard first, the default model when it asks.** Every new task starts its chat on the owner's tier for Leafy's
  tasks (standard unless changed under Token efficiency mode in the hub; with the mode off, the agent's default model);
  nothing sizes the ask up front, and a PR review is sized first (below). A chat on the standard tier that finds the work
  bigger writes `{"type": "escalate", "why": "..."}` to its outbox: the same chat switches to the default model
  (`/api/t3/escalate`) and carries on, once, with its whole conversation; the reason is in the run's log.
- **Answered where it was asked.** Every message is answered in the thread it was written in: its side answer, the
  "queued" note, the thinking line and what the agent sends back to the thread. Each turn records its `place` (`thread` or
  `case`); the one exception is a colleague's turn in a private case, where what it sends "to the owner" is yours. The thinking line knows
  where it was posted and is edited there; when a newer message moves the turn, the line moves with it. An edit that
  adds the companion's tag to a message counts as a new message.
- **What you type in T3 is answered in T3.** Before anything from an outbox goes out, T3 is asked who wrote last in the
  chat (never the turn's record, which can still hold the chat app's last turn). When it was you, what others would read
  goes at once only if the item quotes the words of yours that ask for it (`"asked"`, checked against what you typed);
  without them it waits for your yes in your private chat and in Needs you. Ask, there or in the chat app, and it deletes a
  message it sent (`{"type": "delete", "id": "..."}`), its files too.
- **Where a chat starts.** Every new T3 chat is routed by `src/projects.ts`: only work projects (the codebases) are
  ever chosen, never a companion's own folder (`/workspace/companions/<name>`), so its own name in an ask leads
  nowhere. Each route says why (`named`, `channel`, `thread`, `topic`, `default`; `repo` or `checkout` for reviews),
  and the hub's Cases tab shows it under each case.
- **Cases.** Every conversation someone else has with it (a colleague's DM or tag, the requests channel, an errand,
  a review they asked for once they talk in it) is a case you follow from two threads in your DM. 📋 _the copy_ is
  their conversation exactly as it is (who said what, files, edits), and nothing else; 🔒 _You ↔ the companion_ is
  where it talks to you alone (what it sends you, cards, questions, warnings) and where you steer it. The agent talks
  to the two of you on purpose: each hears only the messages it chooses to send them. Nothing the agent writes at the
  end of a turn is posted anywhere; a turn that sent nobody anything is asked once whether it meant to answer, then
  closes silently; where only you read (your DM, 🔒) the closing line says "Finished without a reply". Your own messages in 🔒 (or in the T3 chat directly) are private;
  theirs wait while you talk to it. Something you write in the copy is moved to 🔒 and taken as written there.
  What you write in their thread is public and answered there. Everything waiting on you (approvals, posts, replies,
  logins) has its own card, and a card that is no longer waiting decides nothing. The hub's Cases tab shows each case
  with every message's state, and what waits on you on top.
- **Deciding from the hub.** Whatever waits on you is also in the hub's "Needs you" (`src/decisions.ts`), and a yes or
  no there runs the card's own button. On an approval, a reply, a post, an edit or a product-update draft, "Change
  it…" sends one line back instead: a draft is revised with it; an item's card says "Changed", the item is replaced
  ("Changed: <line>" in the case) and the agent's chat is told to redo it, so a new card and decision follow. A login
  or someone's ask takes no change, and a change to something no longer waiting changes nothing and says so.
- **Explicit states.** A task names who it is with (`party`), where you follow it (`case`), the turn under way
  (`turn`) and where it stands (`phase`), all in `src/machine.ts`. Every message in and out, and everything waiting
  on you, is an item in the task's ledger (`src/ledger.ts`) that moves only along its state machine (received →
  waiting for you → approved → sent, or refused, rejected, replaced, withdrawn, failed); a move it does not allow is a
  bug, not a state. The agent hands everything over through one file, `outbox/<task>/send.json`, where each item names
  its `type` and a message its `to`, with no defaults, and reads what became of each one in `receipts.json`.
- **Errands.** Tag it bare on someone else's message and it handles their request as you (find a document, give
  access, look something up). Anything sensitive (access, money, deleting, sharing) waits for your Approve; replies to
  them wait for your Send. Team mode also notices colleagues asking you directly; dry-run mode lets you rehearse.
- **A requests channel.** Pick one on the hub ("Requests channel") and invite the companion. Anyone on the team tags it
  with an ask there (untagged messages are left alone); it comes to your DM with Approve and Decline. Approved, it runs
  for them in its thread (a PR link is a review they follow) and their tagged replies there steer it (one that leaves
  what you approved, or wants sensitive information, comes back to you first); declined, they are told. The card is
  the ask's case: while it waits, your replies under it go to them; once taken on, you are talking to the agent about
  it (see Cases). Anything they add (tagged) while it waits joins the ask.
- **Posts, DMs and polls.** The agent never posts itself: it writes a file and the companion previews it for you,
  then posts it, DMs the people you named, or runs a poll (buttons, live count, closing on time, the winner).
- **Product-update drafts.** Drafts the agent prepares are previewed in your DM; reply to revise, tap to post, and a
  revision of a posted update edits the post in place.
- **Pull request review and QA.** From the hub's Pull requests tab or Slack (`@Companion <PR link>`, or "review"
  under a message linking a PR). A lead T3 chat reviews in lanes and runs the app to QA it, then the companion posts
  one review as its GitHub App: findings on their lines (one-click suggestions when small), a QA comment with
  screenshots, and on a re-review it edits its own comments and resolves the threads that were fixed. The agent only
  hands its review to the companion (`review.json`; its code findings ahead of it in `code.json`, posted while QA still
  runs), never posts on GitHub itself; a chat that ends without handing
  one over (not stopped, asking or failed) is reminded once, and fails only if it ends that way again. **Sized
  first** (on a ladder of model tiers, so a cheap model decides whenever it can; the owner can fix one tier for
  reviews instead, under Token efficiency mode in the hub). A tier is a position in the provider's regular model line
  among the models T3 reports, never a model name in the picking code: deep is the line's strongest, quick the weakest
  (or T3's text-generation model) and standard the one between, and the hub shows what each runs now and why. A model
  above that line (a premium one with a limit of its own, such as Fable on Claude: `LINES` in `packages/t3/src/tiers.ts`,
  the one table of what T3 does not say) is the top model, never a tier; a family the line does not name is never picked
  up by itself, and a missing tier falls back down. Only the owner's pin puts a tier on the top model. Reviews run in
  one of two modes (below); in the **ladder** mode the ladder is
  hard to climb: quick sizes the work and never picks deep; standard does it and alone can ask for deep, with a reason;
  only deep can ask the top model, for advice alone, in an extreme case, once per review, and a provider with no top
  model declines the request. Every climb is recorded (who asked, why) and shown. The quick tier (lowest effort) reads only the PR's
  facts and answers its size (trivial, small, medium, large), a risk flag, a guard flag (a concrete signal: security,
  auth or permissions, payments or money, data migrations or data loss, concurrency or locking, crypto or secrets, or a
  very large change to core paths) with the reason in a few words, whether it is runnable and removes behaviour, and
  whether it is sure; the changed files can only raise that. When it is sure, that is the plan. When it is unsure, fails,
  is too slow or answers garbage, the standard tier (default effort) reads the diff (capped at 60 000 characters, 90 s;
  over the cap it sizes from the facts) and sizes it again; it may return `escalate: {"reason": "..."}` to ask for the
  deep tier on one lane. When the standard tier fails too, every lane runs on the standard tier with no deep lane:
  sizing never runs on the deep tier. No review
  runs un-sized; an agent that reports no
  models gets the plain brief on its default model. From the sizing come the lead's tier and effort, the finding
  lanes (none for a trivial PR, which the lead reviews in one pass; no QA for docs-only; the traced lane only from
  medium up or when risky) and a tier and effort per child (`@agentlab/platform/review`, shared with Docket's review
  chat). Effort ceilings: the quick tier lowest, the standard tier default (lowest for trivial and small diffs, docs
  and tests), the deep tier default; highest exists only as the second step of an advisor consult, for a confirmed
  serious finding default could not settle. The standard tier leads, runs the lanes and the verify, and the quick tier
  the context and the rules lane (the context of a large PR: standard). In ladder mode the deep tier is the exception, never the
  default: the lead, every lane and the verify run on the standard tier (the quick tier where it is today), however
  risky the PR (the path rules and either model's guard call mark it guarded, which only shows). Two things put work on
  the deep tier, both a request from the standard tier with a reason: a lane that is out of its depth says so in its
  report (`escalate`) and the lead runs that one lane again on deep, or the lead asks one fresh deep-tier child one
  narrow question about a candidate it cannot judge, with just the hunks it turns on, through `delegate_task` with the
  exact model and options its brief names; at sizing, the standard tier's own `escalate` starts one lane, b (the
  traced correctness lane), on deep. A trivial PR stays one pass on the standard tier. The lead records every climb in
  `escalations` of `review.json` ("lane b asked Deep: ...", "deep lane b asked the top model: ..."), on the review
  card, in the log and in the GitHub review's "Models" line. **Orchestrator mode** (the default, `uses.reviews` under
  Token efficiency mode in the hub; settings saved while "ladder" was the default read as it, a ladder or a fixed tier
  chosen since stays) keeps the sizing above (quick reads the facts, standard reads the diff when unsure; it decides the
  size and which lanes apply) but turns the tiers around: the deep tier leads at its default effort. It reads the whole
  diff itself first (its own correctness and quality pass, at every size), plans, delegates the lanes down to the
  standard tier at its default effort (no finding lane runs at the lowest effort) and makes every final call. The
  lanes: a and b for every non-trivial PR, c (the repository's rules) always, f (code quality and organisation, judged
  against the repository's own conventions: named types, one-use module constants, helpers beside a service, existing
  helpers, dead code, misplaced files, needless abstraction; non-blocking unless a rule requires it) whenever a file
  is not docs, d (QA) and e (removals) as in the ladder; the context child stays quick. A trivial PR is the deep lead
  alone, in one pass (lanes a, c and f itself). The standard verify children try to disprove each candidate with
  evidence and report back; the deep lead decides, and a candidate it saw in the diff itself is not dropped on a
  verifier's say-so without the file:line of the defence. Nothing climbs to the lead: it may ask the top model once
  ("lead asked the top model: ..."). The brief's core (the bar, the never-list, lanes a to e, the verify, the
  context) is the same in both modes, word for word; the orchestrator's brief adds lane f and an "Additions" block
  (quality findings are reported, plainly wrong code in the diff needs no production trigger beyond reading it, the
  lead's call on verifier drops). The owner can still pick the ladder, or force a tier for every review (every pick on
  it; forcing deep puts everything on the deep tier). The plan is kept on
  the review (the hub shows "Standard sized it · Standard lead · Deep advised 2×", or "Standard sized it · Deep lead
  (orchestrator)") and the GitHub review ends with a
  "Models" line, for example "Quick sized it · Standard lead · lead default · Quick/lowest context · lanes
  Standard/default a b d, Quick/lowest c · Standard/default verify", or in orchestrator mode "Standard sized it · Deep
  lead (orchestrator) · Quick/lowest context · lanes Standard/default a b c d f · Standard/default verify". Reviews asked
  for while others are still going form a batch with one Slack card (in your DM for the hub, in the asking thread for
  Slack), edited as each PR moves from queued to reviewing to its outcome; each finished PR is a reply in the card's
  thread, and the batch ends with one "All N reviews done" message. A review's questions come in that thread too:
  reply there (start with `#5922` when several reviews ask at once). "Reviews at a time" is a hub setting, and
  "GitHub people" pairs GitHub logins with Slack people, who get a DM with the result of a review of their PR.
  Colleagues can ask too ("Who can ask for reviews": everyone on the team by default): a DM or tag with a PR link
  joins your batch, with "for <name>" on the card (asking for one already going follows it). You get its questions;
  they get a status line in their thread that follows it (queued, reviewing, waiting on you, paused) and the result
  as a reply. One message can list several PR links: each is reviewed.

Everything it does is shown on the hub (task cards, events, polls, pull requests, settings).

## How it is wired

```
chat app (Slack Socket Mode, Telegram long polling, Discord's gateway: outbound only; WhatsApp through its GOWA bridge)
                                           ──► companion ──► http://agent-<id>:8790/api/t3/*   (the agent's Accounts bridge)
                                           │  runs   /app    = the agent's checkout /workspace/companions/<name> (read-only)
                                           │  writes /files  = the agent's /workspace/.companion (its own <name>/ folder:
                                           │                   attachments, outboxes, drafts, logs, status.json)
                                           │  writes /data   = <data>/companions/<name>/ (what the hub reads)
                                           │  queue  /queue  = its stack's own Valkey (no network)
                                           └─ serves :8792   = the hub's asks and its jobs list, with the hub's key only
```

`agentlab/companion` is only a base image: Bun, this template's dependencies (installed from its `bun.lock`) and a
launcher (`apps/backend/docker/companion-launcher.ts`, bundled into the image; it imports only `node:*`, so a checkout can't break it). The
code that runs is the owner's agent's git checkout of this template, so the agent can change its companion. On start
the launcher:

- stays down quietly (exit 0, status "not configured") while `agent-key.txt` is missing;
- copies the read-only checkout to `/data/run/<commit>/` and links the image's dependencies in when the checkout's
  `bun.lock` is the template's (the checkout's own `packages/` as `@agentlab/*`), else runs `bun install
--frozen-lockfile` there; a failed install exits 1 and the container's on-failure restart policy backs off;
- runs `bun apps/backend/src/entry/companion.ts` (`src/main.ts` in a checkout the template has not moved yet),
  writing its output to `docker logs` and to `/files/<name>/logs/companion.log` (5 MB x 3), and
  keeps `/files/<name>/status.json` current: `state` (starting, installing, running, not configured, failed,
  stopped), `heartbeat`, `version` (the checkout's commit) and `error`.
  When the bot ends with a non-zero code it logs why on the same line: the signal that stopped it, and, when the
  container's cgroup `memory.events` counters (`max`, `oom`, `oom_kill`) rose while it ran, that the kernel's memory
  limit did it (a process the kernel kills at the limit has no message of its own and shows as exit code 1), with the
  limit and the container's peak; then its last lines of output.

A companion's chat apps are the channels it is attached to on its person's channels service (`entry/channels.ts`): it
holds no chat connection or chat secret of its own. `entry/companion.ts` builds the companion's layers (its config, `core/companion-config.ts`)
and runs the first start's migration (`features/companions/migrations/`),
one remote transport per attached channel (`src/features/channels/utils/remotes.ts`, behind `src/features/channels/utils/chat.ts`), every handler (`features/companions/utils/wiring.ts`), the
queue's workers and schedules, the hub's API (`features/companions/utils/api.ts`), then the 1.5 s sensing pass over followed tasks (`features/companions/utils/pass.ts`). The pass
decides; what it decides to do runs as jobs (`src/jobs.ts`):

Only live tasks are kept in memory. A task that is not followed (3 days from its start or end), has no case, mirror,
owner DM, queue, pause, poll, question or open ledger item, and no retry under way, is settled: it stays in companion.db
and the pass never scans it. A keyed lookup (`taskOf`) reads a settled task in when asked, and `save()` puts it back in
the database after 30 minutes of calm; a task changed in a save is never put back in that save. Lookups by thread or
by PR (`tasksIn`, `tasksWithMessage`, `newestReviews`) and the history (`tasksSince`) read the database, so nothing is
deleted and the history stays complete. The heartbeat logs a line (what the pass was doing, the heap's most common
objects) when the process's memory grows by 80 MB between two beats, so a spike names itself.

- `turns`: a message to T3 for a task (start its chat or send to it), job id `turn-<task>-<message ts>`; a start
  passes its job id to the bridge as `requestId`, so a retried start gets the same chat.
- `reviews`: `review` (start the lead chat, follow it to its verdict, post the review as the GitHub App) and
  `review-batch` (a flow's parent: "All N reviews done"). "Reviews at a time" is the queue's global concurrency, set
  again when the hub's setting changes. A start that fails while T3 is down retries with backoff and ends `failed`
  with its reason; the card is drawn from the job's state.
- `outbox`: `deliver`, one item of an agent's `send.json`, job id `deliver-<task>-<item>`.
- `handovers`: a Docket card's PR the agent hands over for review (bridge `handovers`, answered with `handBack`).
  Merges are never handed over: they run as the owner, in their own agent.
- `asks`: what the hub asks (`@agentlab/core/hub-companion`), job id = the hub's id.
- `poll`: schedules for the open PR list, the mirrors' sweep and the agent's hand-overs.

`@agentlab/platform/companion` is the contract with the hub (companion.db and config.db, heartbeat, settings; its settings
rule checks each setting, and its notice policy decides where a notice to the owner goes, the same code the hub's Try
it runs) and `src/publish.ts` the bot's side of it. Any bot that writes that folder shows up on the hub.

### Environment

| Variable                                                 | Default                       |                                                                                            |
| -------------------------------------------------------- | ----------------------------- | ------------------------------------------------------------------------------------------ |
| `COMPANION_NAME`                                         | `Companion`                   | The name people tag; used in messages and in the agent's prompts.                          |
| `COMPANION_ID`                                           | `NAME` lowercased             | The companion's id on the hub.                                                             |
| `COMPANION_AGENT`                                        | `agent`                       | The agent it lives in.                                                                     |
| `COMPANION_BRIDGE`                                       | `http://agent-<agent>:8790`   | That agent's Accounts bridge.                                                              |
| `COMPANION_CHANNELS`                                     | `[]`                          | Set by agentctl: the channels it is attached to (`{channel, app, bare}`), defaults first.  |
| `COMPANION_CHANNELS_URL`                                 | set by agentctl               | Its person's channels service.                                                             |
| `COMPANION_CHANNELS_KEY`                                 | `/channels/key`               | Its key with that service.                                                                 |
| `COMPANION_SPOOL`                                        | `/spool`                      | Its folder in the service's spool (files it sends and receives).                           |
| `AGENTLAB_QUEUE`                                         | set by agentctl               | Its stack's queue socket.                                                                  |
| `COMPANION_PORT`                                         | `8792`                        | The hub's API.                                                                             |
| `COMPANION_GUEST_HOLD`                                   | `8`                           | Telegram guest mode: seconds a mention's query waits for the answer before a "…" holds it. |
| `COMPANION_SECRETS`, `COMPANION_DATA`, `COMPANION_FILES` | `/secrets`, `/data`, `/files` | Mount points.                                                                              |

### Secrets (`<data>/secrets/companions/<name>/`, mounted read-only at `/secrets`)

agentlab's secrets map (`@agentlab/platform/cluster`) is the one list of these files and what the hub, the watcher, agentctl
and the agent's `companion` command say about them. A chat app's secrets are its channel's, in the channels service
(`entry/channels.ts`), never here.

| File                                      |                                                                                                                                                                                               |
| ----------------------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `agent-key.txt`                           | Written by agentctl: this companion's own key for the agent's bridge, also in the agent's `~/.config/agent/bridge-keys/<name>.key`. It says which companion calls.                            |
| `hub-key.txt`                             | Written by agentctl: the key the hub's calls to the companion's API carry; anything else on the agent's network is refused.                                                                   |
| `github-app-id.txt`, `github-app-key.pem` | Optional, for pull request reviews. Read when used, so they can be added later without a restart.                                                                                             |
| `work-tools.md`                           | Optional. Prompt text describing the owner's work tools for errands (e.g. a read-only mail search CLI, a password vault CLI in the agent). Without it, errands use only the browser's logins. |

The container runs as uid 1000 (the agent's user, so the agent can read what it is handed): `/data` and `/files`
must be writable by 1000, and the secrets readable by it.

### Health

The sensing pass rewrites `/data/heartbeat.json` every few seconds, so a container healthcheck can be:
`test $(( $(date +%s) - $(stat -c %Y /data/heartbeat.json) )) -lt 90`.

## Setting it up

Usually the agent does this itself: ask it for a companion and its `companion` skill walks you through the one part
only you can do, creating the Slack app. That part is a manifest link: open it, install the app to your workspace, and
hand over three things: the bot token, an app-level token with `connections:write`, and your Slack member id (plus
your user token if the companion should act as you). They are a Slack channel's secrets: the agent adds the channel and
saves them with `channel add` and `channel secret`, then attaches the companion with `channel attach`; you can do the
same on the hub's Channels page. The keys the companion shares with its agent and the hub are made by `agentctl apply`,
along with the companion's code checkout. Then invite it to the Slack channels it should post in (`/invite @Companion`).

The manifest is [`slack/manifest.yml`](../../../packages/platform/src/chat/slack/manifest.yml) in `@agentlab/platform/chat` if you'd rather create the app by hand (rename "Companion"
first).

### WhatsApp (the owner's own account)

On WhatsApp the companion is not a bot: it is a linked device of the owner's own number, through GOWA
(go-whatsapp-web-multidevice), a bridge agentctl runs for each WhatsApp channel beside its person's channels service, on
a network only the two of them share (no port, no route; the agent can't reach it). So it acts as the owner, and the
WhatsApp transport (`whatsapp/transport.ts` in `@agentlab/platform/chat`) keeps one rule:

- only the owner's own messages can call it: in their "Message yourself" chat every message is a call; anywhere else a
  message that starts with the trigger (`/<companion id>`, or the word the owner sets on its Channels card), or one
  that quotes its message. Besides the owner, only people they gave access, in their 1:1 chat with the owner (never a
  group), with a message that starts with the trigger: it runs as their request, as a colleague's on Slack (the owner
  follows it in the self chat; what goes to them is the agent's choice, under the owner's routing rules). The owner
  gives access by sending `/leafy /allow` in that person's chat and takes it back with `/leafy /deny` (or `/remove`);
  it answers there (✅ on the command and one line, such as "Alex can now call me here") and logs it in the self
  chat, and in a group the commands do nothing. The hub's Settings → "Who can use it on WhatsApp" lists them, adds by
  number and removes. They are WhatsApp ids in the one `access` setting (the settings table of companion.db, which the bot
  writes itself and the hub through the companion's API; ids name their app). Nobody else's message is read, answered or refused;
- it writes only in the self chat, or in a chat the owner called it in during the last 24 hours (each call renews it),
  or in a person's chat within 24 hours of their own call while they still have access. An answer for them that comes
  after that goes to the owner's self chat instead, saying why.
  It never starts a chat, never writes to anyone it was not called by, sends at most three messages per answer
  (longer: a file), paced, and every message starts with its name (`*Leafy:*`). Thinking lines, reactions and edits
  happen only in the self chat, but for a call anywhere else (the owner's or a person's): 👀 on it at once and one
  status message, edited only to say how long it has been working ("Thinking…", "Working on it…", "Still working…
  (5 min)", "Done."), never what, so nothing of the owner's side (approvals, pauses, their private talk with it)
  shows; edits stop after WhatsApp's ~15 minutes. The owner's own call gets the status message only when its answer
  takes over 5 seconds: a quick one gets 👀 and the answer alone.
  `send()` is the one caller of the bridge's send routes and asks `maySend` first (agentlab's boundaries check keeps
  it so); a refused send says why, like any app's refusal;
- calls made while it was down (a restart, a deploy) are read from the bridge's store when it is back: the self chat,
  the chats called in the last 24 hours and the 1:1 chats of the people with access (never all chats), only what came
  after the last message it heard and within 24 hours, oldest first, each through the same checks as live (access at
  that time, 1:1, the trigger, not handled before); a person's 24 hours count from their call.

Linking: on the hub's Channels page, the WhatsApp channel → **Show a QR code** (scan it in WhatsApp → Settings → Linked
devices → Link a device) or **Link with a code** (on the phone itself: type the number, then the 8-character code in
WhatsApp → Linked devices → Link a device → Link with phone number instead). The hub asks the person's channels
service, which asks the bridge; only the channel's owner sees the code. The channel stays `pairing` until the phone is
linked, and its detail says `not linked`, `linking` or `logged out`; a ban or a locked number shows as `down` with
WhatsApp's reason, and sends wait until it is lifted. The session lives in the channels service's
`whatsapp/<channel>`; removing the channel logs the device out and archives it.

### Pull request reviews (optional)

Create a GitHub App (Settings → Developer settings → GitHub Apps → New), no webhook, with these repository
permissions:

| Permission    | Access         | Why                                                        |
| ------------- | -------------- | ---------------------------------------------------------- |
| Contents      | Read and write | read the code; write only to the QA screenshots repository |
| Pull requests | Read and write | the review, inline comments, edits, resolving its threads  |
| Issues        | Read and write | the QA comment and reactions on the PR conversation        |
| Checks        | Read           | CI state in the PR list                                    |
| Metadata      | Read           | required                                                   |

Install it on the repositories (or the whole organization) it may review: the companion lists whatever the App can
see. Save its App id and a private key as `github-app-id.txt` and `github-app-key.pem`.

**Docket.** The owner's agent hands its Docket cards' pull requests here to review (through the bridge's hand-overs),
and gets the verdict back. Merging is never the App's: after the owner's yes, the agent merges as the owner with its
own GitHub sign-in, and otherwise the card says "merge it on GitHub".

**Watching a PR to production.** `watch <PR link> [4h]` from the owner or someone with access where they called the
companion (on WhatsApp after the trigger word; in a group that only its admins give work in, an admin) asks the agent
to follow the PR to production and check it there: did it do what it said, and did it break anything new
(`src/watches.ts`, read by code, no model). The agent's notices about it (a repository's first plan to allow, "in
production", a claim confirmed or failing, something new, a fix ready to merge with 6 s to undo, the verdict) come back through the bridge and are posted where it was asked, by the companion it
was asked of, with the owner's buttons only. Their Allow, Merge and Undo carry the owner's approval signed by the
channels service, which signs only the owner's own press; the companion holds no key, so nothing it runs can make one.
One asked from T3, the hub or a chat the companion can't post in tells the owner in their own chat. The PR's author hears
how it goes too (watched, read, merged, in production, a claim confirmed or failing, the verdict) in their own chat, when
the hub links their GitHub login to a person: without buttons, nor what waits on the owner. Anyone else's `watch` is no command: it goes the way any of
their asks goes.

**QA screenshots.** GitHub doesn't let an App upload images into comments, so screenshots are committed to a separate
private repository (create an empty one, install the App on it, and set "QA screenshots repository" on the hub).
Comments link the images at the exact commit; anything older than 60 days is pruned monthly by rewriting that
repository's history, so it stays small. Without one, the QA report still posts and lists its screenshots as not
attached.

## Changing your companion

This section is for the AI agent whose companion this is. Your checkout is `/workspace/companions/<name>/` (a git
repo; its `template` branch holds the agentlab template it came from). The running companion executes exactly this
checkout, so every change you commit and restart is live. It is TypeScript on Bun: a small workspace of its own, the
companion in `apps/backend/src/` (its start is `entry/companion.ts`, its modules `companion/` and `features/`; the
`src/<file>.ts` names in this README are in `apps/backend/src/companion/`), the agentlab packages it uses in
`packages/`, its dependencies pinned in `bun.lock`.

Template updates are merged in for you: the host adds each new template version to the `template` branch and merges
it into your branch (`chore: merge agentlab template <from>..<to>`) when your tree is clean and nothing conflicts,
restarts the companion and undoes that merge if it then fails to start. If the hub or `agentctl status` says the
update **needs merging**, the host starts a chat asking you to merge it: run `git merge template`, resolve the
conflicts keeping your behaviour and the template's fixes (take the template's version where both fix the same thing),
test, commit and restart. A bug you fix in the template's own code belongs in agentlab too: tell the person.

**From the Python companion.** A checkout that was still Python took the TypeScript template whole in one merge commit
(`chore: agentlab template <from>..<to>, in TypeScript`): its tree is the template's, and the Python history stays in
`git log`. If it had changes of its own, you got a chat asking to port them: `git diff <from>..<before>` (named in
that chat) shows them; make the same change in the TypeScript code (the table below says where), test, commit and
restart.

Where things are:

| What                                                                                                                                                                                                                                                                                                                                                                 | Where                                                                                                                                                                                                                                                                                                                                                                                                                                                                     |
| -------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| Persona, wording of everything it tells you (the agent)                                                                                                                                                                                                                                                                                                              | `src/features/briefs/`                                                                                                                                                                                                                                                                                                                                                                                                                                                    |
| Its name                                                                                                                                                                                                                                                                                                                                                             | `COMPANION_NAME` (set by the cluster config; ask the owner)                                                                                                                                                                                                                                                                                                                                                                                                               |
| The company name, the default project                                                                                                                                                                                                                                                                                                                                | settings `org` and `default_project`: `companion settings <name> '{"org": "..."}'` or the hub                                                                                                                                                                                                                                                                                                                                                                             |
| The chat app itself (Slack; Telegram; WhatsApp; Discord): one interface, ids, buttons, what comes in                                                                                                                                                                                                                                                                 | `src/chat/index.ts` and `src/chat/service.ts` (one remote transport per attached channel); the transports themselves are `@agentlab/platform/chat` (`contract.ts`, `slack/`, `telegram/`, `whatsapp/` with `maySend`, `discord/`), run by the channels service; a new app: one entry in `packages/core/src/chat-apps.ts` and its transport in `packages/platform/src/chat/registry.ts`                                                                                    |
| Which message goes where (tags, DMs, threads)                                                                                                                                                                                                                                                                                                                        | `src/routing.ts` (`route`), then `src/requests.ts` for the owner's tags on other people's messages (Slack)                                                                                                                                                                                                                                                                                                                                                                |
| A task: chat thread <-> T3 chat, progress lines, retries                                                                                                                                                                                                                                                                                                             | `src/tasks.ts` (T3 access in `src/t3.ts`)                                                                                                                                                                                                                                                                                                                                                                                                                                 |
| What the agent hands over (send.json: messages, polls, edits, approvals, logins) and its receipts                                                                                                                                                                                                                                                                    | `src/outbox.ts` (intake), then `src/posts.ts`, `src/polls.ts`, `src/errands.ts`, `src/cases.ts`                                                                                                                                                                                                                                                                                                                                                                           |
| Every message in and out, and what waits on the owner: items and their state machine                                                                                                                                                                                                                                                                                 | `src/ledger.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                           |
| Who a task is with, its case, its turn and phase                                                                                                                                                                                                                                                                                                                     | `src/machine.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                                          |
| A conversation followed from the owner's DM (cases): its copy and its private thread, rendered from the ledger                                                                                                                                                                                                                                                       | `src/cases.ts`, the copy in `src/mirror.ts` (Slack layout: `src/chat/slack-mirror.ts`)                                                                                                                                                                                                                                                                                                                                                                                    |
| Buttons                                                                                                                                                                                                                                                                                                                                                              | `chat.onAction(<id>, handler)` next to the feature (e.g. in `src/errands.ts`)                                                                                                                                                                                                                                                                                                                                                                                             |
| Settings the owner sees on the hub                                                                                                                                                                                                                                                                                                                                   | `SCHEMA` in `src/config.ts`                                                                                                                                                                                                                                                                                                                                                                                                                                               |
| Each chat app's connection as the hub shows it (needs setup, pairing, connecting, live, down)                                                                                                                                                                                                                                                                        | the channels service's state of the channel (`GET /api/channels`), read by the hub; the companion keeps none                                                                                                                                                                                                                                                                                                                                                              |
| Where a notice to the owner goes (an approval card, a question, a turn's end, a review batch; answers always stay where they were asked), and the owner's DM when no conversation says                                                                                                                                                                               | `src/notices.ts`, asking `@agentlab/core/policy` with what the owner set on the hub (`config.db` `notice_prefs` and `routing_rules`: a matching notify rule beats the kind's preference; none set: where the work started). An `approval` rule makes every post of matching work wait for the owner's preview (`needsApproval`); a `post` rule offers a finished turn's result to its channel as a ledger message the owner previews (`src/tasks.ts`, then `posts.offer`) |
| What the owner sets on the hub (the home app, paused apps)                                                                                                                                                                                                                                                                                                           | the channels service's, on each attachment, learnt at start and by `setting` events; `chat.home()`, the paused apps (read at start: pausing restarts it; a paused app is not served and every send to it is refused)                                                                                                                                                                                                                                                      |
| The owner's standing instructions (the companion's, each app's, an `instructions` rule's), labelled at the end of new work's first prompt                                                                                                                                                                                                                            | `config.db` `instructions`, read by `instructions` in `src/config.ts`; `instructionsFor` in `src/tasks.ts`                                                                                                                                                                                                                                                                                                                                                                |
| A channel's features the owner turns on or off on its hub card (errands from the owner's Slack conversations, Telegram topics as task threads, the word that calls it on WhatsApp; on Telegram also native mode, group direct, team groups, group access and the storage chat for guest reply files; on every app auto settle and route by name; all off by default) | `FEATURES` in `src/config.ts` names them; the values are the channels service's (on each attachment), told to the companion like the home app; `chat.features(app)`, `feature(app, key)`                                                                                                                                                                                                                                                                                  |
| Pull request review and QA                                                                                                                                                                                                                                                                                                                                           | `src/features/reviews/` (chat and hub side, the GitHub side in `utils/pulls.ts` and `utils/report.ts`, the review brief in `utils/prompts.ts`) and `src/features/github/` (the GitHub App)                                                                                                                                                                                                                                                                                |
| Background work and anything periodic                                                                                                                                                                                                                                                                                                                                | jobs (`src/jobs.ts`), the schedules in `features/companions/utils/pass.ts`                                                                                                                                                                                                                                                                                                                                                                                                |

How to add something:

- **A new command or behaviour in the chat app**: add a branch in `routing.route` (or a word check in `tasks`), do the
  work in a module of its own through `src/features/channels/utils/chat.ts`, and run slow parts as a job (`defineJob` and `jobs.register`)
  so the app's handler returns at once.
- **Something periodic**: a schedule in `features/companions/utils/pass.ts` (`SCHEDULES`) calling a `tick()` in your module.
- **A new setting**: add it to `SCHEMA`; the hub shows it, and the companion re-reads it live.
- **A dependency**: `bun add <package>@<exact version>` in the checkout (commit `package.json` and `bun.lock`); the next
  restart installs it.
- **Never** give the agent a way to send to a chat app or GitHub directly: it writes files, the companion checks and
  sends.

Then:

1. Add or change a test in `tests/backend/<feature>/` (they fake Slack, Telegram, WhatsApp, Discord, T3 and GitHub;
   look at a neighbouring test).
2. `companion test <name>` runs the checkout's tests (`bun install --frozen-lockfile`, then `bun test`). Fix until
   they pass.
3. Commit (`git commit -am "<what and why>"`): the commit is the companion's version, shown in its status.
4. `companion restart <name>` restarts it on your checkout; `companion status <name>` and `companion logs <name>`
   show whether it came up. If it doesn't, read the log, fix, and restart again (`git revert` gets you back).

Settings and secrets (tokens, the GitHub App) are the owner's: they change them on the hub, not you.

The launcher is baked into the image: editing it here changes nothing.

## The first start after the Python companion

Secrets, the GOWA session, companion.db's rows (tasks, cases, ledger items, polls, drafts, pulls),
a leftover `settings.json` (taken into the settings table at the first start, then removed), Telegram's `tg:*` rows (its update offset among them) and WhatsApp's `wa:*` rows are read as Python left them:
nobody signs in, pairs or links again. companion.db gets the new tables from `@agentlab/platform/companion`'s baseline
(a copy kept in `<data>/.pre-ts/0000_baseline/`). Then `src/migrate.ts` runs each step once (a `meta` row each, a copy
of companion.db in `<data>/.pre-ts/<step>/` first, 0600):

| Step              | What it carries over                                                                                                                                                                                              |
| ----------------- | ----------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `ts-review-queue` | the `review_queue` row: each entry a `review` job (the open batch a flow), entries the queue had lost too; the row is removed. Its batch entries' `tries`/`retry_at` are dropped on load (the job's attempts now) |
| `ts-turns`        | a message that waited for a turn that had already ended: a `turn` job. A turn under way is followed by the pass, as in Python                                                                                     |
| `ts-outbox`       | `send.json` not yet taken and ledger items recorded but not acted on: `deliver` jobs. A `review.json` Python moved aside is never handed over again                                                               |
| `ts-hub-asks`     | `<data>/asks/*.json` the hub wrote and Python had not taken: `ask` jobs                                                                                                                                           |

The launcher removes the Python `/data/venv` after the first start that stays up a minute.

## One column per fact in companion.db

`0005_tasks_columns` (a copy in `<data>/.pre-ts/0005_tasks_columns/` first) makes each fact of a task one column. The
record's own copies of what the card also holds (`own_thread`, `own_source`, `own_phase`, `own_title`, `route`) are gone:
`thread_id`, `source`, `phase`, `title` and `project`/`route_by`/`route_why` are the one source. A card's title is
`headline` when there is one, else `title`, and its outcome is `outcome` when set, else the closing line (`closed`). The
JSON of a party (`party`, `party_user`), a summary (`summary`, `summary_count`, `summary_ms`), a pause (`paused_ms`,
`resumes_at_ms`, `paused_run`, `paused_why`, `paused_told_ms`, `paused_checked_ms`), a retry (`retry_state`, `retry_count`,
`retry_ms`), the poll's id (`poll_id`) and the end (`ended_ms`) are columns. The lists are rows: `task_prs`,
`ledger_item_msgs`, `poll_options`, `poll_voters` and `pull_labels`. `status` stays stored (the hub filters and counts by
it in SQL). Every row, value and time is carried over; a second start changes nothing.

## Development

From the checkout root:

```
bun install --frozen-lockfile
bun test
```

Tests replace Slack, Telegram, WhatsApp, Discord, T3 and GitHub with recording fakes; nothing leaves the machine. The queue
tests need a Valkey at `AGENTLAB_TEST_QUEUE` and are skipped without one. The tests are in
`tests/backend/<feature>/{unit,integration}` and reach the code through `#backend/*` (the root package.json's
imports); what several share is in `tests/backend/support/companion`. The suites for other chat apps are in
`tests/backend/companions/integration/app/{.telegram,.whatsapp,.discord,.apps,.remote}`: `suites.test.ts` beside them runs each in
a `bun test --isolate` of its own with its `COMPANION_TEST_APPS`. `tests/backend/support/companion/fixtures/python/` holds what
the Python companion's own code left (its companion.db, an untaken `send.json`, an untaken ask);
`tests/backend/companions/unit/first-start.test.ts` starts on it.

In the agentlab repo the base image is `apps/backend/docker/companion.Dockerfile`, built from the release's
`dist/companion-template` (`agentctl images build companion`).
