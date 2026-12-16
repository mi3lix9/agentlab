// The short briefs the agent's own services (watches, runs, mentions) and the review control send to a chat: the reminder
// of a hand-over file that is not there yet or not readable, the note of a new attempt, and the triage model's read of
// a message about a person's own pull request reviews.

// The reminder of a hand-over file nobody wrote yet: by whom it is waited for, the file, and what it is for.
export function waitingFor(by: 'The watch' | 'Docket', file: string, what = ''): string {
  return `${by} is waiting for ${file}${what ? ` (${what})` : ''}. Write it now, then end your turn.`;
}

// A hand-over file that does not parse.
export function unparsable(file: string, why: string): string {
  return `${file} did not parse: ${why}\nFix it and write it again, then end your turn.`;
}

// What a run's chat is told on a new attempt of a stage.
export function attempt(n: number, stoppedAt: string): string {
  return `\n\nThis is attempt ${n}: the last one stopped at "${stoppedAt}".`;
}

// The pull requests a message may be about, each as it is told: its number, title and whether a review of it is going.
export interface OwnPull {
  number: number;
  title: string;
  going: boolean;
}

// The triage model's read of a message to the review assistant: does it ask to stop, pause or resume reviews of the
// sender's own pull requests.
export function reviewControl(name: string, own: readonly OwnPull[], text: string): string {
  const list = own
    .map((p) => `- #${p.number} "${p.title.slice(0, 80)}" (${p.going ? 'being reviewed or waiting' : 'idle'})`)
    .join('\n');
  return (
    `${name} wrote to a pull request review assistant. Their open pull requests, the only ones they own:\n${list}\n\n` +
    `Their message:\n"""\n${text.slice(0, 1500)}\n"""\n\n` +
    'Does it ask the assistant to stop, cancel, pause or resume its reviews of pull requests? Answer with one JSON object, nothing else:\n' +
    '{"action": "none" | "stop" | "pause" | "resume", "which": "recent" | "all" | "named" | "unclear", "count": <a number, when it says how many of the latest>, "numbers": [<the PR numbers it names>], "others": <true when it names a pull request that is not in the list above, or asks about someone else\'s reviews>}\n' +
    '"stop" cancels reviews running or waiting now ("cancel the last 2 reviews", "stop reviewing #12"). "pause" also asks for no more reviews of their pull requests until they say to resume ("stop reviewing my PRs for now", "pause your reviews"). "resume" turns paused reviews back on ("resume reviews"). ' +
    '"none" is anything else: asking for a review, a question about reviews, a complaint that asks for nothing, any other work.\n' +
    '"which": "recent" is the latest ones (say "count"), "all", "named" (say "numbers"), "unclear" when it is a stop but not which.'
  );
}
