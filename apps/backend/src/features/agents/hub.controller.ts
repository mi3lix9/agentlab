// The agents' routes: the screens, and what the owner asks of an agent's Accounts app from the hub (scoped to its owner
// here first).
import { ActInput } from '@agentlab/core/watch';
import { KeepaliveSave } from '@agentlab/core/keepalive';
import { ModelSettings } from '@agentlab/core/models';
import { QaKitAct } from '@agentlab/core/qa-kits';
import { asString as str } from '@agentlab/platform/utils/json';
import { Context, Effect, Layer } from 'effect';
import { Refusal } from '@/core/answer.ts';
import { OWN, route, type Route } from '@/features/display/index.ts';
import { AgentsApprovalService } from './approval.service.ts';
import {
  accountsOf,
  agentPost,
  companionsOf,
  envChange,
  failed,
  HUB_OWNER,
  jobAgain,
  nudgeAll,
  nudges,
  paused,
  watchesOf,
} from './utils/accounts.ts';
import { chatApps } from './utils/cluster.ts';
import { agent, agents } from './utils/screens.ts';

const AGENT = '([\\w-]+)';

export class AgentsHubController extends Context.Service<AgentsHubController, { readonly routes: readonly Route[] }>()(
  'agentlab/agents/AgentsHubController',
  {
    make: Effect.gen(function* make() {
      const approvals = yield* AgentsApprovalService;
      return {
        routes: [
          route('GET', '/api/agents', 'page.agents', (v) => agents(v)),
          route('GET', `/api/agents/${AGENT}`, 'agent:{0}', (v, m) => agent(v, m[0] ?? '')),
          route('GET', '/api/chat-apps', null, () => chatApps()),
          route('GET', `/api/agents/${AGENT}/accounts`, OWN(), (v, m) =>
            Effect.promise(() => accountsOf(v, m[0] ?? '')),
          ),
          route('GET', `/api/agents/${AGENT}/accounts/env-value`, OWN(['agent.env']), (v, m, q) =>
            Effect.tryPromise({
              try: () => v.services.agents.get(m[0] ?? '', 'envValue', { k: str(q['k']).replace(/\W/g, '') }),
              catch: (error) => new Refusal('Not available.', { cause: error }),
            }),
          ),
          route('GET', `/api/agents/${AGENT}/onboarding`, OWN(), (v, m) =>
            v.services.agents.get(m[0] ?? '', 'onboarding', {}),
          ),
          // the model tiers as T3 reports them and the owner's model settings (Token efficiency mode)
          route('GET', `/api/agents/${AGENT}/models`, OWN(), (v, m) => v.services.agents.get(m[0] ?? '', 'models', {})),
          // keeping each signed-in provider's usage window running: its switch and each provider's last and next ping
          route('GET', `/api/agents/${AGENT}/keepalive`, OWN(), (v, m) =>
            v.services.agents.get(m[0] ?? '', 'keepalive', {}),
          ),
          // the repositories' QA kits: what each has and the chat making one
          route('GET', `/api/agents/${AGENT}/qa-kits`, OWN(), (v, m) =>
            v.services.agents.get(m[0] ?? '', 'qaKits', {}),
          ),
          route('GET', `/api/agents/${AGENT}/devices`, OWN(['agent.pairing']), (v, m) =>
            v.services.agents.get(m[0] ?? '', 'devices', {}),
          ),
          route('GET', `/api/agents/${AGENT}/nudges`, OWN(), (v, m) => nudges(v, m[0] ?? '')),
          route('GET', `/api/agents/${AGENT}/failed`, OWN(), (v, m) => failed(v, m[0] ?? '')),
          // the chats a usage limit paused (the card's count), each with who continues it
          route('GET', `/api/agents/${AGENT}/paused`, OWN(), (v, m) => paused(v, m[0] ?? '')),
          route('GET', `/api/agents/${AGENT}/companions`, OWN(), (v, m) => companionsOf(v, m[0] ?? '')),
          // the agent's background jobs (its owner's to see, retry or dismiss)
          route('GET', `/api/agents/${AGENT}/jobs`, OWN(), (v, m) =>
            Effect.map(
              Effect.promise(() => v.services.agents.jobs(m[0] ?? '')),
              (jobs) => ({ jobs }),
            ),
          ),
          route('GET', `/api/agents/${AGENT}/watches`, OWN(), (v, m) => watchesOf(v, m[0] ?? '')),

          // '' when done; a word is a refusal, so none is made up for a done one
          route('POST', `/api/agents/${AGENT}/accounts/act`, OWN(), (v, m, b) =>
            Effect.map(
              Effect.promise(() =>
                v.services.agents.post(m[0] ?? '', 'act', { ...b, action: str(b['action']), p: str(b['p']) }),
              ),
              (out) => out.message,
            ),
          ),
          route('POST', `/api/agents/${AGENT}/accounts/env/(set|delete|import)`, OWN(['agent.env']), (v, m, b) =>
            Effect.promise(() => envChange(v, m[0] ?? '', m[1] ?? '', b)),
          ),
          route('POST', `/api/agents/${AGENT}/onboarding/finish`, OWN(), (v, m) =>
            Effect.promise(() =>
              agentPost(() => v.services.agents.post(m[0] ?? '', 'finishOnboarding', {}), 'All set.'),
            ),
          ),
          route('POST', `/api/agents/${AGENT}/pair`, OWN(), (v, m, b) =>
            v.services.agents.post(m[0] ?? '', 'pair', {
              kind: b['kind'] === 'app' ? 'app' : 'browser',
              label: str(b['label']),
              host: v.ctx.host,
            }),
          ),
          route('POST', `/api/agents/${AGENT}/nudges/now`, OWN(), (v, m, b) =>
            Effect.promise(() =>
              agentPost(() => v.services.agents.post(m[0] ?? '', 'nudgeNow', { run: str(b['run']) }), 'Said continue.'),
            ),
          ),
          route('POST', `/api/agents/${AGENT}/nudges/all`, OWN(), (v, m) =>
            Effect.promise(() => nudgeAll(v, m[0] ?? '')),
          ),
          route('POST', `/api/agents/${AGENT}/nudges/cancel`, OWN(), (v, m, b) =>
            Effect.promise(() =>
              agentPost(
                () => v.services.agents.post(m[0] ?? '', 'nudgeCancel', { run: str(b['run']) }),
                "It won't be continued.",
              ),
            ),
          ),
          route('POST', `/api/agents/${AGENT}/nudges/restore`, OWN(), (v, m, b) =>
            Effect.promise(() =>
              agentPost(
                () => v.services.agents.post(m[0] ?? '', 'nudgeRestore', { run: str(b['run']) }),
                'Scheduled again.',
              ),
            ),
          ),
          route('POST', `/api/agents/${AGENT}/keepalive`, OWN(), (v, m, b) => {
            const saved = KeepaliveSave.safeParse(b);
            if (!saved.success) throw new Refusal('That setting is not valid.');
            return v.services.agents.post(m[0] ?? '', 'saveKeepalive', saved.data);
          }),
          // Make or Stop on a QA kit: '' when done, a word is why not
          route('POST', `/api/agents/${AGENT}/qa-kits`, OWN(), (v, m, b) => {
            const asked = QaKitAct.safeParse(b);
            if (!asked.success) throw new Refusal('That is not a QA kit action.');
            return Effect.map(
              Effect.promise(() => v.services.agents.post(m[0] ?? '', 'qaKitAct', asked.data)),
              (out) => out.message,
            );
          }),
          // the owner's model settings saved whole
          route('POST', `/api/agents/${AGENT}/models`, OWN(), (v, m, b) => {
            const settings = ModelSettings.safeParse(b);
            if (!settings.success) throw new Refusal('Those model settings are not valid.');
            return v.services.agents.post(m[0] ?? '', 'saveModels', settings.data);
          }),
          route('POST', `/api/agents/${AGENT}/devices/revoke`, OWN(['agent.pairing']), (v, m, b) =>
            Effect.promise(() =>
              agentPost(() => v.services.agents.post(m[0] ?? '', 'revokeDevice', { id: str(b['id']) }), 'Signed out.'),
            ),
          ),
          // a companion as its owner keeps it on the agent (role, prompt, model, connectors, Docket tools)
          route('POST', `/api/agents/${AGENT}/companions/save`, OWN(), (v, m, b) =>
            v.services.agents.post(m[0] ?? '', 'saveCompanion', b),
          ),
          // a PR watch, started or acted on as the owner from the hub (where a watch's notices go is never the hub's to say)
          route('POST', `/api/agents/${AGENT}/watches/start`, OWN(), (v, m, b) => {
            const hours = typeof b['hours'] === 'number' ? b['hours'] : undefined;
            // several PRs (the list's selection, or a pasted list) start as one batch under one shared check
            const prs = Array.isArray(b['prs']) ? b['prs'].map(str).filter(Boolean) : [];
            if (prs.length > 1)
              return v.services.agents.watch(m[0] ?? '', { startMany: { prs, hours, by: HUB_OWNER } });
            return v.services.agents.watch(m[0] ?? '', { start: { pr: prs[0] ?? str(b['pr']), hours, by: HUB_OWNER } });
          }),
          route('POST', `/api/agents/${AGENT}/watches/act`, OWN(), (v, m, b) =>
            Effect.gen(function* watchAct() {
              const { approval: _, seen, ...asked } = b; // never the browser's approval: the hub signs
              const input = ActInput.safeParse({ ...asked, by: HUB_OWNER });
              if (!input.success) return yield* Effect.fail(new Refusal('That is not something a watch does.'));
              const act = input.data;
              // the owner's Allow, Merge and Undo here carry the hub's signed approval of what the page showed them (the
              // agent refuses it when that changed since): the agent's own chats can't make one
              if (act.action === 'confirm' || act.action === 'merge' || act.action === 'undo')
                act.approval = yield* approvals.sign({ ...act, seen: str(seen) });
              return yield* Effect.promise(() => v.services.agents.watch(m[0] ?? '', { act }));
            }),
          ),
          route('POST', `/api/agents/${AGENT}/companions/delete`, OWN(), (v, m, b) =>
            Effect.promise(() =>
              agentPost(() => v.services.agents.post(m[0] ?? '', 'deleteCompanion', { id: str(b['id']) }), 'Removed.'),
            ),
          ),
          route('POST', `/api/agents/${AGENT}/companions/tools`, OWN(), (v, m, b) =>
            Effect.promise(() => agentPost(() => v.services.agents.post(m[0] ?? '', 'setTools', b as never), 'Saved.')),
          ),
          route('POST', `/api/agents/${AGENT}/jobs/(retry|dismiss)`, OWN(), (v, m, b) =>
            Effect.promise(() => jobAgain(v, m[0] ?? '', m[1] === 'retry' ? 'retry' : 'dismiss', b)),
          ),
        ],
      };
    }),
  },
) {
  static readonly layer = Layer.effect(this, this.make);
}
