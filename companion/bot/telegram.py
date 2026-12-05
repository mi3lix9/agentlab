"""Telegram transport (the contract is bot/chat.py): the raw Bot API over HTTPS, long polling, rich messages.

Threads: in the bot's private chat a thread is a topic (createForumTopic; only where Telegram said topics are on for the
bot, getMe.has_topics_enabled, or a message came with a message_thread_id); everywhere else it is the root message of a
reply chain (in a forum supergroup, the topic id). The bot is in two kinds of chats: private ones (a chat id is the
person's user id) and groups, which count only when the owner added the bot (anyone can add a bot to a group).
History: Telegram has no history API, so every message seen or sent is kept in a bounded, persisted log per
(chat, thread), with the edits Telegram reports (it never reports deletions); people and groups are remembered the same
way. replies() and thread_messages() read that log. Persisted rows live in the companion store under `tg:`.
"""

import base64
import contextlib
import hashlib
import itertools
import json
import mimetypes
import os
import re
import threading
import time
import urllib.error
import urllib.request
import uuid
from collections.abc import Callable, Iterable
from concurrent.futures import ThreadPoolExecutor
from typing import Any

from . import config
from . import telegram_format as fmt
from .config import AGENT_FILES, COMP, DM_LINES, FILES, NAME, OWNER, RECENT, RECENT_DM, log, secret
from .shapes import Action, Button, Channel, Json, Message, Task, ThreadMessage
from .state import state
from .when import say

APP = 'Telegram'
ACTS_AS_OWNER = False
HISTORY = False
KNOWS_DELETIONS = False  # the Bot API never reports a deleted message: a message missing from the log is just old

API = 'https://api.telegram.org'
RICH_LIMIT = 30000  # the API allows 32768 characters per rich message
RICH_MAX = 32000  # ...counted after escaping
HTML_LIMIT = 3900  # 4096 per sendMessage
PLAIN_LIMIT = 4000
CAPTION_LIMIT = 1024  # per photo/video/document caption
MAX_DOWNLOAD = 20 * 1024 * 1024  # what getFile serves bots
MAX_UPLOAD = 50 * 1024 * 1024
POLL_SECONDS = 50
LOG_PER_THREAD, LOG_THREADS, LOG_TEXT = 500, 300, 4096  # a mirrored thread is read back whole: keep it long
INDEX_MAX = 20000  # message -> thread entries, kept apart from the logs so that old replies still find their task
PEOPLE_MAX, VALUES_MAX, KINDS_MAX, CALLBACKS_MAX = 3000, 4000, 5000, 500
HEADS_MAX, ORIGINS_MAX, KEPT_MAX = 2000, 5000, 1000  # oldest first out; a topic's kind is never evicted
GROUPS_PER_PERSON = 20
GROUP_WAIT = 1.0  # seconds to collect the photos of an album into one message
ALLOWED_UPDATES = ['message', 'edited_message', 'callback_query', 'my_chat_member', 'guest_message']
GUEST_PREFIX = 'tg:guest:'  # store rows of guest mode, pruned after GUEST_KEEP
GUEST_STATE = 'tg:guest:chat:'  # a guest chat (guest_...) -> its reply to the latest mention and the turn's state
GUEST_CONV = 'tg:guest:conv:'  # a conversation in a chat the bot is a guest in -> the DM message that started its task
GUEST_MSG = 'tg:guest:msg:'  # a mention (chat:message) -> its conversation
GUEST_LAST = 'tg:guest:last:'  # a chat -> its latest conversation (a reply to the bot's own reply continues it)
GUEST_KEEP = 14 * 86400
MEMBER = ('member', 'administrator', 'creator', 'restricted')
# Everyone who writes in a group the owner added the bot to gets access (the "access" setting), e.g. a team group.
GROUP_ACCESS = os.environ.get('COMPANION_GROUP_ACCESS') == '1'
# Team groups (comma-separated chat ids): everyone in them counts as an admin, so no sales-only guard there.
TEAM_GROUPS = {g.strip() for g in os.environ.get('COMPANION_TEAM_GROUPS', '').split(',') if g.strip()}
# In groups, behave like a member: answer the question asked (a reply to it), with no footers or helper lines.
NATIVE = os.environ.get('COMPANION_NATIVE') == '1'
# In groups, each topic is one task (one agent chat), and the General chat (or a group without topics) is one more.
GROUP_TOPICS = os.environ.get('COMPANION_GROUP_TOPICS') == '1'
GENERAL = '1'  # the thread id of a group's General chat; posted into without message_thread_id
STT = os.environ.get('COMPANION_STT', '')  # a speech-to-text service: voice notes reach the agent as text

# Slack reaction names -> the emoji Telegram lets a bot react with (anything else is silently skipped).
REACTIONS = {
    'eyes': '👀',
    'white_check_mark': '👍',
    'heavy_check_mark': '👍',
    '+1': '👍',
    'thumbsup': '👍',
    '-1': '👎',
    'thumbsdown': '👎',
    'x': '👎',
    'fire': '🔥',
    'tada': '🎉',
    'pray': '🙏',
    'heart': '❤',
    'hundred': '💯',
    'thinking_face': '🤔',
    'ok_hand': '👌',
    'pencil2': '✍',
    'zap': '⚡',
    'trophy': '🏆',
    'handshake': '🤝',
    'robot_face': '👾',
}

_TOKEN: list[str] = []
_lock = threading.RLock()
_me: Json = {}  # id, username, name, topics (topic mode on), at
_workspace: list[str] = []
_handlers: list[Callable[[Message], None]] = []
_watchers: list[Callable[[str, str], None]] = []
_actions: list[tuple[str | re.Pattern[str], Callable[[Action], None]]] = []
_state: dict[str, int] = {'offset': 0}
_logs: dict[tuple[str, str], list[Json]] = {}  # (chat, thread or '') -> [entry]
_index: dict[tuple[str, str], str] = {}  # (chat, message id) -> thread or ''; persisted per chat, not evicted with logs
_kept: set[tuple[str, str]] = set()  # logs of mirrored threads (chat, thread): never evicted, nor their roots
_mine: set[tuple[str, str]] = set()  # logs the bot has written in: the last ones to be evicted
_cbs: list[str] = []  # ids of the button presses already handled (Telegram redelivers an unconfirmed update)
_tagged: list[str] = []  # messages whose edit added the bot's tag, already handed on
_kinds: dict[str, str] = {}  # 'chat:thread' -> 'topic' | 'reply' | 'general'
_asks: dict[str, str] = {}  # 'chat:thread' -> the newest message addressed to the bot in a General chat
# 'chat:message' -> the thread of a sent message that replies to it (_route): an ask quoted inside a reply chain is not
# the chain's root, so the bot's message is logged under the chain (_sent) and a reply to it finds the same task
_quoted: dict[str, str] = {}
QUOTED_MAX = 2000
_origin: dict[str, str] = {}  # 'chat:thread' -> the message that started it, when that lives outside the thread
_heads: dict[str, str] = {}  # 'chat:topic' -> the message start_thread posted first (a topic's id is not a message's)
_people: dict[str, Json] = {}  # uid -> {id, name, username, bot, dm, groups: [chat ids they were seen in]}
_chats: dict[str, Json] = {}  # chat id -> {id, name, type, username, forum, member, trusted (the owner added the bot)}
_values: dict[str, list[str]] = {}  # button id -> [action, value]
_groups: dict[tuple[str, str], Message] = {}  # (chat, media_group_id) -> the album's first message
_saved: dict[str, str] = {}  # downloaded path -> its file_id (two files of one name must not overwrite each other)
_dirty: set[Any] = set()
_gone: set[tuple[str, str]] = set()
_flushed = [0.0]
_last_ok = [0.0]
_loaded = [False]
_stop = threading.Event()
_failed = threading.local()  # why the last send on this thread failed, for last_error()
_pool = ThreadPoolExecutor(max_workers=8, thread_name_prefix='tg')


# --- Bot API ------------------------------------------------------------------------------------------------------


class TelegramError(Exception):
    def __init__(self, method: str, code: int, description: str, retry_after: int = 0) -> None:
        super().__init__(f'{method}: {description}')
        self.method, self.code, self.description, self.retry_after = method, code, description, retry_after


def _token() -> str:
    if not _TOKEN:
        _TOKEN.append(secret('bot-token.txt'))
    return _TOKEN[0]


def _scrub(text: object) -> str:
    s = str(text)
    with contextlib.suppress(Exception):
        s = s.replace(_token(), '<token>')
    return re.sub(r'bot\d+:[\w-]+', 'bot<token>', s)


def _sleep(seconds: float) -> None:
    time.sleep(seconds)


