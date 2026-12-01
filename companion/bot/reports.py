"""Reports from scheduled T3 runs (a daily error sweep, a weekly job): the run drops <name>.json in FILES/reports, as
{"thread": its T3 thread id, "title", "text": Markdown, "files": [paths]}. It is posted to the reports chat
(COMPANION_REPORTS) with its files, and the post becomes a task bound to that run's T3 chat, so tagging the companion
in a reply to it continues that chat. A report that can't be posted is renamed <name>.json.failed and left alone."""

import json
import os

from . import chat
from .config import FILES, default_project, log
from .shapes import Route
from .state import new_task
from .text import first_sentence

REPORTS = os.path.join(FILES, 'reports')
CHAT = os.environ.get('COMPANION_REPORTS', '')


def tick() -> None:
    if not CHAT or not os.path.isdir(REPORTS):
        return
    for name in sorted(n for n in os.listdir(REPORTS) if n.endswith('.json')):
        path = os.path.join(REPORTS, name)
        try:
            with open(path) as f:
                _post(json.load(f))
        except Exception as e:
            log('report not posted:', name, str(e)[:120])
            os.replace(path, path + '.failed')
            continue
        os.remove(path)


def _post(report: dict) -> None:
    thread, title = str(report['thread']), str(report.get('title') or 'Scheduled report')
    text = str(report.get('text') or '').strip() or title
    ts = chat.post(CHAT, None, first_sentence(text, 200), md=text)
    if not ts:
        raise RuntimeError('the chat refused the post')
    ts = chat.thread_for(CHAT, ts, title)  # its own reply chain: replies to it are this run's
    if report.get('files'):
        chat.upload(CHAT, ts, [str(p) for p in report['files']])
    route: Route = {'project': default_project(), 'by': 'default', 'why': 'a scheduled T3 run'}
    new_task(CHAT, ts, thread, title, f'{CHAT}-{ts}', ts, None, route)
