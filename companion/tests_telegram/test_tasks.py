"""Scenarios 1-4, 9, 10: tasks in topics and reply chains, groups, files, status lines, Slack-only features off."""

import json
import os

from bot import chat, config, machine, mirror, outbox, prompts, publish, reports, requests, state, t3, tasks
from bot import telegram as tg
from conftest import (
    COMPANION_DIR,
    GROUP,
    OWNER,
    ROUTE,
    agent_sends,
    body,
    everything,
    feed,
    join_group,
    say,
    sent,
    set_settings,
    snapshot,
    topic_of,
)
from fake_telegram import api_error, group, message, private, user

STRANGER = user(2002, 'Mallory')
FRIEND = user(3003, 'Salah')
BOT = '@companion_bot'


def only_task():
    [(k, t)] = state.state['tasks'].items()
    return k, t


# --- 1. the owner writes in the private chat root -> a topic per task ---------------------------------------------


def test_a_message_in_the_private_chat_opens_a_topic_and_starts_the_task(api, agent):
    say('please summarise the open invoices')
    [topic] = api.of('createForumTopic')
    assert topic['chat_id'] == int(OWNER) and 'summarise the open invoices' in topic['name']
    [(_project, _title, prompt)] = agent.started
    assert 'please summarise the open invoices' in prompt and 'a DM with you' in prompt
    tid = topic_of(api)
    k, task = only_task()
    assert k == f'{OWNER}:{tid}' and task['thread_ts'] == tid and task['channel'] == OWNER
    # "thinking" is Telegram's own draft placeholder inside the topic (no message), and the trigger got an eyes reaction
    assert not [p for m, p in sent(api) if m == 'sendRichMessage']
    [draft] = api.of('sendMessageDraft')
    assert draft['message_thread_id'] == int(tid) and draft['text'] == '' and draft['draft_id']
    assert tg.is_live(task['line']['ts'])
    assert api.of('setMessageReaction')[0]['reaction'] == [{'type': 'emoji', 'emoji': '👀'}]


def test_each_new_private_message_is_its_own_ask_not_merged_with_earlier_ones(api, agent):
    """In the private chat every message starts its own topic, so earlier messages (each already a task) must not be
    glued onto the next ask as if it were written in parts."""
    say('make the daily video')
    say('are you running on pi?')
    say('clean up my email')
    assert len(agent.started) == 3
    third = agent.started[2][2]
    ask = third.split('\n\n---\n', 1)[0]
    assert ask == 'clean up my email'
    assert len(api.of('createForumTopic')) == 3 and 'clean up my email' in api.of('createForumTopic')[2]['name']


def test_a_new_private_message_is_routed_by_itself_not_by_earlier_asks(api, agent, monkeypatch):
    """An earlier private message that named a project (already its own task) must not pull the next, unrelated ask
    into that project: a new private message is routed by its own words only."""
    seen = []
    monkeypatch.setattr(tasks.projects, 'route', lambda *a, **kw: seen.append(a) or dict(ROUTE))
    say('fix the alrisali app icon')
    say('is there a tool on GitHub to find trending hashtags on TikTok?')
    assert len(seen) == 2
    _purpose, ask, context, _channel = seen[1]
    assert 'trending hashtags' in ask and 'alrisali' not in ask
    assert 'alrisali' not in context


def test_a_new_private_message_gets_none_of_the_earlier_tasks_words_or_files(api, agent, monkeypatch):
    """Each private message is its own task in its own topic: the earlier messages there (other tasks) and their
    attachments stay out of the new task's brief, so two tasks never mix. Its recent work points to them instead."""
    given = []
    real = tasks.chat.transcript
    monkeypatch.setattr(
        tasks.chat, 'transcript', lambda msgs, folder=None: given.append(list(msgs)) or real(given[-1], folder)
    )
    say('fix the alrisali app icon')
    say('make the daily video')
    assert len(agent.started) == 2
    second = agent.started[1][2]
    assert 'alrisali' not in second.split('Your recent work with', 1)[0]
    assert 'For context' not in second
    assert [m['raw_text'] for m in given[1]] == ['make the daily video']


def test_progress_and_the_answer_are_posted_into_the_topic(api, agent, monkeypatch):
    say('check the queue')
    tid = int(topic_of(api))
    _, task = only_task()
    api.calls.clear()
    # still running: the thinking line is edited in place
    monkeypatch.setattr(
        t3,
        'snapshot',
        lambda tid_, since: {
            **snapshot('')(tid_, since),
            'running': True,
            'workers': [('w1', 'Scan logs', True)],
            'messages': [('m0', state.now_iso(), 'Reading the queue state.')],
        },
    )
    monkeypatch.setattr(tasks, 'STATUS_EVERY', 0)
    tasks.tick(task)
    assert not api.of('editMessageText')
    drafts = api.of('sendMessageDraft')
    assert drafts and drafts[-1]['message_thread_id'] == tid
    assert 'Reading the queue state' in drafts[-1]['text'] and 'worker' in drafts[-1]['text']
    # finished: the answer is a new rich message in the topic, the thinking line settles
    api.calls.clear()
    task['quiet_since'] = 1
    task['workers_said'] = 0
    monkeypatch.setattr(t3, 'snapshot', snapshot('completed', 'The queue is empty. **Nothing** to do.'))
    tasks.tick(task)
    answers = [p for m, p in sent(api) if m == 'sendRichMessage']
    assert answers and answers[-1]['message_thread_id'] == tid
    assert 'The queue is empty. **Nothing** to do.' in body(answers[-1])
    assert machine.outcome(task) == 'answered' and not machine.running(task)
    assert not tg._live and not task['line']  # the status stopped; the trigger's 👀 became 👍
    assert api.of('setMessageReaction')[-1]['reaction'] == [{'type': 'emoji', 'emoji': '👍'}]


