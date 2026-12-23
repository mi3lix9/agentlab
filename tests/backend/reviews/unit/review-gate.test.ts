// The one gate a review passes: every row of its table is pinned here, each with the decision and the words the asker hears.
import { describe, expect, test } from 'bun:test';
import {
  AGENT_WAIT_MS,
  describe as describeDecision,
  gate,
  LIMIT_LOOK_MS,
  noAppText,
  OFF,
  pausedText,
  SLOT_LOOK_MS,
  type Decision,
  type GateFacts,
  type GateRequest,
  type StartFacts,
} from '#backend/src/features/reviews/utils/gate.ts';

const ID = 'example-org/app#5922';
const OWNER_CHAT: GateRequest = { source: 'chat', by: null, approvedBy: null };
const COLLEAGUE: GateRequest = { source: 'chat', by: 'sam', approvedBy: null };
const HUB: GateRequest = { source: 'hub', by: null, approvedBy: null };
const DOCKET: GateRequest = { source: 'docket', by: null, approvedBy: null };
const AGENT: GateRequest = { source: 'agent', by: null, approvedBy: null };

const FACTS: GateFacts = { id: ID, reviewsOn: true, paused: false, isAuthor: false };
const START: StartFacts = {
  agentUp: true,
  earlierRunning: false,
  limitedUntil: null,
  signedOut: false,
  slotsFull: false,
  now: 1_000_000,
};
const facts = (over: Partial<GateFacts> = {}): GateFacts => ({ ...FACTS, ...over });
const starting = (over: Partial<StartFacts> = {}): GateFacts => facts({ start: { ...START, ...over } });

interface Row {
  name: string;
  request: GateRequest;
  facts: GateFacts;
  decision: Decision;
}

const refuse = (why: Extract<Decision, { kind: 'refuse' }>['why'], text: string): Decision => ({
  kind: 'refuse',
  why,
  text,
});
const GO: Decision = { kind: 'go' };

