"""Guest mode: a mention of the bot in a chat it isn't in is answered there and only there. Each conversation (a
mention, the mentions replying to it or to the bot's reply, or in the same forum topic) is one task and one T3 chat,
and whatever the task says replaces the reply to the latest mention. Nothing reaches the owner's private chat."""

import itertools
import json

import pytest
from bot import machine, state, t3, tasks
from bot import telegram as tg
from conftest import OWNER, agent_sends, feed, say, snapshot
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


@pytest.fixture(autouse=True)
def hold_until_answered(monkeypatch):
    monkeypatch.setattr(tg, 'GUEST_HOLD', -1)


def edits_of(api, m):
    """What the reply to this mention showed, in order: the held answer, then each edit (rich_message payloads)."""
    qid = m['guest_query_id']
    out = []
    for meth, p, _ in api.calls:
        if meth == 'answerGuestQuery' and p['guest_query_id'] == qid:
            c = p['result']['input_message_content']
            out.append(c if 'rich_message' in c else {'rich_message': {'markdown': c['message_text']}, **c})
        elif meth == 'editMessageText' and p.get('inline_message_id') == f'IM-{qid}':
            out.append(p)
    return out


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
    guest(
        '@companion_bot what does this error mean?',
        reply_to={'message_id': 9, 'from': user(4004, 'Huda'), 'text': 'ECONNRESET on deploy'},
    )
    assert not api.of('answerGuestQuery')  # held until the task has something to say
    [(_project, _title, prompt)] = agent.started
    assert 'what does this error mean?' in prompt and 'Replying to Huda' in prompt and '@companion_bot' not in prompt
    task = only_task()
    assert tg.is_guest(task['channel']) and not to_owner(api) and not api.of('setMessageReaction')


def test_the_answer_is_the_one_reply(api, agent, monkeypatch):
    m = guest('@companion_bot summarise the thread')
    task = only_task()
    finish(task, monkeypatch, 'completed', 'Three people agreed on **Friday**.')
    assert machine.outcome(task) == 'answered'
    [reply] = api.of('answerGuestQuery')
    assert reply['guest_query_id'] == m['guest_query_id']
    assert 'Three people agreed on **Friday**.' in edits_of(api, m)[-1]['rich_message']['markdown']
    assert not [x for x in edits_of(api, m) if 'on it' in x['rich_message']['markdown']]
    assert not to_owner(api)


def test_a_long_task_holds_the_reply_with_a_bare_ellipsis(api, agent, monkeypatch):
    m = guest('@companion_bot long job')
    task = only_task()
    tg._guest_hold_over(task['channel'], m['guest_query_id'])
    [hold] = api.of('answerGuestQuery')
    assert hold['result']['input_message_content']['rich_message']['markdown'].startswith('…')
    finish(task, monkeypatch, 'completed', 'Done it.')
    assert len(api.of('answerGuestQuery')) == 1
    assert 'Done it.' in edits_of(api, m)[-1]['rich_message']['markdown']


def test_the_hold_timer_does_nothing_once_answered(api, agent, monkeypatch):
    m = guest('@companion_bot quick')
    task = only_task()
    finish(task, monkeypatch, 'completed', 'Quick answer.')
    tg._guest_hold_over(task['channel'], m['guest_query_id'])
    assert len(api.of('answerGuestQuery')) == 1


def test_progress_is_never_shown(api, agent, monkeypatch):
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
    assert not edits_of(api, m)
    finish(task, monkeypatch, 'completed', 'Found it.')
    shown = [x['rich_message']['markdown'] for x in edits_of(api, m)]
    assert 'Found it.' in shown[-1] and not [x for x in shown if 'Reading the logs' in x or 'Picked this up' in x]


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


def test_a_plain_reply_when_rich_is_refused(api, agent, monkeypatch):
    guest('@companion_bot hi')
    api.fail['answerGuestQuery'] = [api_error(400, 'Bad Request: rich messages are not supported')]
    finish(only_task(), monkeypatch, 'completed', 'Hello **there**')
    rich, plain = api.of('answerGuestQuery')
    assert 'rich_message' in rich['result']['input_message_content']
    content = plain['result']['input_message_content']
    assert content['parse_mode'] == 'HTML' and '<b>there</b>' in content['message_text']


def test_a_refused_rich_edit_falls_back_to_html(api, agent, monkeypatch):
    m = guest('@companion_bot hi')
    task = only_task()
    tg._guest_hold_over(task['channel'], m['guest_query_id'])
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
    finish(task, monkeypatch, 'completed', 'Here is the chart.')
    rich = edits_of(api, m)[-1]['rich_message']
    assert 'Here is the chart.' in rich['markdown'] and '<tg-collage>' in rich['markdown']
    assert sorted(x['media']['type'] for x in rich['media']) == ['document', 'photo', 'photo']
    for x in rich['media']:
        assert f'?id={x["id"]})' in rich['markdown'] and not x['media']['media'].startswith('small-')


