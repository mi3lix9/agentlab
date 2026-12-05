"""The chat app the companion lives in: one interface, a transport per app (bot/slack.py; bot/telegram.py).

COMPANION_APP (config.APP_ID, read once; COMPANION_KIND is its old name) picks the transport at start: 'slack', the default, or 'telegram'. Everything
outside the transport modules talks to the chat app only through this module: no Slack SDK calls, Block Kit, `<@U..>`
or `<#C..>` markup, Slack id shapes (a DM is not "starts with D") or Telegram Bot API calls anywhere else. Slack-only
features reach the Slack transport through slack_module() (None on other apps); requests.py and errands.py are the
Slack-only modules, and slack_mirror.py renders the mirror's copies on Slack.

A transport is a module providing every function this module calls on `_t`, with the same signatures, plus the
constants APP ('Slack' | 'Telegram': the app's name in messages and prompts), ACTS_AS_OWNER, HISTORY and
KNOWS_DELETIONS. Optional ones (getattr below) fall back as documented. It must not raise from a send (post, update, note_only, react): it logs,
returns None/False, and keeps the app's reason for last_error(); upload and update_caption raise instead.

Ids are opaque strings, whatever the transport:
  channel  a conversation (Slack channel/DM id; Telegram chat id as a string)
  thread   a conversation inside a channel (Slack thread_ts; Telegram: a topic's message_thread_id in the bot's private
           chat, or the root message id of a reply chain in a group). None = the channel itself.
  ts       one message (Slack ts; Telegram message_id as a string). (channel, ts) identifies a message. Code compares
           ts values with float(), so a transport's ts must parse as a number that grows with time.
  user     a person (Slack U..; Telegram numeric user id as a string)
State keys stay `key(channel, thread)` (bot/state.py); persisted field names (thread_ts, status_ts, ts...) are unchanged.

Text: `md` is plain Markdown (CommonMark + tables). No Slack markup: mention people with mention(uid), link with
[label](url), name a channel with channel_ref(channel). `note` is a small grey line (Slack context block; elsewhere a
footer), Markdown links allowed. `text` is the notification/fallback text. Emoji may be written as Slack-style shortcodes
(`:white_check_mark:`); each transport renders or drops them.

Buttons: tuples (action, label, value, style) (shapes.Button), style None | 'primary' | 'danger'. A press calls the
handler registered with on_action(action or compiled regex, handler) with an Action (shapes.Action):
  {'action', 'value', 'user', 'channel', 'ts' (the message holding the button), 'thread'}
The transport acknowledges the press itself; handlers only do the work (slow work through jobs.run_later).

Incoming messages reach the handler registered with on_message(handler) as a Message (shapes.Message):
  {'channel', 'ts', 'thread' (None for a top-level message), 'user', 'text' (readable, without the bot's mention: what
   ask(raw_text) gives), 'raw_text' (as the app sent it), 'files' (transport file descriptors for download()/fetch()),
   'mentioned' (addressed the bot), 'dm' (a private chat with the bot), 'bot' (sent by a bot), 'native' (the
   transport's own event, read only by Slack-only code; None elsewhere)}
Each transport drops bots' messages, edits, deletions and duplicates before calling the handler; an edit that adds the
bot's mention arrives once, as a new mentioned Message. Code hands `raw_text` around and makes it readable with ask()
(the person's words) or readable() (as written, mentions as @Name) where it shows or prompts with it.

Messages read back from the app (replies, thread_messages, and what transcript/lead_up take) are ThreadMessages
(shapes.ThreadMessage): {ts, user, name, text, raw_text, files, bot, me, mentioned, edited, deleted, notice, native}.
Shared code works from those fields alone; only Slack-only branches read 'native' (Slack's raw message).

on_change(fn): fn(channel, ts) whenever something in a conversation changes: after the bot posts, edits or uploads
(ts: the message, or the thread it went to), and when the app reports a message, anyone's, new, edited or deleted (ts:
its thread, else the message). The mirror (mirror.py) syncs a case's copy from it. Both transports must call it.

Capabilities (bools) let shared code skip what a transport can't do:
  ACTS_AS_OWNER  can read as the owner (Slack user token): errands, team and dry-run modes, tags on others' messages
  HISTORY        can fetch a thread's earlier messages from the app (Telegram keeps its own log instead)
  KNOWS_DELETIONS  reports deleted messages (Slack); where False, a message missing from replies() is only old
                 (the transport's log is capped), never deleted: the mirror then leaves its copies be
Optional functions (getattr below): keep(channel, thread), sent_at(msg), channel_ref(channel), turn_ended(channel, ts,
md, outcome), rename_thread(channel, thread, title).
"""