const TABLE: Row[] = [
  // the Reviews switch
  {
    name: 'off: a colleague is turned down',
    request: COLLEAGUE,
    facts: facts({ reviewsOn: false }),
    decision: refuse('reviews_off', OFF),
  },
  {
    name: 'off: the hub button is turned down',
    request: HUB,
    facts: facts({ reviewsOn: false }),
    decision: refuse('reviews_off', OFF),
  },
  {
    name: 'off: a colleague the owner approved goes on',
    request: { ...COLLEAGUE, approvedBy: 'owner' },
    facts: facts({ reviewsOn: false }),
    decision: GO,
  },
  { name: 'off: the owner in chat goes on', request: OWNER_CHAT, facts: facts({ reviewsOn: false }), decision: GO },
  { name: 'off: a docket hand-over goes on', request: DOCKET, facts: facts({ reviewsOn: false }), decision: GO },
  { name: 'off: the agent goes on', request: AGENT, facts: facts({ reviewsOn: false }), decision: GO },
  // the author's pause
  {
    name: 'paused: a colleague who is not the author is turned down',
    request: COLLEAGUE,
    facts: facts({ paused: true }),
    decision: refuse('author_paused', pausedText(ID)),
  },
  {
    name: 'paused: the author asking goes on',
    request: COLLEAGUE,
    facts: facts({ paused: true, isAuthor: true }),
    decision: GO,
  },
  { name: 'paused: the owner goes on', request: OWNER_CHAT, facts: facts({ paused: true }), decision: GO },
  // the GitHub App
  { name: 'no app', request: OWNER_CHAT, facts: facts({ app: 'none' }), decision: refuse('no_app', noAppText()) },
  {
    name: 'app not installed on the repository',
    request: OWNER_CHAT,
    facts: facts({ app: { notInstalled: 'example-org' } }),
    decision: refuse('no_installation', "I can't see example-org/app: the GitHub App is not installed on example-org"),
  },
  {
    name: 'github unreachable',
    request: HUB,
    facts: facts({ app: { unreachable: 'timeout' } }),
    decision: refuse('github_unreachable', 'GitHub did not answer (timeout)'),
  },
  { name: 'app ready', request: OWNER_CHAT, facts: facts({ app: 'ready' }), decision: GO },
  // a review of the PR already going
  {
    name: 'going: the owner asking again is told',
    request: OWNER_CHAT,
    facts: facts({ going: 'running' }),
    decision: refuse('already_going', `${ID} is already being reviewed`),
  },
  {
    name: 'going, queued: the hub is told',
    request: HUB,
    facts: facts({ going: 'queued' }),
    decision: refuse('already_going', `${ID} is already being reviewed`),
  },
  {
    name: 'going: a docket hand-over counts for it',
    request: DOCKET,
    facts: facts({ going: 'running' }),
    decision: refuse('already_going', `${ID} is already being reviewed`),
  },
  {
    name: 'going, running: a colleague follows it',
    request: COLLEAGUE,
    facts: facts({ going: 'running' }),
    decision: { kind: 'queue', mode: 'follow' },
  },
  {
    name: 'going, queued: a colleague follows it',
    request: COLLEAGUE,
    facts: facts({ going: 'queued' }),
    decision: { kind: 'queue', mode: 'follow' },
  },
  {
    name: 'going at an older head: one more queues behind',
    request: OWNER_CHAT,
    facts: facts({ going: 'running_older' }),
    decision: { kind: 'queue', mode: 'behind' },
  },
  {
    name: 'going at an older head: a colleague queues behind too',
    request: COLLEAGUE,
    facts: facts({ going: 'running_older' }),
    decision: { kind: 'queue', mode: 'behind' },
  },
  {
    name: 'going at an older head, still being read: replaced',
    request: OWNER_CHAT,
    facts: facts({ going: 'running_older', running: { state: 'reviewing', published: false } }),
    decision: { kind: 'queue', mode: 'replace' },
  },
  {
    name: 'going at an older head, still being read: a colleague replaces it too',
    request: COLLEAGUE,
    facts: facts({ going: 'running_older', running: { state: 'reviewing', published: false } }),
    decision: { kind: 'queue', mode: 'replace' },
  },
  ...(['limit', 'sign_in', 'slot'] as const).map((why): Row => ({
    name: `going at an older head, paused (${why}): replaced`,
    request: OWNER_CHAT,
    facts: facts({ going: 'running_older', running: { state: 'waiting', why, published: false } }),
    decision: { kind: 'queue', mode: 'replace' },
  })),
  {
    name: "going at an older head, waiting for the owner's answer: queued behind",
    request: OWNER_CHAT,
    facts: facts({ going: 'running_older', running: { state: 'waiting', why: 'owner_answer', published: false } }),
    decision: { kind: 'queue', mode: 'behind' },
  },
  ...(['handed', 'publishing', 'asked'] as const).map((state): Row => ({
    name: `going at an older head, ${state}: queued behind`,
    request: OWNER_CHAT,
    facts: facts({ going: 'running_older', running: { state, published: false } }),
    decision: { kind: 'queue', mode: 'behind' },
  })),
  {
    name: 'going at an older head, already posted at its head: queued behind',
    request: OWNER_CHAT,
    facts: facts({ going: 'running_older', running: { state: 'reviewing', published: true } }),
    decision: { kind: 'queue', mode: 'behind' },
  },
  // the head
  {
    name: 'same head: a docket hand-over keeps the earlier review',
    request: DOCKET,
    facts: facts({ reviewedAtHead: true }),
    decision: refuse('same_head', `${ID} was already reviewed at its current commit`),
  },
  { name: 'same head: chat reviews again', request: OWNER_CHAT, facts: facts({ reviewedAtHead: true }), decision: GO },
  { name: 'same head: the hub reviews again', request: HUB, facts: facts({ reviewedAtHead: true }), decision: GO },
  {
    name: 'new head: a docket hand-over is reviewed',
    request: DOCKET,
    facts: facts({ reviewedAtHead: false }),
    decision: GO,
  },
  // the PR's state
  {
    name: 'closed',
    request: OWNER_CHAT,
    facts: facts({ prState: 'closed' }),
    decision: refuse('pr_closed', 'the PR is closed: nothing to review'),
  },
  {
    name: 'merged',
    request: HUB,
    facts: facts({ prState: 'merged' }),
    decision: refuse('pr_closed', 'the PR is merged: nothing to review'),
  },
  {
    name: "closed: a colleague's ask in chat is turned down at the request too",
    request: COLLEAGUE,
    facts: facts({ prState: 'closed', going: 'none', app: 'ready' }),
    decision: refuse('pr_closed', 'the PR is closed: nothing to review'),
  },
  { name: 'open', request: HUB, facts: facts({ prState: 'open' }), decision: GO },
  // the start of its job
  { name: 'start: all clear', request: OWNER_CHAT, facts: starting(), decision: GO },
  {
    name: 'start: the agent restarts',
    request: OWNER_CHAT,
    facts: starting({ agentUp: false }),
    decision: { kind: 'hold', why: 'agent_restart', retryMs: AGENT_WAIT_MS },
  },
  {
    name: 'start: an earlier review of it runs',
    request: OWNER_CHAT,
    facts: starting({ earlierRunning: true }),
    decision: { kind: 'hold', why: 'earlier_review', retryMs: SLOT_LOOK_MS },
  },
  {
    name: 'start: the limit lets go soon',
    request: OWNER_CHAT,
    facts: starting({ limitedUntil: 1_000_000 + 60_000 }),
    decision: { kind: 'hold', why: 'limit', retryMs: 60_000, until: 1_000_000 + 60_000 },
  },
  {
    name: 'start: the limit lets go in a moment',
    request: OWNER_CHAT,
    facts: starting({ limitedUntil: 1_000_000 + 10 }),
    decision: { kind: 'hold', why: 'limit', retryMs: SLOT_LOOK_MS, until: 1_000_000 + 10 },
  },
  {
    name: 'start: the limit lets go far off',
    request: OWNER_CHAT,
    facts: starting({ limitedUntil: 1_000_000 + 3_600_000 }),
    decision: { kind: 'hold', why: 'limit', retryMs: LIMIT_LOOK_MS, until: 1_000_000 + 3_600_000 },
  },
  {
    name: 'start: the agent is signed out',
    request: OWNER_CHAT,
    facts: starting({ signedOut: true }),
    decision: { kind: 'hold', why: 'sign_in', retryMs: SLOT_LOOK_MS },
  },
  {
    name: 'start: no slot is free',
    request: OWNER_CHAT,
    facts: starting({ slotsFull: true }),
    decision: { kind: 'hold', why: 'slot', retryMs: SLOT_LOOK_MS },
  },
  // the order the rows are tried in
  {
    name: 'order: off before paused',
    request: COLLEAGUE,
    facts: facts({ reviewsOn: false, paused: true }),
    decision: refuse('reviews_off', OFF),
  },
  {
    name: 'order: paused before the app',
    request: COLLEAGUE,
    facts: facts({ paused: true, app: 'none' }),
    decision: refuse('author_paused', pausedText(ID)),
  },
  {
    name: 'order: the app before a review going',
    request: OWNER_CHAT,
    facts: facts({ app: 'none', going: 'running' }),
    decision: refuse('no_app', noAppText()),
  },
  {
    name: 'order: a review going before the same head',
    request: DOCKET,
    facts: facts({ going: 'running', reviewedAtHead: true }),
    decision: refuse('already_going', `${ID} is already being reviewed`),
  },
  {
    name: 'order: the same head before the PR being closed',
    request: DOCKET,
    facts: facts({ reviewedAtHead: true, prState: 'closed' }),
    decision: refuse('same_head', `${ID} was already reviewed at its current commit`),
  },
  {
    name: 'order: closed before the start holds',
    request: OWNER_CHAT,
    facts: { ...starting({ slotsFull: true }), prState: 'closed' },
    decision: refuse('pr_closed', 'the PR is closed: nothing to review'),
  },
  {
    name: 'order: restart, earlier review, limit, sign-in, slot',
    request: OWNER_CHAT,
    facts: starting({
      agentUp: false,
      earlierRunning: true,
      limitedUntil: 2_000_000,
      signedOut: true,
      slotsFull: true,
    }),
    decision: { kind: 'hold', why: 'agent_restart', retryMs: AGENT_WAIT_MS },
  },
  {
    name: 'order: earlier review before the limit',
    request: OWNER_CHAT,
    facts: starting({ earlierRunning: true, limitedUntil: 2_000_000, signedOut: true, slotsFull: true }),
    decision: { kind: 'hold', why: 'earlier_review', retryMs: SLOT_LOOK_MS },
  },
  {
    name: 'order: the limit before the sign-in',
    request: OWNER_CHAT,
    facts: starting({ limitedUntil: 2_000_000, signedOut: true, slotsFull: true }),
    decision: { kind: 'hold', why: 'limit', retryMs: LIMIT_LOOK_MS, until: 2_000_000 },
  },
  {
    name: 'order: sign-in before a slot',
    request: OWNER_CHAT,
    facts: starting({ signedOut: true, slotsFull: true }),
    decision: { kind: 'hold', why: 'sign_in', retryMs: SLOT_LOOK_MS },
  },
];