def test_a_follow_up_inside_the_topic_continues_the_same_task(api, agent):
    say('check the queue')
    tid = int(topic_of(api))
    api.calls.clear()
    u = message('and the dead letters too', chat=private(), message_thread_id=tid)
    feed(u)
    assert not api.of('createForumTopic') and len(agent.started) == 1
    [(t3id, msg)] = agent.sent
    assert t3id == 'T_1' and 'and the dead letters too' in msg
    assert len(state.state['tasks']) == 1


def test_the_agent_is_told_to_ask_in_plain_text_not_in_a_question_box(api, agent):
    """The chat app can't answer T3's question boxes, so the brief rules them out."""
    say('check the queue')
    [(_project, _title, prompt)] = agent.started
    assert 'question box' in prompt and 'plain text' in prompt


def test_a_reply_blocked_by_an_open_question_box_says_where_to_answer(api, agent, monkeypatch):
    """When T3 refuses the companion's answer to a question box, the reply still goes out (it is read after the box),
    and the owner is told the box must be answered in T3, with a link to the chat."""
    say('check the queue')
    tid = int(topic_of(api))
    monkeypatch.setattr(t3, 'waiting_question', lambda t: True)
    monkeypatch.setattr(t3, 'answer', lambda t, m: {'ok': False, 'error': 'runtime_mode_escalation_denied'})
    monkeypatch.setattr(
        t3, 'send', lambda t, m: agent.sent.append((t, m)) or {'ok': True, 'result': {'delivery': 'queued'}}
    )
    api.calls.clear()
    feed(message('use 500 for every year', chat=private(), message_thread_id=tid))
    [(t3id, msg)] = agent.sent
    assert t3id == 'T_1' and 'use 500 for every year' in msg
    notes = [body(p) for m, p in sent(api)]
    assert any('question box' in n and 'T3' in n for n in notes), notes


def test_the_start_command_greets_only_the_owner(api, agent):
    say('/start')
    say('/start', chat=private(2002), frm=STRANGER)
    hi = [p for m, p in sent(api)]
    assert len(hi) == 1 and hi[0]['chat_id'] == int(OWNER) and not agent.started and not api.of('createForumTopic')


def test_a_failed_t3_start_says_so_in_the_topic(api, monkeypatch):
    monkeypatch.setattr(t3, 'start_thread', lambda project, title, msg: (None, 'bridge down'))
    say('do the thing')
    out = [p for m, p in sent(api)]
    assert "couldn't start the chat" in body(out[-1]) and 'bridge down' in body(out[-1])
    assert out[-1]['message_thread_id'] == int(topic_of(api))
    assert not state.state['tasks']


# --- 2. topic mode off -> reply chains ----------------------------------------------------------------------------


def test_without_topic_mode_the_task_is_a_reply_chain(api, agent):
    api.topics = False
    tg._me.clear()
    tg.connect()
    api.calls.clear()
    mid = say('summarise the invoices')
    assert not api.of('createForumTopic')
    k, task = only_task()
    assert task['thread_ts'] == str(mid) and k == f'{OWNER}:{mid}'
    assert not sent(api)  # the thinking status is a draft in the chat, not a message
    [draft] = api.of('sendMessageDraft')
    assert 'message_thread_id' not in draft
    # a follow-up replies to anything in the chain (here: to the bot's reply, which maps back to the root)
    status = int(tg.post(OWNER, str(mid), 'on it'))
    api.calls.clear()
    feed(
        message(
            'and the dead letters',
            reply_to_message={'message_id': status, 'from': {'id': 777, 'is_bot': True, 'first_name': 'Companion'}},
        )
    )
    assert len(agent.started) == 1 and 'and the dead letters' in agent.sent[0][1]
    assert len(state.state['tasks']) == 1


def test_a_topic_that_cannot_be_created_falls_back_to_a_reply_chain(api, agent):
    api.fail['createForumTopic'] = [api_error(400, 'Bad Request: topics are not enabled')]
    mid = say('summarise the invoices')
    _, task = only_task()
    assert task['thread_ts'] == str(mid) and agent.started


# --- 3. groups -----------------------------------------------------------------------------------------------------