import re
from collections.abc import Callable, Iterable
from types import ModuleType
from typing import TYPE_CHECKING, overload

from . import config
from .shapes import Action, Button, Channel, Json, Message, ThreadMessage

Problem = tuple[str, str]  # (what is wrong, how to fix it), shown on the hub
OnAction = Callable[[Action], None]

APP_ID = config.APP_ID
if TYPE_CHECKING:  # the types are Slack's; Telegram's transport provides the same functions (tests/test_telegram.py)
    from . import slack as _t
elif APP_ID == 'telegram':
    from . import telegram as _t
elif APP_ID == 'slack':
    from . import slack as _t
else:
    raise SystemExit(f'COMPANION_APP must be slack or telegram, not {APP_ID!r}')

APP: str = _t.APP  # 'Slack' | 'Telegram': the app's name in messages and prompts
ACTS_AS_OWNER: bool = _t.ACTS_AS_OWNER
HISTORY: bool = _t.HISTORY
KNOWS_DELETIONS: bool = _t.KNOWS_DELETIONS


def slack_module() -> ModuleType | None:
    """The Slack transport for the Slack-only features (owner token: errands, team mode; Block Kit layouts), or None
    on other apps."""
    return _t if APP_ID == 'slack' else None


# --- connection ---------------------------------------------------------------------------------------------------


def connect() -> str:
    """Verify the bot token and learn who the bot is; returns the workspace/bot URL shown on the hub ('' if none)."""
    return _t.connect()


def workspace() -> str:
    """The URL connect() learned ('' before it, or when the app has none)."""
    return _t.workspace()


def check_setup() -> list[Problem]:
    """What the app's setup lacks (Slack: scopes its manifest asks for), each shown on the hub; [] when all is well."""
    return _t.check_setup()


def serve() -> None:
    """Receive events until the process ends (Slack Socket Mode / Telegram long polling). Blocks."""
    _t.serve()


def connected() -> bool:
    """Is the event connection up right now (heartbeat 'connected')?"""
    return _t.connected()


def on_message(handler: Callable[[Message], None]) -> Callable[[Message], None]:
    """Register the handler of every incoming message (routing.route)."""
    _t.on_message(handler)
    return handler


@overload
def on_action(action: str | re.Pattern[str], handler: None = None) -> Callable[[OnAction], OnAction]: ...
@overload
def on_action(action: str | re.Pattern[str], handler: OnAction) -> OnAction: ...
def on_action(
    action: str | re.Pattern[str], handler: OnAction | None = None
) -> OnAction | Callable[[OnAction], OnAction]:
    """Register a button handler; usable as a decorator: @chat.on_action('poll_close')."""
    if handler is None:

        def register(h: OnAction) -> OnAction:
            _t.on_action(action, h)
            return h

        return register
    _t.on_action(action, handler)
    return handler


def on_change[F: Callable[[str, str], None]](fn: F) -> F:
    """fn(channel, ts) whenever a message changes (see the module docstring); usable as a decorator."""
    _t.on_change(fn)
    return fn


def replay(channel: str) -> None:
    """Hand on_message the private chat's messages the bot missed since its last reply (Slack: a DM it couldn't see
    until it could); a no-op where nothing is ever missed."""
    _t.replay(channel)


# --- people and places --------------------------------------------------------------------------------------------


def bot_user() -> str:
    return _t.bot_user()


def name(uid: str) -> str:
    return _t.name(uid)


def avatar(uid: str) -> str:
    """Small profile picture URL, or ''."""
    return _t.avatar(uid)


def mention(uid: str) -> str:
    """Markdown that mentions (and notifies, where the app does) this person."""
    return _t.mention(uid)


def find_user(text: str) -> tuple[str | None, str]:
    """(uid, '') for a name, @mention or id; (None, why) when no one or several match."""
    return _t.find_user(text)


def colleagues() -> list[dict[str, str]]:
    """[{id, name, avatar}] the owner can pick on the hub (no bots, not the owner), sorted by name."""
    return _t.colleagues()


def dm_owner() -> str:
    """The owner's private channel with the bot."""
    return _t.dm_owner()


def open_dm(uid: str) -> str:
    """A person's private channel with the bot (Telegram: only once they have started the bot); raises when the app
    refuses."""
    return _t.open_dm(uid)


def is_admin(channel: str, user: str) -> bool:
    """Is `user` an admin of the group `channel` (True where the app can't tell)."""
    f = getattr(_t, 'is_admin', None)
    return f(channel, user) if f else True


