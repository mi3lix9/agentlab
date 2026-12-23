// What a companion's settings and features are, as data: the hub-editable settings (grouped by the question a person
// comes to settings with), the choices of its modes, and the features each chat app's transport makes possible.
import {
  DEFAULT_DIGEST_TIME,
  VACATION_CHANNELS,
  VACATION_DIGEST_TIME,
  VACATION_MATTERS,
  VACATION_NOTE,
  VACATION_OFF,
  VACATION_ON,
  VACATION_ROUTES,
  VACATION_TEAM,
  VACATION_UNTIL,
} from '@agentlab/core/vacation-rules';
import type { Choice, Field } from '@agentlab/platform/companion';
import { z } from 'zod';

export const Attached = z.array(z.strictObject({ channel: z.string(), app: z.string(), bare: z.boolean() }));
export type Attached = z.infer<typeof Attached>[number];

// A channel's key, by which the companion keeps everything about it (owners, features, notices, ids' routing): its app
// for a channel whose ids are bare (what the companion stored keys it so), else the channel's id.
export function keyFor(c: Attached): string {
  return c.bare ? c.app : c.channel;
}

// Team and dry-run modes, and errands, read the owner's own conversations: only Slack's user token can.
export function allModes(ownerModes: boolean): Choice[] {
  return [
    {
      value: 'tag',
      label: 'Restricted',
      help: `Only when someone tags it.${ownerModes ? " A tag on someone's message runs it as an errand for them." : ''}`,
    },
    {
      value: 'team',
      label: 'Team',
      help: 'Also picks up small errands people send you; replies still wait for your Send.',
    },
    {
      value: 'owner',
      label: 'Dry run',
      help: 'Practice: you play the colleague, and nothing is ever sent to anyone else.',
    },
  ];
}

const REVIEW_CHOICES: Choice[] = [
  { value: 'team', label: 'Everyone on the team', help: 'Not guests or other workspaces.' },
  { value: 'access', label: 'People who can give it work' },
  { value: 'off', label: 'Only you' },
];

// Vacation mode: the companion answers for its person while they are away, in the places they choose, as itself.
function vacationFields(name: string): Field[] {
  return [
    {
      key: VACATION_ON,
      label: 'Vacation mode',
      type: 'bool',
      default: false,
      help: `While you are away, ${name} answers people who write to you in the places you choose, in its own name, and tells you what it said. A quick check reads each reply first, and it goes straight out, with a summary to you in your direct messages. Only a sensitive matter (a commitment, money, a contract, HR, legal, security, something personal) comes to you to approve, in Slack and in Needs you, and the sender is told you are away meanwhile.`,
      group: 'vacation',
    },
    {
      key: VACATION_UNTIL,
      label: 'Back on',
      type: 'text',
      default: '',
      help: 'The day you are back (YYYY-MM-DD): it turns itself off at 12 am on that day, your time. Empty: it stays on until you turn it off.',
      group: 'vacation',
    },
    {
      key: VACATION_DIGEST_TIME,
      label: 'Digest time',
      type: 'text',
      default: DEFAULT_DIGEST_TIME,
      help: `The time of day (HH:MM, your time) ${name} sends the daily digest while you are away.`,
      group: 'vacation',
    },
    {
      key: VACATION_NOTE,
      label: 'Note for the people who write',
      type: 'text',
      default: '',
      help: `${name} uses it in its replies: when you are back, who to ask for urgent things.`,
      group: 'vacation',
    },
    {
      key: VACATION_OFF,
      label: 'Where it does not answer',
      type: 'places',
      default: [],
      help: `${name} answers in direct messages and in every channel it is in, now or later, except the ones you turn off here.`,
      group: 'vacation',
    },
    ...vacationTeamFields(name),
  ];
}

// The team the companion keeps moving while the person is away: who, and the goals it judges their work against.
function vacationTeamFields(name: string): Field[] {
  return [
    {
      key: VACATION_TEAM,
      label: 'Your team',
      type: 'people',
      default: [],
      help: `${name} watches their Linear and GitHub work while you are away and leaves alone whoever is moving.`,
      group: 'vacation',
    },
    {
      key: VACATION_MATTERS,
      label: 'Goals and criteria',
      type: 'text',
      default: '',
      help: `${name} reminds someone only when the work has stalled against this (and of a broken main or a blocker), at most once a day, in their working hours.`,
      group: 'vacation',
    },
    {
      key: VACATION_CHANNELS,
      label: 'Team channels',
      type: 'places',
      default: [],
      help: `${name} also takes a post in these channels that is not a reply: it hands it to the right person, or looks into it if it is technical.`,
      group: 'vacation',
    },
    {
      key: VACATION_ROUTES,
      label: 'Who handles what',
      type: 'text',
      default: '',
      help: `Who outside your dev team takes what, with their Slack ids, for ${name} to hand a team post to.`,
      group: 'vacation',
    },
  ];
}