def _multipart(params: Json, files: dict[str, tuple[str, bytes]]) -> tuple[bytes, str]:
    boundary = uuid.uuid4().hex
    body: list[bytes] = []
    for k, v in params.items():
        val = v if isinstance(v, str) else json.dumps(v)
        body.append(f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"\r\n\r\n{val}\r\n'.encode())
    for k, (fname, data) in files.items():
        safe = re.sub(r'["\r\n]', '_', fname)
        head = f'--{boundary}\r\nContent-Disposition: form-data; name="{k}"; filename="{safe}"\r\n'
        body.append(head.encode() + b'Content-Type: application/octet-stream\r\n\r\n' + data + b'\r\n')
    body.append(f'--{boundary}--\r\n'.encode())
    return b''.join(body), f'multipart/form-data; boundary={boundary}'


def call(
    method: str,
    _files: dict[str, tuple[str, bytes]] | None = None,
    _timeout: float = 30,
    _wait: bool = True,
    **params: Any,
) -> Any:
    """One Bot API request; returns `result`. Raises TelegramError. Retries flood control (429) after retry_after.
    _files: {attach name: (filename, bytes)} sends multipart/form-data. _wait=False raises on flood control instead of
    sleeping: for calls made on the poll thread, which must not stall for up to a minute."""
    params = {k: v for k, v in params.items() if v is not None}
    url = f'{API}/bot{_token()}/{method}'
    for attempt in range(4):
        if _files:
            data, ctype = _multipart(params, _files)
        else:
            data, ctype = json.dumps(params).encode(), 'application/json'
        req = urllib.request.Request(url, data=data, headers={'Content-Type': ctype})
        try:
            with urllib.request.urlopen(req, timeout=_timeout) as r:
                body = json.load(r)
        except urllib.error.HTTPError as e:
            try:
                body = json.load(e)
            except Exception:
                body = {'ok': False, 'error_code': e.code, 'description': f'HTTP {e.code}'}
        except (OSError, ValueError) as e:  # URLError, timeouts, broken JSON
            raise TelegramError(method, 0, _scrub(e)) from None
        if body.get('ok'):
            return body.get('result')
        retry = int((body.get('parameters') or {}).get('retry_after') or 0)
        if body.get('error_code') == 429 and _wait and attempt < 3 and retry <= 60:
            log(f'telegram {method}: flood control, waiting {retry} s')
            _sleep(retry + 0.5)
            continue
        raise TelegramError(method, body.get('error_code') or 0, _scrub(body.get('description') or ''), retry)
    raise TelegramError(method, 429, 'too many requests')  # pragma: no cover


def _fetch(file_path: str) -> bytes:
    """The bytes of a getFile path. The URL carries the token: never log it."""
    with urllib.request.urlopen(f'{API}/file/bot{_token()}/{file_path}', timeout=60) as r:
        data: bytes = r.read()
    return data


# --- persisted state ----------------------------------------------------------------------------------------------


def _load() -> None:
    if _loaded[0]:
        return
    _loaded[0] = True
    try:
        rows = {k: v for k, v in COMP.store_all().items() if k.startswith('tg:')}
    except Exception as e:
        log('telegram state unavailable:', str(e)[:80])
        return
    meta = rows.get('tg:meta') or {}
    _state['offset'] = int(meta.get('offset') or 0)
    _kinds.update(meta.get('kinds') or {})
    _origin.update(meta.get('origin') or {})
    _heads.update(meta.get('heads') or {})
    _kept.update((str(c), str(t)) for c, t in meta.get('kept') or [])
    _chats.update(meta.get('chats') or {})
    _cbs[:] = [str(c) for c in meta.get('cbs') or []][-CALLBACKS_MAX:]
    _people.update(rows.get('tg:people') or {})
    _values.update(rows.get('tg:values') or {})
    for k, entries in rows.items():
        if k.startswith('tg:log:'):
            cid, _, thread = k[7:].partition(':')
            _logs[(cid, thread)] = entries
            _index.update(((cid, e['id']), thread) for e in entries)
            if any(e.get('me') for e in entries):
                _mine.add((cid, thread))
    for k, rows_ in rows.items():
        if k.startswith('tg:idx:'):
            cid = k[7:]
            _index.update(((cid, mid), str(th) if th else '') for mid, th in rows_.items())
    while len(_index) > INDEX_MAX:
        del _index[next(iter(_index))]


def _flush(force: bool = False) -> None:
    with _lock:
        if not _dirty and not _gone:
            return
        if not force and time.time() - _flushed[0] < 3:
            return
        items: Json = {}
        for d in _dirty:
            if d == 'meta':
                items['tg:meta'] = {
                    'offset': _state['offset'],
                    'kinds': _kinds,
                    'origin': _origin,
                    'heads': _heads,
                    'kept': sorted(_kept),
                    'chats': _chats,
                    'cbs': _cbs,
                }
            elif d == 'people':
                items['tg:people'] = _people
            elif d == 'values':
                items['tg:values'] = _values
            elif d[0] == 'idx':
                items[f'tg:idx:{d[1]}'] = {m: int(t) if t else 0 for (c, m), t in _index.items() if c == d[1]}
            else:
                _, cid, thread = d
                if (cid, thread) in _logs:
                    items[f'tg:log:{cid}:{thread}'] = _logs[(cid, thread)]
        gone = [f'tg:log:{c}:{t}' for c, t in _gone]
        payload = json.loads(json.dumps(items))  # a snapshot, taken under the lock
        _dirty.clear()
        _gone.clear()
        _flushed[0] = time.time()
    try:
        COMP.store_put(payload)
        if gone:
            COMP.store_delete(gone)
    except Exception as e:
        log('telegram state not saved:', str(e)[:80])


def _index_add(cid: str, mid: str, thread: str) -> None:
    """Remember which thread a message belongs to (so a reply to it finds its task); lock held by the caller."""
    k = (cid, str(mid))
    if _index.get(k) != thread:
        _index.pop(k, None)  # newest last
        _index[k] = thread
        _dirty.add(('idx', cid))
    while len(_index) > INDEX_MAX:
        oldest = next(iter(_index))
        del _index[oldest]
        _dirty.add(('idx', oldest[0]))


def _log_add(cid: str, thread: str | None, entry: Json) -> None:
    th = str(thread or '')
    with _lock:
        lst = _logs.setdefault((cid, th), [])
        lst.append({**entry, 'text': (entry.get('text') or '')[:LOG_TEXT]})
        _index_add(cid, entry['id'], th)
        if entry.get('me'):
            _mine.add((cid, th))
        while len(lst) > LOG_PER_THREAD:
            # its _index entry stays: replies to it still resolve; a pinned root (see keep) stays too
            lst.pop(next((i for i, e in enumerate(lst) if not e.get('keep')), 0))
        _dirty.add(('log', cid, th))
        while len(_logs) > LOG_THREADS:
            # unrelated chatter goes first: logs the bot never wrote in, then the least recently used
            oldest = min(_logs, key=lambda k: (_pinned(k), k in _mine, _logs[k][-1]['at'] if _logs[k] else 0))
            _logs.pop(oldest)
            _mine.discard(oldest)
            _kept.discard(oldest)
            _gone.add(oldest)
            _dirty.discard(('log', *oldest))


def _pinned(k: tuple[str, str]) -> bool:
    """A log that must outlive unrelated chatter: a mirrored thread's, or one holding a pinned root."""
    return k in _kept or any(e.get('keep') for e in _logs.get(k, []))


def keep(channel: str, thread: str) -> None:
    """Never let the log of this thread, or the message that started it (it may live in the chat's top-level log:
    see _origin), fall out of the capped log: the mirror compares a copy with them."""
    cid, th = str(channel), str(thread or '')
    with _lock:
        if (cid, th) not in _kept:
            _kept.add((cid, th))
            _dirty.add('meta')
            while len(_kept) > KEPT_MAX:
                _kept.discard(min(_kept, key=lambda k: _logs[k][-1]['at'] if _logs.get(k) else 0))
        roots = {th, _origin.get(f'{cid}:{th}')} - {None, ''}
        for e in _logs.get((cid, ''), []):
            if e['id'] in roots and not e.get('keep'):
                e['keep'] = True
                _dirty.add(('log', cid, ''))


def _cap(d: dict[str, str], limit: int) -> None:
    while len(d) > limit:
        del d[next(iter(d))]  # the oldest first: a dict keeps insertion order


def _set_kind(cid: str, thread: str, kind: str) -> None:
    with _lock:
        k = f'{cid}:{thread}'
        if _kinds.get(k) != kind:
            _kinds.pop(k, None)
            _kinds[k] = kind
            while len(_kinds) > KINDS_MAX:
                # never a topic: forgetting one would post into it as a reply in the main chat
                victim = next((x for x, v in _kinds.items() if v != 'topic'), None)
                if victim is None:
                    break
                del _kinds[victim]
            _dirty.add('meta')


def _see(user: Json, dm: bool | None = None, group: str | None = None) -> None:
    """Remember a person (dm: they have a private chat with the bot; group: a group they were seen in)."""
    uid = str(user['id'])
    old = _people.get(uid) or {}
    full = ' '.join(x for x in (user.get('first_name'), user.get('last_name')) if x)
    new: Json = {
        'id': uid,
        'name': full or user.get('username') or uid,
        'username': user.get('username') or '',
        'bot': bool(user.get('is_bot')),
        'dm': old.get('dm', False) if dm is None else dm,
        'groups': old.get('groups') or [],
    }
    if group and str(group) not in new['groups']:
        new['groups'] = [*new['groups'], str(group)][-GROUPS_PER_PERSON:]
    if new != old:
        with _lock:
            _people[uid] = new
            while len(_people) > PEOPLE_MAX:
                del _people[next(k for k in _people if k != str(OWNER))]
            _dirty.add('people')


def _grant(uid: str) -> None:
    access = config.COMP.setting('access') or []
    if uid != str(OWNER) and uid not in access:
        config.COMP.set_settings({'access': [*access, uid]})
        log(f'telegram: {_people[uid]["name"]} wrote in a team group, so they can give work now')


def _see_chat(chat: Json, member: bool = True, trusted: bool | None = None) -> None:
    if chat.get('type') == 'private':
        return
    cid = str(chat['id'])
    new: Json = {
        'id': cid,
        'name': chat.get('title') or chat.get('username') or cid,
        'type': chat.get('type') or '',
        'username': chat.get('username') or '',
        'forum': bool(chat.get('is_forum')),
        'member': member,
        'trusted': (_chats.get(cid) or {}).get('trusted', False) if trusted is None else trusted,
    }
    if _chats.get(cid) != new:
        with _lock:
            _chats[cid] = new
            _dirty.add('meta')


def _changed(channel: str, ts: str | None) -> None:
    for fn in list(_watchers):
        try:
            fn(channel, ts or '')
        except Exception as e:
            log('change watcher failed:', _scrub(e))


def on_change(fn: Callable[[str, str], None]) -> Callable[[str, str], None]:
    """fn(channel, ts) after the companion posts, edits or uploads anything (ts: the message, or its thread), and for
    every message Telegram reports (ts: its thread, else the message)."""
    _watchers.append(fn)
    return fn


# --- connection ---------------------------------------------------------------------------------------------------


def _fetch_me(wait: bool = True) -> None:
    r = call('getMe', _wait=wait)
    _me.update(
        id=str(r['id']),
        username=r.get('username') or '',
        name=r.get('first_name') or '',
        topics=bool(r.get('has_topics_enabled')),
        at=time.time(),
    )


def _ensure_me() -> None:
    if not _me:
        _fetch_me(wait=False)  # may run on the poll thread


def _topics_on() -> bool:
    """Does the bot have topic mode in private chats? (re-read hourly: @BotFather can switch it)"""
    if time.time() - _me.get('at', 0) > 3600:
        with contextlib.suppress(Exception):
            _fetch_me()
    return bool(_me.get('topics'))


def connect() -> str:
    """Check the token, drop any webhook (long polling needs none) and load what was persisted."""
    _load()
    _fetch_me()
    try:
        call('deleteWebhook')
    except TelegramError as e:
        log('telegram: could not delete the webhook:', e)
    if not str(OWNER).isdigit():
        log("telegram: owner.txt should hold the owner's numeric Telegram user id (message @userinfobot to find it)")
    elif str(OWNER) not in _people:  # mentions use their name: learn it before they have written
        try:
            who = call('getChat', chat_id=int(OWNER))
            if isinstance(who, dict) and who.get('type', 'private') == 'private':
                _see({**who, 'id': int(OWNER)}, dm=None)
        except Exception as e:
            log('telegram: could not look up the owner:', _scrub(e)[:80])
    if not _me['topics']:
        log(f'telegram: topics are off for private chats with @{_me["username"]}, so each task becomes a reply chain')
    _workspace[:] = [f'https://t.me/{_me["username"]}' if _me['username'] else '']
    return _workspace[0]


def workspace() -> str:
    return _workspace[0] if _workspace else ''


def check_setup() -> list[tuple[str, str]]:
    """What the bot's setup lacks: topics in private chats (one conversation per task), a numeric owner id."""
    out: list[tuple[str, str]] = []
    if _me and not _topics_on():
        out.append(
            (
                f'Topics are off for private chats with @{_me.get("username") or "the bot"}, so every task becomes a '
                'reply chain in one conversation',
                'Turn on topics for private chats in @BotFather (Bot Settings), then restart the companion.',
            )
        )
    if not str(OWNER).isdigit():
        out.append(
            (
                "The owner is not a numeric Telegram user id, so the bot can't tell who the owner is",
                "Put the owner's numeric user id in owner.txt (message @userinfobot to find it).",
            )
        )
    return out


def serve() -> None:
    """Long-poll getUpdates until stopped. Blocks."""
    _load()
    _ensure_me()
    threading.Thread(target=_live_loop, name='telegram-live', daemon=True).start()
    wait = 1
    while not _stop.is_set():
        try:
            _poll_once()
            wait = 1
        except TelegramError as e:
            if e.code == 409:
                log('telegram: another process is polling this bot (or a webhook is set):', e)
                wait = 10
            elif e.code in (401, 404):
                log('telegram: the bot token was refused:', e)
                wait = 60
            else:
                log('telegram polling failed:', e)
                wait = min(wait * 2, 30)
            _stop.wait(wait)
        except Exception as e:
            log('telegram update failed:', _scrub(e))
            _stop.wait(2)


def _poll_once(timeout: int = POLL_SECONDS) -> None:
    ups = call(
        'getUpdates',
        offset=_state['offset'] or None,
        timeout=timeout,
        limit=100,
        allowed_updates=ALLOWED_UPDATES,
        _timeout=timeout + 15,
    )
    _last_ok[0] = time.time()
    for u in ups or []:
        try:
            job = _ingest(u)
        except Exception as e:
            log('telegram update dropped:', _scrub(e))
            job = None
        if job:
            _pool.submit(_run, job)
    if ups:
        with _lock:
            _state['offset'] = max(u['update_id'] for u in ups) + 1
            _dirty.add('meta')
    _flush(force=bool(ups))


def _run(job: Callable[[], None]) -> None:
    try:
        job()
    except Exception as e:
        log('telegram handler failed:', _scrub(e))


def handle_update(update: Json) -> None:
    """Process one update synchronously (what the poll loop does, minus the thread pool)."""
    job = _ingest(update)
    if job:
        job()


def connected() -> bool:
    return bool(_last_ok[0]) and time.time() - _last_ok[0] < 2 * POLL_SECONDS + 30


def replay(channel: str) -> None:
    """Nothing to hand on: Telegram keeps an update until the bot confirms it, so no message is ever missed."""


def on_message(handler: Callable[[Message], None]) -> None:
    _handlers.append(handler)


def on_action(action: str | re.Pattern[str], handler: Callable[[Action], None]) -> None:
    _actions.append((action, handler))


# --- incoming -----------------------------------------------------------------------------------------------------


def _ingest(u: Json) -> Callable[[], None] | None:
    """Record an update; returns the job that calls the registered handler, or None."""
    if 'callback_query' in u:
        return _ingest_callback(u['callback_query'])
    if 'my_chat_member' in u:
        _on_member(u['my_chat_member'])
        return None
    if 'guest_message' in u:
        return _on_guest(u['guest_message'])
    if 'edited_message' in u:
        return _on_edit(u['edited_message'])
    m = u.get('message')
    if m and (m.get('migrate_to_chat_id') or m.get('migrate_from_chat_id')):
        _migrate(m)  # a group became a supergroup: a service message with no words
        return None
    msg = _normalise(m) if m else None
    if m is None or msg is None:
        return None
    if _is_start(msg):
        if msg['user'] != str(OWNER):  # a stranger's /start gets no answer at all
            return None
        return lambda: _greet(msg['channel'])  # a Bot API call: on the handler pool, never the poll thread
    if m.get('media_group_id') and GROUP_WAIT > 0:
        _collect(msg, m['media_group_id'])
        return None
    return lambda: _deliver(msg)


def _deliver(msg: Message) -> None:
    for handler in list(_handlers):
        handler(msg)


# --- guest mode ---------------------------------------------------------------------------------------------------
# Guest mode (Bot API 10.0, on in @BotFather or setMySettings supports_guest_queries): someone mentions the bot, or
# replies to its message, in a chat it isn't a member of. The bot gets one guest_message and may answer it once
# (answerGuestQuery), as an inline message it can keep editing. Only people with access are answered.
# Each conversation there (a mention, and later ones replying to it or to the bot's reply, or in the same forum topic)
# is a chat of its own here, `guest_<chat>_<conversation>`, with one task and one T3 chat. Nothing goes to the owner's
# private chat: the query is held until the task says something (GUEST_HOLD), which is the reply; what it says later
# replaces it; no progress is shown; files ride in it as rich media (uploaded silently to the owner's chat for a file id, then
# deleted at once), reactions are skipped. Its ts are milliseconds, so they order with the bot's own posts.

GUEST_CH = 'guest_'
# Seconds a guest query is held for the answer itself; past it a bare "…" answers it and the answer replaces that.
# Telegram does not say how long a query stays answerable. A negative value holds it until the answer.
GUEST_HOLD = float(os.environ.get('COMPANION_GUEST_HOLD', '8'))
_guest_lock = threading.RLock()
_guests: dict[str, Json] = {}  # guest chat -> {inline, where, at, posted, answered}
_guest_lines: dict[str, str] = {}  # a thinking line's ts -> its guest chat
_guest_last_ts = [0]


def is_guest(channel: object) -> bool:
    return str(channel).startswith(GUEST_CH)


def guest_private(channel: object) -> bool:
    """A guest chat that came from a private chat between two people: it stays between them, and nothing of it is
    copied into the owner's chat with the bot."""
    return is_guest(channel) and bool(_guest_state(str(channel)).get('private'))


def _guest_ts() -> str:
    with _lock:
        _guest_last_ts[0] = max(_guest_last_ts[0] + 1, int(time.time() * 1000))
        return str(_guest_last_ts[0])


def _guest_state(channel: str) -> Json:
    st = _guests.get(channel)
    if st is None:
        try:
            st = dict(COMP.store_all().get(f'{GUEST_STATE}{channel}') or {})
        except Exception:
            st = {}
        _guests[channel] = st
    return st


def _guest_save(channel: str, st: Json) -> None:
    _guests[channel] = st
    with contextlib.suppress(Exception):
        COMP.store_put({f'{GUEST_STATE}{channel}': st})


def _guest_where(m: Json) -> str:
    chat = m.get('chat') or {}
    title = chat.get('title') or chat.get('username') or ''
    if not title and chat.get('type') == 'private':
        title = ' '.join(x for x in (chat.get('first_name'), chat.get('last_name')) if x) or 'a private chat'
    return title or 'a chat'


def _guest_ask(m: Json, where: str) -> str:
    """The ask as the owner's private chat shows it: where it came from, the words, and the message it replied to."""
    words = _clean(m.get('text') or m.get('caption') or '')
    if STT and (spoken := _spoken(m)):
        words = f'{words}\n{spoken}' if words else spoken
    lines = [
        f'Asked in {where} (a guest mention: every message you send here replaces the one reply there):',
        '',
        words or '(no words)',
    ]
    r = m.get('reply_to_message') or {}
    quoted = r.get('text') or r.get('caption') or ''
    if STT and r and (spoken := _spoken(r)):
        quoted = f'{quoted}\n{spoken}' if quoted else spoken
    if quoted or r:
        frm = r.get('from') or {}
        who = ' '.join(x for x in (frm.get('first_name'), frm.get('last_name')) if x) or frm.get('username') or ''
        lines += [
            '',
            f'Replying to {who or "a message"}:',
            '> ' + (readable(quoted) or '(no text)').replace('\n', '\n> '),
        ]
    return '\n'.join(lines)


def _guest_answer(qid: str, text: str, note: str | None = None, files: list[Json] | None = None) -> str | None:
    """The one reply a guest query allows -> its inline_message_id (None when refused). Rich (with `files`, already on
    Telegram), else rich without them, else plain text."""

    def answer(content: Json) -> Any:
        return call(
            'answerGuestQuery',
            guest_query_id=qid,
            result={'type': 'article', 'id': uuid.uuid4().hex[:32], 'title': NAME, 'input_message_content': content},
        )

    body = fmt.emoji(text)
    try:
        try:
            r = answer({'rich_message': _rich(_rich_fit(body, note), note, files)})
        except TelegramError as e:
            if not files or e.code != 400:
                raise
            log('telegram: guest reply refused its media, sending the text alone:', e)
            r = answer({'rich_message': _rich(_rich_fit(body, note), note)})
    except TelegramError as e:
        if e.code != 400:
            log('telegram: guest reply refused:', e)
            return None
        try:  # a client or chat without rich messages: plain text
            r = call(
                'answerGuestQuery',
                guest_query_id=qid,
                result={
                    'type': 'article',
                    'id': uuid.uuid4().hex[:32],
                    'title': NAME,
                    'input_message_content': {
                        'message_text': fmt.to_html(fmt.truncate(body, HTML_LIMIT)).strip() or '·',
                        'parse_mode': 'HTML',
                        'link_preview_options': {'is_disabled': True},
                    },
                },
            )
        except TelegramError as e2:
            log('telegram: guest reply refused:', e2)
            return None
    return (r or {}).get('inline_message_id') if isinstance(r, dict) else None


def _guest_conv(m: Json, rows: Json) -> str:
    """The conversation a guest mention belongs to in its chat: an earlier one when it replies to an earlier mention or
    to the bot's reply, or is in the same forum topic; else a new one, named after this message."""
    cid = str((m.get('chat') or {}).get('id'))
    r = m.get('reply_to_message') or {}
    if r.get('message_id'):
        hit = rows.get(f'{GUEST_MSG}{cid}:{r["message_id"]}')
        if hit:
            return str(hit['conv'])
        _ensure_me()
        by = {str((r.get('from') or {}).get('id')), str((r.get('via_bot') or {}).get('id'))}
        last = rows.get(f'{GUEST_LAST}{cid}')
        if _me.get('id') in by and last:
            return str(last['conv'])
    if m.get('is_topic_message') and m.get('message_thread_id'):
        return f'{cid}:t{m["message_thread_id"]}'
    return f'{cid}:m{m.get("message_id")}'


def _guest_edit(inline: str, md: str, note: str | None = None, files: list[Json] | None = None) -> None:
    body = fmt.emoji(md)
    try:
        try:
            rich = _rich(_rich_fit(body, note), note, files)
            try:
                call('editMessageText', inline_message_id=inline, rich_message=rich)
            except TelegramError as e:
                if not files or e.code != 400 or 'not modified' in e.description:
                    raise
                log('telegram: guest reply refused its media, sending the text alone:', e)
                call('editMessageText', inline_message_id=inline, rich_message=_rich(_rich_fit(body, note), note))
        except TelegramError as e:
            if e.code != 400 or 'not modified' in e.description:
                raise
            html_body = fmt.to_html(fmt.truncate(body, HTML_LIMIT))
            if note:
                html_body += f'\n\n<i>{fmt.inline_html(fmt.emoji(note))}</i>'
            call('editMessageText', inline_message_id=inline, text=html_body, parse_mode='HTML',
                 link_preview_options={'is_disabled': True})  # fmt: skip
    except TelegramError as e:
        if 'not modified' not in e.description:
            log('telegram: guest reply not updated:', e)


def _guest_show(channel: str, md: str, files: list[Json] | None = None) -> None:
    """Show this in the reply to the latest mention: its first content answers the held query, later ones edit it."""
    with _guest_lock:
        st = _guest_state(channel)
        if st.get('inline'):
            inline = st['inline']
        elif st.get('qid'):
            st['inline'] = _guest_answer(st.pop('qid'), md or '·', None, files)
            _guest_save(channel, st)
            return
        else:
            return
    _guest_edit(inline, md or '·', None, files)


def _guest_hold_over(channel: str, qid: str) -> None:
    """Nothing to say yet and the query can't wait longer: a bare "…" holds the reply until the answer replaces it."""
    with _guest_lock:
        st = _guest_state(channel)
        if st.get('qid') != qid:
            return  # answered already
        st.pop('qid')
        st['inline'] = _guest_answer(qid, '…')
        _guest_save(channel, st)


def _guest_log(channel: str, thread: str | None, text: str, files: list[Json] | None = None) -> str:
    ts = _guest_ts()
    _ensure_me()
    _log_add(
        channel,
        thread,
        {'id': ts, 'user': _me['id'], 'name': _me.get('name') or NAME, 'bot': True, 'me': True, 'text': text,
         'at': time.time(), 'files': [], **({'upload': True, 'file': files[0]} if files else {})},
    )  # fmt: skip
    for f in (files or [])[1:]:
        _log_add(
            channel,
            thread,
            {'id': _guest_ts(), 'user': _me['id'], 'name': _me.get('name') or NAME, 'bot': True, 'me': True,
             'text': '[file]', 'at': time.time(), 'files': [], 'upload': True, 'file': f},
        )  # fmt: skip
    _flush()
    return ts


def _guest_post(channel: str, thread: str | None, md: str, note: str | None) -> list[str]:
    """A message to a guest chat: it replaces the reply to the latest mention."""
    st = _guest_state(channel)
    body = md or (fmt.emoji(note) if note else '')
    ts = _guest_log(channel, thread, body)
    _guest_show(channel, body, _turn_files(channel))
    st.update(posted=True, shown=body)
    _guest_save(channel, st)
    return [ts]


def _guest_status(channel: str, line: str) -> None:
    """Progress is not shown in a guest reply: only what the task says."""


def _guest_upload(channel: str, thread: str | None, paths: list[str], comment: str | None) -> str | None:
    """Files for a guest chat: each is sent silently to the owner's chat for a Telegram file id and deleted at once,
    then the reply shows them (with the comment, or what it showed)."""
    refs: list[Json] = []
    method = {'photo': 'sendPhoto', 'video': 'sendVideo', 'document': 'sendDocument'}
    for p in paths:
        try:
            if os.path.getsize(p) > MAX_UPLOAD:
                log('telegram: file too big to send (50 MB limit):', os.path.basename(p))
                continue
            with open(p, 'rb') as f:
                data = f.read()
            kind = _kind_of(p)
            r = call(
                method[kind],
                _files={kind: (os.path.basename(p), data)},
                _timeout=180,
                chat_id=int(OWNER),
                disable_notification=True,
            )
        except (OSError, TelegramError) as e:
            log('telegram: file not staged for a guest reply:', os.path.basename(p), e)
            continue
        ref = _file_ref(r)
        try:
            call('deleteMessage', chat_id=int(OWNER), message_id=int(r['message_id']))
        except (TelegramError, KeyError, ValueError) as e:
            log('telegram: a file staged for a guest reply stayed in the private chat:', e)
        if ref:
            refs.append(ref)
    if not refs and not comment:
        raise RuntimeError("Telegram didn't accept the files")
    ts = _guest_log(channel, thread, comment or '[files]', refs)
    st = _guest_state(channel)
    if comment:
        st['shown'] = comment
    _guest_show(channel, comment or st.get('shown') or '', _turn_files(channel))
    st['posted'] = True
    _guest_save(channel, st)
    return ts


def _turn_files(channel: str) -> list[Json]:
    """The files sent to this guest chat since its latest mention (this turn), as {kind, id}."""
    since = float(_guest_state(channel).get('at') or 0)
    with _lock:
        entries = [e for (c, _), lst in _logs.items() if c == channel for e in lst]
    return [e['file'] for e in sorted(entries, key=lambda e: e['at']) if e.get('file') and e.get('at', 0) >= since]


def _on_guest(m: Json) -> Callable[[], None] | None:
    frm, qid = m.get('from') or {}, m.get('guest_query_id')
    chat = m.get('chat') or {}
    r = m.get('reply_to_message') or {}
    log(
        f'telegram: guest mention from {frm.get("id")} in a {chat.get("type")} chat',
        f'topic {m.get("message_thread_id")}' if m.get('is_topic_message') else '',
        f'replying to {r.get("message_id")}' if r else '',
        '' if qid else '(no query id)',
    )
    if not qid or not frm or frm.get('is_bot'):
        return None
    uid = str(frm['id'])
    if not config.has_access(uid):
        log('telegram: guest mention ignored: no access')
        return None  # a stranger's mention gets no answer at all

    def job() -> None:
        where = _guest_where(m)
        files = _files_of(m) + _files_of(r)
        cid = str(chat.get('id'))
        rows = COMP.store_all()
        conv = _guest_conv(m, rows)
        channel = GUEST_CH + re.sub(r'[^0-9A-Za-z-]', '_', conv)
        known = rows.get(f'{GUEST_CONV}{conv}') or {}
        first = str(known['first']) if known.get('first') else None
        before = _guest_state(channel)
        if first and not before.get('answered'):  # the turn it waited on now answers the newest mention
            if before.get('inline'):
                _guest_edit(before['inline'], 'Continued below.')
            elif before.get('qid'):
                _guest_answer(before['qid'], 'Continued below.')
        text = _guest_ask(m, where)
        _see(frm)
        ts = _guest_ts()
        _log_add(
            channel,
            first,
            {'id': ts, 'user': uid, 'name': _people.get(uid, {}).get('name') or uid, 'bot': False, 'me': False,
             'text': text, 'at': time.time(), 'files': files, 'mentioned': True},
        )  # fmt: skip
        _flush()
        now = time.time()
        private = chat.get('type') == 'private'  # someone's private chat with another person
        _guest_save(
            channel, {'qid': qid, 'where': where, 'at': now, 'posted': False, 'answered': False, 'private': private}
        )
        if GUEST_HOLD >= 0:
            t = threading.Timer(GUEST_HOLD, _guest_hold_over, (channel, qid))
            t.daemon = True
            t.start()
        COMP.store_put(
            {
                f'{GUEST_CONV}{conv}': {'first': first or ts, 'at': now},
                f'{GUEST_MSG}{cid}:{m.get("message_id")}': {'conv': conv, 'at': now},
                f'{GUEST_LAST}{cid}': {'conv': conv, 'at': now},
            }
        )
        log('telegram: guest mention', 'continues' if first else 'starts', channel)
        _deliver(_message(channel, ts, first, uid, text, files, True, False, False))

    return job


GUEST_ENDS = {
    'failed': ':x: That failed.',
    'stopped': 'Stopped.',
    'asked': 'I need a word with my owner first; the answer comes here.',
}


def turn_ended(channel: str, ts: str, md: str, outcome: str) -> None:
    """A guest chat's turn is over: the reply shows the answer (or how it ended) and the files sent this turn."""
    if not is_guest(channel):
        return
    st = _guest_state(str(channel))
    if outcome in ('answered', 'nothing_to_do', 'silent') and md.strip():
        text = md
    elif outcome == 'asked' and md.strip():
        text = md  # the question is asked right there: a reply that mentions the bot answers it
    else:
        text = GUEST_ENDS.get(outcome, 'Done.') + (f'\n\n{md}' if outcome == 'failed' and md.strip() else '')
    _guest_show(str(channel), text, _turn_files(str(channel)))
    st = _guest_state(str(channel))
    st['answered'] = True
    _guest_save(str(channel), st)
    _guest_prune()


def _guest_prune() -> None:
    with contextlib.suppress(Exception):
        old = [
            k
            for k, v in COMP.store_all().items()
            if k.startswith(GUEST_PREFIX) and time.time() - ((v or {}).get('at') or 0) > GUEST_KEEP
        ]
        if old:
            COMP.store_delete(old)


def _greet(channel: str) -> None:
    post(channel, None, f'Hi, I am {NAME}. Tell me what to work on.')


def _is_start(msg: Message) -> bool:
    return bool(
        msg['dm'] and re.fullmatch(rf'/start(@{re.escape(_me.get("username") or "-")})?', msg['raw_text'].strip(), re.I)
    )


def _collect(msg: Message, gid: str) -> None:
    """Photos of an album arrive as separate messages: hand them over as one."""
    key = (msg['channel'], gid)
    with _lock:
        first = _groups.get(key)
        if first:
            first['files'] += msg['files']
            first['mentioned'] = first['mentioned'] or msg['mentioned']
            if msg['text'] and not first['text']:
                first['text'], first['raw_text'] = msg['text'], msg['raw_text']
            return
        _groups[key] = msg
    t = threading.Timer(GROUP_WAIT, _release, (key,))
    t.daemon = True
    t.start()


def _release(key: tuple[str, str]) -> None:
    with _lock:
        msg = _groups.pop(key, None)
    if msg:
        _pool.submit(_run, lambda: _deliver(msg))


def _on_member(ev: Json) -> None:
    chat = ev['chat']
    status = (ev.get('new_chat_member') or {}).get('status')
    if chat.get('type') == 'private':
        uid = chat['id']
        frm = ev.get('from') or {}
        _see(
            {**frm, 'id': uid} if frm.get('id') == uid else {'id': uid, 'first_name': chat.get('first_name')},
            dm=status not in ('kicked', 'left'),
        )
    else:
        member = status in MEMBER
        by_owner = str((ev.get('from') or {}).get('id')) == str(OWNER)
        known = _chats.get(str(chat['id'])) or {}
        if member and not by_owner and not known.get('trusted'):
            # anyone can add a bot to a group: only groups the owner added it to are kept (and offered on the hub)
            _see_chat(chat, member=False, trusted=False)
            _leave(chat)
        else:
            _see_chat(chat, member=member, trusted=True if member and by_owner else None)
    _flush()


def _migrate(m: Json) -> None:
    """A group upgraded to a supergroup gets a new chat id (the old one stops working): Message.migrate_to_chat_id is
    sent in the old chat, migrate_from_chat_id in the new one, both with the same news. The new id inherits what the
    old one had (trust, member, name), so a group the owner added is not lost; a setting that holds the old id (a
    requests or publish channel) is rewritten, and the hub gets an event. Already-running tasks and polls keep the
    old id in the bot's state: they were answered in the old chat and end there."""
    new = m.get('migrate_to_chat_id')
    old = m['chat']['id'] if new else m.get('migrate_from_chat_id')
    new = new or m['chat']['id']
    old_id, new_id = str(old), str(new)
    with _lock:
        was = _chats.get(old_id)
        if was is None or new_id == old_id:
            return
        chat = {**was, 'id': new_id, 'type': 'supergroup', 'member': True}
        if _chats.get(new_id) == chat:
            return  # both of the news (old chat's, new chat's) came: done once
        _chats[new_id] = chat
        _chats[old_id] = {**was, 'member': False}  # it can't be posted into any more
        _dirty.add('meta')
    moved = config.replace_channel(old_id, new_id)
    COMP.event(
        'migrated',
        f'{was.get("name") or "A group"} became a supergroup',
        detail=(
            f'Telegram gave it a new id ({new_id}). '
            + (
                f'Rewrote the settings that held the old id: {", ".join(moved)}. '
                if moved
                else 'No setting held the old id. '
            )
            + 'Tasks already running in it keep answering in the old chat id: start new ones in the supergroup.'
        ),
    )
    _flush()


def _leave(chat: Json) -> None:
    try:
        call('leaveChat', _wait=False, chat_id=int(chat['id']))  # on the poll thread: never sleep on flood control
        log('telegram: left a group the owner did not add me to:', chat.get('title') or chat['id'])
    except Exception as e:
        log('telegram: could not leave an untrusted group:', _scrub(e)[:80])


def _entry(cid: str, mid: str) -> Json | None:
    th = _index.get((cid, mid))
    return next((e for e in _logs.get((cid, th), []) if e['id'] == mid), None) if th is not None else None


def _on_edit(m: Json) -> Callable[[], None] | None:
    """An edited message: the log shows its new words (marked edited) and on_change tells the mirror; an edit that adds
    the bot's tag is a new tagged message, handed on once."""
    cid, mid = str(m['chat']['id']), str(m['message_id'])
    new = m.get('text') or m.get('caption') or ''
    with _lock:
        e = _entry(cid, mid)
        old = e['text'] if e else None
        if e is not None and not e['me']:
            e.update(text=new[:LOG_TEXT] if new else e['text'], edited=True)
            _dirty.add(('log', cid, _index[(cid, mid)]))
    th = _index.get((cid, mid))
    if e is not None and not e['me']:
        _flush()
        _changed(cid, th or mid)
    if not _tags_me(new) or _tags_me(old) or (m.get('from') or {}).get('is_bot') or f'{cid}:{mid}' in _tagged:
        return None
    _tagged.append(f'{cid}:{mid}')
    del _tagged[:-500]
    if e is None:  # a message never seen: learn it as new
        msg = _normalise(m, force=True)
    else:
        msg = _message(
            cid,
            mid,
            _index.get((cid, mid)) or None,
            e['user'],
            e['text'],
            e.get('files') or [],
            True,
            m['chat'].get('type') == 'private',
            bool(e['bot']),
        )
    if msg is None:
        return None
    msg['mentioned'] = True
    return lambda: _deliver(msg)


def _files_of(m: Json) -> list[Json]:
    out: list[Json] = []

    def add(d: Json, name: str, mime: str = '') -> None:
        out.append(
            {'file_id': d['file_id'], 'name': name, 'size': d.get('file_size') or 0, 'mime': d.get('mime_type') or mime}
        )

    if m.get('photo'):
        p = max(m['photo'], key=lambda s: (s.get('file_size') or 0, (s.get('width') or 0) * (s.get('height') or 0)))
        add(p, f'photo_{p.get("file_unique_id") or p["file_id"][:10]}.jpg', 'image/jpeg')
    for kind, ext in (
        ('document', ''),
        ('video', '.mp4'),
        ('animation', '.mp4'),
        ('audio', '.mp3'),
        ('voice', '.ogg'),
        ('video_note', '.mp4'),
    ):
        d = m.get(kind)
        if d:
            add(d, d.get('file_name') or f'{kind}_{d.get("file_unique_id") or d["file_id"][:10]}{ext}')
    return out


def transcribe(data: bytes, name: str) -> str:
    """The words spoken in an audio file, from the STT service. Raises when it fails."""
    req = urllib.request.Request(
        f'{STT.rstrip("/")}/transcribe',
        data=data,
        headers={'Content-Type': 'application/octet-stream', 'X-Filename': name},
    )
    with urllib.request.urlopen(req, timeout=300) as r:
        return str(json.load(r).get('text') or '').strip()


def _spoken(m: Json) -> str:
    """A line with what was said in the message's voice note, audio or video note; '' when it has none."""
    kind = next((k for k in ('voice', 'video_note', 'audio') if m.get(k)), None)
    if not kind:
        return ''
    [f] = _files_of({kind: m[kind]})
    label = 'voice note' if kind == 'voice' else kind.replace('_', ' ')
    try:
        if f['size'] > MAX_DOWNLOAD:
            raise ValueError('over the 20 MB a bot can download')
        text = transcribe(_fetch(call('getFile', file_id=f['file_id'])['file_path']), f['name'])
    except Exception as e:
        log('telegram: could not transcribe', f['name'], _scrub(e)[:80])
        return f'🎤 ({label}: could not transcribe it; the audio is attached)'
    return f'🎤 ({label}, transcribed) {text}' if text else f'🎤 ({label}: no words heard)'


def _thread_of(m: Json, chat: Json) -> str | None:
    """The topic id, or the root of the reply chain; None for a top-level message."""
    cid = str(chat['id'])
    tid = m.get('message_thread_id')
    if GROUP_TOPICS and chat.get('type') != 'private':
        r = m.get('reply_to_message')
        root = r and (_index.get((cid, str(r['message_id']))) or str(r['message_id']))
        if root and _kinds.get(f'{cid}:{root}') == 'reply':  # a reply chain of its own, e.g. a scheduled report's
            return root
        topic = tid if m.get('is_topic_message') else None
        thread = str(topic or GENERAL)
        _set_kind(cid, thread, 'topic' if topic else 'general')
        return thread
    if tid:
        thread = str(tid)
        if chat.get('type') == 'private' or m.get('is_topic_message'):
            _set_kind(cid, thread, 'topic')
        return thread
    r = m.get('reply_to_message')
    if r and 'forum_topic_created' not in r:
        rid = str(r['message_id'])
        root = _index.get((cid, rid)) or rid
        if f'{cid}:{root}' not in _kinds:
            _set_kind(cid, root, 'reply')  # so that it is never posted into as a topic (message_thread_id)
        return root
    return None


def _tags_me(text: str | None) -> bool:
    user = _me.get('username')
    return bool(user and text and re.search(rf'(?i)(?<![\w])@{re.escape(user)}\b', text))


def _clean(text: str) -> str:
    """The words addressed to the bot: without its @mention."""
    user = _me.get('username')
    if user:
        text = re.sub(rf'(?i)(?<![\w])@{re.escape(user)}\b[ \t]*', '', text)
    return readable(text).strip()


def ask(text: str | None) -> str:
    return _clean(text or '')


def _message(
    cid: str, ts: str, thread: str | None, user: str, raw: str, files: list[Json], mentioned: bool, dm: bool, bot: bool
) -> Message:
    return {
        'channel': cid,
        'ts': ts,
        'thread': thread,
        'user': user,
        'text': _clean(raw),
        'raw_text': raw,
        'files': files,
        'mentioned': mentioned,
        'dm': dm,
        'bot': bot,
        'native': None,
    }


def _normalise(m: Json, force: bool = False) -> Message | None:
    """A Telegram message -> the chat Message (also logged, with on_change); None for the bot's own, one already seen
    (unless `force`), or one with neither words nor files."""
    chat, frm = m['chat'], m.get('from')
    if not frm:
        return None
    _ensure_me()
    cid, mid, uid = str(chat['id']), str(m['message_id']), str(frm['id'])
    if uid == _me['id'] or ((cid, mid) in _index and not force):  # the bot's own message, or one we already have
        return None
    private = chat.get('type') == 'private'
    where = None if private else cid  # the groups a person is seen in decide whether they are a colleague
    _see(frm, dm=True if private else None, group=where)
    r = m.get('reply_to_message') or {}
    if r.get('from'):
        _see(r['from'], group=where)
    _see_chat(chat)
    if GROUP_ACCESS and where and not frm.get('is_bot') and _chats[where]['trusted']:
        _grant(uid)
    raw = m.get('text') or m.get('caption') or ''
    files = _files_of(m)
    if STT and (spoken := _spoken(m)):
        raw = f'{raw}\n{spoken}' if raw else spoken
    if not raw and not files:
        return None
    thread = _thread_of(m, chat)
    mentioned = _tags_me(raw) or str((r.get('from') or {}).get('id')) == _me['id']
    if mentioned and thread and not private and (NATIVE or _kinds.get(f'{cid}:{thread}') == 'general'):
        _asks[f'{cid}:{thread}'] = mid
    _log_add(
        cid,
        thread,
        {
            'id': mid,
            'user': uid,
            'name': _people[uid]['name'],
            'bot': bool(frm.get('is_bot')),
            'me': False,
            'text': raw,
            'at': m.get('date') or time.time(),
            'files': files,
            'mentioned': mentioned,
        },
    )
    _flush()
    _changed(cid, thread or mid)
    return _message(cid, mid, thread, uid, raw, files, mentioned, private, bool(frm.get('is_bot')))


# --- buttons ------------------------------------------------------------------------------------------------------


def _data(action: str, value: object) -> str:
    """callback_data (max 64 bytes): 'action|value', or '#id' for a stored (action, value) when it doesn't fit."""
    val = '' if value is None else str(value)
    raw = f'{action}|{val}'
    if len(raw.encode()) <= 64 and not raw.startswith('#'):
        return raw
    key = '#' + base64.urlsafe_b64encode(hashlib.sha256(raw.encode()).digest())[:11].decode()
    with _lock:
        _values.pop(key, None)
        _values[key] = [str(action), val]
        while len(_values) > VALUES_MAX:
            del _values[next(iter(_values))]
        _dirty.add('values')
    return key


def _decode(data: str) -> tuple[str, str] | None:
    """(action, value), or None for a stored value that is gone."""
    if data.startswith('#'):
        stored = _values.get(data)
        return (stored[0], stored[1]) if stored else None
    action, _, value = data.partition('|')
    return action, value


def _keyboard(buttons: list[Button] | None) -> list[list[Json]] | None:
    if not buttons:
        return None
    items: list[Json] = []
    for action, label, value, style in buttons:
        b: Json = {'text': (fmt.emoji(label).strip() or '·')[:60], 'callback_data': _data(action, value)}
        if style in ('primary', 'danger'):
            b['style'] = style
        items.append(b)
    longest = max(len(b['text']) for b in items)
    width = 3 if longest <= 10 else 2 if longest <= 18 else 1
    return [items[i : i + width] for i in range(0, len(items), width)]


def _ingest_callback(cq: Json) -> Callable[[], None] | None:
    cbid = str(cq['id'])
    with _lock:
        if cbid in _cbs:  # redelivered: the offset was not saved before a restart
            return None
        _cbs.append(cbid)
        del _cbs[:-CALLBACKS_MAX]
        _dirty.add('meta')
    _see(cq['from'])
    decoded = _decode(cq.get('data') or '')
    try:  # acknowledge at once so the button stops spinning; never sleep on flood control here (the poll thread)
        ack: Json = {} if decoded else {'text': 'This button has expired.'}
        call('answerCallbackQuery', _wait=False, callback_query_id=cq['id'], **ack)
    except TelegramError as e:
        log('telegram: could not answer the button press:', e)
    if decoded is None:
        return None
    msg = cq.get('message') or {}
    cid, ts = str((msg.get('chat') or {}).get('id', '')), str(msg.get('message_id', ''))
    tid = str(msg['message_thread_id']) if msg.get('message_thread_id') else ''
    if tid and ((msg.get('chat') or {}).get('type') == 'private' or msg.get('is_topic_message')):
        _set_kind(cid, tid, 'topic')
    action: Action = {
        'action': decoded[0],
        'value': decoded[1],
        'user': str(cq['from']['id']),
        'channel': cid,
        'ts': ts,
        'thread': _index.get((cid, ts)) or tid or None,
    }

    def job() -> None:
        for matcher, handler in list(_actions):
            if matcher == action['action'] or (isinstance(matcher, re.Pattern) and matcher.match(action['action'])):
                handler(action)
                return
        log('telegram: no handler for button', action['action'])

    return job


# --- people and places --------------------------------------------------------------------------------------------


def bot_user() -> str:
    _ensure_me()
    return str(_me['id'])


def name(uid: str) -> str:
    uid = str(uid)
    return str((_people.get(uid) or {}).get('name') or uid)


def avatar(uid: str) -> str:
    return ''  # getFile URLs contain the bot token


_SKIP = r'```[\s\S]*?```|`[^`\n]*`|\[[^\]\n]*\]\([^)\n]*\)'  # code, and links: names in them stay as written


def _mentions(cid: str, md: str) -> str:
    """md with the first use of each group member's name made a mention, as a teammate would write it."""
    people = {
        p['name']: f'@{p["username"]}' if p.get('username') else mention(uid)  # rich messages drop tg://user links
        for uid, p in list(_people.items())
        if cid in p.get('groups', []) and not p.get('bot')
    }
    names = sorted((n for n in people if len(n) >= 3), key=len, reverse=True)
    if not names:
        return md
    said: set[str] = set()

    def sub(m: re.Match[str]) -> str:
        name = m.group(1)
        if name is None or name in said:
            return m.group(0)
        said.add(name)
        return people[name]

    alts = '|'.join(re.escape(n) for n in names)
    return re.sub(rf'{_SKIP}|(?<!\w)({alts})(?!\w)', sub, md)


def mention(uid: str) -> str:
    return f'[{fmt.escape_md(name(uid))}](tg://user?id={uid})'


def find_user(text: str) -> tuple[str | None, str]:
    """(user id, '') for a name, @username, tg://user link or id; (None, why) when no one or several match."""
    text = (text or '').strip()
    m = re.search(r'tg://user\?id=(\d+)', text) or re.fullmatch(r'<?@?(\d{4,})>?', text)
    if m:
        return m.group(1), ''
    want = text.lstrip('@').casefold()
    people = _colleagues()
    hits = [p for p in people if want in (p['name'].casefold(), p['username'].casefold())] or [
        p for p in people if want and (want in p['name'].casefold() or want in p['username'].casefold())
    ]
    if len(hits) == 1:
        return str(hits[0]['id']), ''
    if not hits:
        return (
            None,
            f'Nobody on Telegram is called "{text}" (people show up once they write in a group I was added to).',
        )
    return None, f'"{text}" matches {len(hits)} people ({", ".join(p["name"] for p in hits[:5])}); be more specific.'


def _colleagues() -> list[Json]:
    """People the owner may mean: those seen in a group the owner added the bot to (so they share it with the owner),
    or who were given access. Not everyone who ever wrote to a bot that anyone can find."""
    given = {str(u) for u in config.COMP.setting('access') or []}
    return [
        p
        for p in _people.values()
        if not p['bot']
        and p['id'] != str(OWNER)
        and (p['id'] in given or any((_chats.get(g) or {}).get('trusted') for g in p['groups']))
    ]


def colleagues() -> list[dict[str, str]]:
    out = [
        {'id': p['id'], 'name': f'{p["name"]} (@{p["username"]})' if p['username'] else p['name'], 'avatar': ''}
        for p in _colleagues()
    ]
    return sorted(out, key=lambda p: p['name'].casefold())


def dm_owner() -> str:
    return str(OWNER)


def open_dm(uid: str) -> str:
    """The person's private chat (its id is their user id). Raises when they haven't started the bot: Telegram bots
    can't message people first."""
    uid = str(uid)
    if uid == str(OWNER) or (_people.get(uid) or {}).get('dm'):
        return uid
    try:
        call('getChat', chat_id=int(uid))
    except (TelegramError, ValueError):
        raise RuntimeError(f"{name(uid)} hasn't started the bot in Telegram yet, so it can't message them") from None
    return uid


ADMINS_TTL = 300  # seconds a group's admin list is trusted before it is fetched again
_admins: dict[str, tuple[float, set[str]]] = {}  # group -> (fetched at, its admins' ids)


def is_admin(channel: str, user: str) -> bool:
    """Is `user` an admin (or the creator) of the group `channel`. The owner always is; a private chat has no admins
    but its person. When Telegram can't say, False: the safer guard (prompts.group_guard)."""
    if user == OWNER or is_dm(channel) or guest_private(channel) or str(channel) in TEAM_GROUPS:
        return True
    got = _admins.get(channel)
    if not got or time.time() - got[0] > ADMINS_TTL:
        try:
            ids = {str(m['user']['id']) for m in call('getChatAdministrators', chat_id=int(channel)) or []}
        except (TelegramError, ValueError) as e:
            log('telegram: no admin list for', channel, e)
            return False
        got = (time.time(), ids)
        _admins[channel] = got
    return user in got[1]


def is_dm(channel: str) -> bool:
    return bool(channel) and not str(channel).startswith('-') and not is_guest(channel)


def channels() -> list[Channel]:
    return sorted(
        ({'id': c['id'], 'name': c['name'], 'member': c['member']} for c in _chats.values() if c.get('trusted')),
        key=lambda c: c['name'].casefold(),
    )


def forget_channels() -> None:
    """Read again whether the bot is still in each group it was added to (kicks aren't always reported)."""
    for cid, c in list(_chats.items()):
        if not c.get('trusted'):
            continue
        with contextlib.suppress(Exception):
            member = call('getChatMember', chat_id=int(cid), user_id=int(bot_user()))
            _see_chat(
                {'id': cid, 'title': c['name'], 'type': c['type'], 'username': c['username'], 'is_forum': c['forum']},
                member=member.get('status') in MEMBER,
            )


def _chat_info(channel: str) -> Json | None:
    cid = str(channel)
    if cid not in _chats and not is_dm(cid):
        try:
            chat = call('getChat', chat_id=int(cid))
            member = call('getChatMember', chat_id=int(cid), user_id=int(bot_user()))
            _see_chat(chat, member=member.get('status') in MEMBER)
        except Exception as e:
            log('telegram chat unavailable:', _scrub(e)[:80])
    return _chats.get(cid)


def channel_name(channel: str) -> str:
    if is_guest(channel):
        return str(_guest_state(str(channel)).get('where') or '')
    if is_dm(channel):
        return ''
    return str((_chat_info(channel) or {}).get('name', ''))


def bot_in(channel: str) -> bool:
    if is_guest(channel):
        return True  # it answers there as a guest
    if is_dm(channel):
        return str(channel) == str(OWNER) or bool((_people.get(str(channel)) or {}).get('dm'))
    info = _chat_info(channel) or {}
    return bool(info.get('member') and info.get('trusted'))


def link(channel: str, ts: str) -> str:
    """t.me link built from what we know, with no API call; '' when there is none."""
    cid, ts = str(channel or ''), str(ts or '')
    if not cid or not ts or not _me.get('username') or is_guest(cid):
        return ''
    if is_dm(cid):
        thread = _index.get((cid, ts), ts if _kinds.get(f'{cid}:{ts}') == 'topic' else '')
        return f'https://t.me/{_me["username"]}/{thread}' if thread and _kinds.get(f'{cid}:{thread}') == 'topic' else ''
    chat = _chats.get(cid) or {}
    thread = _index.get((cid, ts), '')
    topic = thread if thread and _kinds.get(f'{cid}:{thread}') == 'topic' and thread != ts else ''
    tail = f'{topic}/{ts}' if topic else ts
    if chat.get('username'):
        return f'https://t.me/{chat["username"]}/{tail}'
    if cid.startswith('-100'):
        return f'https://t.me/c/{cid[4:]}/{tail}'
    return ''


def permalink(channel: str, ts: str) -> str:
    return link(channel, ts)  # built from what the bot knows: no call needed


def readable(text: str | None) -> str:
    """Telegram text is plain; user links ([Name](tg://user?id=N)) become @Name."""
    return re.sub(r'\[([^\]]*)\]\(tg://user\?id=(\d+)\)', lambda m: '@' + (m.group(1) or name(m.group(2))), text or '')


# --- threads ------------------------------------------------------------------------------------------------------


def _create_topic(channel: str, title: str) -> str | None:
    """A new topic in the private chat, or None."""
    topic = (fmt.emoji(title or '').strip() or 'Chat')[:128]
    try:
        thread = str(call('createForumTopic', chat_id=int(channel), name=topic)['message_thread_id'])
    except (TelegramError, KeyError, ValueError) as e:
        log('telegram: could not create a topic, using a reply chain instead:', e)
        return None
    _set_kind(str(channel), thread, 'topic')
    return thread


def rename_thread(channel: str, thread: str, title: str) -> None:
    """A topic of the private chat takes the task's new title; anything else (a reply chain, a group) has no name."""
    cid, thread = str(channel), str(thread)
    if not is_dm(cid) or _kinds.get(f'{cid}:{thread}') != 'topic':
        return
    name = (fmt.emoji(title).strip() or 'Chat')[:128]
    try:
        call('editForumTopic', chat_id=int(cid), message_thread_id=int(thread), name=name)
    except (TelegramError, ValueError) as e:
        if 'not modified' not in str(e).lower():
            log('telegram: could not rename a topic:', e)


def thread_for(channel: str, ts: str, title: str) -> str:
    cid, ts = str(channel), str(ts)
    existing = _index.get((cid, ts))
    if existing and _kinds.get(f'{cid}:{existing}') == 'topic':  # inside a topic already (a DM topic without a task)
        return existing
    if _kinds.get(f'{cid}:{ts}') == 'topic':
        return ts
    if is_dm(cid) and _topics_on():
        thread = _create_topic(cid, title)
        if thread:
            with _lock:
                _origin[f'{cid}:{thread}'] = ts
                _cap(_origin, ORIGINS_MAX)
                _dirty.add('meta')
            _flush()
            return thread
    _set_kind(cid, ts, 'reply')
    return ts


def start_thread(
    channel: str,
    title: str,
    text: str,
    *,
    md: str | None = None,
    note: str | None = None,
    buttons: list[Button] | None = None,
) -> tuple[str | None, str | None]:
    cid = str(channel)
    thread = _create_topic(cid, title) if is_dm(cid) and _topics_on() else None
    ts = post(cid, thread, text, md=md, note=note, buttons=buttons)
    if ts is None:
        return None, None
    if thread is None:
        _set_kind(cid, ts, 'reply')
        thread = ts
    else:  # callers hold `thread` where Slack's is also the head message: edits of it must find the real one
        with _lock:
            _heads[f'{cid}:{thread}'] = ts
            _cap(_heads, HEADS_MAX)
            _dirty.add('meta')
    return thread, ts


def _head_of(channel: str, ts: str) -> str:
    """The message to edit for `ts`: a topic start_thread opened stands for the head message posted in it."""
    return _heads.get(f'{channel}:{ts}', str(ts))


def _chat_id(channel: str) -> int | str:
    return int(channel) if re.fullmatch(r'-?\d+', str(channel)) else str(channel)


def _is_topic(cid: str, thread: str) -> bool:
    """Only an id that came from message_thread_id or createForumTopic is a topic; any other message id (the /start
    greeting, a reply-chain root) must be replied to, since message_thread_id=<message id> is not a thread."""
    return _kinds.get(f'{cid}:{thread}') == 'topic'


def _route(channel: str, thread: str | None) -> Json:
    p: Json = {'chat_id': _chat_id(channel)}
    if thread:
        k = f'{channel}:{thread}'
        ask = _asks.get(k)  # the newest question to the bot there (General; any group thread when NATIVE)
        if _is_topic(str(channel), str(thread)):
            p['message_thread_id'] = int(thread)
        elif not ask and _kinds.get(k) != 'general':
            ask = thread  # a reply chain: stay in it by replying to its first message
        if ask:
            p['reply_parameters'] = {'message_id': int(ask), 'allow_sending_without_reply': True}
            if str(ask) != str(thread):
                with _lock:
                    _quoted[f'{channel}:{ask}'] = str(thread)
                    _cap(_quoted, QUOTED_MAX)
    return p


# --- sending ------------------------------------------------------------------------------------------------------

_NO_FALLBACK = re.compile(
    r'chat not found|blocked|kicked|thread|rights|deactivated|forbidden|message to edit|can.t be edited', re.I
)


def _rich(body: str, note: str | None, files: list[Json] | None = None) -> Json:
    """The rich_message for untrusted Markdown: `<` and `&` become entities (the footer is built from escaped HTML).
    `files` ({kind, id}: files already on Telegram) follow the text: photos and videos (a collage when several), then
    the rest."""
    safe = fmt.safe_md(body)
    media, blocks = _media_blocks(files or [])
    md = '\n\n'.join(x for x in (safe, blocks, fmt.footer(note) if note else '') if x)
    return {'markdown': md, **({'media': media} if media else {})}


RICH_MEDIA_MAX = 50  # per rich message
RICH_LINK = {'photo': 'photo', 'video': 'video', 'animation': 'video', 'audio': 'audio', 'document': 'document'}


def _media_blocks(files: list[Json]) -> tuple[list[Json], str]:
    """Rich Markdown for files already on Telegram -> (InputRichMessageMedia list, the blocks that show them)."""
    files = [f for f in files if f.get('id') and f.get('kind') in RICH_LINK][:RICH_MEDIA_MAX]
    media = [{'id': f'm{i}', 'media': {'type': f['kind'], 'media': f['id']}} for i, f in enumerate(files)]
    shown = [f'![](tg://{RICH_LINK[f["kind"]]}?id=m{i})' for i, f in enumerate(files)]
    visual = [x for x, f in zip(shown, files, strict=True) if f['kind'] in ('photo', 'video', 'animation')]
    rest = [x for x, f in zip(shown, files, strict=True) if f['kind'] not in ('photo', 'video', 'animation')]
    parts = ['<tg-collage>\n' + '\n'.join(visual) + '\n</tg-collage>' if len(visual) > 1 else '\n'.join(visual)]
    return media, '\n\n'.join(p for p in [*parts, *rest] if p)


def _rich_split(text: str, note: str | None = None) -> list[str]:
    """Pieces of Markdown whose escaped form (plus the footer) fits a rich message."""
    limit = RICH_LIMIT
    while True:
        chunks = fmt.split(text, limit)
        if limit < 500 or all(len(_rich(c, note)['markdown']) <= RICH_MAX for c in chunks):
            return chunks
        limit = limit * 3 // 4


def _rich_fit(text: str, note: str | None = None) -> str:
    """One piece cut so that its escaped form (plus the footer) fits."""
    limit = RICH_LIMIT
    while True:
        cut = fmt.truncate(text, limit)
        if limit < 500 or len(_rich(cut, note)['markdown']) <= RICH_MAX:
            return cut
        limit = limit * 3 // 4


def _file_ref(m: Json) -> Json | None:
    """A sent message's file as rich media can reuse it: {kind, id} (the largest photo size), or None."""
    if m.get('photo'):
        return {'kind': 'photo', 'id': m['photo'][-1]['file_id']}
    for kind in ('video', 'animation', 'audio', 'document'):
        if (m.get(kind) or {}).get('file_id'):
            return {'kind': kind, 'id': m[kind]['file_id']}
    return None


def _sent(route: Json, mid: object, text: str, upload: bool = False, file: Json | None = None) -> None:
    cid = str(route['chat_id'])
    reply = str((route.get('reply_parameters') or {}).get('message_id') or '')
    thread = str(route.get('message_thread_id') or _quoted.get(f'{cid}:{reply}') or reply)
    _ensure_me()
    _log_add(
        cid,
        thread,
        {'id': str(mid), 'user': _me['id'], 'name': _me.get('name') or NAME, 'bot': True, 'me': True, 'text': text,
         'at': time.time(), 'files': [], **({'upload': True} if upload else {}), **({'file': file} if file else {})},
    )  # fmt: skip
    _flush()


def _send_one(route: Json, chunk: str, note: str | None, rich: bool, extra: Json, previews: bool = False) -> list[str]:
    """One chunk -> ids of the messages sent (a rich message, else HTML, else plain text)."""
    if not rich:
        r = call('sendMessage', text=chunk, link_preview_options={'is_disabled': not previews}, **route, **extra)
        _sent(route, r['message_id'], chunk)
        return [str(r['message_id'])]
    try:
        r = call('sendRichMessage', rich_message=_rich(chunk, note), **route, **extra)
        _sent(route, r['message_id'], chunk or note or '')
        return [str(r['message_id'])]
    except TelegramError as e:
        if e.code not in (400, 404) or _NO_FALLBACK.search(e.description):
            raise
        log('telegram: rich message refused, sending HTML instead:', e)
    ids: list[str] = []
    pieces = fmt.split(chunk, HTML_LIMIT) or ['']
    for i, piece in enumerate(pieces):
        last = i == len(pieces) - 1
        body = fmt.to_html(piece) + (f'\n\n<i>{fmt.inline_html(fmt.emoji(note))}</i>' if note and last else '')
        r = call(
            'sendMessage',
            text=body.strip() or '·',
            parse_mode='HTML',
            link_preview_options={'is_disabled': not previews},
            **route,
            **(extra if last else {}),
        )
        _sent(route, r['message_id'], piece or note or '')
        ids.append(str(r['message_id']))
    return ids


def _send(
    channel: str,
    thread: str | None,
    text: str,
    *,
    md: str | None,
    note: str | None,
    kb: list[list[Json]] | None,
    previews: bool = False,
) -> list[str]:
    if not (md or note) and re.search(r'\]\(tg://user\?id=', text):  # a mention in the fallback text is Markdown
        md = text
    if is_guest(channel):
        return _guest_post(str(channel), thread, fmt.emoji(md or text or ''), note)
    if NATIVE and not is_dm(channel):  # a member's message has no grey footer, and mentions people by name
        note = None
        md = _mentions(str(channel), md) if md else md
    rich = bool(md or note)
    if not (rich or text):
        return []
    route = _route(channel, thread)
    chunks = _rich_split(fmt.emoji(md or ''), note) if rich else fmt.split(fmt.emoji(text), PLAIN_LIMIT)
    ids: list[str] = []
    _failed.why = ''
    try:
        for i, chunk in enumerate(chunks):
            last = i == len(chunks) - 1
            extra = {'reply_markup': {'inline_keyboard': kb}} if kb and last else {}
            ids += _send_one(route, chunk, note if last else None, rich, extra, previews)
    except (TelegramError, ValueError) as e:
        log('telegram send failed:', _scrub(e))
        _failed.why = _scrub(e)
    return ids


def last_error() -> str:
    """Telegram's own reason the last send on this thread failed ('' if it didn't)."""
    return str(getattr(_failed, 'why', ''))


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
    """Returns the ts of the message (of the last one holding the buttons, if a long text was split), or None.
    note_below and broadcast mean nothing here."""
    kb = _keyboard(buttons)
    ids = _send(channel, thread, text, md=md, note=note, kb=kb, previews=previews)
    if not ids:
        return None
    ts = ids[-1] if kb else ids[0]
    _changed(str(channel), thread or ts)
    return ts


def _edit(channel: str, ts: str, text: str, *, md: str | None = None, note: str | None = None, kb: Any = None) -> None:
    """Edit a text message (rich when md or a note is given). Raises TelegramError; an unchanged text is not an error."""
    cid = str(channel)
    base: Json = {'chat_id': _chat_id(channel), 'message_id': int(ts), 'reply_markup': {'inline_keyboard': kb or []}}
    rich = bool(md or note)
    body = fmt.emoji(md or '') if rich else fmt.emoji(text or '')
    try:
        if rich:
            try:
                call('editMessageText', rich_message=_rich(_rich_fit(body, note), note), **base)
            except TelegramError as e:
                if e.code != 400 or _NO_FALLBACK.search(e.description) or 'not modified' in e.description:
                    raise
                log('telegram: rich edit refused, editing as HTML instead:', e)
                html_body = fmt.to_html(fmt.truncate(body, HTML_LIMIT))
                if note:
                    html_body += f'\n\n<i>{fmt.inline_html(fmt.emoji(note))}</i>'
                call('editMessageText', text=html_body, parse_mode='HTML', **base)
        else:
            call('editMessageText', text=fmt.truncate(body, PLAIN_LIMIT) or '·', **base)
    except TelegramError as e:
        if 'not modified' in e.description:
            return
        raise
    _log_text(cid, ts, body or note or '')


def _log_text(cid: str, ts: str, text: str) -> None:
    with _lock:
        th = _index.get((cid, str(ts)))
        for e in _logs.get((cid, th), []) if th is not None else []:
            if e['id'] == str(ts):
                e['text'] = text[:LOG_TEXT]
                _dirty.add(('log', cid, th))


def update(
    channel: str,
    ts: str,
    text: str,
    *,
    md: str | None = None,
    note: str | None = None,
    buttons: list[Button] | None = None,
) -> bool:
    _failed.why = ''
    if is_guest(channel):
        if ts in _guest_lines:
            _guest_status(str(channel), note or text)
        else:
            body = fmt.emoji(md or text or '')
            _guest_show(str(channel), body, _turn_files(str(channel)))
            _log_text(str(channel), str(ts), body)
        return True
    if is_live(ts):
        return _live_update(channel, ts, note or text)
    try:
        if not (md or note) and re.search(r'\]\(tg://user\?id=', text):
            md = text
        _edit(channel, _head_of(channel, ts), text, md=md, note=note, kb=_keyboard(buttons))
    except (TelegramError, ValueError) as e:
        log('telegram edit failed:', _scrub(e))
        _failed.why = _scrub(e)
        return False
    _changed(str(channel), _index.get((str(channel), str(ts))) or ts)
    return True


LIVE_PREFIX = 'live:'  # the ts of a thinking line shown as Telegram's own status, not as a message
THINKING_LINE = ':seedling:'
TYPING_EVERY, DRAFT_EVERY = 4.0, 20.0  # seconds: a chat action lasts 5, a draft 30
_live: dict[str, Json] = {}  # live ts -> {route, thread, dm, draft_id, text, sent}
_live_lock = threading.Lock()
_live_ids = itertools.count(int(time.time()) % 1_000_000 * 1000 + 1)


def _plain(line: str) -> str:
    return re.sub(r':[a-z0-9_+-]+:\s*', '', line)


def _live_text(line: str) -> str:
    """The step to show: '' for a bare 'thinking…' (Telegram shows its own Thinking… placeholder)."""
    text = _plain(line).strip()
    return '' if text.rstrip('.…').lower() == 'thinking' else text


def _live_send(entry: Json) -> None:
    route = entry['route']
    where = {'message_thread_id': route['message_thread_id']} if 'message_thread_id' in route else {}
    try:
        if entry['dm']:
            call('sendMessageDraft', chat_id=route['chat_id'], draft_id=entry['draft_id'], text=entry['text'], **where)
        else:
            call('sendChatAction', chat_id=route['chat_id'], action='typing', **where)
    except TelegramError as e:
        log('telegram: status not shown:', _scrub(e))
    entry['sent'] = time.time()


def _live_start(channel: str, thread: str | None, line: str, ts: str | None = None) -> str:
    """Show the thinking line as the app's own status: a draft in a private chat, "typing…" in a group."""
    ts = ts or f'{LIVE_PREFIX}{next(_live_ids)}'
    n = ts.removeprefix(LIVE_PREFIX)
    entry: Json = {
        'route': _route(channel, thread),
        'thread': thread,
        'dm': is_dm(channel),
        'draft_id': int(n) if n.isdigit() else next(_live_ids),
        'text': _live_text(line),
        'sent': 0.0,
    }
    with _live_lock:
        _live[ts] = entry
    _live_send(entry)
    return ts


def _task_showing(ts: str) -> Task | None:
    return next((t for t in list(state['tasks'].values()) if (line := t.get('line')) and line['ts'] == ts), None)


def is_live(ts: str | None) -> bool:
    return str(ts or '').startswith(LIVE_PREFIX)


def end_line(channel: str, ts: str) -> bool:
    """Stop a live status; True if ts was one (a sent message ends a draft or typing status on its own)."""
    if _guest_lines.pop(ts, None):
        return True
    if not is_live(ts):
        return False
    with _live_lock:
        _live.pop(ts, None)
    return True


def _live_update(channel: str, ts: str, line: str) -> bool:
    with _live_lock:
        entry = _live.get(ts)
    if entry is None:  # after a restart, or once a note stopped it: show it again in its task's thread
        task = _task_showing(ts)
        _live_start(channel, task['thread_ts'] if task else None, line, ts)
    elif line.startswith(THINKING_LINE):
        entry['text'] = _live_text(line)
        _live_send(entry)
    else:  # not a thinking step (paused, retrying): said once as a message, and the status stops
        end_line(channel, ts)
        post(channel, entry['thread'], _plain(line), note=line)
    return True


def _live_loop() -> None:
    """Keep each status showing while a task still shows it (a line dropped without end_line must not type forever)."""
    while not _stop.is_set():
        time.sleep(1.0)
        with _live_lock:
            entries = list(_live.items())
        for ts, entry in entries:
            if time.time() - entry['sent'] < (DRAFT_EVERY if entry['dm'] else TYPING_EVERY):
                continue
            if _task_showing(ts):
                _live_send(entry)
            else:
                with _live_lock:
                    _live.pop(ts, None)


def note_only(channel: str, thread: str | None, line: str) -> str | None:
    if is_guest(channel):  # progress, in the reply until the turn's first message
        ts = f'{LIVE_PREFIX}{next(_live_ids)}'
        _guest_lines[ts] = str(channel)
        _guest_status(str(channel), line)
        return ts
    if line.startswith(THINKING_LINE):
        return _live_start(channel, thread, line)
    if NATIVE and not is_dm(channel) and line.startswith(':jigsaw:'):  # helpers are the agent's business
        return None
    return post(channel, thread, _plain(line), note=line)


def react_done(channel: str, ts: str) -> None:
    """The turn this message started is over: 👀 becomes 👍 (a bot has one reaction per message)."""
    react(channel, ts, 'white_check_mark')


def react(channel: str, ts: str, emoji: str, remove: bool = False) -> None:
    sign = REACTIONS.get(str(emoji).strip(':'))
    if not sign or is_guest(channel):
        return
    with contextlib.suppress(Exception):
        call(
            'setMessageReaction',
            chat_id=_chat_id(channel),
            message_id=int(ts),
            reaction=[] if remove else [{'type': 'emoji', 'emoji': sign}],
        )


def _kind_of(path: str) -> str:
    mime = mimetypes.guess_type(path)[0] or ''
    ext = os.path.splitext(path)[1].lower()
    if ext in ('.png', '.jpg', '.jpeg'):
        return 'photo'
    if mime == 'video/mp4' or ext in ('.mp4', '.mov'):
        return 'video'
    return 'document'


def _caption(comment: str | None) -> Json | None:
    """Markdown -> caption params (HTML), or None when it is too long for a caption (1024 characters)."""
    if not comment:
        return None
    html_text = fmt.to_html(fmt.emoji(comment)).strip()
    return {'caption': html_text, 'parse_mode': 'HTML'} if len(html_text) <= CAPTION_LIMIT else None


def _send_files(route: Json, batch: list[tuple[str, bytes]], caption: Json | None = None) -> list[str]:
    """Send files (an album when there are several, photos and videos may mix), `caption` on the first; a photo or video
    Telegram refuses goes out as a document. Returns the message ids."""
    method = {'photo': 'sendPhoto', 'video': 'sendVideo', 'document': 'sendDocument'}
    cap = caption or {}
    if len(batch) > 1:
        media = [
            {'type': _kind_of(p), 'media': f'attach://f{i}', **(cap if i == 0 else {})}
            for i, (p, _) in enumerate(batch)
        ]
        try:
            res = call(
                'sendMediaGroup',
                _files={f'f{i}': (os.path.basename(p), d) for i, (p, d) in enumerate(batch)},
                _timeout=180,
                media=media,
                **route,
            )
            for m, (p, _) in zip(res, batch, strict=False):
                _sent(route, m['message_id'], f'[file: {os.path.basename(p)}]', upload=True, file=_file_ref(m))
            return [str(m['message_id']) for m in res]
        except TelegramError as e:
            log('telegram: album failed, sending the files one by one:', e)
    ids: list[str] = []
    for path, data in batch:
        kind, extra = _kind_of(path), (cap if not ids else {})
        try:
            r = call(method[kind], _files={kind: (os.path.basename(path), data)}, _timeout=180, **route, **extra)
        except TelegramError as e:
            if kind == 'document':
                log('telegram: file not sent:', os.path.basename(path), e)
                continue
            try:
                r = call(
                    'sendDocument', _files={'document': (os.path.basename(path), data)}, _timeout=180, **route, **extra
                )
            except TelegramError as e2:
                log('telegram: file not sent:', os.path.basename(path), e2)
                continue
        ids.append(str(r['message_id']))
        _sent(route, r['message_id'], f'[file: {os.path.basename(path)}]', upload=True, file=_file_ref(r))
    return ids


def upload(
    channel: str, thread: str | None, paths: Iterable[str], comment: str | None = None, *, find: bool = False
) -> str | None:
    """Send the files (photos and videos as albums of up to 10, other files as documents) with the comment as the first
    one's caption (posted before them when too long). Returns the ts of the message carrying the caption (the first
    file's); raises when Telegram took nothing. `find` is moot: Telegram answers with the message at once."""
    if is_guest(channel):
        return _guest_upload(str(channel), thread, list(paths or []), comment)
    route = _route(channel, thread)
    groups: dict[str, list[tuple[str, bytes]]] = {'photo': [], 'video': [], 'document': []}
    for p in paths or []:
        try:
            if os.path.getsize(p) > MAX_UPLOAD:
                log('telegram: file too big to send (50 MB limit):', os.path.basename(p))
                continue
            with open(p, 'rb') as f:
                groups[_kind_of(p)].append((p, f.read()))
        except OSError as e:
            log('telegram: file unreadable:', os.path.basename(p), e)
    media = groups['photo'] + groups['video']
    batches = [media[i : i + 10] for i in range(0, len(media), 10)]
    batches += [groups['document'][i : i + 10] for i in range(0, len(groups['document']), 10)]
    caption, first = _caption(comment), None
    if comment and (caption is None or not batches):
        first = post(channel, thread, comment, md=comment)
    for b in batches:
        ids = _send_files(route, b, caption if first is None else None)
        if ids and first is None:
            first = ids[0]
    if first is None and (batches or comment):  # like Slack's API errors: callers must not report it as sent
        raise RuntimeError("Telegram didn't accept the files or the message")
    if first is not None:
        _changed(str(channel), thread or first)
    return first


def update_caption(channel: str, ts: str, md: str) -> None:
    """Replace the caption of a message carrying files. A message that is plain text (the comment was too long for a
    caption and went out on its own) is edited as text instead. A caption holds 1024 characters: a longer one is cut
    to fit (and logged). Raises when Telegram refuses, like Slack's chat.update."""
    cid = str(channel)
    if is_guest(cid):
        st = _guest_state(cid)
        st['shown'] = md
        _guest_show(cid, md, _turn_files(cid))
        _guest_save(cid, st)
        return
    ts = _head_of(cid, ts)
    with _lock:
        entry = _entry(cid, str(ts))
    as_text = entry is not None and not entry.get('upload')
    if not as_text:
        text = fmt.emoji(md or '')
        html_text, limit = fmt.to_html(text).strip(), len(text)
        if len(html_text) > CAPTION_LIMIT:
            while len(html_text) > CAPTION_LIMIT and limit > 40:
                limit = limit * 3 // 4
                html_text = fmt.to_html(fmt.truncate(text, limit)).strip()
            log(f'telegram: the new caption is too long for a caption ({len(text)} characters), sent shortened')
        try:
            call(
                'editMessageCaption',
                chat_id=_chat_id(channel),
                message_id=int(ts),
                caption=html_text,
                parse_mode='HTML',
            )
            _log_text(cid, ts, text)
        except TelegramError as e:
            if 'not modified' in e.description:
                return
            as_text = 'no caption' in e.description  # a text message after all
            if not as_text:
                raise
    if as_text:
        _edit(channel, ts, '', md=md)
    _changed(cid, _index.get((cid, str(ts))) or ts)


def find_upload(channel: str, since: str | float) -> str | None:
    """The newest message with files the bot sent in this chat after `since` (a message id of this chat, or an epoch
    time), from the local log."""
    cid, s = str(channel), str(since or '')
    epoch = float(since) if re.fullmatch(r'\d+(\.\d+)?', s) and float(since) > 1e9 else 0.0
    # a message id of another chat (a draft's topic in the owner's DM) means nothing here: then take the newest upload
    after = int(s) if s.isdigit() and not epoch and (cid, s) in _index else 0
    with _lock:
        found = [
            (int(e['id']), float(e.get('at') or 0))
            for (c, _), entries in _logs.items()
            if c == cid
            for e in entries
            if e.get('upload')
        ]
    newer = [i for i, at in found if i > after and at > epoch]
    return str(max(newer)) if newer else None


def _free_name(fname: str, taken: set[str]) -> str:
    """fname, or fname_2, fname_3... when this name is taken (files must not overwrite each other)."""
    stem, ext = os.path.splitext(fname)
    name_, n = fname, 1
    while name_ in taken:
        n += 1
        name_ = f'{stem}_{n}{ext}'
    taken.add(name_)
    return name_


def fetch(file: Json, folder: str) -> tuple[str, str]:
    """(path here, '') of one file of a message saved under FILES/<folder>, else ('', why not)."""
    return _save(file, folder, set())


def _save(file: Json, folder: str, used: set[str]) -> tuple[str, str]:
    """fetch(), where `used` holds the names this download already took (added to)."""
    if not file.get('file_id'):
        return '', 'Telegram gave no file id for it'
    fid = str(file['file_id'])
    fname = re.sub(r'[^\w.\-]+', '_', file.get('name') or fid[:12])[:80]
    dest = os.path.join(FILES, folder)
    try:
        big = int(file.get('size') or 0) > MAX_DOWNLOAD
        info = {} if big else call('getFile', file_id=fid)
        if big or (info.get('file_size') or 0) > MAX_DOWNLOAD:
            log('telegram: file too big for a bot to download (20 MB limit):', fname)
            return '', 'it is over the 20 MB a bot can download'
        data = _fetch(info['file_path'])
        os.makedirs(dest, exist_ok=True)
        with _lock:
            taken = used | {n for n in os.listdir(dest) if _saved.get(os.path.join(dest, n)) != fid}
            fname = _free_name(fname, taken)  # the same file again keeps its name; another of that name gets a suffix
            used.add(fname)
            path = os.path.join(dest, fname)
            _saved[path] = fid
        with open(path, 'wb') as w:
            w.write(data)
        os.chmod(path, 0o644)
    except Exception as e:
        log('telegram: file download failed:', fname, _scrub(e)[:80])
        return '', f"couldn't download it: {_scrub(e)[:100]}"
    return path, ''


def download(files: Iterable[Json] | None, folder: str) -> list[str]:
    """Save a message's files under FILES/<folder>; returns the paths as the agent sees them."""
    used: set[str] = set()
    got = (_save(f, folder, used)[0] for f in files or [])
    return [f'{AGENT_FILES}/{folder}/{os.path.basename(p)}' for p in got if p]


# --- history ------------------------------------------------------------------------------------------------------


def _thread_message(e: Json) -> ThreadMessage:
    raw = e.get('text') or ''
    me = bool(e.get('me'))
    return {
        'ts': str(e['id']),
        'user': '' if e.get('bot') and not me else str(e['user']),
        'name': NAME if me else str(e.get('name') or name(e['user'])),
        'text': _clean(raw) if not me else raw.strip(),
        'raw_text': raw,
        'files': list(e.get('files') or []),
        'bot': bool(e.get('bot')),
        'me': me,
        'mentioned': bool(e.get('mentioned')),
        'edited': bool(e.get('edited')),
        'deleted': False,  # Telegram does not report deletions
        'at': float(e.get('at') or 0),
        'notice': False,
        'native': None,
    }


def _sorted(entries: Iterable[Json]) -> list[ThreadMessage]:
    seen: set[str] = set()
    out: list[ThreadMessage] = []
    for e in sorted(entries, key=lambda e: int(e['id'])):
        if e['id'] not in seen:
            seen.add(e['id'])
            out.append(_thread_message(e))
    return out


def replies(channel: str, thread: str) -> list[ThreadMessage] | None:
    """Every message of the thread from the local log, its root first (a topic's root is the message that started it,
    when that lives outside the topic); None when the bot has seen nothing there."""
    cid, th = str(channel), str(thread or '')
    with _lock:
        top = _logs.get((cid, ''), [])
        starts = {th, _origin.get(f'{cid}:{th}')}
        entries = [e for e in top if e['id'] in starts] + _logs.get((cid, th), [])
        return _sorted(entries) or None


def thread_messages(channel: str, thread: str, trigger_ts: str, since: str | None = None) -> list[ThreadMessage]:
    """The thread from the local log (a new top-level message: the few just before it), oldest first. `since`: only
    messages from that ts on."""
    cid, th, trigger = str(channel), str(thread or ''), str(trigger_ts or '')
    with _lock:
        top = _logs.get((cid, ''), [])
        if th and th != trigger:
            starts = {th, trigger, _origin.get(f'{cid}:{th}')}
            entries = [e for e in top if e['id'] in starts] + _logs.get((cid, th), [])
        else:
            dm = is_dm(cid)
            at = next((e['at'] for e in top if e['id'] == trigger), time.time())
            entries = [
                e
                for e in top
                if at - (RECENT_DM if dm else RECENT) <= e['at'] <= at
                and (not trigger.isdigit() or int(e['id']) <= int(trigger))
            ][-(DM_LINES if dm else 12) :]
        msgs = _sorted(entries)
    return [m for m in msgs if float(m['ts']) >= float(since)] if since else msgs


def sent_at(msg: ThreadMessage) -> float:
    """When the message was sent: its ts is a message id, so the time the log kept with it (0 when unknown)."""
    return float(msg.get('at') or 0)


def transcript(msgs: Iterable[ThreadMessage], folder: str | None = None) -> tuple[list[str], list[str]]:
    """Messages -> ('[Oct 28 12:30] Name: text' lines, downloaded file paths), skipping the bot's own."""
    lines: list[str] = []
    files: list[str] = []
    for m in msgs:
        if m['me']:
            continue
        who = m['name'] or name(m['user'] or '?')
        if m['bot']:
            who += ' (app)'
        when = say(sent_at(m) or time.time(), 'stamp')
        lines.append(f'[{when}] {who}: {readable(m["raw_text"].strip())}')
        got = download(m['files'], folder) if folder and m['files'] else []
        if got:
            lines.append('    attached: ' + ', '.join(os.path.basename(g) for g in got))
        files += got
    return lines, files