def test_refused_media_still_sends_the_answer(api, agent, monkeypatch, tmp_path):
    guest('@companion_bot chart it')
    task = only_task()
    (tmp_path / 'a.png').write_bytes(b'x')
    api.fail['answerGuestQuery'] = [api_error(400, 'Bad Request: MEDIA_INVALID')]
    tg.upload(task['channel'], task['thread_ts'], [str(tmp_path / 'a.png')], comment='Here is the chart.')
    refused, sent = api.of('answerGuestQuery')
    assert refused['result']['input_message_content']['rich_message'].get('media')
    assert not sent['result']['input_message_content']['rich_message'].get('media')
    assert 'Here is the chart.' in sent['result']['input_message_content']['rich_message']['markdown']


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


def test_the_reply_has_no_footer(api, agent, monkeypatch):
    m = guest('@companion_bot hi')
    finish(only_task(), monkeypatch, 'completed', 'Hello.')
    md = edits_of(api, m)[-1]['rich_message']['markdown']
    assert md.strip() == 'Hello.'


def test_a_colleagues_mention_in_someones_private_chat_stays_there(api, agent, monkeypatch):
    from conftest import set_settings

    set_settings({'access': ['3003']})
    m = guest(
        '@companion_bot hello', frm=user(3003, 'Huda'), chat={'id': int(OWNER), 'type': 'private', 'first_name': 'Sam'}
    )
    task = only_task()
    assert machine.is_colleague(task) and not task.get('case')  # no copy, no private thread in the owner's chat
    [(_project, _title, prompt)] = agent.started
    assert 'in a private chat with someone' in prompt and 'is not an admin' not in prompt
    finish(task, monkeypatch, 'completed', 'Hi Huda!')
    assert 'Hi Huda!' in edits_of(api, m)[-1]['rich_message']['markdown']
    assert not to_owner(api)


def test_a_mention_moves_to_a_new_private_thread_when_asked(api, agent, monkeypatch):
    from conftest import agent_sends

    m = guest('@companion_bot send me the details in private')
    task = only_task()
    guest_ch, guest_ts, tid = task['channel'], task['thread_ts'], task['thread']
    assert '"private"' in agent.started[0][2]
    agent_sends(task, {'type': 'message', 'to': 'private', 'text': 'Here are the **details**.'})
    assert task['items'][-1]['state'] == 'sent'
    assert task['channel'] == OWNER and task['thread'] == tid  # same T3 chat, now in the owner's DM
    assert state.task_of(OWNER, task['thread_ts']) is task and not state.task_of(guest_ch, guest_ts)
    assert api.of('createForumTopic') and any('details' in json.dumps(p) for _, p in to_owner(api))
    assert 'continued in private' in edits_of(api, m)[-1]['rich_message']['markdown']
    finish(task, monkeypatch, 'completed', 'Anything else?')
    assert any('Anything else?' in json.dumps(p) for _, p in to_owner(api))
    assert 'Anything else?' not in edits_of(api, m)[-1]['rich_message']['markdown']


def test_private_is_refused_outside_a_guest_mention(api, agent):
    from conftest import agent_sends, say

    say('hello')
    task = only_task()
    agent_sends(task, {'type': 'message', 'to': 'private', 'text': 'x'})
    assert task['items'][-1]['state'] == 'refused'


def test_a_message_to_the_owner_from_a_guest_mention_goes_to_a_new_thread_in_their_private_chat(api, agent):
    m = guest('@companion_bot send me the details privately')
    task = only_task()
    agent_sends(task, {'type': 'message', 'to': 'owner', 'text': 'The details.'})
    agent_sends(task, {'type': 'message', 'to': 'owner', 'text': 'More details.'})
    shown = to_owner(api)
    topics = [p for (method, p) in shown if method == 'createForumTopic']
    assert len(topics) == 1  # one thread per conversation, reused
    assert topics[0]['name'] == task['title']  # named after the conversation, not the group
    sent = [p for (method, p) in shown if method != 'createForumTopic']
    body = json.dumps(sent, ensure_ascii=False)
    assert 'The details.' in body and 'More details.' in body
    thread = task['owner_dm']
    assert all(str(p.get('message_thread_id')) == thread for p in sent)
    assert not edits_of(api, m)  # the group's one reply is untouched
    guest('@companion_bot another question', chat=group(-100888, 'Work'))
    [other] = [t for t in state.state['tasks'].values() if t is not task]
    agent_sends(other, {'type': 'message', 'to': 'owner', 'text': 'Other.'})
    assert other['owner_dm'] != task['owner_dm']
    assert len([p for (method, p) in to_owner(api) if method == 'createForumTopic']) == 2  # a new one per conversation