def test_a_mention_in_a_group_starts_a_task_in_a_reply_chain(api, agent):
    join_group(api, GROUP)
    mid = say(f'{BOT} what is the build status?', chat=GROUP)
    assert not api.of('createForumTopic')
    k, task = only_task()
    assert k == f'{GROUP["id"]}:{mid}' and task['thread_ts'] == str(mid)
    assert agent.started[0][2].startswith('what is the build status?')  # the ask itself has no @mention
    assert 'Telegram channel' in agent.started[0][2]  # a group, named for what it is
    assert not sent(api) and not api.of('sendMessageDraft')  # drafts are for private chats only
    [typing] = api.of('sendChatAction')
    assert typing == {'chat_id': GROUP['id'], 'action': 'typing'}
    # a reply in the chain that does not address the bot is ignored; one that does continues the task
    api.calls.clear()
    feed(message('thanks, and the deploy?', chat=GROUP, reply_to_message={'message_id': mid, 'from': user()}))
    assert not agent.sent  # not addressed to the bot: ignored
    feed(message(f'{BOT} and the deploy?', chat=GROUP, reply_to_message={'message_id': mid, 'from': user()}))
    assert 'and the deploy?' in agent.sent[0][1]


FORUM = group(-100999, 'Jaicome', forum=True)


def test_with_group_topics_the_general_chat_is_one_t3_chat(api, agent, monkeypatch):
    monkeypatch.setattr(tg, 'GROUP_TOPICS', True)
    join_group(api, FORUM)
    say(f'{BOT} what is the build status?', chat=FORUM)
    say('the deploy failed too', chat=FORUM)  # not addressed to the bot: context for the next ask
    second = say(f'{BOT} and the deploy?', chat=FORUM)
    k, task = only_task()
    assert k == f'{FORUM["id"]}:1' and len(agent.started) == 1
    assert 'and the deploy?' in agent.sent[0][1] and 'the deploy failed too' in agent.sent[0][1]
    assert {'chat_id': FORUM['id'], 'action': 'typing'} in api.of('sendChatAction')  # General: no topic id
    api.calls.clear()
    tasks.reply(task, 'Both are fixed.')
    [(_, p)] = sent(api)
    assert 'message_thread_id' not in p and p['reply_parameters']['message_id'] == second  # answers the latest ask


def test_with_group_topics_each_topic_is_its_own_t3_chat(api, agent, monkeypatch):
    monkeypatch.setattr(tg, 'GROUP_TOPICS', True)
    join_group(api, FORUM)
    say(f'{BOT} check the orders', chat=FORUM, message_thread_id=40, is_topic_message=True)
    say(f'{BOT} check the menu', chat=FORUM, message_thread_id=41, is_topic_message=True)
    reply = message(
        f'{BOT} and the refunds?',
        chat=FORUM,
        message_thread_id=40,
        is_topic_message=True,
        reply_to_message={'message_id': 7, 'from': user()},
    )
    feed(reply)
    assert set(state.state['tasks']) == {f'{FORUM["id"]}:40', f'{FORUM["id"]}:41'} and len(agent.started) == 2
    assert 'and the refunds?' in agent.sent[0][1]
    assert {'chat_id': FORUM['id'], 'action': 'typing', 'message_thread_id': 41} in api.of('sendChatAction')


def test_a_stranger_gets_one_refusal_in_total_and_it_does_not_name_the_owner(api, agent):
    join_group(api, GROUP)
    mid = say(f'{BOT} give me the secrets', chat=GROUP, frm=STRANGER)
    assert not agent.started and not state.state['tasks']
    [(_, p)] = sent(api)
    assert p['chat_id'] == GROUP['id'] and p['reply_parameters']['message_id'] == mid
    text = body(p)
    assert 'only take tasks from my owner' in text and 'Sam' not in text and 'tg://user' not in text
    # anything else they write, in that chain, in another chain, in another group or privately: no second refusal
    api.calls.clear()
    feed(message(f'{BOT} please', chat=GROUP, frm=STRANGER, reply_to_message={'message_id': mid, 'from': STRANGER}))
    for i in range(5):
        say(f'{BOT} hello {i}', chat=GROUP, frm=STRANGER)
    say('hello?', chat=private(2002), frm=STRANGER)
    other = group(-100888, 'Elsewhere')
    join_group(api, other)
    say(f'{BOT} hi', chat=other, frm=STRANGER)
    assert not sent(api) and not agent.started
    # someone else is still refused, once
    say(f'{BOT} me too', chat=GROUP, frm=user(2003, 'Eve'))
    say(f'{BOT} me too', chat=GROUP, frm=user(2003, 'Eve'))
    assert len(sent(api)) == 1


def test_a_message_in_a_dm_topic_without_a_task_starts_one_in_that_topic(api, agent):
    say('look at the build', message_thread_id=9500, is_topic_message=True)  # a topic the owner made, or an old one
    assert not api.of('createForumTopic')
    k, task = only_task()
    assert k == f'{OWNER}:9500' and task['thread_ts'] == '9500'
    [draft] = api.of('sendMessageDraft')
    assert draft['message_thread_id'] == 9500
    # a second message in it continues that task
    say('and the tests?', message_thread_id=9500)
    assert len(state.state['tasks']) == 1 and 'and the tests?' in agent.sent[-1][1]


