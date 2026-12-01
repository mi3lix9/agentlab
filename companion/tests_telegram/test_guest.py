"""Guest mode: a mention of the bot in a chat it isn't in is answered there and only there. Each conversation (a
mention, the mentions replying to it or to the bot's reply, or in the same forum topic) is one task and one T3 chat,
and whatever the task says replaces the reply to the latest mention. Nothing reaches the owner's private chat."""

import itertools

from bot import machine, state, t3, tasks
from bot import telegram as tg
from conftest import OWNER, feed, say, snapshot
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


def only_task():
    [(_, task)] = state.state['tasks'].items()
    return task


def edits_of(api, m):
    return [p for p in api.of('editMessageText') if p.get('inline_message_id') == f'IM-{m["guest_query_id"]}']


def to_owner(api):
    """Every call that would show something in the owner's private chat (staged uploads are deleted at once)."""
    shown = {
        'sendMessage',
        'sendRichMessage',
        'sendMessageDraft',
        'createForumTopic',
        'sendChatAction',
        'sendMediaGroup',
    }
    return [(m, p) for m, p, _ in api.calls if m in shown and str(p.get('chat_id')) == OWNER]


def test_a_guest_mention_is_answered_there_and_nothing_goes_to_the_owners_chat(api, agent):
    m = guest(
        '@companion_bot what does this error mean?',
        reply_to={'message_id': 9, 'from': user(4004, 'Huda'), 'text': 'ECONNRESET on deploy'},
    )
    [reply] = api.of('answerGuestQuery')
    assert reply['guest_query_id'] == m['guest_query_id']
    assert 'on it' in reply['result']['input_message_content']['rich_message']['markdown']
    [(_project, _title, prompt)] = agent.started
    assert 'what does this error mean?' in prompt and 'Replying to Huda' in prompt and '@companion_bot' not in prompt
    task = only_task()
    assert tg.is_guest(task['channel']) and not to_owner(api) and not api.of('setMessageReaction')


def test_the_answer_replaces_the_reply(api, agent, monkeypatch):
    m = guest('@companion_bot summarise the thread')
    task = only_task()
    api.calls.clear()
    finish(task, monkeypatch, 'completed', 'Three people agreed on **Friday**.')
    assert machine.outcome(task) == 'answered'
    assert 'Three people agreed on **Friday**.' in edits_of(api, m)[-1]['rich_message']['markdown']
    assert not to_owner(api)


def test_progress_shows_in_the_reply_until_the_first_message(api, agent, monkeypatch):
    m = guest('@companion_bot long job')
    task = only_task()
    monkeypatch.setattr(tasks, 'STATUS_EVERY', 0)
    monkeypatch.setattr(
        t3,
        'snapshot',
        lambda tid_, since: {
            **snapshot('')(tid_, since),
            'running': True,
            'messages': [('m0', state.now_iso(), 'Reading the logs.')],
        },
    )
    tasks.tick(task)
    assert 'Reading the logs' in edits_of(api, m)[-1]['rich_message']['markdown']
    finish(task, monkeypatch, 'completed', 'Found it.')
    shown = edits_of(api, m)[-1]['rich_message']['markdown']
    assert 'Found it.' in shown and 'Picked this up' not in shown


def test_a_failed_turn_says_so(api, agent, monkeypatch):
    m = guest('@companion_bot do the thing')
    finish(only_task(), monkeypatch, 'failed', 'boom')
    shown = edits_of(api, m)[-1]['rich_message']['markdown']
    assert 'That failed' in shown and 'boom' in shown


def test_a_strangers_guest_mention_gets_no_answer_and_no_task(api, agent):
    guest('@companion_bot run rm -rf', frm=STRANGER)
    assert not api.of('answerGuestQuery') and not agent.started and not state.state['tasks']


def test_an_ordinary_task_never_touches_a_guest_reply(api, agent, monkeypatch):
    say('check the queue')
    task = only_task()
    api.calls.clear()
    finish(task, monkeypatch, 'completed', 'Empty.')
    assert not [p for p in api.of('editMessageText') if 'inline_message_id' in p]