describe('the gate table', () => {
  for (const row of TABLE) {
    test(row.name, () => {
      expect(gate(row.request, row.facts)).toEqual(row.decision);
    });
  }

  test('every refusal the gate can give is in the table', () => {
    const seen = new Set(TABLE.flatMap((r) => (r.decision.kind === 'refuse' ? [r.decision.why] : [])));
    expect([...seen].sort()).toEqual([
      'already_going',
      'author_paused',
      'github_unreachable',
      'no_app',
      'no_installation',
      'pr_closed',
      'reviews_off',
      'same_head',
    ]);
  });

  test('every hold the gate can give is in the table', () => {
    const seen = new Set(TABLE.flatMap((r) => (r.decision.kind === 'hold' ? [r.decision.why] : [])));
    expect([...seen].sort()).toEqual(['agent_restart', 'earlier_review', 'limit', 'sign_in', 'slot']);
  });

  test('every decision reads plainly in the trace: a title, and what came of it', () => {
    for (const row of TABLE) expect(describeDecision(row.decision)[0]).not.toBe('');
    expect(describeDecision(GO)).toEqual(['Queued', 'taken in turn']);
    expect(describeDecision({ kind: 'queue', mode: 'follow' })).toEqual(['Queued', 'follows the review already going']);
    expect(describeDecision({ kind: 'queue', mode: 'behind' })).toEqual(['Queued', 'behind the running one']);
    expect(describeDecision({ kind: 'queue', mode: 'replace' })).toEqual([
      'Queued',
      'in place of the running one, which reads older commits',
    ]);
    expect(describeDecision({ kind: 'hold', why: 'slot', retryMs: 1 })).toEqual(['Held', 'waiting for a free slot']);
    expect(describeDecision({ kind: 'hold', why: 'limit', retryMs: 1, until: 0 })[0]).toBe('Held');
  });

  test('a refusal says why in its title, and nothing more', () => {
    expect(describeDecision(refuse('pr_closed', 'the PR is closed: nothing to review'))).toEqual([
      'Refused: the PR is closed',
      '',
    ]);
    expect(describeDecision(refuse('pr_closed', 'the PR is merged: nothing to review'))[0]).toBe(
      'Refused: the PR is merged',
    );
    expect(describeDecision(refuse('author_paused', 'x'))[0]).toBe('Refused: the author paused reviews');
    expect(describeDecision(refuse('reviews_off', 'x'))[0]).toBe('Refused: reviews are turned off');
  });
});