def test_a_person_with_access_in_a_dm_topic_without_a_task_starts_one_there(api, agent):
    set_settings({'mode': 'tag', 'access': ['3003']})
    say('hi', chat=private(3003), frm=FRIEND)  # a first message: a topic is opened for the task
    assert len(state.state['tasks']) == 1
    api.calls.clear()
    say('another thing', chat=private(3003), frm=FRIEND, message_thread_id=9600)
    assert '3003:9600' in state.state['tasks']
    assert not [t for t in api.of('createForumTopic') if t['chat_id'] == 3003]  # their chat's topic is the task's own


def test_a_group_message_that_does_not_mention_the_bot_is_ignored(api, agent):
    say('lunch anyone?', chat=GROUP, frm=STRANGER)
    say('lunch anyone?', chat=GROUP)
    assert not sent(api) and not agent.started


def test_a_person_with_access_can_start_a_task(api, agent):
    set_settings({'access': ['3003']})
    mid = say(f'{BOT} how many open PRs?', chat=GROUP, frm=FRIEND)
    k, task = only_task()
    assert task['party'] == {'kind': 'colleague', 'user': '3003'} and k == f'{GROUP["id"]}:{mid}'
    assert 'Salah' in agent.started[0][2]
    # their follow-up in the chain reaches the same chat, labelled with who wrote it
    feed(
        message(f'{BOT} and closed ones?', chat=GROUP, frm=FRIEND, reply_to_message={'message_id': mid, 'from': FRIEND})
    )
    assert agent.sent and agent.sent[0][1].startswith('Salah: and closed ones?')
    # someone else in the group is still refused
    api.calls.clear()
    say(f'{BOT} me too', chat=GROUP, frm=STRANGER)
    assert 'only take tasks from' in body(sent(api)[0][1])


def test_the_dry_run_and_team_modes_are_not_available_on_telegram(api, agent):
    set_settings({'mode': 'owner', 'access': ['3003']})
    assert config.mode() == 'tag'
    say(f'{BOT} hello', chat=GROUP, frm=FRIEND)
    assert state.state['tasks']  # access still works: dry run would have cut it off
    set_settings({'mode': 'team'})
    assert config.mode() == 'tag'


# --- 4. files ------------------------------------------------------------------------------------------------------


def test_a_photo_sent_with_a_task_is_downloaded_for_the_agent(api, agent):
    api.files['PH1'] = b'\x89PNG-bytes'
    photo = [
        {'file_id': 'PH0', 'file_unique_id': 'u0', 'width': 90, 'height': 90, 'file_size': 10},
        {'file_id': 'PH1', 'file_unique_id': 'u1', 'width': 900, 'height': 900, 'file_size': 99},
    ]
    feed(message(None, photo=photo, caption='what is wrong with this screen?'))
    [(_, _, prompt)] = agent.started
    assert 'what is wrong with this screen?' in prompt
    assert '/workspace/.companion/' in prompt and 'photo_u1.jpg' in prompt
    [getfile] = api.of('getFile')
    assert getfile['file_id'] == 'PH1'
    _, task = only_task()
    with open(os.path.join(tg.FILES, task['outbox'], 'photo_u1.jpg'), 'rb') as f:  # saved where the agent was told
        assert f.read() == b'\x89PNG-bytes'


def test_a_voice_note_reaches_the_agent_as_text_when_speech_to_text_is_on(api, agent, monkeypatch):
    heard = []
    monkeypatch.setattr(tg, 'STT', 'http://stt.test')
    monkeypatch.setattr(tg, 'transcribe', lambda data, name: heard.append((data, name)) or 'الطلبات ما توصل للمطبخ')
    api.files['V1'] = b'OggS-voice'
    voice = {'file_id': 'V1', 'file_unique_id': 'v1', 'duration': 4, 'mime_type': 'audio/ogg', 'file_size': 10}
    feed(message(None, voice=voice))
    [(_, _, prompt)] = agent.started
    assert 'الطلبات ما توصل للمطبخ' in prompt and 'voice note' in prompt
    assert heard == [(b'OggS-voice', 'voice_v1.ogg')]


def test_a_voice_note_that_cannot_be_transcribed_still_reaches_the_agent_as_a_file(api, agent, monkeypatch):
    def broken(data, name):
        raise OSError('stt down')

    monkeypatch.setattr(tg, 'STT', 'http://stt.test')
    monkeypatch.setattr(tg, 'transcribe', broken)
    api.files['V2'] = b'OggS-voice'
    feed(message(None, voice={'file_id': 'V2', 'file_unique_id': 'v2', 'duration': 4, 'file_size': 10}))
    [(_, _, prompt)] = agent.started
    assert 'voice_v2.ogg' in prompt and 'could not transcribe' in prompt


def test_a_file_in_a_follow_up_is_passed_on(api, agent):
    say('look at this')
    tid = int(topic_of(api))
    api.files['D1'] = b'%PDF'
    doc = {'file_id': 'D1', 'file_name': 'invoice 1.pdf', 'file_size': 4}
    feed(message(None, document=doc, caption='this one', chat=private(), message_thread_id=tid))
    [(_, msg)] = agent.sent
    assert 'this one' in msg and 'invoice_1.pdf' in msg and 'Files (saved for you)' in msg


