"""The shared companion code running with the Telegram transport (COMPANION_APP=telegram).

chat.APP_ID (COMPANION_APP) is fixed when bot.chat is first imported, and tests/conftest.py imports the Slack kind, so this package is
its own pytest invocation:  cd companion && COMPANION_APP=telegram python -m pytest -q tests_telegram

Updates go through bot.telegram.handle_update (the poll loop's code path) into routing and the real shared modules;
only the Bot API (tests/fake_telegram.py), T3 and GitHub are faked. Every Bot API call is recorded.
"""

import json
import os
import re
import sys
import tempfile
import time

import pytest

os.environ['COMPANION_APP'] = 'telegram'
sys.path.insert(0, os.path.join(os.path.dirname(__file__), '..', 'tests'))  # fake_telegram, FakeStore, FakeGitHub

ROOT = tempfile.mkdtemp(prefix='companion-tg-test-')
for sub in ('secrets', 'data', 'files', 't3'):
    os.makedirs(os.path.join(ROOT, sub))
for name, value in {'owner.txt': '1001', 'bot-token.txt': '123:TEST-TOKEN', 'agent-key.txt': 'key'}.items():
    with open(os.path.join(ROOT, 'secrets', name), 'w') as f:
        f.write(value)
os.environ.update(
    COMPANION_SECRETS=f'{ROOT}/secrets',
    COMPANION_DATA=f'{ROOT}/data',
    COMPANION_FILES=f'{ROOT}/files',
    COMPANION_T3=f'{ROOT}/t3',
    COMPANION_MODE='tag',
    COMPANION_PUBLISH_CHANNEL='-100555',
)

from bot import (  # noqa: E402
    asks,
    chat,
    config,
    drafts,
    errands,
    jobs,
    machine,
    main,  # noqa: F401  (imports every module that registers a handler)
    outbox,
    polls,
    posts,
    publish,
    requests,
    reviews,
    routing,
    state,
    t3,
    tasks,
)
from bot import telegram as tg  # noqa: E402
from fake_telegram import FakeTelegram, group, message  # noqa: E402
from test_telegram import FakeStore  # noqa: E402

assert chat.APP_ID == 'telegram' and not chat.ACTS_AS_OWNER

OWNER = '1001'
ROUTE = {'project': '/workspace/platform', 'by': 'default', 'why': 'nothing named a project'}  # bot/projects.py
COMPANION_DIR = os.path.join(ROOT, 'data')

# Slack markup that must never reach the Bot API: <@U..>, <http..>, <!channel>, :shortcodes:
SLACK_LEAKS = [
    ('user mention', re.compile(r'<@[UWB][A-Z0-9]+')),
    ('slack link', re.compile(r'<https?://[^>|]*\|')),
    ('angle link', re.compile(r'<https?://')),
    ('broadcast', re.compile(r'<![a-z]+')),
    ('shortcode', re.compile(r'(?<![\w/:]):[a-z][a-z0-9_+-]+:(?![\w/])')),
]
TEXT_KEYS = ('text', 'markdown', 'caption', 'name')


def _strings(value, key=''):
    """(key, string) for every text-bearing field of a Bot API payload."""
    if isinstance(value, dict):
        for k, v in value.items():
            yield from _strings(v, k)
    elif isinstance(value, list):
        for v in value:
            yield from _strings(v, key)
    elif isinstance(value, str) and key in TEXT_KEYS:
        yield key, value


def leaks(fake):
    """Slack markup, or Markdown that went out as plain text, in any recorded call."""
    found = []
    for method, params, _ in fake.calls:
        for key, text in _strings(params):
            for label, rx in SLACK_LEAKS:
                if rx.search(text):
                    found.append(f'{method}.{key}: {label} in {text[:120]!r}')
            plain = 'parse_mode' not in params and key == 'text' and method in ('sendMessage', 'editMessageText')
            if plain and re.search(r'\]\((https?|tg)://', text):
                found.append(f'{method}.text: markdown link sent as plain text: {text[:120]!r}')
    return found


@pytest.fixture(autouse=True)
def api(monkeypatch, tmp_path):
    """A fake Bot API, a clean transport and clean bot state; asserts at the end that no Slack markup leaked."""
    fake, store = FakeTelegram(), FakeStore()
    fake.store = store
    monkeypatch.setattr(tg, 'call', fake)
    monkeypatch.setattr(tg, 'COMP', store)
    monkeypatch.setattr(tg, 'OWNER', OWNER)
    monkeypatch.setattr(tg, '_TOKEN', ['123:TEST-TOKEN'])
    monkeypatch.setattr(tg, 'FILES', str(tmp_path / 'tg-files'))
    monkeypatch.setattr(tg, 'GROUP_WAIT', 0)
    monkeypatch.setattr(tg, '_sleep', lambda s: None)
    for name in (
        '_me',
        '_logs',
        '_index',
        '_kinds',
        '_origin',
        '_asks',
        '_topic_fail',
        '_people',
        '_chats',
        '_values',
        '_groups',
        '_saved',
        '_live',
    ):
        monkeypatch.setattr(tg, name, {})
    monkeypatch.setattr(tg, '_state', {'offset': 0})
    for name in ('_cbs', '_tagged', '_workspace'):
        monkeypatch.setattr(tg, name, [])
    monkeypatch.setattr(tg, '_mine', set())
    monkeypatch.setattr(tg, '_kept', set())
    monkeypatch.setattr(tg, '_actions', tg._actions)  # the handlers the shared modules registered at import
    monkeypatch.setattr(tg, '_dirty', set())
    monkeypatch.setattr(tg, '_gone', set())
    monkeypatch.setattr(tg, '_flushed', [0.0])
    monkeypatch.setattr(tg, '_last_ok', [0.0])
    monkeypatch.setattr(tg, '_loaded', [True])
    monkeypatch.setattr(tg, '_fetch', lambda path: fake.files[os.path.basename(path).rsplit('.', 1)[0]])
    monkeypatch.setattr(jobs, 'run_later', lambda fn, *args: fn(*args))
    monkeypatch.setattr(config, 'log', lambda *a: None)
    monkeypatch.setattr(tg, 'log', lambda *a: None)
    for module in (errands, outbox, requests, routing, publish, drafts, asks, posts, polls, tasks, reviews):
        if hasattr(module, 'log'):
            monkeypatch.setattr(module, 'log', lambda *a: None)
    for k in ('tasks', 'polls', 'drafts'):
        state.state[k].clear()
    state.state['refused'].clear()
    for k in (
        'review_queue',
        'review_batch',
        'review_run',
        'pulls',
        'github_people',
        'github_repos',
        'awaiting_invite',
        'inbox',
    ):
        state.state.pop(k, None)
    requests._pending.clear()
    requests._known.clear()
    publish._last = 0.0
    set_settings({})
    tg.connect()
    fake.calls.clear()
    yield fake
    problems = leaks(fake)
    assert not problems, 'Slack markup or unrendered Markdown reached the Bot API:\n' + '\n'.join(problems)


