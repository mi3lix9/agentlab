"""Environment, secrets and paths (read once at start) and the hub-editable settings (re-read on every use)."""

import os
import time

from companion import Choice, Companion, Field

SECRETS = os.environ.get('COMPANION_SECRETS', '/secrets')


def secret(name: str) -> str:
    with open(os.path.join(SECRETS, name)) as f:
        return f.read().strip()


def optional_secret(name: str) -> str:
    """The secret, or '' when the file is missing."""
    try:
        return secret(name)
    except OSError:
        return ''


NAME = os.environ.get('COMPANION_NAME', 'Companion')
ID = os.environ.get('COMPANION_ID', NAME.lower())
OWNER = secret('owner.txt')  # the owner's user id in the chat app: the only person it works for
AGENT = os.environ.get('COMPANION_AGENT', 'agent')
BRIDGE = os.environ.get('COMPANION_BRIDGE', f'http://agent-{AGENT}:8790')  # the agent's Accounts bridge
T3 = os.environ.get('COMPANION_T3', '/t3')  # the agent's ~/.t3/userdata (read-only)
# Same folder twice: FILES as mounted here, AGENT_FILES as the agent sees it.
FILES = os.path.join(os.environ.get('COMPANION_FILES', '/files'), ID)
AGENT_FILES = f'/workspace/.companion/{ID}'
DATA = os.environ.get('COMPANION_DATA', '/data')
# The chat app ('slack', the default, or 'telegram'), read once; bot/chat.py checks it and picks the transport.
# COMPANION_KIND is the old name of COMPANION_APP (a container rendered by an older agentctl).
# Each task's T3 chat is told to settle itself when a turn ends (the agent's own t3_thread_organize).
AUTO_SETTLE = os.environ.get('COMPANION_AUTO_SETTLE') == '1'
NATIVE = os.environ.get('COMPANION_NATIVE') == '1'  # in groups, behave like a member: no footers, a teammate's tone
# A colleague's ask in a group stays in the group: no case (copy + private thread) in the owner's DM, the answer goes
# to the group, and only approvals reach the owner's DM. Non-admins of the group get a sales-only guard (prompts).
GROUP_DIRECT = os.environ.get('COMPANION_GROUP_DIRECT') == '1'
# A new chat goes to another project only when the ask names it (or its channel does); no guesses from shared words
# or earlier messages, so everything else lands in the default project.
ROUTE_BY_NAME = os.environ.get('COMPANION_ROUTE_BY_NAME') == '1'
APP_ID = (os.environ.get('COMPANION_APP') or os.environ.get('COMPANION_KIND') or 'slack').strip().lower() or 'slack'

# Seconds.
POLL = 3
ASKS_POLL = 0.5
SETTLE = 60  # an orchestrator's wait for more workers before its turn counts as finished
RESUME_GRACE = 5 * 60  # T3 resumes runs a restart interrupted; this long it gets before the turn counts as over
AGENT_DOWN_LIMIT = 30 * 60  # while the agent is unreachable nothing is concluded, for at most this long
STATUS_EVERY = 8  # minimum between live edits of a "thinking" line
REQ_SETTLE = 20  # wait for a burst of messages to the owner to finish
RECENT = 15 * 60  # a new (non-thread) message's context in a channel: the messages this long before it
RECENT_DM = 3 * 86400  # ...and in a DM, one conversation with one person (up to DM_LINES messages)
DM_LINES = 20
HISTORY_DAYS = 3  # what the companion did with the asker lately, from its own records