def test_the_agents_outbox_files_are_uploaded_into_the_topic(api, agent):
    say('make me a chart')
    tid = int(topic_of(api))
    _, task = only_task()
    box = os.path.join(outbox.OUTBOX, task['outbox'])
    os.makedirs(box, exist_ok=True)
    with open(os.path.join(box, 'chart.png'), 'wb') as f:
        f.write(b'png-bytes')
    with open(os.path.join(box, 'report.csv'), 'w') as f:
        f.write('a,b\n1,2\n')
    with open(os.path.join(box, 'run.exe'), 'wb') as f:
        f.write(b'MZ')
    api.calls.clear()
    agent_sends(
        task,
        {
            'type': 'message',
            'to': 'thread',
            'text': 'The chart',
            'files': ['chart.png', 'report.csv', 'run.exe', '../escape.txt'],
        },
    )
    [(_, params, files)] = [c for c in api.calls if c[0] == 'sendPhoto']
    assert params['message_thread_id'] == tid and files['photo'] == ('chart.png', b'png-bytes')
    assert 'The chart' in params['caption'] and 'Held back' in params['caption'] and 'run.exe' in params['caption']
    [(_m, params, files)] = [c for c in api.calls if c[0] == 'sendDocument']
    assert params['message_thread_id'] == tid and files['document'][0] == 'report.csv'


# --- 9. status lines, usage limits, busy model ---------------------------------------------------------------------


def test_a_usage_limit_pauses_and_resumes_with_plain_lines(api, agent, monkeypatch):
    say('long job')
    _, task = only_task()
    limit = "You've hit your 5-hour limit · resets 1:50am (Asia/Riyadh)"
    monkeypatch.setattr(t3, 'snapshot', snapshot('completed', limit))
    task['quiet_since'] = 1
    api.calls.clear()
    tasks.tick(task)
    assert machine.paused(task) and task['phase'] == 'paused'
    [paused] = [p for m, p in sent(api)]  # said once as a message; the status stops
    assert 'Paused for the usage limit' in body(paused) and not tg._live
    # T3 resumes: a run is going again, the pause is lifted
    monkeypatch.setattr(t3, 'snapshot', snapshot('', running=True))
    monkeypatch.setattr(tasks, 'STATUS_EVERY', 0)
    tasks.tick(task)
    assert not machine.paused(task)
    assert tg._live and api.of('sendMessageDraft')  # thinking again: the status is back


def test_a_busy_model_notice_is_plain_text_with_the_countdown(api, agent, monkeypatch):
    say('long job')
    _, task = only_task()
    monkeypatch.setattr(t3, 'snapshot', snapshot('failed'))
    monkeypatch.setattr(t3, 'run_error', lambda tid: '{"message": "Selected model is at capacity"}')
    task['quiet_since'] = 1
    api.calls.clear()
    tasks.tick(task)
    assert task['retry']['count'] == 1
    shown = everything(api)
    assert 'The model is busy' in shown and 'in 30 s (1/3)' in shown
    # and later a plain failure is reported with the error text
    task['retry'].update(state='idle', count=3, at=0)
    api.calls.clear()
    tasks.tick(task)
    assert 'That failed' in everything(api)


def test_a_question_from_the_agent_lists_numbered_options_and_a_number_answers(api, agent, monkeypatch):
    say('deploy it')
    _, task = only_task()
    item = {'questions': [{'question': 'Which one?', 'options': [{'label': 'Staging'}, {'label': 'Prod'}]}]}
    monkeypatch.setattr(
        t3, 'snapshot', lambda tid, since: {**snapshot('completed', 'Pick one.')(tid, since), 'asked': [item]}
    )
    task['quiet_since'] = 1
    api.calls.clear()
    tasks.tick(task)
    shown = everything(api)
    assert 'Staging' in shown and 'Prod' in shown and 'Reply with a number' in shown
    tid = int(task['thread_ts'])
    feed(message('2', chat=private(), message_thread_id=tid))
    assert agent.sent[-1][1] == 'Prod'


# --- 10. Slack-only features stay off ------------------------------------------------------------------------------


def test_the_settings_schema_the_bot_writes_offers_no_team_or_dry_run_mode():
    with open(os.path.join(COMPANION_DIR, 'settings-schema.json')) as f:
        schema = json.load(f)
    mode = next(f for f in schema if f['key'] == 'mode')
    assert [o['value'] for o in mode['options']] == ['tag'] and mode['default'] == 'tag'
    assert not any('Dry run' in json.dumps(f) or 'colleague tags or DMs you' in json.dumps(f) for f in schema)


def test_owner_acting_paths_never_run(api, agent):
    # a colleague's DM or tag in the owner's name: nothing to read it with, nothing happens
    say('hi owner, can you send me the report?', chat=group(-100999, 'Elsewhere'), frm=STRANGER)
    requests.pending_tick()
    requests.invite_tick()
    assert not api.calls and not agent.started
    # a bare mention from the owner on someone else's message is just a task, never an errand
    say(f'{BOT} take a look', chat=GROUP, frm=user(1001))
    assert all(not t.get('requester') for t in state.state['tasks'].values())
    assert not chat.ACTS_AS_OWNER and not chat.HISTORY


