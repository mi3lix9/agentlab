"""Cases: every conversation someone other than the owner has with the companion, followed by the owner from two
threads in their DM (machine.py names the case's head, mode and threads; ledger.py holds what was said).

The colleague's thread is theirs and the companion's. In the owner's DM:
- the copy (📋): under the case's head, a copy of the colleague's whole thread, message by message, exactly as it is
  there (mirror.py), and nothing else;
- the private thread (🔒 You ↔ the companion): what only the owner sees (the agent's word to them, cards waiting on
  them, questions, anything refused or failed) and where the owner steers the agent.
Every message in and out is a ledger item too. A colleague's turn ends with the owner (machine final_goes_to). The
owner's own messages in the private thread (or in T3 directly) are private turns; one written in the copy is moved to
the private thread and taken as written there, so the copy stays a copy (moved); what the owner writes in the
colleague's thread is public and answered there (machine turn place). An errand has no copy: its thread is the
owner's."""

import os
import time
from collections.abc import Iterable
from typing import Literal

from . import attachments, chat, ledger, machine, mirror, prompts, t3
from .config import COMP, NAME, OWNER, log
from .fsm import ATTACHMENT
from .shapes import DmThread, Item, ItemFields, Json, Message, Queued, Task, ThreadMessage
from .state import key_of, lock, now_iso, save, state
from .text import first_sentence, no_emoji, quote
from .when import say

THINKING = ':seedling: thinking…'
Thread = Literal['copy', 'private']  # which of a case's threads a message in the owner's DM is in (at)


def of(task: Task) -> tuple[str, str] | None:
    """(channel, ts) of the case's private thread, where the owner and the companion talk, or None (the owner's own
    task)."""
    c = task.get('case')
    return (c['private']['ch'], c['private']['ts']) if c else None


def owner_place(task: Task) -> tuple[str, str | None]:
    """Where the owner reads about this task: its case's private thread; a colleague's group task without a case
    (config.GROUP_DIRECT): the owner's DM, for approvals only; else its own thread."""
    if not task.get('case') and machine.is_colleague(task) and not chat.is_dm(task['channel']):
        return owner_dm(task)
    return of(task) or (task['channel'], task['thread_ts'])


def owner_dm(task: Task) -> tuple[str, str | None]:
    """A group conversation's own thread in the owner's DM (Telegram: a new topic named after the conversation, not
    the group), opened on its first message there and reused for that conversation only; the DM itself when the app
    refuses a thread."""
    dm = chat.dm_owner()
    if task.get('owner_dm'):
        return dm, task['owner_dm']
    title = first_sentence(no_emoji(task.get('title') or ''), 120) or f"{who(task)}'s conversation"
    where = chat.channel_name(task['channel'])
    link = chat.permalink(task['channel'], task['thread_ts'])
    head = f'**{title}**' + (f' · in {where}' if where else '') + (f' · [open]({link})' if link else '')
    thread, _ = chat.start_thread(dm, title, title, md=head)
    if not thread:
        return dm, None
    task['owner_dm'] = thread
    save()
    return dm, thread


def who(task: Task) -> str:
    return chat.name(machine.party(task)['user'])


def _copy_md(task: Task, ask: str, where: str) -> str:
    link = chat.permalink(task['channel'], task['thread_ts'])
    return (
        f':clipboard: **{who(task)} ↔ {NAME}** {where} · live copy below'
        + (f' · [open the original]({link})' if link else '')
        + '\n'
        + quote(first_sentence(ask, 600))
    )


def _private_md(task: Task, ask: str, copy: tuple[str, str]) -> str:
    link = chat.permalink(*copy)
    about = f'{who(task)}\'s request: "{first_sentence(ask, 140)}"'
    return f':lock: **You ↔ {NAME}** · about {about}' + (f' · [the copy]({link})' if link else '')