export const OUTBOX_KEEP_DEFAULT_DAYS = 7; // days a finished task's outbox files are kept unless the owner picks other

// Grouped by the question a person comes to settings with (the hub shows one group at a time); help is one line.
export function settingsSchema(name: string, ownerModes: boolean): Field[] {
  const modes = ownerModes ? allModes(ownerModes) : allModes(ownerModes).slice(0, 1);
  return [
    {
      key: 'mode',
      label: 'When it takes work',
      type: 'choice',
      options: modes,
      help: '',
      default: 'tag',
      group: 'who',
    },
    {
      key: 'access',
      label: 'People who can give it work',
      type: 'people',
      when: { mode: ['tag', 'team'] },
      default: [],
      help: `Besides you, they can tag or DM @${name}. Anything sensitive they ask for waits for your OK.`,
      group: 'who',
    },
    {
      key: 'colleague_dms_private',
      label: "Keep colleagues' DMs private",
      type: 'bool',
      default: true,
      when: { mode: ['tag', 'team'] },
      help: `A colleague's direct message to @${name} is answered right there and never copied to your private chat; only approvals reach you.`,
      group: 'who',
    },
    {
      key: 'requests_channel',
      label: 'Requests channel',
      type: 'text',
      source: 'channels',
      default: '',
      when: { mode: ['tag', 'team'] },
      help: `Anyone can tag @${name} there (invite it first); you approve each ask, and it answers in the thread.`,
      group: 'who',
    },
    {
      key: 'reviews',
      label: 'Reviews for others',
      type: 'bool',
      default: true,
      help: `Off: ${name} turns down review requests from other people and answers that reviews are turned off. You can still start reviews yourself, and reviews already running finish.`,
      group: 'reviews',
    },
    {
      key: 'review_requests',
      label: 'Who can ask for reviews',
      type: 'choice',
      options: REVIEW_CHOICES.filter((o) => ownerModes || o.value !== 'team'),
      when: { mode: ['tag', 'team'] },
      default: ownerModes ? 'team' : 'access',
      help: 'They send it a pull request link; the review joins your batch and they get the result.',
      group: 'reviews',
    },
    {
      key: 'review_slots',
      label: 'Reviews at a time',
      type: 'choice',
      options: [1, 2, 3, 4, 5, 6].map((n) => ({ value: String(n), label: String(n) })),
      default: '4',
      help: 'More finishes a batch sooner and uses more memory.',
      group: 'reviews',
    },
    {
      key: 'github_user',
      label: 'Your GitHub username',
      type: 'text',
      source: 'github_people',
      default: '',
      help: 'Your own pull requests are listed first.',
      group: 'reviews',
    },
    {
      key: 'github_people',
      label: 'GitHub people',
      type: 'links',
      default: [],
      help: 'Pair someone with their GitHub name and they get their review results.',
      group: 'reviews',
    },
    {
      key: 'qa_evidence_repo',
      label: 'QA screenshots repository',
      type: 'text',
      default: '',
      source: 'github_repos',
      help: 'A private repository for QA screenshots, never the reviewed one; pruned after 60 days.',
      group: 'reviews',
    },
    {
      key: 'publish_channel',
      label: 'Product updates channel',
      type: 'text',
      source: 'channels',
      default: '',
      help: 'Where approved product-update drafts are posted.',
      group: 'posts',
    },
    // Vacation mode reads the owner's own conversations (Slack's user token), so only an app with a workspace has it.
    ...(ownerModes ? vacationFields(name) : []),
    {
      key: 'org',
      label: 'Where you work',
      type: 'text',
      default: 'the company',
      help: 'Tells the agent who counts as a colleague and what is outside.',
      group: 'advanced',
    },
    {
      key: 'default_project',
      label: 'Default project',
      type: 'text',
      default: '/workspace',
      help: "The folder in the agent's /workspace for tasks that name no project.",
      group: 'advanced',
    },
    {
      key: 'retention',
      label: 'Keep its history',
      type: 'choice',
      options: [
        { value: 'forever', label: 'Forever' },
        { value: '365', label: '1 year' },
        { value: '90', label: '90 days' },
        { value: '30', label: '30 days' },
      ],
      default: 'forever',
      help: `Deletes what ${name} sent and the activity it logged once it is older, so names and message text do not pile up. Work that is still running keeps its history.`,
      group: 'advanced',
    },
    {
      key: 'outbox_keep',
      label: 'Keep its work files',
      type: 'choice',
      options: [
        { value: '3', label: '3 days' },
        { value: '7', label: '1 week' },
        { value: '14', label: '2 weeks' },
        { value: '30', label: '30 days' },
      ],
      default: String(OUTBOX_KEEP_DEFAULT_DAYS),
      help: `Deletes the files ${name}'s agent left for a task or review (logs, screenshots) once the work is finished and nothing in them changed for this long. Work that is still running keeps its files.`,
      group: 'advanced',
    },
    {
      key: 'auto_retry',
      label: 'Retry when the model is busy',
      type: 'bool',
      default: true,
      help: 'Says "continue" after 30 s, 90 s and 3 min when a run fails on capacity or rate limits.',
      group: 'advanced',
    },
  ];
}