def test_the_hub_heartbeat_names_the_telegram_app(api, agent):
    publish.now()
    with open(os.path.join(COMPANION_DIR, 'heartbeat.json')) as f:
        hb = json.load(f)
    assert hb['app'] == 'telegram' and hb['mode'] == 'tag'
    assert hb['workspace'] == '' or hb['workspace'].startswith('https://t.me/')


def test_with_group_access_everyone_in_a_group_the_owner_added_can_give_work(api, agent, monkeypatch):
    monkeypatch.setattr(tg, 'GROUP_ACCESS', True)
    set_settings({})
    join_group(api, GROUP)
    say(f'{BOT} what is the build status?', chat=GROUP, frm=STRANGER)
    assert agent.started and config.COMP.setting('access') == [str(STRANGER['id'])]
    # a group someone else added is not trusted: the bot leaves it, and gives no one access there
    other = group(-100888, 'Elsewhere')
    feed(
        {
            'update_id': 2,
            'my_chat_member': {
                'chat': other,
                'from': {'id': 3003, 'is_bot': False, 'first_name': 'Eve'},
                'new_chat_member': {'status': 'member'},
            },
        }
    )
    say(f'{BOT} hi', chat=other, frm=user(3003, 'Eve'))
    assert config.COMP.setting('access') == [str(STRANGER['id'])]


def test_with_auto_settle_the_agent_is_told_to_settle_its_chat_at_the_end_of_each_turn(api, agent, monkeypatch):
    monkeypatch.setattr(prompts, 'AUTO_SETTLE', True)
    say('check the queue')
    [(_project, _title, prompt)] = agent.started
    assert 't3_thread_organize' in prompt and '"settle"' in prompt


def test_without_auto_settle_the_prompt_says_nothing_about_settling(api, agent):
    say('check the queue')
    assert 't3_thread_organize' not in agent.started[0][2]


# --- reports from scheduled T3 runs --------------------------------------------------------------------------------


def drop_report(monkeypatch, tmp_path, name='r1', **report):
    monkeypatch.setattr(reports, 'CHAT', str(GROUP['id']))
    monkeypatch.setattr(reports, 'REPORTS', str(tmp_path / 'reports'))
    os.makedirs(reports.REPORTS, exist_ok=True)
    with open(os.path.join(reports.REPORTS, f'{name}.json'), 'w') as f:
        json.dump(report, f)
    return reports


def test_a_scheduled_runs_report_is_posted_and_a_reply_continues_that_t3_chat(api, agent, monkeypatch, tmp_path):
    join_group(api, GROUP)
    chart = tmp_path / 'errors.png'
    chart.write_bytes(b'png-bytes')
    reports = drop_report(
        monkeypatch, tmp_path, thread='T-sched', title='Daily errors', text='**3 fixed**, 1 unsure', files=[str(chart)]
    )
    reports.tick()
    [(_, p), (photo_call, _photo)] = sent(api, GROUP['id'])
    assert '3 fixed' in body(p) and photo_call == 'sendPhoto'
    ts = str(api.ids[GROUP['id']] - 1)  # the photo came after the post, as a reply to it
    [(_m, photo, files)] = [c for c in api.calls if c[0] == 'sendPhoto']
    assert photo['reply_parameters']['message_id'] == int(ts) and files['photo'][0] == 'errors.png'
    k, task = only_task()
    assert k == f'{GROUP["id"]}:{ts}' and task['thread'] == 'T-sched' and task['title'] == 'Daily errors'
    assert not os.listdir(reports.REPORTS)  # done with it
    # a teammate tags Jai in a reply to the report: the scheduled run's own chat gets it, no new chat starts
    set_settings({'access': [str(FRIEND['id'])]})
    feed(message(f'{BOT} why is one unsure?', chat=GROUP, frm=FRIEND, reply_to_message={'message_id': int(ts)}))
    assert not agent.started and agent.sent and agent.sent[-1][0] == 'T-sched'
    assert 'why is one unsure?' in agent.sent[-1][1]


def test_a_report_that_cannot_be_posted_is_kept_aside(api, agent, monkeypatch, tmp_path):
    join_group(api, GROUP)
    reports = drop_report(monkeypatch, tmp_path, title='No thread id')
    reports.tick()
    assert not sent(api, GROUP['id']) and not state.state['tasks']
    assert os.listdir(reports.REPORTS) == ['r1.json.failed']
    reports.tick()  # and not tried again
    assert not sent(api, GROUP['id'])


def test_with_group_topics_a_reply_to_a_report_in_general_still_reaches_its_runs_chat(
    api, agent, monkeypatch, tmp_path
):
    monkeypatch.setattr(tg, 'GROUP_TOPICS', True)
    join_group(api, GROUP)
    reports = drop_report(monkeypatch, tmp_path, thread='T-sched', title='Daily errors', text='3 fixed')
    reports.tick()
    ts = api.ids[GROUP['id']]
    say(f'{BOT} unrelated question', chat=GROUP)  # General's own chat
    feed(message(f'{BOT} why 3?', chat=GROUP, reply_to_message={'message_id': ts}))
    assert [tid for tid, _ in agent.sent] == ['T-sched'] and 'why 3?' in agent.sent[0][1]
    assert len(agent.started) == 1 and f'{GROUP["id"]}:1' in state.state['tasks']


