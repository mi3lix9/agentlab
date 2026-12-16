// Pull requests whose author paused the companion's reviews of them (control.ts). A review of one that a colleague asks
// for in chat is declined until the author says to resume; the author's own ask for it, or the owner's (the hub's Review
// button, a hand-over, their own message), lifts the pause (request.ts, whose gate says it).
import { config, save, state } from './host.ts';

export function isPaused(prId: string): boolean {
  return (state.review_paused ?? []).includes(prId);
}

// Whether this chat user is the PR's author (its GitHub author paired with them in the hub's GitHub people).
export function isAuthor(prId: string, user: string): boolean {
  const pull = (state.pulls ?? []).find((p) => p.id === prId);
  return Boolean(pull) && config.slackForGithub(pull?.author ?? '') === user;
}

export function pause(prIds: readonly string[]): void {
  state.review_paused = [...new Set([...(state.review_paused ?? []), ...prIds])];
  save();
}

export function resume(prIds: readonly string[]): void {
  const left = (state.review_paused ?? []).filter((id) => !prIds.includes(id));
  if (left.length === (state.review_paused ?? []).length) return;
  state.review_paused = left;
  save();
}
