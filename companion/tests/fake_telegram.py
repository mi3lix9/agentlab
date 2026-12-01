"""A fake Telegram Bot API for tests: records every call() and answers like the real one, and builds updates."""

import itertools

from bot.telegram import TelegramError

BOT_ID, BOT_NAME = 777, 'companion_bot'
OWNER_ID = 1001


def user(uid=OWNER_ID, first='Sam', last='', username=None, is_bot=False):
    u = {'id': uid, 'is_bot': is_bot, 'first_name': first}
    if last:
        u['last_name'] = last
    if username:
        u['username'] = username
    return u


def private(uid=OWNER_ID):
    return {'id': uid, 'type': 'private', 'first_name': 'Sam'}


def group(gid=-100123456, title='Team', username=None, forum=False):
    c = {'id': gid, 'type': 'supergroup', 'title': title}
    if username:
        c['username'] = username
    if forum:
        c['is_forum'] = True
    return c


class FakeTelegram:
    """Callable standing in for bot.telegram.call. `fail[method]` is a list of TelegramError raised in turn."""

    def __init__(self, topics=True):
        self.calls = []
        self.fail = {}
        self.topics = topics
        self.updates = []  # queued for getUpdates
        self.ids = {}  # chat -> last message id
        self.topic_ids = itertools.count(9000)
        self.files = {'F1': b'file-bytes'}
        self.file_sizes = {}
        self.store = None  # set by the test fixture
        self.waits = {}  # method -> the _wait flag of each call (False: the caller must not sleep on flood control)

    def __call__(self, method, _files=None, _timeout=30, _wait=True, **params):
        self.calls.append((method, params, _files))
        self.waits.setdefault(method, []).append(_wait)  # what each call asked for: _wait=False never sleeps
        queue = self.fail.get(method)
        if queue:
            err = queue.pop(0)
            if err is not None:
                raise err
        return getattr(self, '_' + method, self._default)(**params)

    def of(self, method):
        return [p for m, p, _ in self.calls if m == method]

    def _default(self, **p):
        return True

    def _getMe(self):  # noqa: N802
        return {
            'id': BOT_ID,
            'is_bot': True,
            'first_name': 'Companion',
            'username': BOT_NAME,
            'has_topics_enabled': self.topics,
        }

    def _message(self, chat_id, **p):
        n = self.ids[chat_id] = self.ids.get(chat_id, 100) + 1
        return {'message_id': n, 'chat': {'id': chat_id}, 'date': 1_700_000_000}

    _sendMessage = _sendRichMessage = _message  # noqa: N815

    def _sendPhoto(self, chat_id, **p):  # noqa: N802
        m = self._message(chat_id)
        return {**m, 'photo': [{'file_id': f'small-{m["message_id"]}'}, {'file_id': f'photo-{m["message_id"]}'}]}

    def _sendVideo(self, chat_id, **p):  # noqa: N802
        m = self._message(chat_id)
        return {**m, 'video': {'file_id': f'video-{m["message_id"]}'}}

    def _sendDocument(self, chat_id, **p):  # noqa: N802
        m = self._message(chat_id)
        return {**m, 'document': {'file_id': f'doc-{m["message_id"]}'}}

    def _sendMediaGroup(self, chat_id, media, **p):  # noqa: N802
        out = []
        for item in media:
            m = self._message(chat_id)
            out.append({**m, item['type']: [{'file_id': f'photo-{m["message_id"]}'}] if item['type'] == 'photo'
                        else {'file_id': f'{item["type"]}-{m["message_id"]}'}})  # fmt: skip
        return out

    def _getChat(self, chat_id):  # noqa: N802
        if isinstance(chat_id, int) and chat_id > 0:  # a person who has started the bot
            return {'id': chat_id, 'type': 'private', 'first_name': 'Sam' if chat_id == OWNER_ID else f'User{chat_id}'}
        return True

    admins = ()  # user ids getChatAdministrators returns for any group

    def _getChatAdministrators(self, chat_id):  # noqa: N802
        return [
            {'status': 'administrator', 'user': {'id': i, 'is_bot': False, 'first_name': f'U{i}'}} for i in self.admins
        ]

    def _createForumTopic(self, chat_id, name, **p):  # noqa: N802
        return {'message_thread_id': next(self.topic_ids), 'name': name}

    def _answerGuestQuery(self, guest_query_id, result):  # noqa: N802
        return {'inline_message_id': f'IM-{guest_query_id}'}

    def _getUpdates(self, **p):  # noqa: N802
        ups, self.updates = self.updates, []
        return ups

    def _getFile(self, file_id):  # noqa: N802
        return {'file_id': file_id, 'file_path': f'docs/{file_id}.bin', 'file_size': self.file_sizes.get(file_id, 10)}


def api_error(code, description, retry_after=0):
    return TelegramError('x', code, description, retry_after)


_ids = itertools.count(1)


def message(text: str | None = 'hello', chat=None, frm=None, mid=None, **extra):
    m = {
        'message_id': mid or next(_ids) + 500,
        'date': 1_700_000_000 + next(_ids),
        'chat': chat or private(),
        'from': frm or user(),
        'text': text,
    }
    m.update(extra)
    return {'update_id': next(_ids) + 10_000, 'message': m}


def callback(data, mid=300, *, chat=None, frm=None, thread=None, cbid=None):
    m = {'message_id': mid, 'chat': chat or private(), 'date': 1}
    if thread:
        m['message_thread_id'] = thread
    return {
        'update_id': next(_ids) + 10_000,
        'callback_query': {'id': cbid or f'cq{next(_ids)}', 'from': frm or user(), 'message': m, 'data': data},
    }