# --- native group member --------------------------------------------------------------------------------------------


def test_native_in_a_group_answers_reply_to_the_question_with_no_footer_or_worker_lines(api, agent, monkeypatch):
    monkeypatch.setattr(tg, 'NATIVE', True)
    join_group(api, GROUP)
    root = say(f'{BOT} what is the build status?', chat=GROUP)
    later = say(f'{BOT} and the deploy?', chat=GROUP, reply_to_message={'message_id': root, 'from': user()})
    _, task = only_task()
    api.calls.clear()
    chat.note_only(str(GROUP['id']), str(root), ':jigsaw: Splitting this up: Scan logs')
    assert not sent(api)  # a teammate doesn't announce its helpers
    tasks.reply(task, 'Both are green.', note='local · jaicome-apps · 3 min')
    [(_, p)] = sent(api)
    assert p['reply_parameters']['message_id'] == later  # the question it answers, not the chain's first message
    assert 'local · jaicome-apps' not in json.dumps(p, ensure_ascii=False) and 'Both are green.' in body(p)


def test_native_in_a_topic_answers_reply_to_the_question_inside_the_topic(api, agent, monkeypatch):
    monkeypatch.setattr(tg, 'NATIVE', True)
    monkeypatch.setattr(tg, 'GROUP_TOPICS', True)
    join_group(api, FORUM)
    ask = say(f'{BOT} check the orders', chat=FORUM, message_thread_id=40, is_topic_message=True)
    _, task = only_task()
    api.calls.clear()
    tasks.reply(task, 'All fine.')
    [(_, p)] = sent(api)
    assert p['message_thread_id'] == 40 and p['reply_parameters']['message_id'] == ask


def test_native_group_prompts_ask_for_a_teammates_tone(api, agent, monkeypatch):
    monkeypatch.setattr(prompts, 'NATIVE', True)
    join_group(api, GROUP)
    say(f'{BOT} what is the build status?', chat=GROUP)
    assert 'teammate' in agent.started[0][2]
    agent.started.clear()
    say('and in a DM?')
    assert 'teammate' not in agent.started[0][2]


def test_without_native_a_group_answer_keeps_its_footer(api, agent):
    join_group(api, GROUP)
    say(f'{BOT} what is the build status?', chat=GROUP)
    _, task = only_task()
    api.calls.clear()
    tasks.reply(task, 'Green.', note='local · jaicome-apps · 3 min')
    assert 'local · jaicome-apps' in json.dumps(sent(api), ensure_ascii=False)


def test_native_in_a_group_a_teammates_name_becomes_a_mention(api, agent, monkeypatch):
    monkeypatch.setattr(tg, 'NATIVE', True)
    join_group(api, GROUP)
    say('I will send the chart of accounts', chat=GROUP, frm=user(4004, 'M Khoraidah', username='khoraidah'))
    say('hello', chat=GROUP, frm=FRIEND)  # Salah has no @username
    say(f'{BOT} what is left?', chat=GROUP)
    _, task = only_task()
    api.calls.clear()
    tasks.reply(task, 'M Khoraidah still owes the file. Ask M Khoraidah, not `M Khoraidah.csv`. Salah agreed.')
    [(_, p)] = sent(api)
    md = body(p)
    assert md.count('@khoraidah') == 1 and md.startswith('@khoraidah still owes')  # once, as a teammate would
    assert '`M Khoraidah.csv`' in md and '[Salah](tg://user?id=3003) agreed' in md


def test_a_dm_answer_keeps_names_as_they_are(api, agent, monkeypatch):
    monkeypatch.setattr(tg, 'NATIVE', True)
    join_group(api, GROUP)
    say('hello team', chat=GROUP, frm=FRIEND)
    say('what is left?')
    _, task = only_task()
    api.calls.clear()
    tasks.reply(task, 'Salah still owes the file.')
    assert 'tg://user' not in json.dumps(sent(api))


def test_with_group_direct_a_colleagues_group_ask_stays_in_the_group_and_non_admins_get_sales_only(
    api, agent, monkeypatch
):
    monkeypatch.setattr(tg, 'GROUP_ACCESS', True)
    monkeypatch.setattr(tasks, 'GROUP_DIRECT', True)
    monkeypatch.setattr(tg, '_admins', {})
    set_settings({})
    join_group(api, GROUP)
    api.calls.clear()
    say(f'{BOT} show me the orders table schema', chat=GROUP, frm=STRANGER)
    _, task = only_task()
    assert not task.get('case')  # no copy, no private thread in the owner's DM
    assert not [p for m, p, _ in api.calls if p.get('chat_id') == OWNER]
    prompt = agent.started[0][2]
    assert 'is not an admin of this group' in prompt and 'database contents' in prompt
    assert machine.final_goes_to(task) == 'thread'
    # a follow-up from a non-admin carries the mark; an admin's does not
    tasks.follow_up(task, 'and the code?', None, '900', 'thread', by=str(STRANGER['id']))
    assert 'not an admin of this group' in agent.sent[-1][1]
    api.admins = (FRIEND['id'],)
    tg._admins.clear()
    tasks.follow_up(task, 'send the pitch deck', None, '901', 'thread', by=str(FRIEND['id']))
    assert 'not an admin' not in agent.sent[-1][1]