def set_settings(values):
    """Write settings.json with a bumped mtime so it is re-read at once."""
    path = os.path.join(COMPANION_DIR, 'settings.json')
    with open(path, 'w') as f:
        json.dump(values, f)
    stamp = time.time() + 1000 + len(json.dumps(values))
    os.utime(path, (stamp, stamp))


def receive(event, mentioned=False):
    """Not used by the Telegram tests; test_reviews imports it by name."""
    raise NotImplementedError


def agent_sends(task, *items, raw=None):
    """The agent writes send.json (these items, or `raw` as the whole file) and the outbox takes it."""
    box = os.path.join(outbox.OUTBOX, task['outbox'])
    os.makedirs(box, exist_ok=True)
    with open(os.path.join(box, 'send.json'), 'w') as f:
        json.dump(raw if raw is not None else list(items), f)
    outbox.tick(task)
    return box


def ended(task, outcome='answered'):
    """End the turn under way, as a finished chat would."""
    machine.end_turn(task, outcome)


@pytest.fixture
def agent(monkeypatch):
    """A fake T3: idle chats that record what the bot starts and sends."""
    log = type('T3Log', (), {'started': [], 'sent': [], 'answers': []})()
    monkeypatch.setattr(t3, 'agent_up', lambda: True)
    monkeypatch.setattr(t3, 'release', lambda tid: {'ok': True})
    monkeypatch.setattr(t3, 'busy', lambda tid: False)
    monkeypatch.setattr(t3, 'waiting_question', lambda tid: False)
    monkeypatch.setattr(t3, 'has_open_run', lambda tid: False)
    monkeypatch.setattr(t3, 'run_error', lambda tid: '')
    monkeypatch.setattr(t3, 'send', lambda tid, msg: log.sent.append((tid, msg)) or {'ok': True})
    monkeypatch.setattr(
        t3,
        'start_thread',
        lambda project, title, msg: (log.started.append((project, title, msg)) or f'T_{len(log.started)}', ''),
    )
    return log


def snapshot(status, answer=None, **extra):
    """t3.snapshot() for a chat whose last turn ended as `status`."""
    msgs = [('m1', state.now_iso(), answer)] if answer else []
    base = {
        'running': False,
        'last_status': status,
        'last_done': state.now_iso(),
        'messages': msgs,
        'requests': [],
        'workers': [],
        'prs': [],
    }
    return lambda tid, since: {**base, **extra}


# --- helpers shared by the scenario files -------------------------------------------------------------------------


def feed(update):
    tg.handle_update(update)


def say(text, chat=None, frm=None, **extra):
    """The owner (or `frm`) writes a message; returns its message_id."""
    u = message(text, chat=chat, frm=frm, **extra)
    feed(u)
    return u['message']['message_id']


def topic_of(fake):
    """The id of the newest topic the bot created (the fake numbers them from 9000)."""
    return str(9000 + len(fake.of('createForumTopic')) - 1)


def sent(fake, chat_id=None):
    """Every message the bot sent: [(method, params)] for the send*/edit* methods, optionally to one chat."""
    names = {'sendMessage', 'sendRichMessage', 'sendPhoto', 'sendDocument', 'sendVideo', 'sendMediaGroup'}
    return [(m, p) for m, p, _ in fake.calls if m in names and (chat_id is None or p.get('chat_id') == chat_id)]


def body(params):
    """The text of a send/edit call, whichever form it took."""
    return (params.get('rich_message') or {}).get('markdown') or params.get('text') or params.get('caption') or ''


def everything(fake):
    """All recorded text of the send and edit calls joined, to search."""
    return '\n'.join(body(p) for m, p, _ in fake.calls if m.startswith(('send', 'edit')) or m == 'sendRichMessage')


def join_group(fake, chat_obj):
    """The bot is added to a group: the my_chat_member update the transport learns it from."""
    feed(
        {
            'update_id': 1,
            'my_chat_member': {
                'chat': chat_obj,
                'from': {'id': int(OWNER), 'is_bot': False, 'first_name': 'Sam'},
                'new_chat_member': {'status': 'member'},
            },
        }
    )


GROUP = group(-100777, 'Team')