# Team and dry-run modes, and errands, read the owner's own conversations: only Slack's user token can (chat.ACTS_AS_OWNER;
# chat imports this module, so the app's kind decides here).
OWNER_MODES = APP_ID == 'slack'
ALL_MODES: list[Choice] = [
    {
        'value': 'tag',
        'label': 'Restricted',
        'help': f'Acts only when you tag @{NAME}.'
        + (" A bare tag on someone's message runs it as an errand for them." if OWNER_MODES else ''),
    },
    {
        'value': 'team',
        'label': 'Team',
        'help': 'Also notices when a colleague tags or DMs you: clear small errands start on their own (replies still '
        'wait for your Send), bigger asks get a heads-up in your DM, the rest is ignored.',
    },
    {
        'value': 'owner',
        'label': 'Dry run',
        'help': 'Practice: messages you send yourself play the colleague, and nothing is ever sent to anyone else.',
    },
]
MODES = ALL_MODES if OWNER_MODES else ALL_MODES[:1]
REVIEW_CHOICES: list[Choice] = [  # 'team' reads the workspace's members: Slack only
    {'value': 'team', 'label': 'Everyone', 'help': 'Anyone on the team (not guests or other workspaces).'},
    {'value': 'access', 'label': 'People who can tag it', 'help': 'Only the people listed above.'},
    {'value': 'off', 'label': 'Only you', 'help': 'Colleagues can not ask for reviews.'},
]
SCHEMA: list[Field] = [
    {
        'key': 'mode',
        'label': 'Mode',
        'type': 'choice',
        'options': MODES,
        'help': f'When {NAME} takes work on its own.',
        'default': os.environ.get('COMPANION_MODE', 'tag') if OWNER_MODES else 'tag',
    },
    {
        'key': 'access',
        'label': 'People who can tag it',
        'type': 'people',
        'when': {'mode': ['tag', 'team']},
        'default': [],
        'help': f'Besides you, these people can tag or DM @{NAME} with work. It works for them with your tools; '
        'anything sensitive (access, money, deleting, live data, sharing, posting elsewhere) waits for your '
        'approval in your DM.',
    },
    {
        'key': 'auto_retry',
        'label': 'Retry when the model is busy',
        'type': 'bool',
        'default': True,
        'help': 'When a run fails on capacity, rate limits or a server error, say "continue" after 30 s, 90 s and 3 min.',
    },
    {
        'key': 'org',
        'label': 'Where you work',
        'type': 'text',
        'default': os.environ.get('COMPANION_ORG', 'the company'),
        'help': "Used in the agent's prompts: what counts as going outside, who colleagues are.",
    },
    {
        'key': 'default_project',
        'label': 'Default project',
        'type': 'text',
        'default': os.environ.get('COMPANION_DEFAULT_PROJECT', '/workspace'),
        'help': "The T3 project (a folder in the agent's /workspace) for tasks that name no known project.",
    },
    {
        'key': 'github_user',
        'label': 'Your GitHub username',
        'type': 'text',
        'source': 'github_people',  # the hub offers a picker of the people the GitHub App sees
        'default': os.environ.get('COMPANION_GITHUB_USER', ''),
        'help': 'Pull requests you opened are listed first, under "Authored".',
    },
    {
        'key': 'qa_evidence_repo',
        'label': 'QA screenshots repository',
        'type': 'text',
        'default': os.environ.get('COMPANION_QA_EVIDENCE', ''),
        'source': 'github_repos',  # the hub offers a picker of the private repos the GitHub App is installed on
        'help': 'A private owner/repo the GitHub App is installed on. QA screenshots are kept there, never in the '
        'reviewed repository, and anything older than 60 days is pruned monthly. Empty: QA reports list their '
        'screenshots as not attached.',
    },
    {
        'key': 'review_slots',
        'label': 'Reviews at a time',
        'type': 'choice',
        'options': [{'value': str(n), 'label': str(n)} for n in range(1, 7)],
        'default': '4',
        'help': 'How many pull request reviews run at once. More finishes a batch sooner and uses more memory.',
    },
    {
        'key': 'review_requests',
        'label': 'Who can ask for reviews',
        'type': 'choice',
        'options': [o for o in REVIEW_CHOICES if OWNER_MODES or o['value'] != 'team'],
        'when': {'mode': ['tag', 'team']},
        'default': 'team' if OWNER_MODES else 'access',
        'help': f'A colleague DMs or tags @{NAME} with a pull request link; the review joins your batch, its questions '
        'come to you, and they get the result in their thread.',
    },
    {
        'key': 'github_people',
        'label': 'GitHub people',
        'type': 'links',
        'default': [],
        'help': f'Pair a GitHub username with a Slack person; when a review of their pull request finishes, {NAME} DMs '
        'them the result.',
    },
    {
        'key': 'publish_channel',
        'label': 'Product updates channel',
        'type': 'text',
        'source': 'channels',  # the hub offers a picker of the channels the bot can see
        'default': os.environ.get('COMPANION_PUBLISH_CHANNEL', ''),
        'help': 'Slack channel id that approved product-update drafts are posted to.',
    },
    {
        'key': 'requests_channel',
        'label': 'Requests channel',
        'type': 'text',
        'source': 'channels',
        'default': '',
        'when': {'mode': ['tag', 'team']},
        'help': f'Anyone on the team can tag @{NAME} with an ask in this channel (invite it first); untagged messages '
        'are left alone. Each ask comes to your DM to approve or decline; an approved one runs for them in its thread '
        '(tag it there to follow up), a declined one is told so.',
    },
]

COMP = Companion(ID, AGENT, DATA, SCHEMA)


def mode() -> str:
    return COMP.setting('mode')


def has_access(user: str | None) -> bool:
    """The owner, or someone they gave access to (not in dry run)."""
    return user == OWNER or (mode() != 'owner' and user in (COMP.setting('access') or []))


def auto_retry() -> bool:
    return COMP.setting('auto_retry')


def org() -> str:
    return (COMP.setting('org') or '').strip() or 'the company'


def default_project() -> str:
    return (COMP.setting('default_project') or '').strip() or '/workspace'


def replace_channel(old: str, new: str) -> list[str]:
    """Rewrite the channel settings that hold `old` to `new` (a Telegram group that became a supergroup got a new id);
    returns their keys."""
    keys = [f['key'] for f in SCHEMA if f.get('source') == 'channels' and COMP.setting(f['key']) == old]
    COMP.set_settings(dict.fromkeys(keys, new))
    return keys


def requests_channel() -> str:
    return (COMP.setting('requests_channel') or '').strip()


def publish_channel() -> str:
    return (COMP.setting('publish_channel') or '').strip()


def evidence_repo() -> str:
    return (COMP.setting('qa_evidence_repo') or '').strip()


def review_slots() -> int:
    """How many reviews run at once (hub setting, applies live)."""
    try:
        return max(1, int(COMP.setting('review_slots')))
    except (TypeError, ValueError):
        return 4


def slack_for_github(login: str | None) -> str:
    """The Slack user id linked to this GitHub login (case-insensitive), or ''."""
    login = (login or '').casefold()
    return next((p['slack'] for p in COMP.setting('github_people') if login and p['github'].casefold() == login), '')


def work_tools() -> str:
    """Prompt text describing the owner's work tools, from the optional secret work-tools.md."""
    return optional_secret('work-tools.md')


def log(*a: object) -> None:
    print(time.strftime('%H:%M:%S'), *a, flush=True)