def is_dm(channel: str) -> bool:
    """A private chat with one person (never a group)."""
    return _t.is_dm(channel)


def is_guest(channel: str) -> bool:
    """A chat the bot only answers in as a guest (Telegram guest mode); False where the app has none."""
    f = getattr(_t, 'is_guest', None)
    return bool(f and f(channel))


def guest_private(channel: str) -> bool:
    """A guest chat from a private chat between two people (Telegram guest mode); False where the app has none."""
    f = getattr(_t, 'guest_private', None)
    return bool(f and f(channel))


def channels() -> list[Channel]:
    """[{id, name, member}] channels/groups the hub may offer (member: the bot can post there), cached."""
    return _t.channels()


def forget_channels() -> None:
    """Drop the cached channels(), so the next call reads them again."""
    _t.forget_channels()


def channel_name(channel: str) -> str:
    """A channel's name; '' for private chats or when unknown."""
    return _t.channel_name(channel)


def channel_ref(channel: str) -> str:
    """A channel as it reads in a message: Slack a clickable `<#C123>`; elsewhere '#name' (or the id)."""
    ref = getattr(_t, 'channel_ref', None)
    return ref(channel) if ref else '#' + (_t.channel_name(channel) or str(channel))


def bot_in(channel: str) -> bool:
    """Can the bot read and post in this channel/group?"""
    return _t.bot_in(channel)


def link(channel: str, ts: str) -> str:
    """A URL that opens this message (or thread), built without a network call; '' when there is none."""
    return _t.link(channel, ts)


def permalink(channel: str, ts: str) -> str:
    """A URL that opens this message, asked of the app where it has to be ('' when there is none)."""
    return _t.permalink(channel, ts)


def thread_for(channel: str, ts: str, title: str) -> str:
    """The thread for a task started by the top-level message `ts` (Slack: ts itself; Telegram private chat: a new topic
    named `title`, returned as its message_thread_id; Telegram group: ts, the root of a reply chain)."""
    return _t.thread_for(channel, ts, title)


def start_thread(
    channel: str,
    title: str,
    text: str,
    *,
    md: str | None = None,
    note: str | None = None,
    buttons: list[Button] | None = None,
) -> tuple[str | None, str | None]:
    """Start a conversation the bot opens itself (case threads, hub asks, drafts in the owner's DM): posts a head message
    and returns (thread, ts), (None, None) when refused. Slack: a top-level message, thread = its ts. Telegram private
    chat: a new topic named `title` holding the message."""
    return _t.start_thread(channel, title, text, md=md, note=note, buttons=buttons)


# --- messages -----------------------------------------------------------------------------------------------------


def post(
    channel: str,
    thread: str | None,
    text: str,
    *,
    md: str | None = None,
    note: str | None = None,
    buttons: list[Button] | None = None,
    broadcast: bool = False,
    note_below: bool = False,
    previews: bool = False,
) -> str | None:
    """Send a message; returns its ts or None (why: last_error()). Without md or note the message shows `text`, which
    may then hold mention() markup (routing's refusal). broadcast: a thread reply also shown in the channel.
    note_below: the note under the buttons instead of above them (Slack; ignored elsewhere). previews: let the app show
    previews of media links (Slack: unfurl_media); text links never unfurl."""
    return _t.post(
        channel,
        thread,
        text,
        md=md,
        note=note,
        buttons=buttons,
        broadcast=broadcast,
        note_below=note_below,
        previews=previews,
    )


def last_error() -> str:
    """Why the last post() on this thread of work failed ('' when unknown): the app's own reason where it gives one."""
    return _t.last_error()


def update(
    channel: str,
    ts: str,
    text: str,
    *,
    md: str | None = None,
    note: str | None = None,
    buttons: list[Button] | None = None,
) -> bool:
    """Replace a message the bot sent (buttons=None removes its buttons); False when refused."""
    return _t.update(channel, ts, text, md=md, note=note, buttons=buttons)


def note_only(channel: str, thread: str | None, line: str) -> str | None:
    """Post one small grey line; returns its ts or None."""
    return _t.note_only(channel, thread, line)


def end_line(channel: str, ts: str) -> bool:
    """Stop a thinking line the app shows as its own status (Telegram); False for a posted line (edit it instead)."""
    fn = getattr(_t, 'end_line', None)
    return bool(fn and fn(channel, ts))


def react_done(channel: str, ts: str) -> None:
    """The turn a message started is over: Slack takes the 👀 off; an app with react_done marks it done."""
    fn = getattr(_t, 'react_done', None)
    if fn:
        fn(channel, ts)
    else:
        _t.react(channel, ts, 'eyes', remove=True)