def _open_threads(task: Task, ask: str, where: str, card: str | None) -> tuple[DmThread, DmThread] | None:
    """(copy, private) heads in the owner's DM: the copy under the requests channel's card or a head of its own, then
    the private thread's head below it; None when the app refused either head (the case does not open). Each head
    starts a thread of its own in the owner's DM (chat.start_thread)."""
    dm = chat.dm_owner()
    if card:
        copy: DmThread = {'ch': dm, 'ts': card}
    else:
        md = _copy_md(task, ask, where)
        ts, _ = chat.start_thread(
            dm, f'📋 {who(task)}', f'{who(task)} messaged {NAME}: {first_sentence(ask, 120)}', md=md
        )
        if not ts:
            log('case copy head not posted', key_of(task))
            return None
        copy = {'ch': dm, 'ts': ts, 'md': md}
    md = _private_md(task, ask, (copy['ch'], copy['ts']))
    note = f'Reply here to steer {NAME}; {who(task)} sees nothing of it'
    ts, _ = chat.start_thread(dm, f'🔒 {who(task)}', f"You and {NAME} about {who(task)}'s request", md=md, note=note)
    if not ts:
        log('case private head not posted', key_of(task))
        return None
    return copy, {'ch': dm, 'ts': ts, 'md': md}


def open_case(
    task: Task,
    ask: str,
    where: str,
    card: str | None = None,
    earlier: Iterable[ThreadMessage] = (),
    files: Iterable[Json] = (),
) -> None:
    """The owner's case for a colleague's new task: its copy (under a head of its own, or the requests channel's card)
    and its private thread, then the copy of the whole thread (mirror.py). earlier: the thread's messages before the
    ask, and files: the ask's own, into the ledger."""
    threads = _open_threads(task, ask, where, card)
    if not threads:
        return
    machine.open_case(task, 'card' if card else 'own', private=threads[1], copy=threads[0])
    mirror.begin(task)
    _earlier(task, earlier)
    heard(task, machine.party(task)['user'], ask, files, first=True, ts=task['trigger_ts'])
    status(task)
    save()
    mirror.sync(task)


def _earlier(task: Task, msgs: Iterable[ThreadMessage]) -> None:
    """The thread before the case opened, into the ledger (its copy is the mirror's)."""
    with ledger.muted():
        for m in msgs:
            if not m['user'] or m['me'] or m['bot'] or m['ts'] == task['trigger_ts']:
                continue
            heard(task, m['user'], m['raw_text'], m['files'], ts=m['ts'])


def in_thread(task: Task, msg: Message) -> None:
    """Anyone's message in a case's thread, tagged or not: the case follows the whole thread."""
    if task.get('case') and msg['user'] and msg['user'] != chat.bot_user():
        heard(task, msg['user'], msg['raw_text'], msg['files'], ts=msg['ts'])
        save()


def open_late(task: Task, by: str, text: str) -> None:
    """A colleague talks in a task started without a case (a review they asked for): a shared case, from now on."""
    chan = chat.channel_name(task['channel'])
    machine.set_party(task, 'colleague', by)
    threads = _open_threads(task, text, f'in #{chan}' if chan else 'in a DM', None)
    if threads:
        machine.open_case(task, 'own', private=threads[1], copy=threads[0], mode='shared')
        mirror.begin(task)
        status(task)
    save()
    if threads:
        mirror.sync(task)


_NOTES = {
    'working': ':seedling: {me} is working on it',
    'waiting_owner': ':hourglass_flowing_sand: Waiting for you: {n} in {talk}',
    'waiting_answer': ':grey_question: {me} asked you something in {talk}',
    'paused': ':double_vertical_bar: Paused for the usage limit',
    'answered': ':white_check_mark: Answered at {t}',
    'nothing_to_do': ':white_check_mark: Nothing to do · {t}',
    'stopped': ':black_square_for_stop: Stopped at {t}',
    'failed': ':x: Failed at {t}',
}


