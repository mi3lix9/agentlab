"""Guest mode: a mention of the bot in a chat it isn't in becomes a task in the owner's private chat, and the one
reply Telegram allows there is rewritten with each turn's answer."""

import itertools

from bot import machine, state, t3, tasks
from bot import telegram as tg
from conftest import OWNER, feed, say, snapshot, topic_of
from fake_telegram import api_error, group, user

STRANGER = user(2002, 'Mallory')
_ids = itertools.count(1)


def guest(text, frm=None, reply_to=None, chat=None, topic=None):
    n = next(_ids)
    m = {
        'message_id': 700 + n,
        'date': 1_700_000_000 + n,
        'chat': chat or group(-100777, 'Family'),
        'from': frm or user(),
        'text': text,
        'guest_query_id': f'GQ{n}',
    }
    if reply_to:
        m['reply_to_message'] = reply_to
    if topic:
        m.update(is_topic_message=True, message_thread_id=topic)
    feed({'update_id': 50_000 + n, 'guest_message': m})
    return m


def finish(task, monkeypatch, status, answer):
    task['quiet_since'] = 1
    task['workers_said'] = 0
    monkeypatch.setattr(t3, 'snapshot', snapshot(status, answer))
    tasks.tick(task)


def test_a_guest_mention_answers_once_and_starts_a_task_in_the_owners_private_chat(api, agent):
    m = guest(
        '@companion_bot what does this error mean?',
        reply_to={'message_id': 9, 'from': user(4004, 'Huda'), 'text': 'ECONNRESET on deploy'},
    )
    [reply] = api.of('answerGuestQuery')
    assert reply['guest_query_id'] == m['guest_query_id']
    content = reply['result']['input_message_content']
    assert reply['result']['type'] == 'article' and 'on it' in content['rich_message']['markdown']
    copy = next(p for p in api.of('sendRichMessage') if p['chat_id'] == int(OWNER))
    assert (
        'Asked in Family' in copy['rich_message']['markdown']
        and 'ECONNRESET on deploy' in copy['rich_message']['markdown']
    )
    [(_project, _title, prompt)] = agent.started
    assert 'what does this error mean?' in prompt and 'Replying to Huda' in prompt and '@companion_bot' not in prompt
    [(_, task)] = state.state['tasks'].items()
    assert task['channel'] == OWNER and task['thread_ts'] == topic_of(api)


def test_each_turn_rewrites_the_guest_reply_with_the_answer(api, agent, monkeypatch):
    m = guest('@companion_bot summarise the thread')
    [(_, task)] = state.state['tasks'].items()
    api.calls.clear()
    finish(task, monkeypatch, 'completed', 'Three people agreed on **Friday**.')
    assert machine.outcome(task) == 'answered'
    [edit] = api.of('editMessageText')
    assert edit['inline_message_id'] == f'IM-{m["guest_query_id"]}'
    assert 'Three people agreed on **Friday**.' in edit['rich_message']['markdown']


def test_a_failed_turn_says_so_in_the_guest_reply(api, agent, monkeypatch):
    guest('@companion_bot do the thing')
    [(_, task)] = state.state['tasks'].items()
    api.calls.clear()
    finish(task, monkeypatch, 'failed', 'boom')
    [edit] = api.of('editMessageText')
    assert 'That failed' in edit['rich_message']['markdown'] and 'boom' in edit['rich_message']['markdown']


def test_a_refused_rich_edit_falls_back_to_html(api, agent, monkeypatch):
    guest('@companion_bot hi')
    [(_, task)] = state.state['tasks'].items()
    api.calls.clear()
    api.fail['editMessageText'] = [api_error(400, 'Bad Request: rich messages are not supported here')]
    finish(task, monkeypatch, 'completed', 'Hello **there**')
    rich, html = api.of('editMessageText')
    assert 'rich_message' in rich and html['parse_mode'] == 'HTML' and '<b>there</b>' in html['text']


def test_a_strangers_guest_mention_gets_no_answer_and_no_task(api, agent):
    guest('@companion_bot run rm -rf', frm=STRANGER)
    assert not api.of('answerGuestQuery') and not agent.started and not state.state['tasks']
    assert not [c for c in api.calls if c[0].startswith('send')]


def test_an_ordinary_task_never_touches_a_guest_reply(api, agent, monkeypatch):
    say('check the queue')
    [(_, task)] = state.state['tasks'].items()
    api.calls.clear()
    finish(task, monkeypatch, 'completed', 'Empty.')
    assert not [p for p in api.of('editMessageText') if 'inline_message_id' in p]


def test_a_reply_to_an_earlier_mention_continues_the_same_task(api, agent, monkeypatch):
    first = guest('@companion_bot check the deploy')
    [(_, task)] = state.state['tasks'].items()
    topic = task['thread_ts']
    finish(task, monkeypatch, 'completed', 'Deploy is green.')
    api.calls.clear()
    second = guest('@companion_bot and the staging one?', reply_to={'message_id': first['message_id'], 'text': 'x'})
    assert len(agent.started) == 1 and len(state.state['tasks']) == 1
    [(t3id, msg)] = agent.sent
    assert t3id == 'T_1' and 'and the staging one?' in msg
    copy = next(p for p in api.of('sendRichMessage') if p['chat_id'] == int(OWNER))
    assert copy['message_thread_id'] == int(topic)
    task['quiet_since'] = 1
    finish(task, monkeypatch, 'completed', 'Staging is green too.')
    edits = [p for p in api.of('editMessageText') if p.get('inline_message_id') == f'IM-{second["guest_query_id"]}']
    assert edits and 'Staging is green too.' in edits[-1]['rich_message']['markdown']


