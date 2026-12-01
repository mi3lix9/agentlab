"""A case's mirror: the colleague's thread, copied message by message into the case's copy thread, so the owner
reads exactly what was said there, by whom, where and when: the colleague's words, the companion's replies, anyone
else's, and their files. A copy is never a summary.

The chat app is the source of truth. sync() reads the whole thread (chat.replies) and brings the copies in line with it
(new messages copied in order, edits applied, deletions shown), so running it again changes nothing. It runs whenever
the thread changes (chat.on_change: a message there, anyone's, new, edited or deleted, and the companion's own posts,
edits and uploads) and in a sweep of live threads (main.watch_mirrors) for anything those missed. Each copy is a record
in its own state (fsm.COPY), and its files in theirs (fsm.ATTACHMENT). On Slack a copy shows the message's own blocks
(slack_mirror.py); elsewhere its words as Markdown under a head line."""

import hashlib
import json
import re
import threading
import time
from types import ModuleType

from . import attachments, chat, jobs, machine
from .config import NAME, log
from .fsm import ATTACHMENT, COPY
from .shapes import Attachment, Copy, CopyState, Json, Mirror, Task, ThreadMessage
from .state import key_of, lock, save, state
from .text import first_sentence, quote
from .when import say

SWEEP_EVERY = 60
ALIVE = 24 * 3600  # a thread quiet this long is no longer swept; its next message syncs it again

_busy: dict[str, bool] = {}  # task key -> another sync was asked for while one ran
_guard = threading.Lock()


def follows(task: Task) -> bool:
    """Is the task's thread mirrored: a case with a copy thread elsewhere (an errand's thread is the owner's). Never a
    group whose asks stay in it (config.GROUP_DIRECT), even for a case opened before that was on."""
    from .tasks import group_direct  # noqa: PLC0415 (tasks imports cases, which imports this module)

    c = task.get('case')
    if group_direct(task['channel']):
        return False
    return bool(c and c['copy'] and (c['copy']['ch'], c['copy']['ts']) != (task['channel'], task['thread_ts']))


def begin(task: Task) -> None:
    """A new case: the mirror copies the whole thread, from its first message."""
    task['mirror'] = {'since': '', 'latest': 0.0, 'copies': {}}


def _task_at(channel: str, ts: str) -> Task | None:
    """The mirrored task whose thread is at `ts`, or holds the message `ts`."""
    for t in list(state['tasks'].values()):
        if t.get('channel') != channel or not follows(t):
            continue
        m = t.get('mirror')
        if t['thread_ts'] == ts or (m is not None and ts in m['copies']):
            return t
    return None


@chat.on_change
def _ours(channel: str, ts: str) -> None:
    """A message changed (anyone's, the companion's posts, edits and uploads too): if it is in a mirrored thread, sync
    it now."""
    task = _task_at(channel, ts) if ts else None
    if task:
        jobs.run_later(sync, task)


def sweep() -> None:
    """Sync every live mirrored thread: a running turn, or a message within ALIVE."""
    now = time.time()
    for t in list(state['tasks'].values()):
        m = t.get('mirror')
        if follows(t) and m is not None and (machine.running(t) or now - m['latest'] < ALIVE):
            sync(t)


def sync(task: Task) -> None:
    """Bring the case's copies in line with the thread. One sync per task at a time; one asked for meanwhile runs
    right after."""
    k = key_of(task)
    with _guard:
        if k in _busy:
            _busy[k] = True
            return
        _busy[k] = False
    try:
        again = True
        while again:
            _sync(task)
            with _guard:
                again, _busy[k] = _busy[k], False
    finally:
        with _guard:
            _busy.pop(k, None)