def status(task: Task) -> None:
    """The copy head's grey line, from the task's phase, pointing at the private thread (a head of its own only: the
    requests channel's card keeps its own lines)."""
    c = task.get('case')
    if not c or c['head'] != 'own' or not c['copy']:
        return
    phase, n = task.get('phase') or 'working', len(ledger.pending(task))
    link = chat.permalink(c['private']['ch'], c['private']['ts']) if machine.split(task) else ''
    talk = f'[🔒 You ↔ {NAME}]({link})' if link else 'the thread'
    line = _NOTES[phase].format(me=NAME, t=say(), n=f'{n} item{"s" if n != 1 else ""}', talk=talk)
    if link and '{talk}' not in _NOTES[phase]:  # every line says where to talk to the companion
        line += f' · talk to {NAME} in {talk}'
    chat.update(c['copy']['ch'], c['copy']['ts'], 'case', md=c['copy'].get('md'), note=line)


machine.on_phase(status)


def note(task: Task, md: str, text: str | None = None) -> None:
    """Post `md` where the owner follows the task."""
    chat.post(*owner_place(task), text or first_sentence(no_emoji(md), 150) or 'Update', md=md)


def at(ch: str, thread_ts: str) -> tuple[Task, Thread] | None:
    """The task whose case thread (or a card waiting on the owner) is `thread_ts` in `ch`, and which thread it is;
    a case with one thread for both is its private thread. An errand's thread is its task's own, found by its key."""
    for task in state['tasks'].values():
        c = task.get('case')
        if not c or c['head'] == 'errand':
            continue
        if (c['private']['ch'], c['private']['ts']) == (ch, thread_ts):
            return task, 'private'
        if c['copy'] and (c['copy']['ch'], c['copy']['ts']) == (ch, thread_ts):
            return task, 'copy'
        it = ledger.on_card(task, thread_ts)
        if it and 'card' in it and it['card']['ch'] == ch:
            return task, 'private'
    return None


def moved(task: Task, text: str, ts: str) -> None:
    """The owner wrote in the copy: their words go to the private thread, as written there, and the copy keeps only a
    marker, so it stays a copy of the conversation."""
    c = task['case']
    copy, private = c['copy'], c['private']
    assert copy, 'only a case with a copy has one to write in'
    shown = quote(chat.readable(text).strip()[:2900]) or '_(files only)_'
    chat.post(private['ch'], private['ts'], 'You wrote in the copy', md=f'**You** (written in the copy):\n{shown}')
    link = chat.permalink(private['ch'], private['ts'])
    marker = f'↪ moved to [🔒 You ↔ {NAME}]({link})' if link else f'↪ moved to 🔒 You ↔ {NAME}'
    chat.note_only(copy['ch'], copy['ts'], marker)
    chat.react(copy['ch'], ts, 'leftwards_arrow_with_hook')


def heard(
    task: Task,
    by: str,
    text: str,
    files: Iterable[Json | str] | None = (),
    private: bool = False,
    first: bool = False,
    ts: str | None = None,
) -> Item | None:
    """A message in the task's thread or to the companion, into the ledger (its copy in the case is the mirror's).
    ts: its ts in the chat app, so each message is recorded once however it arrives (live, tagged, or with the thread so far)."""
    if ts and any(i['kind'] == 'in' and i.get('ts') == ts for i in ledger.items(task)):
        return None
    said = chat.readable(text).strip()  # as they wrote it
    fields: ItemFields = {
        'by': by,
        'label': chat.name(by),
        'text': said,
        'files': [os.path.basename(str(f.get('name') if isinstance(f, dict) else f)) for f in files or ()],
    }
    if private:  # ledger.add drops fields given as None
        fields['private'] = True
    if first:
        fields['first'] = True
    if ts is not None:
        fields['ts'] = ts
    it = ledger.add(task, 'in', **fields)
    if not private:
        COMP.event('received', f'{chat.name(by)} wrote', task=key_of(task), detail=said)
    return it


