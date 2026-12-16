// The computers' routes. The sheet's (the hub's own, for the agent's owner): its pairing code or its connector, a new
// code, forgetting the computer. The relay's, on the hub's public relay host (the edge routes exactly these paths there
// and nowhere else; hooks_domain): a computer pairs once with a code from the sheet, reports the quick-tunnel address
// it has now, and the agent's connector talks to /local/<id>/mcp, which the hub passes on to that address. A quick
// tunnel can't stream, so the MCP endpoint is plain JSON per request: the GET stream is refused (405).
import { PAIR_PATH } from '@agentlab/core/local-rules';
import { PairRequest, ReportRequest } from '@agentlab/core/local';
import { Context, Effect, Layer } from 'effect';
import type { FastifyInstance } from 'fastify';
import { Answer, Refusal } from '@/core/answer.ts';
import { Runner } from '@/core/runner.ts';
import { OWN, route, type Route } from '@/features/display/index.ts';
import { ComputersService } from './service.ts';
import { bodyOf, callOf, refuse, relayAddress, turnedDown } from './utils/relay.ts';

const AGENT = '([\\w-]+)';

// The sheet's routes (the hub's own, for the agent's owner), and the relay: no sign-in, a computer's own credentials,
// and every failure answers alike.
export class ComputersController extends Context.Service<
  ComputersController,
  { readonly routes: readonly Route[]; readonly relay: (app: FastifyInstance) => void }
>()('agentlab/computers/ComputersController', {
  make: Effect.gen(function* make() {
    const computers = yield* ComputersService;
    const answer = yield* Answer;
    const run = yield* Runner;
    const settled: Answer['Service']['settled'] = (action, work) => answer.settled(action, work);
    return {
      routes: [
        route('GET', `/api/agents/${AGENT}/computer`, OWN(), (v, m) =>
          answer.answered('hub.computers.page', computers.page(m[0] ?? '', relayAddress(v.ctx.cluster.hooks_domain))),
        ),
        route('POST', `/api/agents/${AGENT}/computer/pair`, OWN(), (v, m) => {
          const relay = relayAddress(v.ctx.cluster.hooks_domain);
          if (!relay) throw new Refusal('This hub has no public address for computers yet.');
          return answer.answered(
            'hub.computers.pair',
            computers.startPairing(m[0] ?? '').pipe(Effect.andThen(computers.page(m[0] ?? '', relay))),
          );
        }),
        route('POST', `/api/agents/${AGENT}/computer/forget`, OWN(), (_v, m) =>
          answer.answered('hub.computers.forget', computers.forget(m[0] ?? '').pipe(Effect.as('Computer forgotten'))),
        ),
      ],
      relay: (app) => {
        app.post(PAIR_PATH, (req, reply) => {
          const parsed = PairRequest.safeParse(bodyOf(req));
          if (!parsed.success) return refuse(reply, 400, 'That is not a pairing request.');
          return run.promise(
            Effect.map(settled('hub.computers.redeem', computers.redeem(parsed.data)), (out) =>
              out.ok ? reply.header('Cache-Control', 'no-store').send(out.value) : turnedDown(reply, out.e),
            ),
          );
        });

        app.post('/local/:id/report', (req, reply) => {
          const { id } = req.params as { id: string };
          const parsed = ReportRequest.safeParse(bodyOf(req));
          if (!parsed.success) return refuse(reply, 400, 'That is not a report.');
          const work = computers.report(id, req.headers.authorization ?? '', parsed.data);
          return run.promise(
            Effect.map(settled('hub.computers.report', work), (out) =>
              out.ok ? reply.header('Cache-Control', 'no-store').send({ ok: true }) : turnedDown(reply, out.e),
            ),
          );
        });

        app.post('/local/:id/forget', (req, reply) => {
          const { id } = req.params as { id: string };
          const work = computers
            .reach(id, req.headers.authorization ?? '')
            .pipe(Effect.flatMap((computer) => computers.forget(computer.agent)));
          return run.promise(
            Effect.map(settled('hub.computers.forget', work), (out) =>
              out.ok ? reply.header('Cache-Control', 'no-store').send({ ok: true }) : turnedDown(reply, out.e),
            ),
          );
        });

        app.all('/local/:id/mcp', (req, reply) => {
          if (req.method === 'GET')
            return refuse(reply.header('Allow', 'POST, DELETE'), 405, 'No event stream here: POST instead.');
          if (req.method !== 'POST' && req.method !== 'DELETE') return refuse(reply, 405, 'POST or DELETE.');
          const { id } = req.params as { id: string };
          const work = computers
            .reach(id, req.headers.authorization ?? '')
            .pipe(Effect.flatMap((computer) => computers.forward(computer, callOf(req))));
          return run.promise(
            Effect.map(settled('hub.computers.relay', work), (out) => {
              if (!out.ok) return turnedDown(reply, out.e);
              reply.code(out.value.status).header('Cache-Control', 'no-store');
              for (const [name, value] of Object.entries(out.value.headers)) void reply.header(name, value);
              return reply.send(out.value.body);
            }),
          );
        });
      },
    };
  }),
}) {
  static readonly layer = Layer.effect(this, this.make).pipe(Layer.provide(Answer.layer));
}