def rename_thread(channel: str, thread: str, title: str) -> None:
    """The task's T3 chat got a new title. Only an app with rename_thread does anything (Telegram: renames the
    private-chat topic; reply chains and Slack threads have no name). Never raises."""
    fn = getattr(_t, 'rename_thread', None)
    if fn:
        fn(channel, thread, title)


def turn_ended(channel: str, ts: str, md: str, outcome: str) -> None:
    """The turn the message (channel, ts) started is over with this final Markdown and outcome (tasks.Outcome). Only an
    app with turn_ended does anything (Telegram: rewrites the reply to the guest mention that started it)."""
    fn = getattr(_t, 'turn_ended', None)
    if fn:
        fn(channel, ts, md, outcome)


def react(channel: str, ts: str, emoji: str, remove: bool = False) -> None:
    """Add or remove a reaction (Slack shortcode name, e.g. 'eyes'); never raises."""
    _t.react(channel, ts, emoji, remove=remove)


def upload(
    channel: str, thread: str | None, paths: Iterable[str], comment: str | None = None, *, find: bool = False
) -> str | None:
    """Send files (images inline where the app can) with an optional Markdown comment. Returns the ts of the message
    that carries them where the app gives it at once; find: wait for it where the app takes a while (Slack: a video at
    top level, up to a minute). None when it isn't known (find_upload() looks again). Raises when refused."""
    return _t.upload(channel, thread, list(paths), comment=comment, find=find)


def update_caption(channel: str, ts: str, md: str) -> None:
    """Replace the comment (caption) of a message that carries uploaded files, keeping the files. Raises when the app
    refuses."""
    _t.update_caption(channel, ts, md)


def find_upload(channel: str, since: str | float) -> str | None:
    """The ts of the bot's newest message with files sent after `since` (a ts, or an epoch time), or None; one look."""
    return _t.find_upload(channel, since)


def fetch(file: Json, folder: str) -> tuple[str, str]:
    """(path here, '') of one file of a message (a Message's or ThreadMessage's 'files' entry) saved under
    FILES/<folder>, else ('', why not)."""
    return _t.fetch(file, folder)


def download(files: Iterable[Json] | None, folder: str) -> list[str]:
    """Save a message's files under FILES/<folder>; returns the paths as the agent sees them."""
    return _t.download(files, folder)


def replies(channel: str, thread: str) -> list[ThreadMessage] | None:
    """Every message of the thread (its root first), the bot's own too; None when it can't be read."""
    return _t.replies(channel, thread)


def keep(channel: str, thread: str) -> None:
    """Keep what replies(channel, thread) returns from being forgotten (a transport with a capped log pins it)."""
    pin = getattr(_t, 'keep', None)
    if pin:
        pin(channel, thread)


def sent_at(msg: ThreadMessage) -> float:
    """When the message was sent (epoch seconds): a Slack ts is that already; elsewhere the transport knows."""
    when = getattr(_t, 'sent_at', None)
    return float(when(msg)) if when else float(msg['ts'])


def thread_messages(channel: str, thread: str, trigger_ts: str, since: str | None = None) -> list[ThreadMessage]:
    """The thread so far (or, for a new top-level message, the few just before it), oldest first. since: a ts; where
    the app can fetch from there (Slack), only messages from it on, so a long thread's newest replies aren't cut off."""
    return _t.thread_messages(channel, thread, trigger_ts, since=since)


def transcript(msgs: Iterable[ThreadMessage], folder: str | None = None) -> tuple[list[str], list[str]]:
    """Messages -> (['[Oct 28 12:30] Name: text' lines], downloaded file paths), skipping the bot's own."""
    return _t.transcript(msgs, folder)


def lead_up(msgs: Iterable[ThreadMessage], user: str, before: str) -> list[ThreadMessage]:
    """`user`'s own untagged messages just before `before`, with no one else's between: an ask written in parts with
    the tag last ("readme is too long, compare them", then "@leafy")."""
    run: list[ThreadMessage] = []
    for m in sorted((m for m in msgs if float(m['ts']) < float(before)), key=lambda m: float(m['ts']), reverse=True):
        if m['user'] != user or m['bot'] or m['notice'] or m['deleted'] or m['mentioned']:
            break
        run.insert(0, m)
    return run


def ask(text: str | None) -> str:
    """The person's words, readable: without the mention that addressed the companion (its bot, or its owner's tag)."""
    return _t.ask(text)


def readable(text: str | None) -> str:
    """App markup -> plain text for people and the agent, mentions as @Name."""
    return _t.readable(text)
