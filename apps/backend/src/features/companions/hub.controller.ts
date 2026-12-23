// A companion's pages and what its owner does there: its work (tasks, cases), secrets, logs, the asks and jobs the hub
// holds for it, and the buttons on it. The routing rules and instructions are the routing-rules feature's.
import { asString as str } from '@agentlab/platform/utils/json';
import { Context, Effect, Layer } from 'effect';
import { Refusal } from '@/core/answer.ts';
import { int } from '@/core/utils/query.ts';
import { COMPANION_OWN, HubNotFound, route, type Route } from '@/features/display/index.ts';
import { companion } from './utils/actions.ts';
import {
  companionCases,
  companionLogs,
  companionPage,
  companionSecrets,
  companionSent,
  companionTask,
  companionTasks,
  companionVacation,
} from './utils/screens.ts';

const NAME = '/api/companions/([\\w-]+)';

export class CompanionsHubController extends Context.Service<
  CompanionsHubController,
  { readonly routes: readonly Route[] }
>()('agentlab/companions/CompanionsHubController', {
  make: Effect.sync(() => {
    const act = (keys: string[], what: string) =>
      route('POST', `${NAME}/${what}`, keys, (v, m, b) => companion(v.services, v.ctx, m[0] ?? '', m[1] ?? '', b));
    return {
      routes: [
        route('GET', NAME, 'companion:{0}', (v, m) => companionPage(v, m[0] ?? '')),
        route('GET', `${NAME}/secrets`, COMPANION_OWN(), (v, m) => companionSecrets(v.services, m[0] ?? '')),
        // ?show=you|open|all&limit=25: a page of the cases and every filter's count
        route('GET', `${NAME}/cases`, COMPANION_OWN(), (v, m, q) =>
          companionCases(v, m[0] ?? '', str(q['show']) || 'all', int(q['limit'], 25)),
        ),
        route('GET', `${NAME}/sent`, COMPANION_OWN(['companion.delivered']), (v, m) => companionSent(v, m[0] ?? '')),
        // ?kind=all|task|review|errand&outcome=any|done|failed|working&who=*|me|@Name&page=0&limit=12&q=words|owner/repo#N
        route('GET', `${NAME}/tasks`, COMPANION_OWN(), (v, m, q) =>
          companionTasks(
            v,
            m[0] ?? '',
            str(q['kind']),
            str(q['outcome']),
            str(q['who']),
            Math.max(int(q['page'], 0), 0),
            Math.min(Math.max(int(q['limit'], 12), 1), 100),
            str(q['q']),
          ),
        ),
        // one task with its whole ledger (its id is URL-encoded: 'C0ABC:1712.5')
        route('GET', `${NAME}/tasks/([^/]+)`, COMPANION_OWN(), (v, m) => {
          const found = companionTask(v, m[0] ?? '', decodeURIComponent(m[1] ?? ''));
          if (!found) throw new HubNotFound({ message: 'not found' });
          return found;
        }),
        // vacation mode: the switch, and what came in while it was on
        route('GET', `${NAME}/vacation`, COMPANION_OWN(), (v, m) => companionVacation(v, m[0] ?? '')),
        route('GET', `${NAME}/secrets/value`, COMPANION_OWN(), (v, m, q) => {
          try {
            return { value: v.services.secrets.value(`companions/${m[0] ?? ''}/${str(q['file'])}`) };
          } catch {
            throw new HubNotFound({ message: 'not found' });
          }
        }),
        route('GET', `${NAME}/logs`, COMPANION_OWN(), (v, m) => companionLogs(v.services, m[0] ?? '')),
        // what the hub asked this companion that didn't go through, with why
        route('GET', `${NAME}/asks`, COMPANION_OWN(), (v, m) =>
          Effect.map(
            Effect.promise(() => v.services.background.failedAsks(m[0] ?? '')),
            (jobs) => ({ jobs }),
          ),
        ),
        // the companion's own background jobs (reviews, turns, sends): its owner's to see, retry or dismiss
        route('GET', `${NAME}/jobs`, COMPANION_OWN(), (v, m) =>
          Effect.map(
            Effect.promise(() => v.services.companionApi.jobs(m[0] ?? '')),
            (jobs) => ({ jobs }),
          ),
        ),
        // restarting keeps the lab running, so an admin may; everything else on a companion is its owner's
        route('POST', `${NAME}/(restart)`, 'companion:{0}', (v, m, b) =>
          companion(v.services, v.ctx, m[0] ?? '', m[1] ?? '', b),
        ),
        act(COMPANION_OWN(), '(remove|settings|remirror|stop|connect|disconnect)'),
        act(COMPANION_OWN(['companion.ask']), '(ask)'),
        act(COMPANION_OWN(['companion.approvals']), '(decide|undo|change)'),
        act(COMPANION_OWN(['companion.polls']), '(poll)'),
        act(COMPANION_OWN(['companion.pulls']), '(pulls|review)'),
        act(COMPANION_OWN(['companion.settings']), '(secret)'),
        act(COMPANION_OWN(['companion.settings']), '(channels|home|pause|test|whatsapp-allow|whatsapp-deny)'),
        act(COMPANION_OWN(['companion.settings']), '(feature)'),
        route('POST', `${NAME}/asks/(retry|dismiss)`, COMPANION_OWN(), (v, m, b) =>
          Effect.gen(function* againAsk() {
            const again = m[1] === 'retry' ? 'retry' : 'dismiss';
            const found = yield* Effect.promise(() => v.services.background.againAsk(m[0] ?? '', str(b['id']), again));
            if (!found) return yield* Effect.fail(new Refusal('That is not a failed ask any more.'));
            return again === 'retry' ? 'Trying it again.' : 'Dismissed.';
          }),
        ),
        route('POST', `${NAME}/jobs/(retry|dismiss)`, COMPANION_OWN(), (v, m, b) =>
          Effect.gen(function* againJob() {
            const again = m[1] === 'retry' ? 'retry' : 'dismiss';
            yield* Effect.promise(() => v.services.companionApi.job(m[0] ?? '', again, str(b['queue']), str(b['id'])));
            return again === 'retry' ? 'Trying it again.' : 'Dismissed.';
          }),
        ),
      ],
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