// Each channel's features, by the transport capability that makes them possible.
export type Capability =
  | 'ACTS_AS_OWNER'
  | 'TOPICS'
  | 'GROUP_TOPICS'
  | 'TRIGGER'
  | 'NATIVE'
  | 'GROUP_DIRECT'
  | 'TEAM_GROUPS'
  | 'GROUP_ACCESS'
  | 'GUEST_FILES'
  | 'AUTO_SETTLE'
  | 'ROUTE_BY_NAME';

export function featureTable(name: string, id: string): Readonly<Record<Capability, Field>> {
  return {
    ACTS_AS_OWNER: {
      key: 'errands',
      label: 'Errands from your own conversations',
      help: `${name} notices what people ask you directly and offers to handle it as you.`,
      type: 'bool',
      default: true,
    },
    TOPICS: {
      key: 'topics',
      label: 'Topics as task threads',
      help: 'Each task gets a topic of its own in your private chat.',
      type: 'bool',
      default: true,
    },
    GROUP_TOPICS: {
      key: 'group_topics',
      label: 'Topics in groups as task threads',
      help: "In a group with topics, each topic is a task: an ask in General opens a new topic, and '@bot done' closes it. The bot needs the right to manage topics.",
      type: 'bool',
      default: false,
    },
    NATIVE: {
      key: 'native',
      label: 'Answer groups like a member',
      help: `In groups, ${name} answers just the question, in a teammate's tone, with no footers or helper lines, and @mentions the people its answer names.`,
      type: 'bool',
      default: false,
    },
    GROUP_DIRECT: {
      key: 'group_direct',
      label: 'Answer colleagues in the group',
      help: `A colleague's ask in a group is answered right there instead of becoming a case in your private chat; only approvals reach you. Only the group's admins can give it work there; anyone else gets a polite no.`,
      type: 'bool',
      default: false,
    },
    TEAM_GROUPS: {
      key: 'team_groups',
      label: 'Team groups',
      help: 'Chat IDs of groups, comma-separated, where everyone counts as an admin, so anyone there can give it work.',
      type: 'text',
      default: '',
    },
    GROUP_ACCESS: {
      key: 'group_access',
      label: 'Everyone in your groups has access',
      help: `Anyone who writes in a group you added ${name} to can give it work there while this is on. Nobody is added to your access list.`,
      type: 'bool',
      default: false,
    },
    GUEST_FILES: {
      key: 'guest_files_chat',
      label: 'Storage chat for guest reply files',
      help: `A reply to a guest mention can't upload files, so ${name} posts each file silently to this chat (the ID of a private group or channel it can post in), keeps Telegram's file ID and deletes the post. Leave it empty and the reply names its files instead.`,
      type: 'text',
      default: '',
    },
    AUTO_SETTLE: {
      key: 'auto_settle',
      label: 'Settle each task chat when it is done',
      help: `Take a task's T3 chat out of your active list once ${name} has answered it (it comes back when you or ${name} write in it again). ${name} does it, and also tells the agent to settle the chat at the end of each turn (its own t3_thread_organize). Off: task chats stay where they are. Errands, away replies, reviews and drafts always settle when done.`,
      type: 'bool',
      default: true,
    },
    ROUTE_BY_NAME: {
      key: 'route_by_name',
      label: 'Pick a project only when it is named',
      help: `On: a new chat opens in a project other than the default only when the ask names that project. Off: ${name} may also pick one from what the thread and the ask are about. A channel's name never picks it.`,
      type: 'bool',
      default: false,
    },
    TRIGGER: {
      key: 'trigger',
      label: 'Word that calls it',
      help: `In any chat, a message of yours that starts with this word calls ${name} there. A slash, then 1 to 30 letters.`,
      type: 'text',
      default: `/${id}`,
    },
  };
}
