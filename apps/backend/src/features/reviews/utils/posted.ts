// What publishing a review leaves for the rest: the verdict a review's counts make, and the PR's author told once per
// reviewed commit.
import type { Counts } from '@agentlab/platform/companion';
import { errorText } from '@agentlab/platform/utils/text';
import { prUrl } from '@agentlab/core/pull-rules';
import { chat, type Aim } from '@/features/channels/index.ts';
import type { Review } from './shapes.ts';
import type { ReviewState } from '@/features/reviews/review.machine.ts';
import type { Verdict } from './batch.ts';
import { config, COMP, conversations, log, save, send, state } from './host.ts';
import { short } from './read.ts';
import { authorNote } from './view.ts';

export function verdictFrom(counts: Counts): ReviewState {
  const blocked = counts.blocking || counts.open_blocking || counts.qa === 'fail';
  return blocked ? 'changes' : 'approved';
}

// DM the PR's author, if the hub links their GitHub login to a chat person, once per reviewed commit (not when they
// asked for the review: they hear in their thread). Exported for tests.
export async function tellAuthor(
  r: Review,
  verdict: ReviewState,
  link: string,
  asked: ReadonlySet<string> = new Set(),
): Promise<void> {
  const author = r.author ?? '';
  const who = config.slackForGithub(author);
  state.authors_told ??= {};
  const told = state.authors_told;
  const mine = author.toLowerCase() === config.githubUser().trim().toLowerCase();
  if (!who || config.isOwner(who) || asked.has(who) || mine || config.dryRun() || told[r.id ?? ''] === r.head) return;
  told[r.id ?? ''] = r.head ?? '';
  save();
  const url = prUrl({ repo: r.repo ?? '', number: r.number ?? 0 }); // r.url is the review's by now
  const [md, plain] = authorNote(r, verdict as Verdict, url, link);
  const name = chat.name(who);
  const title = `Review result for ${short(r.id ?? '')}`;
  let to: Aim;
  try {
    to = await conversations.aim(null, 'asker', { person: who, dm: true });
  } catch (error) {
    log.warn('author DM failed:', who, errorText(error));
    COMP.sent({
      source: 'review',
      to: name,
      title: `${title}: ${chat.APP()} refused the DM: ${errorText(error)}`,
      text: plain,
      ok: false,
    });
    return;
  }
  await send({
    source: 'review',
    to: name,
    title,
    text: plain,
    ...to,
    notify: `${config.NAME} reviewed your pull request ${short(r.id ?? '')}`,
    post: { md },
  });
}