@ledger.listen
def _render(task: Task, it: Item, old: str | None) -> None:
    """Warnings into the case's private thread: what was said is in the copy (mirror.py), so this adds only what it
    can't show (refused or failed items, files that stayed behind)."""
    kind, st = it['kind'], it['state']
    if st in ('refused', 'failed', 'lost'):
        what = {'in': 'A message', 'final': 'The reply'}.get(kind, f"{NAME}'s {kind.replace('_', ' ')}")
        to = f' to {it["label"]}' if it.get('label') else ''
        note(task, f':warning: {what}{to} was {ledger.LABELS[st]}: {it.get("note") or "no reason given"}')
        return
    behind = [a for a in it.get('attachments') or [] if not ATTACHMENT.is_(a['state'], 'sent')]
    if kind == 'message' and st == 'sent' and behind and task.get('case'):
        said = ', '.join(f'{a["name"]} ({a["state"]}: {a["note"]})' if a['note'] else a['name'] for a in behind)
        note(task, f":warning: {NAME}'s message to {it.get('label') or who(task)} went without {said}")


def ask(task: Task, text: str, files: list[Json] | None, ts: str) -> None:
    """The owner talks to the companion about a case: privately, answered in the case's private thread only."""
    c = of(task)
    if not c:
        return
    if machine.running(task):
        queue(task, {'by': OWNER, 'text': text, 'files': files, 'ts': ts})
        chat.post(
            *c, 'Queued', md=f':hourglass_flowing_sand: {NAME} is still answering {who(task)}; it reads this next.'
        )
        return
    waiting = ledger.pending(task, 'approval')
    msg = prompts.owner_private(
        chat.name(OWNER),
        who(task),
        prompts.outbox(task['outbox']),
        chat.ask(text).strip(),
        waiting[-1].get('action', '') if waiting else '',
    )
    paths = chat.download(files, f'{task["channel"]}-{task["thread_ts"].replace(".", "")}')
    if paths:
        msg += '\n\nFiles (saved for you):\n' + '\n'.join(f'- {p}' for p in paths)
    res = t3.send(task['thread'], msg)
    if not res.get('ok'):
        chat.post(*c, 'Could not ask', md=f":warning: I couldn't pass that on: {t3.error_text(res)}")
        return
    chat.react(c[0], ts, 'eyes')
    heard(task, OWNER, text, files, private=True)
    COMP.event('private', f'You asked {NAME}', task=key_of(task), detail=chat.ask(text).strip())
    with lock:
        now = now_iso()
        machine.set_asking(task, False)
        machine.begin_turn(task, 'owner', 'case')
        task.update(
            {
                'burst_start': now,
                'step_from': now,
                'ended': '',
                'trigger_ts': ts,
                'seen_ts': ts,
                'quiet_since': 0,
                'options': {},
                'last_status': '',
                'last_status_at': 0,
            }
        )
        ts_line = chat.note_only(*c, THINKING)
        task['line'] = {'ch': c[0], 'ts': ts_line, 'since': time.time()} if ts_line else None
    save()


def queue(task: Task, item: Queued) -> None:
    task.setdefault('queue', []).append(item)
    save()


def next_in_line(task: Task) -> Queued | None:
    """After a turn: the oldest message that waited for it, or None."""
    q = task.get('queue') or []
    return q.pop(0) if q else None


def deliver(task: Task, it: Item) -> None:
    """A ledger message for the colleague: into their thread at once, with its ready files (attachments.py)."""
    if it['text'] and not chat.post(
        task['channel'], task['thread_ts'], first_sentence(no_emoji(it['text']), 200), md=it['text']
    ):
        ledger.move(task, it, 'failed', note=f'{chat.APP} did not take the message')
        return
    if attachments.ready(it):
        attachments.upload(it, [(task['channel'], task['thread_ts'])])
    ledger.move(task, it, 'sent')
    COMP.event('sent', f'Message to {who(task)}', task=key_of(task), to=who(task), detail=it['text'])
