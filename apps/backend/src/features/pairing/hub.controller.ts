// "Open T3" lands signed in. GET /api/agents/<id>/t3?to=<path> is a navigation that ends on that path of the agent's
// T3 web app: its owner's browser is paired on the way when T3 doesn't know it yet (a one-time pairing credential,
// redeemed by the agent's Accounts app, so it never reaches the browser or a URL), and anyone else is sent there
// plainly. Only whoever serves a page on T3's own host can set T3's cookie: the hub beside a published T3 port (cookies
// ignore ports), else the gate on the cluster domain (/_agentlab/t3/<id>).
import { Context, Effect, Layer } from 'effect';
import { route, type Route } from '@/features/display/index.ts';
import { t3Apps } from './utils/open.ts';

export class PairingHubController extends Context.Service<
  PairingHubController,
  {
    // for the route table's checks: an agent the viewer may see (its owner, or an admin)
    readonly open: Route;
    readonly routes: readonly Route[];
  }
>()('agentlab/pairing/PairingHubController', {
  make: Effect.sync(() => ({
    open: route('GET', '/api/agents/([\\w-]+)/t3', 'agent:{0}', () => null),
    routes: [route('GET', '/api/t3-apps', null, (v) => t3Apps(v))],
  })),
}) {
  static readonly layer = Layer.effect(this, this.make);
}
