"""A task's T3 chat renamed (by the agent or T3) renames its private-chat topic; other threads keep their names."""

from bot import state, t3, tasks
from conftest import feed, join_group, say, snapshot, topic_of
from fake_telegram import group, message


def renamed(monkeypatch, title):
    monkeypatch.setattr(t3, 'snapshot', snapshot('', None, running=True, title=title))


def test_a_renamed_chat_renames_its_topic_once(api, agent, monkeypatch):
    say('check the queue')
    tid = int(topic_of(api))
    [(_, task)] = state.state['tasks'].items()
    api.calls.clear()
    renamed(monkeypatch, 'Dead-letter queue audit')
    tasks.tick(task)
    tasks.tick(task)
    [edit] = api.of('editForumTopic')
    assert edit == {'chat_id': int(task['channel']), 'message_thread_id': tid, 'name': 'Dead-letter queue audit'}
    assert task['title'] == 'Dead-letter queue audit'


def test_the_same_title_renames_nothing(api, agent, monkeypatch):
    say('check the queue')
    [(_, task)] = state.state['tasks'].items()
    api.calls.clear()
    renamed(monkeypatch, task['title'])
    tasks.tick(task)
    renamed(monkeypatch, None)
    tasks.tick(task)
    assert not api.of('editForumTopic')


def test_a_reply_chain_in_a_group_has_no_name_to_change(api, agent, monkeypatch):
    team = group()
    join_group(api, team)
    feed(message('@companion_bot check the queue', chat=team))
    [(_, task)] = state.state['tasks'].items()
    api.calls.clear()
    renamed(monkeypatch, 'Something else')
    tasks.tick(task)
    assert not api.of('editForumTopic') and task['title'] == 'Something else'