def _sync(task: Task) -> None:
    if not follows(task):
        return
    msgs = chat.replies(task['channel'], task['thread_ts'])
    if msgs is None:
        return
    with lock:
        m = task.get('mirror')
        if m is None:  # a case from before the mirror: it copies what comes from now on
            m = {'since': max((x['ts'] for x in msgs), key=float, default=''), 'latest': 0.0, 'copies': {}}
            task['mirror'] = m
        m['latest'] = max([m['latest'], *(chat.sent_at(x) for x in msgs)])
    here = _place(task)
    there = _where(task)
    present = {x['ts'] for x in msgs}
    for msg in msgs:
        ts = msg['ts']
        if (m['since'] and float(ts) <= float(m['since'])) or _skipped(msg):
            continue
        c = m['copies'].get(ts)
        if msg['deleted']:  # deleted, its replies kept
            if c and not COPY.is_(c['state'], 'deleted'):
                _deleted(here, c)
        elif c is None or COPY.is_(c['state'], 'failed'):
            if not _copy(task, m, here, there, msg, c):
                break  # the app refuses: the rest wait for the next sync, so the copies keep the thread's order
        elif not COPY.is_(c['state'], 'deleted') and _sig(msg) != c['sig']:
            _edited(task, here, there, msg, c)
    chat.keep(task['channel'], task['thread_ts'])  # a capped log must not forget what the copy is compared with
    for ts, c in list(m['copies'].items()):
        # only an app that reports deletions can tell "deleted" from "no longer in what we kept" (Telegram's capped log)
        if chat.KNOWS_DELETIONS and ts not in present and not COPY.is_(c['state'], 'deleted'):
            _deleted(here, c)
    save()


def _place(task: Task) -> tuple[str, str]:
    """The case's copy thread: the mirror writes nowhere else."""
    c = task.get('case')
    assert c and c['copy'], 'a mirror needs a case with a copy'
    return c['copy']['ch'], c['copy']['ts']


def _where(task: Task) -> str:
    ch = task['channel']
    name = chat.channel_name(ch)
    return f'#{name}' if name else (f'DM with {NAME}' if chat.is_dm(ch) else 'a private conversation')


def _slack() -> ModuleType | None:
    """The Slack copies (slack_mirror.py) on Slack, else None: the Markdown copies below."""
    if chat.slack_module() is None:
        return None
    from . import slack_mirror  # noqa: PLC0415  (Slack only: it imports the Slack transport)

    return slack_mirror


def _native(msg: ThreadMessage) -> Json:
    assert msg['native'] is not None, 'a Slack message keeps its own'
    return msg['native']


def _skipped(msg: ThreadMessage) -> bool:
    """The app's notices (someone joined or left): nobody's words, never copied."""
    sm = _slack()
    return sm.skipped(_native(msg)) if sm else msg['notice']


def _sig(msg: ThreadMessage) -> str:
    """What the message says, as its copy shows it (and its files). A change is an edit."""
    sm = _slack()
    if sm:
        return str(sm.sig(_native(msg)))
    said = [msg['raw_text'], [f.get('id') or f.get('name') for f in msg['files']]]
    return hashlib.sha1(json.dumps(said, sort_keys=True, default=str).encode()).hexdigest()[:16]


def _who(msg: ThreadMessage) -> str:
    """Whoever wrote the message: a person, the companion, or another app."""
    sm = _slack()
    if sm:
        return str(sm.who(_native(msg))[0])
    return NAME if msg['me'] else msg['name'] or 'An app'


def _md(task: Task, there: str, msg: ThreadMessage, mark: str = '') -> str:
    """A copy as Markdown: who, where (a link to the message), when, an edit mark; then the words, mentions as names."""
    link = chat.link(task['channel'], msg['ts'])
    place = f'[{there}]({link})' if link else there
    line = f'**{_who(msg)}**  ·  {place}  ·  {say(chat.sent_at(msg), "stamp")}' + (f'  ·  _{mark}_' if mark else '')
    words = chat.readable(msg['raw_text']).strip()
    return line + ('\n' + quote(words) if words else '')


def _missed(files: list[Attachment]) -> str:
    """A line naming the files that didn't come through, and why ('' when all did)."""
    missed = [a for a in files if not ATTACHMENT.is_(a['state'], 'sent', 'ready')]
    said = ' · '.join(f'{a["name"]} {a["state"]}' + (f' ({a["note"]})' if a['note'] else '') for a in missed)
    return f':paperclip: _{said}_' if said else ''


def _summary(name: str, msg: ThreadMessage) -> str:
    """Notification text: 'Salah: the first sentence'."""
    sm = _slack()
    if sm:
        return str(sm.summary(name, _native(msg)))
    words = first_sentence(chat.readable(msg['raw_text']), 150)
    n = len(msg['files'])
    return f'{name}: {words}' if words else f'{name} sent {n} file{"s" if n != 1 else ""}' if n else name