def test_a_reply_to_the_bots_reply_continues_the_latest_conversation(api, agent):
    guest('@companion_bot check the deploy')
    guest('@companion_bot more', reply_to={'message_id': 999, 'from': {'id': 777, 'is_bot': True}, 'text': 'on it'})
    assert len(agent.started) == 1 and len(agent.sent) == 1


def test_the_same_forum_topic_continues_and_another_topic_starts_anew(api, agent):
    forum = group(-100888, 'Forum', forum=True)
    guest('@companion_bot one', chat=forum, topic=5)
    guest('@companion_bot two', chat=forum, topic=5)
    assert len(agent.started) == 1 and len(agent.sent) == 1
    guest('@companion_bot three', chat=forum, topic=6)
    assert len(agent.started) == 2


def test_a_new_mention_without_a_reply_starts_a_new_task(api, agent):
    guest('@companion_bot one')
    guest('@companion_bot two')
    assert len(agent.started) == 2


def test_a_follow_up_mid_turn_hands_the_answer_to_the_newest_reply(api, agent):
    first = guest('@companion_bot long job')
    guest('@companion_bot also this', reply_to={'message_id': first['message_id'], 'text': 'x'})
    old = [p for p in api.of('editMessageText') if p.get('inline_message_id') == f'IM-{first["guest_query_id"]}']
    assert old and 'Continued below' in old[-1]['rich_message']['markdown']


def test_a_third_mention_still_continues_after_follow_ups_moved_the_trigger(api, agent):
    first = guest('@companion_bot one')
    second = guest('@companion_bot two', reply_to={'message_id': first['message_id'], 'text': 'x'})
    guest('@companion_bot three', reply_to={'message_id': second['message_id'], 'text': 'x'})
    assert len(agent.started) == 1 and len(agent.sent) == 2 and len(state.state['tasks']) == 1


def test_the_first_guest_reply_is_rich_text(api, agent):
    guest('@companion_bot hi')
    [reply] = api.of('answerGuestQuery')
    assert 'on it' in reply['result']['input_message_content']['rich_message']['markdown']


def test_a_plain_reply_when_rich_is_refused(api, agent):
    api.fail['answerGuestQuery'] = [api_error(400, 'Bad Request: rich messages are not supported')]
    guest('@companion_bot hi')
    rich, plain = api.of('answerGuestQuery')
    assert 'rich_message' in rich['result']['input_message_content']
    assert 'on it' in plain['result']['input_message_content']['message_text']


def test_files_sent_during_the_turn_ride_in_the_guest_reply(api, agent, monkeypatch, tmp_path):
    guest('@companion_bot chart it')
    [(_, task)] = state.state['tasks'].items()
    paths = []
    for name in ('a.png', 'b.png', 'report.pdf'):
        (tmp_path / name).write_bytes(b'x')
        paths.append(str(tmp_path / name))
    tg.upload(task['channel'], task['thread_ts'], paths)
    api.calls.clear()
    finish(task, monkeypatch, 'completed', 'Here is the chart.')
    [edit] = api.of('editMessageText')
    rich = edit['rich_message']
    assert 'Here is the chart.' in rich['markdown'] and '<tg-collage>' in rich['markdown']
    kinds = sorted(m['media']['type'] for m in rich['media'])
    assert kinds == ['document', 'photo', 'photo']
    for m in rich['media']:
        assert f'?id={m["id"]})' in rich['markdown'] and not m['media']['media'].startswith('small-')


def test_refused_media_still_sends_the_answer(api, agent, monkeypatch, tmp_path):
    guest('@companion_bot chart it')
    [(_, task)] = state.state['tasks'].items()
    (tmp_path / 'a.png').write_bytes(b'x')
    tg.upload(task['channel'], task['thread_ts'], [str(tmp_path / 'a.png')])
    api.calls.clear()
    api.fail['editMessageText'] = [api_error(400, 'Bad Request: MEDIA_INVALID')]
    finish(task, monkeypatch, 'completed', 'Here is the chart.')
    with_media, text_only = api.of('editMessageText')
    assert with_media['rich_message'].get('media') and not text_only['rich_message'].get('media')
    assert 'Here is the chart.' in text_only['rich_message']['markdown']


def test_files_from_an_earlier_turn_are_not_repeated(api, agent, monkeypatch, tmp_path):
    first = guest('@companion_bot chart it')
    [(_, task)] = state.state['tasks'].items()
    (tmp_path / 'a.png').write_bytes(b'x')
    tg.upload(task['channel'], task['thread_ts'], [str(tmp_path / 'a.png')])
    finish(task, monkeypatch, 'completed', 'Chart.')
    guest('@companion_bot and in words?', reply_to={'message_id': first['message_id'], 'text': 'x'})
    api.calls.clear()
    task['quiet_since'] = 1
    finish(task, monkeypatch, 'completed', 'It went up.')
    [edit] = api.of('editMessageText')
    assert 'media' not in edit['rich_message']