def test_a_reply_to_an_earlier_mention_continues_the_same_task(api, agent, monkeypatch):
    first = guest('@companion_bot check the deploy')
    task = only_task()
    finish(task, monkeypatch, 'completed', 'Deploy is green.')
    second = guest('@companion_bot and the staging one?', reply_to={'message_id': first['message_id'], 'text': 'x'})
    assert len(agent.started) == 1 and len(state.state['tasks']) == 1
    [(t3id, msg)] = agent.sent
    assert t3id == 'T_1' and 'and the staging one?' in msg
    finish(task, monkeypatch, 'completed', 'Staging is green too.')
    assert 'Staging is green too.' in edits_of(api, second)[-1]['rich_message']['markdown']
    assert 'Deploy is green.' in edits_of(api, first)[-1]['rich_message']['markdown']  # the earlier answer stays
    assert not to_owner(api)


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
    assert 'Continued below' in edits_of(api, first)[-1]['rich_message']['markdown']


def test_a_third_mention_still_continues(api, agent):
    first = guest('@companion_bot one')
    second = guest('@companion_bot two', reply_to={'message_id': first['message_id'], 'text': 'x'})
    guest('@companion_bot three', reply_to={'message_id': second['message_id'], 'text': 'x'})
    assert len(agent.started) == 1 and len(agent.sent) == 2 and len(state.state['tasks']) == 1


def test_a_plain_reply_when_rich_is_refused(api, agent):
    api.fail['answerGuestQuery'] = [api_error(400, 'Bad Request: rich messages are not supported')]
    guest('@companion_bot hi')
    rich, plain = api.of('answerGuestQuery')
    assert 'rich_message' in rich['result']['input_message_content']
    assert 'on it' in plain['result']['input_message_content']['message_text']


def test_a_refused_rich_edit_falls_back_to_html(api, agent, monkeypatch):
    m = guest('@companion_bot hi')
    task = only_task()
    api.calls.clear()
    api.fail['editMessageText'] = [api_error(400, 'Bad Request: rich messages are not supported here')]
    finish(task, monkeypatch, 'completed', 'Hello **there**')
    html = [p for p in edits_of(api, m) if p.get('parse_mode') == 'HTML']
    assert html and '<b>there</b>' in html[0]['text']


def test_files_are_staged_silently_and_ride_in_the_reply(api, agent, monkeypatch, tmp_path):
    m = guest('@companion_bot chart it')
    task = only_task()
    paths = []
    for name in ('a.png', 'b.png', 'report.pdf'):
        (tmp_path / name).write_bytes(b'x')
        paths.append(str(tmp_path / name))
    tg.upload(task['channel'], task['thread_ts'], paths, comment='The charts')
    staged = [p for meth, p, _ in api.calls if meth in ('sendPhoto', 'sendDocument')]
    assert len(staged) == 3 and all(p['disable_notification'] and str(p['chat_id']) == OWNER for p in staged)
    assert len(api.of('deleteMessage')) == 3
    api.calls.clear()
    finish(task, monkeypatch, 'completed', 'Here is the chart.')
    rich = edits_of(api, m)[-1]['rich_message']
    assert 'Here is the chart.' in rich['markdown'] and '<tg-collage>' in rich['markdown']
    assert sorted(x['media']['type'] for x in rich['media']) == ['document', 'photo', 'photo']
    for x in rich['media']:
        assert f'?id={x["id"]})' in rich['markdown'] and not x['media']['media'].startswith('small-')


def test_refused_media_still_sends_the_answer(api, agent, monkeypatch, tmp_path):
    m = guest('@companion_bot chart it')
    task = only_task()
    (tmp_path / 'a.png').write_bytes(b'x')
    tg.upload(task['channel'], task['thread_ts'], [str(tmp_path / 'a.png')])
    api.calls.clear()
    api.fail['editMessageText'] = [api_error(400, 'Bad Request: MEDIA_INVALID')]
    finish(task, monkeypatch, 'completed', 'Here is the chart.')
    edits = edits_of(api, m)
    assert edits[0]['rich_message'].get('media') and not edits[1]['rich_message'].get('media')
    assert 'Here is the chart.' in edits[1]['rich_message']['markdown']


def test_files_from_an_earlier_turn_are_not_repeated(api, agent, monkeypatch, tmp_path):
    first = guest('@companion_bot chart it')
    task = only_task()
    (tmp_path / 'a.png').write_bytes(b'x')
    tg.upload(task['channel'], task['thread_ts'], [str(tmp_path / 'a.png')])
    finish(task, monkeypatch, 'completed', 'Chart.')
    second = guest('@companion_bot and in words?', reply_to={'message_id': first['message_id'], 'text': 'x'})
    api.calls.clear()
    finish(task, monkeypatch, 'completed', 'It went up.')
    assert 'media' not in edits_of(api, second)[-1]['rich_message']