def _post(
    task: Task, here: tuple[str, str], there: str, msg: ThreadMessage, files: list[Attachment], mark: str = ''
) -> str:
    """Post a copy, files and all: its ts ('' when the app doesn't say where an upload landed). Raises when refused."""
    name = _who(msg)
    sm = _slack()
    if sm:
        native = _native(msg)
        blocks = [sm.head(task, there, native, mark), *sm.body(native)]
        return str(sm.post(here, _summary(name, msg), blocks, sm.plain_body(native), files))
    md = _md(task, there, msg, mark)
    ready = [a for a in files if ATTACHMENT.is_(a['state'], 'ready')]
    if ready:
        try:
            ts = chat.upload(here[0], here[1], [a['path'] for a in ready], comment=md, find=True)
        except Exception as e:
            log('mirror upload failed:', e)
            for a in ready:
                a['state'], a['note'] = (
                    ATTACHMENT.to(a['state'], 'failed'),
                    f"{chat.APP} didn't take it: {str(e)[:120]}",
                )
        else:
            for a in ready:
                a['state'] = ATTACHMENT.to(a['state'], 'sent')
            return ts or ''
    note = _missed(files) or None
    ts = chat.post(here[0], here[1], _summary(name, msg), md=md, note=note)
    if not ts:
        raise RuntimeError((chat.last_error() or f'{chat.APP} refused the copy')[:200])
    return ts


def _folder(task: Task) -> str:
    return 'mirror/' + re.sub(r'[^\w.-]+', '_', key_of(task))


def _copy(task: Task, m: Mirror, here: tuple[str, str], there: str, msg: ThreadMessage, c: Copy | None) -> bool:
    """A message not copied yet (or whose copy failed): copy it. False when the app refused it."""
    name = _who(msg)
    files = attachments.fetched(msg['files'], _folder(task))
    outcome: CopyState = 'copied'
    ts = note = ''
    try:
        ts = _post(task, here, there, msg, files)
    except Exception as e:
        outcome, note = 'failed', str(e)[:200]
    with lock:
        m['copies'][msg['ts']] = {
            'ts': msg['ts'],
            'who': name,
            'copy': ts,
            'state': COPY.to(c['state'], outcome) if c else COPY.first(outcome),
            'sig': _sig(msg),
            'files': files,
            'note': note,
        }
    return outcome == 'copied'


def _edited(task: Task, here: tuple[str, str], there: str, msg: ThreadMessage, c: Copy) -> None:
    """The message changed: its copy shows it as it is now (marked edited when the app marks it: a person's edit, not
    an app's update); a copy the app won't change is posted again."""
    name = _who(msg)
    mark = 'edited' if msg['edited'] else ''
    same_files = [f.get('name') for f in msg['files']] == [a['name'] for a in c['files']]
    files = c['files'] if same_files else attachments.fetched(msg['files'], _folder(task))
    ts = c['copy'] if same_files else ''
    if ts:
        try:
            sm = _slack()
            if sm:
                native = _native(msg)
                sm.update(here, ts, _summary(name, msg), [sm.head(task, there, native, mark), *sm.body(native)])
            elif c['files']:
                chat.update_caption(here[0], ts, _md(task, there, msg, mark))
            elif not chat.update(here[0], ts, _summary(name, msg)[:3000], md=_md(task, there, msg, mark)):
                raise RuntimeError(chat.last_error() or 'refused')
        except Exception as e:
            log('mirror edit refused, copying again:', e)
            ts = ''
    if not ts:
        try:
            ts = _post(task, here, there, msg, files if not same_files else [], mark)
        except Exception as e:
            log('mirror edit not copied:', e)
            return  # the signature stays old: the next sync tries again
    with lock:
        c.update({'copy': ts or c['copy'], 'state': COPY.to(c['state'], 'edited'), 'sig': _sig(msg), 'files': files})


def _deleted(here: tuple[str, str], c: Copy) -> None:
    """The message is gone: its copy says so (or, never copied, it is just marked)."""
    if COPY.is_(c['state'], 'copied', 'edited'):
        try:
            sm = _slack()
            if sm:
                sm.gone(here, c['copy'], c['who'])
            else:
                md = f':wastebasket: _**{c["who"]}** deleted this message_'
                said = f'{c["who"]} deleted a message'
                done = chat.update(here[0], c['copy'], said, md=md) if c['copy'] else None
                if not done and not chat.post(here[0], here[1], said, md=md):
                    raise RuntimeError(chat.last_error() or 'refused')
        except Exception as e:
            log('mirror deletion not shown:', e)
            return  # the next sync tries again
    with lock:
        c['state'] = COPY.to(c['state'], 'deleted')