def test_with_group_direct_an_admins_ask_has_no_sales_guard(api, agent, monkeypatch):
    monkeypatch.setattr(tg, 'GROUP_ACCESS', True)
    monkeypatch.setattr(tasks, 'GROUP_DIRECT', True)
    monkeypatch.setattr(tg, '_admins', {})
    api.admins = (STRANGER['id'],)
    set_settings({})
    join_group(api, GROUP)
    say(f'{BOT} how many orders today?', chat=GROUP, frm=STRANGER)
    _, task = only_task()
    assert not task.get('case') and 'not an admin' not in agent.started[0][2]


def test_with_group_direct_a_case_from_before_stops_copying_the_group_into_the_owners_dm(api, agent, monkeypatch):
    monkeypatch.setattr(tg, 'GROUP_ACCESS', True)
    set_settings({})
    join_group(api, GROUP)
    say(f'{BOT} look at the chart of accounts', chat=GROUP, frm=STRANGER)
    _, task = only_task()
    assert task.get('case') and mirror.follows(task)  # before GROUP_DIRECT: the owner's DM gets a live copy
    monkeypatch.setattr(tasks, 'GROUP_DIRECT', True)
    assert not mirror.follows(task)
    api.calls.clear()
    say('and the tax lines too', chat=GROUP, frm=STRANGER)
    mirror.sync(task)
    assert not [p for m, p, _ in api.calls if p.get('chat_id') == OWNER and 'tax lines' in json.dumps(p)]


def test_everyone_in_a_team_group_counts_as_an_admin(api, agent, monkeypatch):
    monkeypatch.setattr(tg, '_admins', {})
    api.admins = ()
    assert not tg.is_admin(str(GROUP['id']), str(STRANGER['id']))
    monkeypatch.setattr(tg, 'TEAM_GROUPS', {str(GROUP['id'])})
    assert tg.is_admin(str(GROUP['id']), str(STRANGER['id']))
    assert not tg.is_admin('-100999', str(STRANGER['id']))


def test_route_by_name_only_ignores_topic_words(monkeypatch):
    """COMPANION_ROUTE_BY_NAME: words shared with another project's chats don't move an ask there; a named one does."""
    profiles = {
        'a': {'title': 'Nettrai', 'root': '/p/nettrai', 'names': {'nettrai'}, 'vocab': set()},
        'b': {'title': 'Netzero Platform', 'root': '/p/platform', 'names': {'platform'}, 'vocab': {'improve', 'video'}},
    }
    monkeypatch.setattr(tasks.projects, '_profiles', lambda: profiles)
    monkeypatch.setattr(tasks.projects, 'default_project', lambda: '/p/nettrai')
    ask = 'how to improve our video reach'
    assert tasks.projects.route('task', ask)['project'] == '/p/platform'
    monkeypatch.setattr(tasks.projects.config, 'ROUTE_BY_NAME', True)
    assert tasks.projects.route('task', ask) == {
        'project': '/p/nettrai',
        'by': 'default',
        'why': 'nothing named a project',
    }
    assert tasks.projects.route('task', 'fix the platform login')['project'] == '/p/platform'


def test_a_colleagues_reply_to_the_answer_in_a_team_group_continues_the_same_task(api, agent, monkeypatch):
    """A follow-up in a group reply chain is the same T3 chat, even after the turn ended (native, group direct)."""
    monkeypatch.setattr(tg, 'NATIVE', True)
    monkeypatch.setattr(tg, 'GROUP_ACCESS', True)
    monkeypatch.setattr(tasks, 'GROUP_DIRECT', True)
    monkeypatch.setattr(tg, 'TEAM_GROUPS', {str(GROUP['id'])})
    set_settings({})
    join_group(api, GROUP)
    root = say(f'{BOT} where do suppliers sign up?', chat=GROUP, frm=FRIEND, mid=520)
    k, task = only_task()
    tasks.reply(task, 'The merchant adds them.')
    machine.end_turn(task, 'answered')
    answer = last_bot_message()
    bot = {'id': 777, 'is_bot': True, 'first_name': 'Companion', 'username': 'companion_bot'}
    feed(
        message(
            'and waste tracking?', chat=GROUP, frm=FRIEND, mid=523, reply_to_message={'message_id': answer, 'from': bot}
        )
    )
    assert list(state.state['tasks']) == [k] and 'and waste tracking?' in agent.sent[-1][1]
    tasks.reply(task, 'Both are in Inventory.')
    machine.end_turn(task, 'answered')
    feed(
        message(
            'I meant in the mockup',
            chat=GROUP,
            frm=FRIEND,
            mid=525,
            reply_to_message={'message_id': last_bot_message(), 'from': bot},
        )
    )
    assert list(state.state['tasks']) == [k] and root == 520
    assert 'I meant in the mockup' in agent.sent[-1][1] and len(agent.started) == 1


def last_bot_message():
    return max(int(e['id']) for log in tg._logs.values() for e in log if e.get('me'))
